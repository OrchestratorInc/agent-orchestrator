import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import { sharedArtifactRow } from "../lib/artifacts";
import { SharedArtifactThumbnail } from "./SharedArtifactThumbnail";

const mocks = vi.hoisted(() => ({ ready: true, view: vi.fn() }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { viewArtifactShare: mocks.view }, ready: mocks.ready, baseUrl: "https://cp.test", userId: "user-1" }) }));

function row(name: string, contentType: string) {
	return sharedArtifactRow({ linkId: "roadmap", name, contentType, updatedAt: "2030-01-01T00:00:00Z", access: "restricted" });
}

function renderThumbnail(name: string, contentType: string, previewLive = true) {
	return render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<SharedArtifactThumbnail previewLive={previewLive} row={row(name, contentType)} />
		</QueryClientProvider>,
	);
}

describe("SharedArtifactThumbnail", () => {
	beforeEach(() => {
		mocks.ready = true;
		mocks.view.mockReset();
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
			observe() { this.callback([{ isIntersecting: true }]); }
			disconnect() {}
		});
		vi.stubGlobal("ResizeObserver", class {
			constructor(private callback: (entries: { contentRect: { width: number } }[]) => void) {}
			observe() { this.callback([{ contentRect: { width: 300 } }]); }
			disconnect() {}
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("draws a shared image from the URL its link opens with", async () => {
		mocks.view.mockResolvedValue({ linkId: "roadmap", name: "chart.png", contentType: "image/png", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/?vt=token" });
		const { container } = renderThumbnail("chart.png", "image/png");
		await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "https://roadmap.share.test/?vt=token"));
		expect(mocks.view).toHaveBeenCalledWith("roadmap", expect.anything());
	});

	it("frames a shared page sandboxed, scaled to the card, while it may draw live", async () => {
		mocks.view.mockResolvedValue({ linkId: "roadmap", name: "plan.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/" });
		const { container } = renderThumbnail("plan.html", "text/html");
		await waitFor(() => expect(container.querySelector("iframe")).toHaveAttribute("src", "https://roadmap.share.test/"));
		const frame = container.querySelector("iframe")!;
		expect(frame).toHaveAttribute("sandbox", "allow-scripts");
		expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
		expect(frame.style.transform).toBe("scale(0.3)");
	});

	it("keeps the icon for a page past the live preview cap, without asking for a view", () => {
		const { container } = renderThumbnail("plan.html", "text/html", false);
		expect(container.querySelector("iframe")).toBeNull();
		expect(mocks.view).not.toHaveBeenCalled();
	});

	it("keeps the icon for files it does not draw, while signed out, and for a link that no longer opens", async () => {
		renderThumbnail("notes.md", "text/markdown");
		expect(mocks.view).not.toHaveBeenCalled();

		mocks.ready = false;
		renderThumbnail("chart.png", "image/png");
		expect(mocks.view).not.toHaveBeenCalled();

		mocks.ready = true;
		mocks.view.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
		const { container } = renderThumbnail("chart.png", "image/png");
		await waitFor(() => expect(mocks.view).toHaveBeenCalled());
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("svg")).not.toBeNull();
	});
});
