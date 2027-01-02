import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceSession } from "../../hooks/useWorkspaceQuery";
import { setApiBaseUrl, setApiDaemonStatus } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { connectHost, disconnectHost } from "../../lib/host-clients";
import { useUiStore } from "../../stores/ui-store";
import type { ConversationActivity } from "../../types/conversation";
import type { SessionArtifact, WorkspaceSession } from "../../types/workspace";
import { SessionArtifactsView } from "../SessionArtifactsView";
import { TooltipProvider } from "../ui/tooltip";
import { ChatLinkProvider } from "./ChatMarkdown";
import { ActivityRow } from "./ChatTimelineItems";
import { ChatImageSourceProvider } from "./chat-image-source";

const cloudCp = vi.hoisted(() => ({
	override: undefined as undefined | (() => unknown),
	fetch: vi.fn<typeof import("../../hooks/useCloudCp").cloudCpFetch>(),
}));
vi.mock("../../hooks/useCloudCp", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useCloudCp")>();
	return {
		...actual,
		useCloudCp: (enabled?: boolean) => cloudCp.override ? cloudCp.override() : actual.useCloudCp(enabled),
		cloudCpFetch: cloudCp.fetch,
	};
});

function render(ui: ReactElement) {
	return rtlRender(<QueryClientProvider client={new QueryClient()}><TooltipProvider>{ui}</TooltipProvider></QueryClientProvider>);
}

function renderActivity(height = 300, heights?: Array<[number, number]>): ConversationActivity {
	return {
		kind: "activity",
		id: "act-1",
		sequence: 7,
		revision: 0,
		activityKind: "system",
		status: "completed",
		summary: "Turns by day",
		createdAt: "2026-10-06T10:00:00Z",
		detail: { event: "render", render: { id: "r1", title: "Turns by day", height, path: "/api/v1/sessions/proj-1/renders/r1", heights } },
	};
}

function fragmentOf(f: HTMLIFrameElement): { displayMode?: string } {
	return JSON.parse(decodeURIComponent((f.getAttribute("src") ?? "").split("#ao-theme=")[1] ?? "{}"));
}

function frame() {
	return screen.getByTitle("Turns by day") as HTMLIFrameElement;
}

function post(data: unknown, source: MessageEventSource | null) {
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data, source }));
	});
}

