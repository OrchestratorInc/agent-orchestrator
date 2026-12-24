import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import { sharedArtifactRow } from "../lib/artifacts";
import { SharedArtifactFrame } from "./SharedArtifactFrame";
import { SharedArtifactThumbnail } from "./SharedArtifactThumbnail";

const mocks = vi.hoisted(() => ({ ready: true, view: vi.fn(), sight: [] as Array<(entries: { isIntersecting: boolean }[]) => void> }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { viewArtifactShare: mocks.view }, ready: mocks.ready, baseUrl: "https://cp.test", userId: "user-1" }) }));

function row(name: string, contentType: string) {
	return sharedArtifactRow({ linkId: "roadmap", name, contentType, updatedAt: "2030-01-01T00:00:00Z", access: "restricted" });
}

function renderThumbnail(name: string, contentType: string, previewLive = true, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	return render(
		<QueryClientProvider client={client}>
			<SharedArtifactThumbnail previewLive={previewLive} row={row(name, contentType)} />
		</QueryClientProvider>,
	);
}

describe("SharedArtifactThumbnail", () => {
	beforeEach(() => {
		mocks.ready = true;
		mocks.view.mockReset();
		mocks.sight = [];
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) { mocks.sight.push(callback); }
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
		// A shared page may not play sound or take the screen from a card nobody opened.
		expect(frame.getAttribute("allow")).toContain("autoplay 'none'");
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

	it("draws an image by its type when its name does not say", async () => {
		mocks.view.mockResolvedValue({ linkId: "roadmap", name: "Screenshot", contentType: "image/png", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/" });
		const { container } = renderThumbnail("Screenshot", "image/png");
		await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "https://roadmap.share.test/"));
	});

	it("tries an image again when a fresh view brings a new URL", async () => {
		mocks.view.mockResolvedValueOnce({ linkId: "roadmap", name: "chart.png", contentType: "image/png", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/?vt=old" });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { container } = renderThumbnail("chart.png", "image/png", true, client);
		const first = await waitFor(() => {
			const image = container.querySelector("img");
			expect(image).not.toBeNull();
			return image!;
		});
		act(() => { first.dispatchEvent(new Event("error")); });
		expect(container.querySelector("img")).toBeNull();
		mocks.view.mockResolvedValueOnce({ linkId: "roadmap", name: "chart.png", contentType: "image/png", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/?vt=new" });
		await act(async () => { await client.refetchQueries(); });
		await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "https://roadmap.share.test/?vt=new"));
	});

	it("stops a shared page once its card leaves the screen", async () => {
		mocks.view.mockResolvedValue({ linkId: "roadmap", name: "plan.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/" });
		const { container } = renderThumbnail("plan.html", "text/html");
		await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
		act(() => mocks.sight.forEach((callback) => callback([{ isIntersecting: false }])));
		expect(container.querySelector("iframe")).toBeNull();
		act(() => mocks.sight.forEach((callback) => callback([{ isIntersecting: true }])));
		expect(container.querySelector("iframe")).not.toBeNull();
		expect(mocks.view).toHaveBeenCalledTimes(1);
	});

	it("never lends its view to the preview: opening the link checks it again", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		mocks.view.mockResolvedValueOnce({ linkId: "roadmap", name: "plan.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/?vt=card" });
		const { container } = renderThumbnail("plan.html", "text/html", true, client);
		await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
		// The owner revokes it before the person opens it.
		mocks.view.mockRejectedValueOnce(new CloudCpError("not found", { status: 404, code: "not_found" }));
		const onViewed = vi.fn();
		render(<QueryClientProvider client={client}><SharedArtifactFrame linkId="roadmap" onViewed={onViewed} title="plan.html" /></QueryClientProvider>);
		expect(await screen.findByText("This artifact is no longer shared with you.")).toBeInTheDocument();
		expect(onViewed).not.toHaveBeenCalled();
		expect(mocks.view).toHaveBeenCalledTimes(2);
	});

	it("shows the icon, not an expired page, when its card comes back after the view went stale", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			mocks.view.mockResolvedValueOnce({ linkId: "roadmap", name: "plan.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/?vt=old" });
			const { container } = renderThumbnail("plan.html", "text/html");
			await waitFor(() => expect(container.querySelector("iframe")).toHaveAttribute("src", "https://roadmap.share.test/?vt=old"));
			act(() => mocks.sight.forEach((callback) => callback([{ isIntersecting: false }])));
			vi.setSystemTime(Date.now() + 11 * 60_000);
			let renew: (value: unknown) => void = () => undefined;
			mocks.view.mockReturnValueOnce(new Promise((done) => { renew = done; }));
			act(() => mocks.sight.forEach((callback) => callback([{ isIntersecting: true }])));
			expect(container.querySelector("iframe")).toBeNull();
			await act(async () => { renew({ linkId: "roadmap", name: "plan.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/?vt=new" }); });
			await waitFor(() => expect(container.querySelector("iframe")).toHaveAttribute("src", "https://roadmap.share.test/?vt=new"));
		} finally {
			vi.useRealTimers();
		}
	});

	it("draws a page named like an image as the page its type says it is", async () => {
		mocks.view.mockResolvedValue({ linkId: "roadmap", name: "report.png", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/" });
		const { container } = renderThumbnail("report.png", "text/html");
		await waitFor(() => expect(container.querySelector("iframe")).toHaveAttribute("src", "https://roadmap.share.test/"));
		expect(container.querySelector("img")).toBeNull();
	});

	it("draws an image stored without its type by its name", async () => {
		mocks.view.mockResolvedValue({ linkId: "roadmap", name: "chart.png", contentType: "application/octet-stream", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/" });
		const { container } = renderThumbnail("chart.png", "application/octet-stream");
		await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "https://roadmap.share.test/"));
	});

	it("asks nothing again for a loaded page that lost its live slot", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			mocks.view.mockResolvedValue({ linkId: "roadmap", name: "plan.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://roadmap.share.test/" });
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const { container, rerender } = renderThumbnail("plan.html", "text/html", true, client);
			await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
			rerender(
				<QueryClientProvider client={client}>
					<SharedArtifactThumbnail previewLive={false} row={row("plan.html", "text/html")} />
				</QueryClientProvider>,
			);
			act(() => mocks.sight.forEach((callback) => callback([{ isIntersecting: false }])));
			vi.setSystemTime(Date.now() + 11 * 60_000);
			act(() => mocks.sight.forEach((callback) => callback([{ isIntersecting: true }])));
			expect(container.querySelector("iframe")).toBeNull();
			expect(mocks.view).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
