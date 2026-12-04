import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetArtifactFrameLinksForTest } from "../hooks/useArtifactFrameLinks";
import { aoBridge } from "../lib/bridge";
import { CloudCpError } from "../lib/cloud-cp";
import { SharedArtifactFrame } from "./SharedArtifactFrame";

const mocks = vi.hoisted(() => ({ ready: true, view: vi.fn() }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { viewArtifactShare: mocks.view }, ready: mocks.ready, baseUrl: "https://cp.test", userId: "user-1" }) }));

function renderFrame(onShown?: () => void) {
	return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SharedArtifactFrame linkId="q3-report" onShown={onShown} title="q3.html" /></QueryClientProvider>);
}

describe("SharedArtifactFrame", () => {
	beforeEach(() => {
		mocks.ready = true;
		mocks.view.mockReset();
	});

	it("frames the file from the URL its link opens with, sandboxed", async () => {
		mocks.view.mockResolvedValue({ linkId: "q3-report", name: "q3.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/?vt=token" });
		renderFrame();
		const frame = await screen.findByTitle("q3.html");
		expect(frame).toHaveAttribute("src", "https://q3-report.share.test/?vt=token");
		expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms");
		expect(mocks.view).toHaveBeenCalledWith("q3-report", expect.anything());
	});

	it("opens a link out of the page in the browser once the person clicked into it, and shows the page again", async () => {
		resetArtifactFrameLinksForTest();
		let linkRefused: (link: { url: string; frameUrl: string }) => void = () => undefined;
		vi.spyOn(aoBridge.cloudArtifact, "onLinkRefused").mockImplementation((listener) => {
			linkRefused = listener;
			return () => undefined;
		});
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		mocks.view.mockResolvedValue({ linkId: "q3-report", name: "q3.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/?vt=token" });
		const frameRef = createRef<HTMLIFrameElement>();
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SharedArtifactFrame frameRef={frameRef} linkId="q3-report" title="q3.html" /></QueryClientProvider>);
		const frame = await screen.findByTitle("q3.html");
		expect(frameRef.current).toBe(frame);
		const link = { url: "https://github.com/o/r/pull/1", frameUrl: "https://q3-report.share.test/?vt=token" };
		act(() => linkRefused(link));
		expect(openExternal).not.toHaveBeenCalled();
		frame.focus();
		act(() => linkRefused(link));
		expect(openExternal).toHaveBeenCalledWith("https://github.com/o/r/pull/1");
		const reloaded = screen.getByTitle("q3.html");
		expect(reloaded).not.toBe(frame);
		expect(reloaded).toHaveAttribute("src", "https://q3-report.share.test/?vt=token");
		expect(frameRef.current).toBe(reloaded);
		expect(mocks.view).toHaveBeenCalledTimes(1);
	});

	it("plays a shared video in a video element, not a frame", async () => {
		mocks.view.mockResolvedValue({ linkId: "q3-report", name: "demo.mp4", contentType: "video/mp4", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/?vt=token" });
		renderFrame();
		const video = await screen.findByLabelText("q3.html");
		expect(video.tagName).toBe("VIDEO");
		expect(video).toHaveAttribute("src", "https://q3-report.share.test/?vt=token");
		expect(video).toHaveAttribute("controls");
		expect(screen.queryByTitle("q3.html")).not.toBeInTheDocument();
	});

	it("plays a video stored without its type, by its name", async () => {
		mocks.view.mockResolvedValue({ linkId: "q3-report", name: "demo.MOV", contentType: "binary/octet-stream", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/" });
		renderFrame();
		expect((await screen.findByLabelText("q3.html")).tagName).toBe("VIDEO");
	});

	it("frames anything else, even with a video's name but another type", async () => {
		mocks.view.mockResolvedValue({ linkId: "q3-report", name: "demo.mp4", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/" });
		renderFrame();
		expect((await screen.findByTitle("q3.html")).tagName).toBe("IFRAME");
	});

	it("says when the link no longer opens for this person", async () => {
		mocks.view.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
		renderFrame();
		expect(await screen.findByText("This artifact is no longer shared with you.")).toBeInTheDocument();
	});

	it("asks for Cloud sign-in when signed out", () => {
		mocks.ready = false;
		renderFrame();
		expect(screen.getByText("Sign in to Orchestrator Cloud to open artifacts shared with you.")).toBeInTheDocument();
		expect(mocks.view).not.toHaveBeenCalled();
	});

	it("says it is shown once the page loads, not while the link is fetched", async () => {
		let resolve: (value: unknown) => void = () => undefined;
		mocks.view.mockReturnValue(new Promise((done) => { resolve = done; }));
		const onShown = vi.fn();
		renderFrame(onShown);
		expect(onShown).not.toHaveBeenCalled();
		resolve({ linkId: "q3-report", name: "q3.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/" });
		const frame = await screen.findByTitle("q3.html");
		onShown.mockClear();
		fireEvent.load(frame);
		expect(onShown).toHaveBeenCalledTimes(1);
	});

	it("says it is shown when a message takes the page's place", async () => {
		mocks.view.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
		const onShown = vi.fn();
		renderFrame(onShown);
		await waitFor(() => expect(onShown).toHaveBeenCalled());
		const signedOut = vi.fn();
		mocks.ready = false;
		renderFrame(signedOut);
		expect(signedOut).toHaveBeenCalled();
	});

	it("says the link opened, once, with the account it opened for", async () => {
		const view = { linkId: "q3-report", name: "q3.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/" };
		mocks.view.mockResolvedValue(view);
		const onViewed = vi.fn();
		const onFailed = vi.fn();
		const { rerender } = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SharedArtifactFrame linkId="q3-report" onFailed={onFailed} onViewed={onViewed} title="q3.html" /></QueryClientProvider>);
		await screen.findByTitle("q3.html");
		expect(onViewed).toHaveBeenCalledTimes(1);
		expect(onViewed).toHaveBeenCalledWith(view, { baseUrl: "https://cp.test", userId: "user-1" });
		rerender(<QueryClientProvider client={new QueryClient()}><SharedArtifactFrame linkId="q3-report" onFailed={onFailed} onViewed={onViewed} title="q3.html" /></QueryClientProvider>);
		expect(onViewed).toHaveBeenCalledTimes(1);
		expect(onFailed).not.toHaveBeenCalled();
	});

	it.each([
		["gone", new CloudCpError("not found", { status: 404, code: "not_found" })],
		["not shared with them", new CloudCpError("denied", { status: 403, code: "artifact_access_denied" })],
	])("says a link that is %s failed, never that it opened, and shows what to do about it", async (_case, error) => {
		mocks.view.mockRejectedValue(error);
		const onViewed = vi.fn();
		const onFailed = vi.fn();
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SharedArtifactFrame linkId="q3-report" onFailed={onFailed} onViewed={onViewed} title="q3.html" unavailableAction={<button type="button">Forget it</button>} /></QueryClientProvider>);
		expect(await screen.findByRole("button", { name: "Forget it" })).toBeInTheDocument();
		await waitFor(() => expect(onFailed).toHaveBeenCalledWith("not_found"));
		expect(onFailed).toHaveBeenCalledTimes(1);
		expect(onViewed).not.toHaveBeenCalled();
		// Asked once: trying again cannot change the answer.
		expect(mocks.view).toHaveBeenCalledTimes(1);
	});

	it("says any other failure is an error, and nothing while signed out", async () => {
		mocks.view.mockRejectedValue(new CloudCpError("unavailable", { status: 503 }));
		const onFailed = vi.fn();
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SharedArtifactFrame linkId="q3-report" onFailed={onFailed} title="q3.html" /></QueryClientProvider>);
		// Not until its one retry has failed too.
		await waitFor(() => expect(onFailed).toHaveBeenCalledWith("error"), { timeout: 4000 });
		expect(onFailed).toHaveBeenCalledTimes(1);
		mocks.ready = false;
		const signedOut = vi.fn();
		const onViewed = vi.fn();
		render(<QueryClientProvider client={new QueryClient()}><SharedArtifactFrame linkId="q3-report" onFailed={signedOut} onViewed={onViewed} title="q3.html" /></QueryClientProvider>);
		expect(signedOut).not.toHaveBeenCalled();
		expect(onViewed).not.toHaveBeenCalled();
	});
});