describe("render activity", () => {
	beforeEach(() => setApiBaseUrl("http://127.0.0.1:3001"));
	afterEach(() => {
		setApiBaseUrl(null);
		document.documentElement.removeAttribute("data-theme");
		document.documentElement.removeAttribute("data-style-theme");
	});

	it("frames the page sandboxed, from the daemon, with the theme in the fragment", () => {
		render(<ActivityRow activity={renderActivity()} />);
		expect(frame().getAttribute("sandbox")).toBe("allow-scripts allow-forms");
		expect(frame().getAttribute("src")).toMatch(/^http:\/\/127\.0\.0\.1:3001\/api\/v1\/sessions\/proj-1\/renders\/r1#ao-theme=/);
		expect(frame().style.height).toBe("300px");
	});

	it("follows the daemon to a new port, so a frame never points at a dead one", () => {
		render(<ActivityRow activity={renderActivity()} />);
		act(() => setApiBaseUrl("http://127.0.0.1:3555"));
		expect(frame().getAttribute("src")).toMatch(/^http:\/\/127\.0\.0\.1:3555\/api\/v1\/sessions\/proj-1\/renders\/r1#ao-theme=/);
	});

	it("opens an image the reader clicks in the page at full size, only from the frame in use", async () => {
		render(<ActivityRow activity={renderActivity()} />);
		const src = "data:image/png;base64,iVBORw0KGgo=";
		const request = { jsonrpc: "2.0", method: "ao/open-image", params: { src, alt: "Before" } };
		post(request, frame().contentWindow);
		expect(screen.queryByRole("dialog")).toBeNull();
		act(() => frame().focus());
		post(request, frame().contentWindow);
		const dialog = await screen.findByRole("dialog", { name: "Before" });
		expect(within(dialog).getByRole("img", { name: "Before" })).toHaveAttribute("src", src);
	});

	it("toggles reflow without reloading and shares the choice with the expanded page", async () => {
		const user = userEvent.setup();
		render(<ActivityRow activity={renderActivity()} />);
		const inline = frame();
		const src = inline.getAttribute("src");
		const sent = vi.spyOn(inline.contentWindow!, "postMessage");
		const wrap = screen.getByRole("button", { name: "Wrap content" });
		expect(wrap).toHaveAttribute("aria-pressed", "false");
		await user.click(wrap);
		expect(wrap).toHaveAttribute("aria-pressed", "true");
		expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ params: expect.objectContaining({ wrapContent: true }) }), "*");
		expect(inline.getAttribute("src")).toBe(src);

		await user.click(screen.getByRole("button", { name: "Expand page" }));
		const dialog = await screen.findByRole("dialog");
		const expanded = within(dialog).getByTitle("Turns by day") as HTMLIFrameElement;
		expect(fragmentOf(expanded)).toMatchObject({ wrapContent: true });
		const dialogWrap = within(dialog).getByRole("button", { name: "Wrap content" });
		expect(dialogWrap).toHaveAttribute("aria-pressed", "true");
		await user.click(dialogWrap);
		expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ params: expect.objectContaining({ wrapContent: false }) }), "*");
		await user.click(within(dialog).getByRole("button", { name: "Close" }));
		expect(wrap).toHaveAttribute("aria-pressed", "false");
		expect(inline.getAttribute("src")).toBe(src);
	});

	describe("in a remote host's chat", () => {
		const base = "http://127.0.0.1:4000/private";
		afterEach(() => vi.restoreAllMocks());

		function remoteChat(baseUrl?: string) {
			return render(
				<ChatImageSourceProvider sessionId="proj-1" assetBaseUrl={baseUrl} remoteHost hostId="h_box">
					<ActivityRow activity={renderActivity()} />
				</ChatImageSourceProvider>,
			);
		}

		it("reads the remote page privately without making a preview URL", async () => {
			const preview = vi.spyOn(aoBridge.remotes, "previewUrl");
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<p>chart</p>"));
			const user = userEvent.setup();
			remoteChat(base);
			await waitFor(() => expect(frame().getAttribute("src")).toMatch(/^\/chat-render\.html#ao-theme=/));
			expect(frame().getAttribute("sandbox")).toBe("allow-scripts allow-forms");
			await user.click(screen.getByRole("button", { name: "Expand page" }));
			const dialog = screen.getByRole("dialog");
			for (const name of ["Save as artifact", "Open in Orchestrator Browser", "Open in external browser"]) {
				expect(within(dialog).queryByRole("button", { name })).toBeNull();
			}
			await user.click(within(dialog).getByRole("button", { name: "View source" }));
			expect(await within(dialog).findByText("<p>chart</p>")).toBeInTheDocument();
			const url = `${base}/api/v1/sessions/proj-1/renders/r1`;
			expect(fetch.mock.calls.map(([url]) => url)).toEqual([url, `${url}?source=1`]);
			expect(preview).not.toHaveBeenCalled();
		});

		it("drops the previous page when a host reconnects", async () => {
			vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<p>test</p>"));
			const client = new QueryClient();
			const chat = (baseUrl: string) => (
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<ChatImageSourceProvider sessionId="proj-1" assetBaseUrl={baseUrl} remoteHost hostId="h_box">
							<ActivityRow activity={renderActivity()} />
						</ChatImageSourceProvider>
					</TooltipProvider>
				</QueryClientProvider>
			);
			const { rerender } = rtlRender(chat("http://127.0.0.1:4000/tok123"));
			const previous = await screen.findByTitle("Turns by day");
			rerender(chat("http://127.0.0.1:4001/tok456"));
			expect(document.querySelector("iframe")).toBeNull();
			expect(await screen.findByTitle("Turns by day")).not.toBe(previous);
		});

		it("shows the note while the host is not connected", () => {
			const previewUrl = vi.spyOn(aoBridge.remotes, "previewUrl");
			remoteChat();
			expect(screen.getByText(/Turns by day/)).toHaveTextContent("Turns by day · Open this session on its host to see the page.");
			expect(previewUrl).not.toHaveBeenCalled();
			expect(document.querySelector("iframe")).toBeNull();
		});
	});

	it("frames the page in a local chat", () => {
		render(
			<ChatImageSourceProvider sessionId="proj-1">
				<ActivityRow activity={renderActivity()} />
			</ChatImageSourceProvider>,
		);
		expect(frame().tagName).toBe("IFRAME");
		expect(frame().getAttribute("allow")).toBe("clipboard-write *");
	});

	it("handles guarded ao/clipboard-write requests from a framed render", async () => {
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		try {
			render(<ActivityRow activity={renderActivity()} />);
			const inline = frame();
			const reply = vi.spyOn(inline.contentWindow!, "postMessage");

			post({ jsonrpc: "2.0", id: "ao-copy-1", method: "ao/clipboard-write", params: { text: "blocked" } }, inline.contentWindow);
			expect(writeText).not.toHaveBeenCalled();
			expect(reply).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "ao-copy-1", error: { code: -32000, message: "Clipboard write denied" } }, "*");

			act(() => inline.focus());
			post({ jsonrpc: "2.0", id: "ao-copy-2", method: "ao/clipboard-write", params: { text: "copied" } }, inline.contentWindow);
			await waitFor(() => expect(writeText).toHaveBeenCalledWith("copied"));
			expect(reply).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "ao-copy-2", result: {} }, "*");
		} finally {
			writeText.mockRestore();
		}
	});

	it("fits the page's reported height, clamped, and ignores other windows", () => {
		render(<ActivityRow activity={renderActivity()} />);
		const size = (height: number) => ({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } });
		post(size(640), frame().contentWindow);
		expect(frame().style.height).toBe("640px");
		post(size(120), window);
		expect(frame().style.height).toBe("640px");
		post(size(9000), frame().contentWindow);
		expect(frame().style.height).toBe("2000px");
	});

	it("opens at the height measured for the frame's width, follows the width, and fits the page once it reports", () => {
		const resized: ResizeObserverCallback[] = [];
		const disconnect = vi.fn();
		vi.spyOn(window, "ResizeObserver").mockImplementation(function (callback: ResizeObserverCallback) {
			resized.push(callback);
			return { observe() {}, unobserve() {}, disconnect };
		});
		const rect = vi.spyOn(HTMLIFrameElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 640 } as DOMRect);
		try {
			const heights: Array<[number, number]> = [
				[320, 900],
				[640, 450],
				[1144, 300],
			];
			const { unmount } = render(<ActivityRow activity={renderActivity(300, heights)} />);
			expect(frame().style.height).toBe("450px");
			act(() => {
				for (const callback of resized) callback([{ contentRect: { width: 320 } }] as never, {} as ResizeObserver);
			});
			expect(frame().style.height).toBe("900px");
			post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 512 } }, frame().contentWindow);
			expect(frame().style.height).toBe("512px");
			expect(disconnect).not.toHaveBeenCalled();
			unmount();
			expect(disconnect).toHaveBeenCalledTimes(1);
		} finally {
			rect.mockRestore();
			vi.mocked(window.ResizeObserver).mockRestore();
		}
	});

	it("restyles on a theme flip without reloading the page", async () => {
		render(<ActivityRow activity={renderActivity()} />);
		const src = frame().getAttribute("src");
		const sent: unknown[] = [];
		Object.defineProperty(frame().contentWindow!, "postMessage", {
			configurable: true,
			value: (message: unknown) => sent.push(message),
		});
		act(() => document.documentElement.setAttribute("data-theme", "light"));
		await waitFor(() =>
			expect(sent).toContainEqual(
				expect.objectContaining({ method: "ui/notifications/host-context-changed", params: expect.objectContaining({ theme: "light" }) }),
			),
		);
		expect(frame().getAttribute("src")).toBe(src);
	});

	it("restyles when the style theme changes, without reloading the page", async () => {
		const sheet = document.createElement("style");
		sheet.textContent = 'html[data-style-theme="dracula"] { --color-bg-primary: rgb(40,42,54); }';
		document.head.append(sheet);
		try {
			render(<ActivityRow activity={renderActivity()} />);
			const src = frame().getAttribute("src");
			const sent: unknown[] = [];
			Object.defineProperty(frame().contentWindow!, "postMessage", {
				configurable: true,
				value: (message: unknown) => sent.push(message),
			});
			act(() => document.documentElement.setAttribute("data-style-theme", "dracula"));
			await waitFor(() =>
				expect(sent).toContainEqual(
					expect.objectContaining({
						method: "ui/notifications/host-context-changed",
						params: expect.objectContaining({
							styles: { variables: expect.objectContaining({ "--background": "rgb(40,42,54)" }) },
						}),
					}),
				),
			);
			expect(frame().getAttribute("src")).toBe(src);
		} finally {
			sheet.remove();
		}
	});

	it("does not re-read the theme when only the root style attribute changes", async () => {
		render(<ActivityRow activity={renderActivity()} />);
		const read = vi.spyOn(window, "getComputedStyle");
		try {
			act(() => document.documentElement.style.setProperty("--sidebar-chrome-width", "240px"));
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(read).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
			document.documentElement.style.cssText = "";
		}
	});

	it("expands the page into a dialog sized to it, in fullscreen display mode", async () => {
		const user = userEvent.setup();
		render(<ActivityRow activity={renderActivity()} />);
		const inline = frame();
		await user.click(screen.getByRole("button", { name: "Expand page" }));
		const frames = await screen.findAllByTitle("Turns by day");
		expect(frames).toHaveLength(2);
		const expanded = frames.find((f) => f !== inline) as HTMLIFrameElement;
		// The dialog is a reading column wide in the shared dialog frame, with no
		// fixed height; the frame fits the page, up to the window, and the page centers itself.
		const dialog = expanded.parentElement!;
		expect(dialog.getAttribute("role")).toBe("dialog");
		expect(dialog).toHaveAttribute("data-dialog-surface", "frame");
		expect(dialog.className).toContain("w-[min(64rem,calc(100vw-4rem))]");
		expect(dialog.className).not.toMatch(/(^|\s)h-\S+(\s|$)/);
		expect(expanded.className).toContain("w-full");
		expect(expanded.className).toContain("max-h-[calc(100svh-8rem)]");
		expect(expanded.style.width).toBe("");
		expect(expanded.style.height).toBe("300px");
		post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 1200 } }, expanded.contentWindow);
		expect(expanded.style.height).toBe("1200px");
		expect(fragmentOf(expanded).displayMode).toBe("fullscreen");
		expect(fragmentOf(inline).displayMode).toBe("inline");
		expect(inline.isConnected).toBe(true);
		expect(inline.style.height).toBe("300px");
	});

	it("tells each frame its display mode with every theme change", async () => {
		const user = userEvent.setup();
		render(<ActivityRow activity={renderActivity()} />);
		const inline = frame();
		await user.click(screen.getByRole("button", { name: "Expand page" }));
		const expanded = (await screen.findAllByTitle("Turns by day")).find((f) => f !== inline) as HTMLIFrameElement;
		const sent = new Map<HTMLIFrameElement, unknown[]>([
			[inline, []],
			[expanded, []],
		]);
		for (const [f, messages] of sent) {
			Object.defineProperty(f.contentWindow!, "postMessage", { configurable: true, value: (m: unknown) => messages.push(m) });
		}
		act(() => document.documentElement.setAttribute("data-theme", "light"));
		const changed = (displayMode: string) =>
			expect.objectContaining({
				method: "ui/notifications/host-context-changed",
				params: expect.objectContaining({ theme: "light", displayMode }),
			});
		await waitFor(() => {
			expect(sent.get(inline)).toContainEqual(changed("inline"));
			expect(sent.get(expanded)).toContainEqual(changed("fullscreen"));
		});
	});
	async function expand() {
		const user = userEvent.setup();
		render(<ActivityRow activity={renderActivity()} />);
		await user.click(screen.getByRole("button", { name: "Expand page" }));
		return { user, dialog: await screen.findByRole("dialog") };
	}

	it("heads the expanded page with its title and the source and save actions", async () => {
		const { dialog } = await expand();
		expect(within(dialog).getByRole("heading", { name: "Turns by day" })).toBeInTheDocument();
		for (const name of ["View source", "Save page", "Save as artifact", "Close"]) {
			expect(within(dialog).getByRole("button", { name })).toBeInTheDocument();
		}
		expect(within(dialog).getByRole("button", { name: "View source" })).toHaveAttribute("aria-pressed", "false");
		// Focus starts on the dialog itself, so no action's tooltip opens with it.
		expect(document.activeElement).toBe(dialog);
		expect(screen.queryByRole("tooltip")).toBeNull();
	});

	it("swaps the page for its source, as plain text, and back", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<p>chart</p>\n<script>draw()</script>"));
		try {
			const { user, dialog } = await expand();
			await user.click(within(dialog).getByRole("button", { name: "View source" }));
			const source = await within(dialog).findByText(/<p>chart<\/p>/);
			expect(source.tagName).toBe("PRE");
			expect(source.textContent).toBe("<p>chart</p>\n<script>draw()</script>");
			expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/proj-1/renders/r1?source=1", expect.anything());
			expect(screen.getAllByTitle("Turns by day")).toHaveLength(1);
			const toggle = within(dialog).getByRole("button", { name: "View source" });
			expect(toggle).toHaveAttribute("aria-pressed", "true");
			await user.click(toggle);
			expect(screen.getAllByTitle("Turns by day")).toHaveLength(2);
			expect(within(dialog).queryByText(/<p>chart<\/p>/)).toBeNull();
		} finally {
			fetch.mockRestore();
		}
	});

	it("says so when the source cannot be fetched", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
		try {
			const { user, dialog } = await expand();
			await user.click(within(dialog).getByRole("button", { name: "View source" }));
			expect(await within(dialog).findByRole("alert")).toHaveTextContent("Could not load the page source.");
		} finally {
			fetch.mockRestore();
		}
	});

	it("saves the served page under its title", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<html>page</html>", { headers: { "Content-Type": "text/html" } }));
		const original = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
		const created = vi.fn((_blob: Blob) => "blob:render");
		const revoked = vi.fn();
		Object.assign(URL, { createObjectURL: created, revokeObjectURL: revoked });
		const clicked: HTMLAnchorElement[] = [];
		const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
			clicked.push(this);
		});
		try {
			const { user, dialog } = await expand();
			await user.click(within(dialog).getByRole("button", { name: "Save page" }));
			await waitFor(() => expect(revoked).toHaveBeenCalledWith("blob:render"));
			// The page as served, bootstrap included; no fragment.
			expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/proj-1/renders/r1", expect.anything());
			expect(await created.mock.calls[0]![0].text()).toBe("<html>page</html>");
			expect(clicked).toHaveLength(1);
			expect(clicked[0]!.download).toBe("Turns by day.html");
			expect(clicked[0]!.getAttribute("href")).toBe("blob:render");
		} finally {
			click.mockRestore();
			Object.assign(URL, original);
			fetch.mockRestore();
		}
	});

	it("says so when the page cannot be saved, and takes one save at a time", async () => {
		let respond!: (response: Response) => void;
		const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise((resolve) => (respond = resolve)));
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		useUiStore.getState().clearGlobalToast();
		try {
			const { user, dialog } = await expand();
			const save = within(dialog).getByRole("button", { name: "Save page" });
			await user.click(save);
			expect(save).toBeDisabled();
			await act(async () => respond(new Response("{}", { status: 500 })));
			await waitFor(() => expect(save).toBeEnabled());
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(useUiStore.getState().globalToasts).toEqual([
				expect.objectContaining({ title: "Could not save the page.", tone: "error" }),
			]);
			expect(logged).toHaveBeenCalledWith("save render", expect.any(Error));
		} finally {
			useUiStore.getState().clearGlobalToast();
			logged.mockRestore();
			fetch.mockRestore();
		}
	});

	it("keeps the page as a session artifact under its title", async () => {
		let respond!: (response: Response) => void;
		const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise((resolve) => (respond = resolve)));
		useUiStore.getState().clearGlobalToast();
		try {
			const { user, dialog } = await expand();
			const keep = within(dialog).getByRole("button", { name: "Save as artifact" });
			await user.click(keep);
			expect(keep).toBeDisabled();
			expect(fetch).toHaveBeenCalledTimes(1);
			// The API client hands fetch a Request, or a rebased URL and init.
			const request = new Request(...(fetch.mock.calls[0]! as [RequestInfo | URL, RequestInit?]));
			expect(request.url).toBe("http://127.0.0.1:3001/api/v1/sessions/proj-1/renders/r1/artifact");
			expect(request.method).toBe("POST");
			expect(await request.json()).toEqual({ title: "Turns by day" });
			await act(async () =>
				respond(new Response(JSON.stringify({ path: "Turns by day.html", name: "Turns by day.html" }), { status: 201 })),
			);
			await waitFor(() => expect(keep).toBeEnabled());
			expect(useUiStore.getState().globalToasts).toEqual([
				expect.objectContaining({ title: "Saved to artifacts: Turns by day.html", tone: "info" }),
			]);
		} finally {
			useUiStore.getState().clearGlobalToast();
			fetch.mockRestore();
		}
	});

	it("says so when the page cannot be kept as an artifact", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		useUiStore.getState().clearGlobalToast();
		try {
			const { user, dialog } = await expand();
			const keep = within(dialog).getByRole("button", { name: "Save as artifact" });
			await user.click(keep);
			await waitFor(() => expect(keep).toBeEnabled());
			expect(useUiStore.getState().globalToasts).toEqual([
				expect.objectContaining({ title: "Could not save the page to artifacts.", tone: "error" }),
			]);
			expect(logged).toHaveBeenCalledWith("save render as artifact", expect.any(Error));
		} finally {
			useUiStore.getState().clearGlobalToast();
			logged.mockRestore();
			fetch.mockRestore();
		}
	});

	it("keeps the page in chat and opens only a link requested by the active frame", async () => {
		const user = userEvent.setup();
		const onLinkOpen = vi.fn();
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		try {
			render(<ChatLinkProvider onLinkOpen={onLinkOpen}><ActivityRow activity={renderActivity()} /></ChatLinkProvider>);
			const link = { jsonrpc: "2.0", method: "ui/open-link", params: { url: "https://example.test/intentional" } };
			post(link, frame().contentWindow);
			expect(screen.queryByRole("button", { name: /browser/i })).toBeNull();
			await user.click(screen.getByRole("button", { name: "Expand page" }));
			const dialog = await screen.findByRole("dialog");
			expect(within(dialog).queryByRole("button", { name: /browser/i })).toBeNull();
			expect(open).not.toHaveBeenCalled();
			expect(onLinkOpen).not.toHaveBeenCalled();
			const expanded = within(dialog).getByTitle("Turns by day") as HTMLIFrameElement;
			act(() => expanded.focus());
			post(link, expanded.contentWindow);
			expect(open).toHaveBeenCalledExactlyOnceWith(link.params.url, "_blank", "noopener,noreferrer");
		} finally {
			open.mockRestore();
		}
	});
});

