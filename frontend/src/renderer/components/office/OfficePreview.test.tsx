import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderView, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../../lib/bridge";
import { OfficeChunkError } from "../../lib/office-chunk";
import { MAX_OFFICE_BYTES } from "../../lib/office-files";
import { checkOfficeZip, OfficeTooLargeError, prepareOffice } from "../../lib/office-zip";
import { captureRendererException } from "../../lib/telemetry";
import { OfficePreview } from "./OfficePreview";

// The Open in default app button reports through a query mutation.
const render = (view: ReactElement) => renderView(view, { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> });

vi.mock("../../lib/api-client", () => ({ getApiBaseUrl: () => "http://127.0.0.1:3001" }));
vi.mock("../../lib/office-zip", async (original) => ({ ...await original<typeof import("../../lib/office-zip")>(), checkOfficeZip: vi.fn(async () => ({ oversized: [], xml: 0 })), prepareOffice: vi.fn(async (bytes: Uint8Array) => ({ bytes, cut: false })) }));
const view = vi.hoisted(() => ({ fail: false, crash: false, error: null as unknown }));
vi.mock("../../lib/telemetry", async (original) => ({ ...await original<typeof import("../../lib/telemetry")>(), captureRendererException: vi.fn(async () => {}) }));
vi.mock("./DocxView", async () => {
	const { useEffect } = await import("react");
	return {
		DocxView: ({ bytes, onError, onShown }: { bytes: Uint8Array; onError: (error: unknown) => void; onShown: () => void }) => {
			if (view.crash) throw new Error("crash");
			useEffect(() => { if (view.error) onError(view.error); else if (view.fail) onError(new Error("bad")); else onShown(); }, [onError, onShown]);
			return <div>{`drawn ${new TextDecoder().decode(bytes)}`}</div>;
		},
	};
});

const local = { kind: "artifact" as const, rawUrl: "http://ao-preview-artifact.s1.localhost:3001/report.docx" };
const props = { fallback: <p>file card</p>, kind: "docx" as const, local: true, path: "report.docx", sessionId: "s1", size: 10, source: local, version: "v1" };
const body = (text: string, headers: Record<string, string> = {}) => new Response(text, { headers });

