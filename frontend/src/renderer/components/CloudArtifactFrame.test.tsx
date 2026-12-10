import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { artifactPathUnder, CloudArtifactFrame } from "./CloudArtifactFrame";

const mocks = vi.hoisted(() => ({ status: 200 }));
vi.mock("../lib/cloud-cp/renderer-client", () => ({ cloudCpFetch: async () => new Response(null, { status: mocks.status }) }));

const ROOT = "https://cp.test/api/cloud/v1/artifact-files/token/";

describe("CloudArtifactFrame", () => {
	let navigate: (navigation: { url: string; status: number; frameName?: string }) => void = () => {};

	beforeEach(() => {
		mocks.status = 200;
		vi.spyOn(aoBridge.cloudArtifact, "onFrameNavigated").mockImplementation((listener) => {
			navigate = listener;
			return () => undefined;
		});
	});

	function renderFrame(props: { onAccessRefused?: () => void; onNavigate?: (path: string) => void }) {
		return render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudArtifactFrame title="index.html" url={`${ROOT}index.html?v=1`} {...props} />
			</QueryClientProvider>,
		);
	}

	it("frames a remote host's page after a plain GET to its proxy, and shows a refusal as an error, not a link to renew", async () => {
		const proxied = "http://ao-preview-abc123.localhost:4100/page.html?raw=true";
		// The host's file route is GET-only, as on a real host: a HEAD is refused.
		const head = vi.fn(async (_url: string, init?: RequestInit) => new Response(null, { status: init?.method === "HEAD" ? 405 : 200 }));
		vi.stubGlobal("fetch", head);
		try {
			const onAccessRefused = vi.fn();
			const ok = render(
				<QueryClientProvider client={new QueryClient()}>
					<CloudArtifactFrame onAccessRefused={onAccessRefused} source="host" title="page.html" url={proxied} />
				</QueryClientProvider>,
			);
			const frame = await screen.findByTitle("page.html");
			expect(frame).toHaveAttribute("src", proxied);
			expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms");
			expect(head).toHaveBeenCalledWith(proxied, expect.objectContaining({ cache: "no-store" }));
			expect(head.mock.calls.some(([, init]) => init?.method === "HEAD")).toBe(false);
			ok.unmount();
			head.mockImplementation(async () => new Response(null, { status: 403 }));
			render(
				<QueryClientProvider client={new QueryClient()}>
					<CloudArtifactFrame onAccessRefused={onAccessRefused} source="host" title="page.html" url={proxied} />
				</QueryClientProvider>,
			);
			expect(await screen.findByRole("button", { name: /retry/i })).toBeInTheDocument();
			expect(onAccessRefused).not.toHaveBeenCalled();
			expect(document.querySelector("iframe")).toBeNull();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("reports another file of its session that the page opened", async () => {
		const onNavigate = vi.fn();
		renderFrame({ onNavigate });
		await screen.findByTitle("index.html");
		act(() => navigate({ url: `${ROOT}docs/page%20two.html`, status: 200 }));
		expect(onNavigate).toHaveBeenCalledWith("docs/page two.html");
	});

	it("takes a fresh link when the page opened a file with an expired one", async () => {
		const onAccessRefused = vi.fn();
		const onNavigate = vi.fn();
		renderFrame({ onAccessRefused, onNavigate });
		await screen.findByTitle("index.html");
		act(() => navigate({ url: `${ROOT}page.html`, status: 401 }));
		expect(onAccessRefused).toHaveBeenCalledTimes(1);
		expect(onNavigate).toHaveBeenCalledWith("page.html");
	});

	it("tells a thumbnail's card whether the page is loading, framed, or replaced by the fallback", async () => {
		const renderThumbnail = (onThumbnailState: (state: string) => void) => render(
			<QueryClientProvider client={new QueryClient()}>
				<CloudArtifactFrame title="index.html" url={`${ROOT}index.html?v=1`} onThumbnailState={onThumbnailState} thumbnail={{ width: 200, fallback: <span>fallback icon</span> }} />
			</QueryClientProvider>,
		);
		const framed: string[] = [];
		const first = renderThumbnail((state) => framed.push(state));
		const frame = await screen.findByTitle("index.html");
		expect(frame.getAttribute("name")).toMatch(/^ao-cloud-frame-/);
		// Framed but not loaded yet: the card keeps waiting.
		expect(framed.at(-1)).toBe("loading");
		fireEvent.load(frame);
		await vi.waitFor(() => expect(framed.at(-1)).toBe("ready"));
		expect(framed[0]).toBe("loading");
		first.unmount();
		mocks.status = 403;
		const refused: string[] = [];
		renderThumbnail((state) => refused.push(state));
		// The fallback shows while the status is pending too, so wait for the state itself.
		await vi.waitFor(() => expect(refused.at(-1)).toBe("failed"));
		expect(refused[0]).toBe("loading");
		expect(screen.getByText("fallback icon")).toBeTruthy();
	});

	it("ignores frames of other sessions", async () => {
		const onNavigate = vi.fn();
		renderFrame({ onNavigate });
		await screen.findByTitle("index.html");
		act(() => navigate({ url: "https://cp.test/api/cloud/v1/artifact-files/other/page.html", status: 200 }));
		expect(onNavigate).not.toHaveBeenCalled();
	});

	it("ignores navigation events from a different iframe name", async () => {
		const onAccessRefused = vi.fn();
		const onNavigate = vi.fn();
		renderFrame({ onAccessRefused, onNavigate });
		await screen.findByTitle("index.html");
		act(() => navigate({ url: `${ROOT}other.html`, status: 401, frameName: "ao-artifact-frame-other" }));
		expect(onAccessRefused).not.toHaveBeenCalled();
		expect(onNavigate).not.toHaveBeenCalled();
	});

	it("mints a fresh tracked frame name when a renewed thumbnail iframe remounts", async () => {
		const queryClient = new QueryClient();
		const url1 = "https://cp.test/api/cloud/v1/artifact-files/token-1/index.html";
		const url2 = "https://cp.test/api/cloud/v1/artifact-files/token-2/index.html";
		const { rerender } = render(
			<QueryClientProvider client={queryClient}>
				<CloudArtifactFrame thumbnail={{ width: 200, fallback: <span>fallback</span> }} title="index.html" url={url1} />
			</QueryClientProvider>,
		);
		const first = (await screen.findByTitle("index.html")) as HTMLIFrameElement;
		const firstName = first.name;
		expect(firstName).toMatch(/^ao-cloud-frame-/);

		rerender(
			<QueryClientProvider client={queryClient}>
				<CloudArtifactFrame thumbnail={{ width: 200, fallback: <span>fallback</span> }} title="index.html" url={url2} />
			</QueryClientProvider>,
		);
		await vi.waitFor(() => {
			const second = screen.getByTitle("index.html") as HTMLIFrameElement;
			expect(second.name).toMatch(/^ao-cloud-frame-/);
			expect(second.name).not.toBe(firstName);
		});
	});

	it("answers guarded ao/clipboard-write fallback requests for remote-host frames", async () => {
		const proxied = "http://ao-preview-abc123.localhost:4100/studio.html?raw=true";
		vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		try {
			render(
				<QueryClientProvider client={new QueryClient()}>
					<CloudArtifactFrame source="host" title="studio.html" url={proxied} />
				</QueryClientProvider>,
			);
			const iframe = (await screen.findByTitle("studio.html")) as HTMLIFrameElement;
			const reply = vi.spyOn(iframe.contentWindow!, "postMessage");
			act(() => iframe.focus());
			act(() => {
				window.dispatchEvent(new MessageEvent("message", {
					source: iframe.contentWindow,
					data: { jsonrpc: "2.0", id: "ao-copy-host-1", method: "ao/clipboard-write", params: { text: "remote-settings" } },
				}));
			});
			await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("remote-settings"));
			expect(reply).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "ao-copy-host-1", result: {} }, "*");
		} finally {
			writeText.mockRestore();
			vi.unstubAllGlobals();
		}
	});
});

describe("artifactPathUnder", () => {
	it("decodes the path under the access prefix", () => {
		expect(artifactPathUnder(ROOT, `${ROOT}a%23b/c.html?x=1#top`)).toBe("a#b/c.html");
		expect(artifactPathUnder(ROOT, "https://evil.test/api/cloud/v1/artifact-files/token/a.html")).toBeUndefined();
		expect(artifactPathUnder(ROOT, "not a url")).toBeUndefined();
	});
});