describe("cloud render activity", () => {
	const path = "/api/cloud/v1/orgs/org-1/sessions/s-1/renders/r1";
	const activity: ConversationActivity = {
		kind: "activity", id: "act-c", sequence: 7, revision: 0, activityKind: "system", status: "completed", summary: "Turns by day",
		createdAt: "2026-10-06T10:00:00Z", detail: { event: "render", render: { id: "r1", title: "Turns by day", height: 300, path } },
	};
	afterEach(() => {
		cloudCp.override = undefined;
		cloudCp.fetch.mockReset();
	});

	function renderCloud(ready = true, loading = false, sessionId = "s-1") {
		cloudCp.override = () => ({ ready, loading, baseUrl: "https://cloud.example/", userId: "u-1" });
		return render(
			<ChatImageSourceProvider sessionId={sessionId} cloud={{ orgId: "org-1" }}>
				<ChatLinkProvider onLinkOpen={vi.fn()}><ActivityRow activity={activity} /></ChatLinkProvider>
			</ChatImageSourceProvider>,
		);
	}

	it("does not fetch pages outside their own cloud chat", () => {
		for (const remoteHost of [false, true]) {
			const { unmount } = render(
				<ChatImageSourceProvider sessionId="s-1" remoteHost={remoteHost} hostId={remoteHost ? "h-1" : undefined}>
					<ActivityRow activity={activity} />
				</ChatImageSourceProvider>,
			);
			expect(document.querySelector("iframe")).toBeNull();
			unmount();
		}
		renderCloud(true, false, "another-session");
		expect(document.querySelector("iframe")).toBeNull();
		expect(cloudCp.fetch).not.toHaveBeenCalled();
	});

	it("loads HTML once through the account-bound transport and reuses it for expand and save", async () => {
		const user = userEvent.setup();
		cloudCp.fetch.mockImplementation(async (input) =>
			new Response(String(input).endsWith("?source=1") ? "<p>chart</p>" : "<html>page</html>"));
		const plain = vi.spyOn(globalThis, "fetch");
		const original = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
		const revoked = vi.fn();
		Object.assign(URL, { createObjectURL: vi.fn(() => "blob:render"), revokeObjectURL: revoked });
		const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
		try {
			renderCloud();
			const inline = await screen.findByTitle("Turns by day") as HTMLIFrameElement;
			expect(inline.getAttribute("src")).toMatch(/^\/chat-render\.html#ao-theme=/);
			expect(inline.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
			const channel = new MessageChannel();
			const received = new Promise((resolve) => { channel.port1.onmessage = (e) => resolve(e.data); });
			window.dispatchEvent(new MessageEvent("message", {
				source: inline.contentWindow, origin: "null", data: "ao/render-ready", ports: [channel.port2],
			}));
			expect(await received).toEqual({ html: "<html>page</html>", offline: false });
			channel.port1.close();
			expect(screen.queryByRole("button", { name: /browser/i })).toBeNull();
			await user.click(screen.getByRole("button", { name: "Expand page" }));
			const dialog = await screen.findByRole("dialog");
			expect(within(dialog).getByTitle("Turns by day")).toHaveAttribute("sandbox", "allow-scripts allow-forms");
			expect(within(dialog).queryByRole("button", { name: /browser|save as artifact/i })).toBeNull();
			await user.click(within(dialog).getByRole("button", { name: "Save page" }));
			await waitFor(() => expect(revoked).toHaveBeenCalledWith("blob:render"));
			window.dispatchEvent(new Event("focus"));
			window.dispatchEvent(new Event("online"));
			await user.click(within(dialog).getByRole("button", { name: "View source" }));
			expect(await within(dialog).findByText("<p>chart</p>")).toBeInTheDocument();
			const url = `https://cloud.example${path}`;
			expect(cloudCp.fetch.mock.calls.map(([url, init, account]) => [url, init?.method ?? "GET", account])).toEqual([
				[url, "GET", "u-1"], [`${url}?source=1`, "GET", "u-1"],
			]);
			expect(plain).not.toHaveBeenCalled();
		} finally {
			click.mockRestore();
			Object.assign(URL, original);
			plain.mockRestore();
		}
	});

	it("holds the page's place while Cloud's sign-in is still being read", () => {
		renderCloud(false, true);
		expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
		expect(cloudCp.fetch).not.toHaveBeenCalled();
	});

	it("retries a refused page only on request", async () => {
		const user = userEvent.setup();
		cloudCp.fetch.mockResolvedValueOnce(new Response("", { status: 403 })).mockResolvedValueOnce(new Response("<p>page</p>"));
		renderCloud();
		await user.click(await screen.findByRole("button", { name: "Retry" }));
		expect(await screen.findByTitle("Turns by day")).toBeInTheDocument();
		expect(cloudCp.fetch).toHaveBeenCalledTimes(2);
	});

	it("names the page instead of framing it while signed out", () => {
		renderCloud(false);
		expect(screen.getByText(/Turns by day · Sign in to AO Cloud to see this page/)).toBeInTheDocument();
		expect(screen.queryByTitle("Turns by day")).toBeNull();
		expect(cloudCp.fetch).not.toHaveBeenCalled();
	});
});

describe("artifact activity", () => {
	const url = "/api/v1/sessions/proj-1/artifact-files/q3/Q3%20%28final%29.html";
	const artifactActivity: ConversationActivity = {
		kind: "activity",
		id: "act-2",
		sequence: 8,
		revision: 0,
		activityKind: "system",
		status: "completed",
		summary: "Q3 (final).html",
		createdAt: "2026-10-08T10:00:00Z",
		detail: { event: "artifact", artifact: { path: "q3/Q3 (final).html", name: "Q3 (final).html", url } },
	};
	const previewUrl = "http://ao-preview-artifact.x.localhost:3001/q3/Q3%20(final).html";
	const inlineUrl = "http://ao-inline-artifact.x.localhost:3001/q3/Q3%20(final).html";
	const sessionArtifact = (path: string): SessionArtifact => ({ kind: "html", name: "Q3 (final).html", path, previewUrl, inlineUrl, size: 9, updatedAt: "2026-10-08T10:00:00Z" });
	// What a local session lists for the row's file.
	const listed = [sessionArtifact("q3/Q3 (final).html")];
	const openButton = () => screen.getByRole("button", { name: "Artifact Q3 (final) Page" });

	function renderArtifact(artifacts: SessionArtifact[] | undefined = listed, hostId?: string) {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		return render(
			<QueryClientProvider client={client}>
				<ChatImageSourceProvider sessionId="proj-1" hostId={hostId} remoteHost={Boolean(hostId)} artifacts={artifacts}>
					<ActivityRow activity={artifactActivity} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
	}

	beforeEach(() => setApiBaseUrl("http://127.0.0.1:3001"));
	afterEach(() => {
		setApiBaseUrl(null);
		useUiStore.setState({ inspectorSessions: {} });
	});

	it("names the artifact in one row and never frames its page in the thread", () => {
		renderArtifact();
		expect(document.querySelector("iframe")).toBeNull();
		const row = screen.getByTestId("reported-artifact-row");
		expect(row).toHaveTextContent("Artifact");
		expect(row).toHaveTextContent("Q3 (final)");
	});

	it("opens the artifact in the Artifacts tab from the row", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
		try {
			const user = userEvent.setup();
			renderArtifact();
			await user.click(openButton());
			expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "proj-1", path: "q3/Q3 (final).html", source: "artifact" });
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});

	it("opens the artifact on its remote host's session, so that session's view takes the request", async () => {
		const user = userEvent.setup();
		renderArtifact(listed, "https://lab.example:3001");
		expect(document.querySelector("iframe")).toBeNull();
		await user.click(openButton());
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({
			sessionId: "proj-1",
			hostId: "https://lab.example:3001",
			path: "q3/Q3 (final).html",
			source: "artifact",
		});
	});

	it("opens an old row's file where it was renamed to", async () => {
		const user = userEvent.setup();
		const renamed: SessionArtifact = { ...sessionArtifact("q3/final/report.html"), previousPaths: ["q3/Q3 (final).html"] };
		renderArtifact([sessionArtifact("other.html"), renamed]);
		await user.click(openButton());
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "proj-1", path: "q3/final/report.html", source: "artifact" });
	});

	it("prefers the file listed at the row's path over one renamed away from it", async () => {
		const user = userEvent.setup();
		const elsewhere: SessionArtifact = { ...sessionArtifact("old/report.html"), previousPaths: ["q3/Q3 (final).html"] };
		renderArtifact([elsewhere, sessionArtifact("q3/Q3 (final).html")]);
		await user.click(openButton());
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ path: "q3/Q3 (final).html" });
	});

	it("mutes a row whose file the session does not list, and says why instead of offering a dead click", () => {
		renderArtifact([sessionArtifact("other.html")]);
		const row = screen.getByTestId("reported-artifact-row");
		expect(row).toHaveTextContent("Q3 (final)");
		expect(row).toHaveTextContent("This page is no longer in the session's artifacts.");
		expect(row).toHaveAttribute("title", "This page is no longer in the session's artifacts.");
		expect(screen.queryByRole("button")).toBeNull();
		expect(document.querySelector("iframe")).toBeNull();
	});

	it("does not call a file gone while the session's list is still loading", () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ChatImageSourceProvider sessionId="proj-1" remoteHost>
					<ActivityRow activity={artifactActivity} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
		const row = screen.getByTestId("reported-artifact-row");
		expect(row).toHaveTextContent("Q3 (final)");
		expect(row).not.toHaveTextContent("This page is no longer in the session's artifacts.");
		expect(row).not.toHaveAttribute("title");
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("says a file is gone when a loaded local session lists no artifacts at all", () => {
		// The daemon leaves an empty artifact list out, so a loaded session's list arrives undefined.
		vi.stubGlobal("EventSource", class {
			addEventListener() {}
			close() {}
		});
		try {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			render(
				<QueryClientProvider client={client}>
					<ChatImageSourceProvider sessionId="proj-1" artifacts={undefined} artifactsLoaded>
						<ActivityRow activity={artifactActivity} />
					</ChatImageSourceProvider>
				</QueryClientProvider>,
			);
			const row = screen.getByTestId("reported-artifact-row");
			expect(row).toHaveTextContent("This page is no longer in the session's artifacts.");
			expect(screen.queryByRole("button")).toBeNull();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	describe("in a cloud chat", () => {
		const cloud = { orgId: "org-1" } as WorkspaceSession["cloud"];

		function renderCloud(artifacts: SessionArtifact[], session: WorkspaceSession["cloud"] = cloud) {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			const invalidated = vi.spyOn(client, "invalidateQueries").mockResolvedValue();
			render(
				<QueryClientProvider client={client}>
					<ChatImageSourceProvider sessionId="cloud-1" artifacts={artifacts} cloud={session}>
						<ActivityRow activity={artifactActivity} />
					</ChatImageSourceProvider>
				</QueryClientProvider>,
			);
			return invalidated;
		}

		it("opens a file the list has not caught up with yet, rereading the list once on the click rather than polling", async () => {
			const user = userEvent.setup();
			const invalidated = renderCloud([]);
			expect(screen.queryByText("This page is no longer in the session's artifacts.")).toBeNull();
			expect(invalidated).not.toHaveBeenCalled();
			await user.click(openButton());
			expect(invalidated).toHaveBeenCalledExactlyOnceWith({ queryKey: ["cloud-sessions"] });
			expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "cloud-1", path: "q3/Q3 (final).html", source: "artifact" });
		});

		it("rereads the shared workspaces list for a session shared with the reader", async () => {
			const user = userEvent.setup();
			const invalidated = renderCloud([], { ...cloud, shared: true } as WorkspaceSession["cloud"]);
			await user.click(openButton());
			expect(invalidated).toHaveBeenCalledExactlyOnceWith({ queryKey: ["cloud-shared-workspaces"] });
		});

		it("opens a listed file without rereading the list", async () => {
			const user = userEvent.setup();
			const invalidated = renderCloud(listed);
			await user.click(openButton());
			expect(invalidated).not.toHaveBeenCalled();
			expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "cloud-1", path: "q3/Q3 (final).html", source: "artifact" });
		});
	});

	it("rereads the session's artifacts while a row's file is missing, and offers to open it once listed", () => {
		// The row arrives on the chat stream; the list can lag behind a file just reported.
		const opened: string[] = [];
		const closed: string[] = [];
		class EventSourceStub {
			constructor(readonly url: string) {
				opened.push(url);
			}
			addEventListener() {}
			close() {
				closed.push(this.url);
			}
		}
		vi.stubGlobal("EventSource", EventSourceStub);
		try {
			const client = new QueryClient();
			const view = (artifacts: SessionArtifact[]) => (
				<TooltipProvider>
					<QueryClientProvider client={client}>
						<ChatImageSourceProvider sessionId="proj-1" artifacts={artifacts}>
							<ActivityRow activity={artifactActivity} />
						</ChatImageSourceProvider>
					</QueryClientProvider>
				</TooltipProvider>
			);
			const { rerender } = rtlRender(view([]));
			expect(opened).toEqual(["http://127.0.0.1:3001/api/v1/sessions/proj-1/artifact-events"]);
			expect(screen.queryByRole("button")).toBeNull();
			rerender(view(listed));
			expect(openButton()).toBeInTheDocument();
			// Listed, the row stops following the directory.
			expect(closed).toEqual(opened);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("does not follow a remote host's artifact directory from this computer", () => {
		const opened: string[] = [];
		vi.stubGlobal("EventSource", class {
			constructor(url: string) {
				opened.push(url);
			}
			addEventListener() {}
			close() {}
		});
		try {
			renderArtifact([], "https://lab.example:3001");
			expect(opened).toEqual([]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("InlineMedia", () => {
	function mediaActivity(overrides: Partial<NonNullable<NonNullable<ConversationActivity["detail"]>["media"]>> = {}): ConversationActivity {
		const media = {
			id: "m1.png",
			kind: "image" as const,
			mimeType: "image/png",
			title: "Sidebar fix",
			caption: "Aligned icon spacing",
			filename: "shot.png",
			bytes: 2048,
			path: "/api/v1/sessions/proj-1/media/m1.png",
			...overrides,
		};
		return {
			kind: "activity",
			id: "act-media-1",
			sequence: 8,
			revision: 0,
			activityKind: "system",
			status: "completed",
			summary: media.title,
			createdAt: "2026-10-06T10:00:00Z",
			detail: { event: "media", media },
		};
	}

	beforeEach(() => {
		setApiBaseUrl("http://127.0.0.1:3001");
	});

	it("renders an inline photo with its caption and opens full size on click", async () => {
		const user = userEvent.setup();
		render(<ActivityRow activity={mediaActivity()} />);
		const img = screen.getByRole("img", { name: "Sidebar fix" });
		expect(img).toHaveAttribute("src", "http://127.0.0.1:3001/api/v1/sessions/proj-1/media/m1.png");
		expect(screen.getByText("Aligned icon spacing")).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: /Sidebar fix/i }));
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});

	it("requests the photo at once and holds a visible placeholder until it loads", () => {
		const { container } = render(<ActivityRow activity={mediaActivity()} />);
		const img = screen.getByRole("img", { name: "Sidebar fix" });
		// Lazy loading left an unsized photo unrequested inside its clipped frame.
		expect(img).not.toHaveAttribute("loading");
		const figure = container.querySelector("figure[data-inline-media='image']");
		expect(figure).toHaveAttribute("aria-busy", "true");
		expect(container.querySelector("[data-media-loading]")).toBeInTheDocument();
		// With no recorded size the photo still takes a fixed box, never a 0x0 dot.
		expect(img).toHaveClass("aspect-video", "w-80");

		fireEvent.load(img);
		expect(container.querySelector("[data-media-loading]")).not.toBeInTheDocument();
		expect(figure).not.toHaveAttribute("aria-busy");
		expect(img).toHaveClass("h-auto", "max-h-96");
		expect(img).not.toHaveClass("aspect-video");
	});

	it("reserves a photo's own box from its recorded pixel size before it loads", () => {
		render(<ActivityRow activity={mediaActivity({ width: 600, height: 640 })} />);
		const img = screen.getByRole("img", { name: "Sidebar fix" });
		// 600x640 narrowed to the 384px height cap: 600 * 384 / 640 = 360.
		expect(img.style.width).toBe("360px");
		expect(img.style.aspectRatio).toBe("600 / 640");

		render(<ActivityRow activity={mediaActivity({ id: "m3.png", path: "/api/v1/sessions/proj-1/media/m3.png", title: "Wide", width: 600, height: 180 })} />);
		const wide = screen.getByRole("img", { name: "Wide" });
		expect(wide.style.width).toBe("600px");
		expect(wide.style.aspectRatio).toBe("600 / 180");

		// A very tall, thin photo keeps a fractional width rather than rounding to none.
		render(<ActivityRow activity={mediaActivity({ id: "m4.png", path: "/api/v1/sessions/proj-1/media/m4.png", title: "Thin", width: 1, height: 1000 })} />);
		expect(screen.getByRole("img", { name: "Thin" }).style.width).toBe("0.384px");
	});

	it("releases the recorded box when a JPEG decodes in the opposite orientation", () => {
		render(<ActivityRow activity={mediaActivity({ mimeType: "image/jpeg", width: 300, height: 900 })} />);
		const img = screen.getByRole("img", { name: "Sidebar fix" });
		expect(img.style.width).toBe("128px");
		expect(img.style.aspectRatio).toBe("300 / 900");

		Object.defineProperties(img, { naturalWidth: { value: 900 }, naturalHeight: { value: 300 } });
		fireEvent.load(img);
		expect(img.style.width).toBe("");
		expect(img.style.aspectRatio).toBe("");
		expect(img).toHaveClass("h-auto", "max-h-96", "max-w-full");
	});

	it("replaces a photo that fails to load with an error and a retry", async () => {
		const user = userEvent.setup();
		render(<ActivityRow activity={mediaActivity()} />);
		fireEvent.error(screen.getByRole("img", { name: "Sidebar fix" }));
		expect(screen.getByText(/Could not load the media/i)).toBeInTheDocument();
		expect(screen.queryByRole("img", { name: "Sidebar fix" })).not.toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Retry" }));
		expect(screen.getByRole("img", { name: "Sidebar fix" })).toBeInTheDocument();
		expect(screen.queryByText(/Could not load the media/i)).not.toBeInTheDocument();
	});

	it("renders an inline video without autoplay and supports saving as artifact", async () => {
		const user = userEvent.setup();
		const requests: Array<{ url: string; method: string; body: string }> = [];
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = input instanceof Request ? input : new Request(input, init);
			requests.push({ url: req.url, method: req.method, body: await req.clone().text() });
			return new Response(JSON.stringify({ path: "Demo.mp4", name: "Demo.mp4" }), {
				status: 201,
				headers: { "Content-Type": "application/json" },
			});
		}));
		try {
			render(<ActivityRow activity={mediaActivity({ id: "m2.mp4", kind: "video", mimeType: "video/mp4", title: "Demo", caption: "Flow walkthrough", path: "/api/v1/sessions/proj-1/media/m2.mp4" })} />);
			const video = screen.getByLabelText("Demo") as HTMLVideoElement;
			expect(video.tagName).toBe("VIDEO");
			expect(video.getAttribute("src")).toBe("http://127.0.0.1:3001/api/v1/sessions/proj-1/media/m2.mp4");
			expect(video.autoplay).toBe(false);
			expect(screen.getByText("Flow walkthrough")).toBeInTheDocument();

			await user.click(screen.getByRole("button", { name: "Save as artifact" }));
			await waitFor(() => expect(requests).toHaveLength(1));
			expect(requests[0].url).toBe("http://127.0.0.1:3001/api/v1/sessions/proj-1/media/m2.mp4/artifact");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("holds a sized video's frame before it loads and loads a small local one whole", () => {
		render(<ActivityRow activity={mediaActivity({ id: "m5.mp4", kind: "video", mimeType: "video/mp4", title: "Small", bytes: 360_000, width: 1280, height: 800, path: "/api/v1/sessions/proj-1/media/m5.mp4" })} />);
		const small = screen.getByLabelText("Small") as HTMLVideoElement;
		// Its own 16:10 shape, not the element's 300x150 default.
		expect(small.style.getPropertyValue("--video-aspect-ratio")).toBe("1280 / 800");
		expect(small).toHaveClass("aspect-(--video-aspect-ratio)");
		expect(small.getAttribute("preload")).toBe("auto");

		render(<ActivityRow activity={mediaActivity({ id: "m6.mp4", kind: "video", mimeType: "video/mp4", title: "Large", bytes: 40_000_000, path: "/api/v1/sessions/proj-1/media/m6.mp4" })} />);
		expect(screen.getByLabelText("Large")).toHaveAttribute("preload", "metadata");
	});

	it("loads local media from its own loopback host while the daemon serves [::1]", () => {
		setApiDaemonStatus({ state: "ready", port: 3001, pid: 1, ipv6Loopback: true });
		try {
			render(<ActivityRow activity={mediaActivity()} />);
			expect(screen.getByRole("img", { name: "Sidebar fix" })).toHaveAttribute("src", "http://ao-media.localhost:3001/api/v1/sessions/proj-1/media/m1.png");
		} finally {
			setApiDaemonStatus({ state: "stopped" });
		}
	});

	it("shows a fallback message when a remote host is disconnected", () => {
		render(
			<ChatImageSourceProvider sessionId="proj-1" remoteHost hostId="h_box">
				<ActivityRow activity={mediaActivity()} />
			</ChatImageSourceProvider>,
		);
		expect(screen.getByText(/Open this session on its host to see the media/i)).toBeInTheDocument();
	});
});

describe("saving to artifacts with the session's Artifacts tab open", () => {
	const files = new Map<string, string[]>();
	let saved = 0;

	const saveRow = (kind: "image" | "document", sessionId = "proj-1"): ConversationActivity => ({
		kind: "activity",
		id: `act-${kind}`,
		sequence: 1,
		revision: 0,
		activityKind: "system",
		status: "completed",
		summary: kind,
		createdAt: "2026-10-06T10:00:00Z",
		detail: kind === "image"
			? { event: "media", media: { id: "m1.png", kind: "image", mimeType: "image/png", title: "Shot", bytes: 10, path: `/api/v1/sessions/${sessionId}/media/m1.png` } }
			: { event: "render", render: { id: "r1", title: "Page", height: 300, path: `/api/v1/sessions/${sessionId}/renders/r1` } },
	});

	function ArtifactsTab({ sessionId, hostId }: { sessionId: string; hostId?: string }) {
		const { data: session } = useWorkspaceSession(sessionId, hostId);
		return (
			<section aria-label={`${hostId ?? "local"} ${sessionId}`}>
				{session ? <SessionArtifactsView session={session} hostId={hostId} /> : null}
			</section>
		);
	}

	function names(tab: string): string[] {
		const panel = screen.getByRole("region", { name: tab, hidden: true });
		const files: Record<string, string> = { Shot: "Shot.png", Page: "Page.html", Draft: "draft.md" };
		return within(panel).queryAllByRole("listitem", { hidden: true }).flatMap((item) => (/Shot|Page|Draft/.exec(item.textContent ?? "") ?? []).map((title) => files[title]!));
	}

	beforeEach(() => {
		files.clear();
		saved = 0;
		useUiStore.setState({ inspectorSessions: {} });
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
			observe() { this.callback([{ isIntersecting: true }]); }
			disconnect() {}
		});
		setApiBaseUrl("http://127.0.0.1:3001");
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const { origin, pathname } = new URL(request.url);
			const host = origin.endsWith(":4000") ? "remote" : "local";
			const save = /\/sessions\/([^/]+)\/(media|renders)\/[^/]+\/artifact$/.exec(pathname);
			if (save) {
				const key = `${host} ${save[1]}`;
				const name = save[2] === "media" ? "Shot.png" : "Page.html";
				if (!files.get(key)?.includes(name)) files.set(key, [...(files.get(key) ?? []), name]);
				saved += 1;
				return Response.json({ path: name, name }, { status: 201 });
			}
			if (pathname.endsWith("/api/v1/projects")) return Response.json({ projects: [{ id: "proj", name: "Project", kind: "single_repo", path: "/repo" }] });
			if (pathname.endsWith("/api/v1/sessions")) {
				return Response.json({
					sessions: ["proj-1", "proj-2"].map((id) => ({
						id,
						projectId: "proj",
						kind: "worker",
						status: "idle",
						prs: [],
						artifactFiles: (files.get(`${host} ${id}`) ?? []).map((name) => ({ kind: "file", name, path: name, size: 10, updatedAt: "2026-10-06T10:00:00Z" })),
					})),
				});
			}
			return Response.json({}, { status: 404 });
		}));
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		setApiBaseUrl(null);
		useUiStore.getState().clearGlobalToast();
	});

	async function saveOpened(kind: "image" | "document", user: ReturnType<typeof userEvent.setup>) {
		await user.click(screen.getByRole("button", { name: kind === "image" ? "Open image: Shot" : "Expand page" }));
		const dialog = await screen.findByRole("dialog");
		const before = saved;
		await user.click(within(dialog).getByRole("button", { name: "Save as artifact" }));
		await waitFor(() => expect(saved).toBe(before + 1));
		await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save as artifact" })).toBeEnabled());
	}

	it.each([["image", "Shot.png"], ["document", "Page.html"]] as const)("lists a saved %s at once, once, and only in its session", async (kind, name) => {
		files.set("local proj-1", ["draft.md"]);
		files.set("local proj-2", ["draft.md"]);
		const user = userEvent.setup();
		render(
			<>
				<ActivityRow activity={saveRow(kind)} />
				<ArtifactsTab sessionId="proj-1" />
				<ArtifactsTab sessionId="proj-2" />
			</>,
		);
		await waitFor(() => expect(names("local proj-1")).toEqual(["draft.md"]));

		await saveOpened(kind, user);
		await waitFor(() => expect(names("local proj-1").sort()).toEqual([name, "draft.md"].sort()));
		await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save as artifact" }));
		await waitFor(() => expect(saved).toBe(2));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
		expect(names("local proj-1").sort()).toEqual([name, "draft.md"].sort());
		expect(names("local proj-2")).toEqual(["draft.md"]);
	});

	it("lists an image saved on a remote host in that host's session, not in this computer's of the same ID", async () => {
		vi.spyOn(aoBridge.remotes, "connect").mockResolvedValue({ hostId: "h_box", url: "http://box.test", base: "http://127.0.0.1:4000/tok", label: "Box" } as never);
		vi.spyOn(aoBridge.remotes, "disconnect").mockResolvedValue(undefined as never);
		await connectHost("http://box.test", "h_box");
		files.set("local proj-1", ["draft.md"]);
		files.set("remote proj-1", ["draft.md"]);
		const user = userEvent.setup();
		try {
			render(
				<>
					<ChatImageSourceProvider sessionId="proj-1" assetBaseUrl="http://127.0.0.1:4000/tok" remoteHost hostId="h_box">
						<ActivityRow activity={saveRow("image")} />
					</ChatImageSourceProvider>
					<ArtifactsTab sessionId="proj-1" hostId="h_box" />
					<ArtifactsTab sessionId="proj-1" />
				</>,
			);
			await waitFor(() => expect(names("h_box proj-1")).toEqual(["draft.md"]));

			await saveOpened("image", user);
			await waitFor(() => expect(names("h_box proj-1").sort()).toEqual(["Shot.png", "draft.md"]));
			expect(names("local proj-1")).toEqual(["draft.md"]);
		} finally {
			await disconnectHost("h_box");
		}
	});
});