describe("OfficePreview", () => {
	const fetchMock = vi.fn();
	beforeEach(() => {
		view.fail = false;
		view.crash = false;
		view.error = null;
		fetchMock.mockReset();
		fetchMock.mockImplementation(async () => body("file"));
		vi.stubGlobal("fetch", fetchMock);
		vi.mocked(checkOfficeZip).mockReset();
		vi.mocked(checkOfficeZip).mockResolvedValue({ oversized: [], xml: 0 });
		vi.mocked(prepareOffice).mockReset();
		vi.mocked(prepareOffice).mockImplementation(async (bytes) => ({ bytes, cut: false }));
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("reads a local file from the daemon", async () => {
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("drawn file")).toBeInTheDocument();
		expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:3001/api/v1/sessions/s1/preview/files/report.docx?source=artifact&raw=true&v=v1");
	});

	it("reads a remote host's file from its own address", async () => {
		render(<OfficePreview {...props} source={{ ...local, rawUrl: "http://127.0.0.1:4000/token/files/report.docx?raw=true" }} />);
		expect(await screen.findByText("drawn file")).toBeInTheDocument();
		expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:4000/token/files/report.docx?raw=true&v=v1");
	});

	it("reads a cloud file through the main process", async () => {
		const cloudFetch = vi.spyOn(aoBridge.cloudArtifact, "fetch").mockResolvedValue(new TextEncoder().encode("cloud"));
		const rawUrl = "https://cp.test/api/cloud/v1/artifact-files/t/report.docx?v=1";
		render(<OfficePreview {...props} source={{ kind: "artifact", cloud: true, rawUrl }} />);
		expect(await screen.findByText("drawn cloud")).toBeInTheDocument();
		expect(cloudFetch).toHaveBeenCalledWith(rawUrl, MAX_OFFICE_BYTES);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("says a cloud file is too large when the main process stops reading it", async () => {
		vi.spyOn(aoBridge.cloudArtifact, "fetch").mockRejectedValue(new Error("Error invoking remote method 'cloudArtifact:fetch': Error: Artifact is too large"));
		const onAccessRefused = vi.fn();
		render(<OfficePreview {...props} size={0} source={{ kind: "artifact", cloud: true, onAccessRefused, rawUrl: "https://cp.test/api/cloud/v1/artifact-files/t/report.docx" }} />);
		expect(await screen.findByText("This file is too large to preview.")).toBeInTheDocument();
		expect(onAccessRefused).not.toHaveBeenCalled();
	});

	it("takes a fresh link when a cloud file cannot be read, and another on Retry", async () => {
		vi.spyOn(aoBridge.cloudArtifact, "fetch").mockRejectedValue(new Error("Artifact request failed (403)"));
		const onAccessRefused = vi.fn();
		render(<OfficePreview {...props} source={{ kind: "artifact", cloud: true, onAccessRefused, rawUrl: "https://cp.test/api/cloud/v1/artifact-files/t/report.docx" }} />);
		await screen.findByRole("button", { name: "Retry" });
		expect(onAccessRefused).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(onAccessRefused).toHaveBeenCalledTimes(2));
	});

	it("offers a reload when the viewer itself does not load, and reports it", async () => {
		view.error = new OfficeChunkError(new Error("Failed to fetch dynamically imported module"));
		render(<OfficePreview {...props} />);
		expect(await screen.findByRole("button", { name: "Reload" })).toBeInTheDocument();
		expect(screen.queryByText("file card")).not.toBeInTheDocument();
		expect(captureRendererException).toHaveBeenCalledWith(view.error, expect.objectContaining({ operation: "lazy_chunk" }));
	});

	it("draws a document as prepared, with its oversized pictures blanked", async () => {
		vi.mocked(checkOfficeZip).mockResolvedValue({ oversized: ["word/media/huge.png"], xml: 10 });
		vi.mocked(prepareOffice).mockResolvedValue({ bytes: new TextEncoder().encode("blanked"), cut: false });
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("drawn blanked")).toBeInTheDocument();
		expect(prepareOffice).toHaveBeenCalledWith(expect.any(Uint8Array), "docx", { oversized: ["word/media/huge.png"], xml: 10 });
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
	});

	it("says when a long document shows its start, and offers the app for a local one", async () => {
		const open = vi.spyOn(aoBridge.localFile, "openInDefaultApp").mockResolvedValue({ outcome: "opened" });
		vi.mocked(prepareOffice).mockResolvedValue({ bytes: new TextEncoder().encode("start"), cut: true });
		const { unmount } = render(<OfficePreview {...props} />);
		expect(await screen.findByText("drawn start")).toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("Showing the start of this document.");
		fireEvent.click(screen.getByRole("button", { name: "Open in default app" }));
		await waitFor(() => expect(open).toHaveBeenCalledWith({ sessionId: "s1", path: "report.docx", root: "artifact" }));
		unmount();
		render(<OfficePreview {...props} local={false} />);
		expect(await screen.findByRole("status")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open in default app" })).not.toBeInTheDocument();
	});

	it("shows the file card when a file that passed the check cannot be prepared", async () => {
		vi.mocked(prepareOffice).mockRejectedValue(new Error("Corrupted zip entry"));
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("file card")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
	});

	it("offers a reload when the zip reader does not load", async () => {
		vi.mocked(prepareOffice).mockRejectedValue(new OfficeChunkError(new Error("Failed to fetch dynamically imported module")));
		render(<OfficePreview {...props} />);
		expect(await screen.findByRole("button", { name: "Reload" })).toBeInTheDocument();
	});

	it("says a file is too large when its view finds that out, and offers the app for a local one", async () => {
		view.error = new OfficeTooLargeError();
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("This file is too large to preview.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open in default app" })).toBeInTheDocument();
	});

	it("stops reading a response of unknown size at the limit", async () => {
		const chunk = new Uint8Array(20 * 1024 * 1024);
		let sent = 0;
		fetchMock.mockImplementation(async () => new Response(new ReadableStream({ pull: (controller) => {
			sent += 1;
			controller.enqueue(chunk);
		} })));
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("This file is too large to preview.")).toBeInTheDocument();
		expect(sent).toBeLessThan(10);
	});

	it("reads again on Retry", async () => {
		fetchMock.mockImplementationOnce(async () => new Response(null, { status: 500 }));
		render(<OfficePreview {...props} />);
		fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
		expect(await screen.findByText("drawn file")).toBeInTheDocument();
	});

	it("does not read a file known to be over the limit", async () => {
		render(<OfficePreview {...props} size={MAX_OFFICE_BYTES + 1} />);
		expect(await screen.findByText("This file is too large to preview.")).toBeInTheDocument();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("refuses a response over the limit", async () => {
		fetchMock.mockImplementation(async () => body("file", { "content-length": String(MAX_OFFICE_BYTES + 1) }));
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("This file is too large to preview.")).toBeInTheDocument();
		expect(checkOfficeZip).not.toHaveBeenCalled();
	});

	it("refuses a file that unpacks past the limits before drawing it", async () => {
		vi.mocked(checkOfficeZip).mockRejectedValue(new OfficeTooLargeError());
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("This file is too large to preview.")).toBeInTheDocument();
		expect(screen.queryByText("drawn file")).not.toBeInTheDocument();
	});

	it("shows the file card for a file that is not an Office archive", async () => {
		vi.mocked(checkOfficeZip).mockRejectedValue(new Error("Not a zip archive"));
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("file card")).toBeInTheDocument();
	});

	it("shows the file card when the file cannot be drawn", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		view.fail = true;
		render(<OfficePreview {...props} />);
		expect(await screen.findByText("file card")).toBeInTheDocument();
	});

	it("shows the file card when a view throws, and draws a later version", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		view.crash = true;
		const { rerender } = render(<OfficePreview {...props} />);
		expect(await screen.findByText("file card")).toBeInTheDocument();
		view.crash = false;
		rerender(<OfficePreview {...props} version="v2" />);
		expect(await screen.findByText("drawn file")).toBeInTheDocument();
	});

	it("draws the new file when its version changes", async () => {
		const { rerender } = render(<OfficePreview {...props} />);
		await screen.findByText("drawn file");
		fetchMock.mockImplementation(async () => body("rewritten"));
		rerender(<OfficePreview {...props} version="v2" />);
		await waitFor(() => expect(screen.getByText("drawn rewritten")).toBeInTheDocument());
	});
});
