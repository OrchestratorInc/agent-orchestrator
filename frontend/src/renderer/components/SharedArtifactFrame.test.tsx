import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp";
import { AppBrowserLinkContext } from "./AppLink";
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
		// Its videos can go fullscreen, autoplay and play picture in picture.
		expect(frame).toHaveAttribute("allow", "clipboard-write *; fullscreen; autoplay; picture-in-picture");
		expect(frame).toHaveAttribute("allowfullscreen");
		expect(mocks.view).toHaveBeenCalledWith("q3-report", expect.anything());
	});

	it("plays a shared video in the app's player, not a frame", async () => {
		mocks.view.mockResolvedValue({ linkId: "q3-report", name: "demo.mp4", contentType: "video/mp4", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/?vt=token" });
		renderFrame();
		const video = await screen.findByLabelText("q3.html");
		expect(video.tagName).toBe("VIDEO");
		expect(video).toHaveAttribute("src", "https://q3-report.share.test/?vt=token");
		expect(video).not.toHaveAttribute("controls");
		expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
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

describe("SharedArtifactFrame links", () => {
	const EXTERNAL = "https://github.com/OrchestratorInc/agent-orchestrator/pull/1";
	const ask = (url: string) => ({ jsonrpc: "2.0", method: "ui/open-link", params: { url } });
	let open: ReturnType<typeof vi.spyOn>;
	const showLink = async (you?: { owner: boolean }, wrap?: (node: ReactNode) => ReactNode) => {
		mocks.view.mockResolvedValue({ linkId: "q3-report", name: "q3.html", contentType: "text/html", size: 1, updatedAt: "", contentUrl: "https://q3-report.share.test/", ...(you ? { you } : {}) });
		const frame = <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SharedArtifactFrame linkId="q3-report" title="q3.html" /></QueryClientProvider>;
		render(wrap ? wrap(frame) : frame);
		return await screen.findByTitle("q3.html") as HTMLIFrameElement;
	};
	const post = (data: unknown, source: MessageEventSource | null) => {
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data, source }));
		});
	};
	/** A reader's click in the page: the frame takes focus. */
	const clickIn = (frame: HTMLIFrameElement) => act(() => frame.focus());

	beforeEach(() => {
		mocks.ready = true;
		mocks.view.mockReset();
		open = vi.spyOn(window, "open").mockReturnValue(null);
	});
	afterEach(() => {
		open.mockRestore();
		vi.unstubAllGlobals();
	});

	it("asks first for someone else's page, naming the site, and opens it in the OS browser", async () => {
		const frame = await showLink();
		clickIn(frame);
		post(ask(EXTERNAL), frame.contentWindow);
		const dialog = await screen.findByRole("dialog", { name: "Open this site?" });
		expect(within(dialog).getByTestId("shared-link-host")).toHaveTextContent("github.com");
		expect(within(dialog).getByTestId("shared-link-url")).toHaveTextContent(EXTERNAL);
		expect(open).not.toHaveBeenCalled();
		// Enter alone never opens it.
		expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
		fireEvent.click(within(dialog).getByRole("button", { name: "Open site" }));
		expect(open).toHaveBeenCalledWith(EXTERNAL, "_blank", "noopener,noreferrer");
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	});

	it("opens it in the session's Browser tab where there is one", async () => {
		const openInAppBrowser = vi.fn();
		const frame = await showLink(undefined, (node) => <AppBrowserLinkContext.Provider value={openInAppBrowser}>{node}</AppBrowserLinkContext.Provider>);
		clickIn(frame);
		post(ask(EXTERNAL), frame.contentWindow);
		fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Open site" }));
		expect(openInAppBrowser).toHaveBeenCalledWith(EXTERNAL);
		expect(open).not.toHaveBeenCalled();
	});

	it("opens nothing on Cancel", async () => {
		const frame = await showLink();
		clickIn(frame);
		post(ask(EXTERNAL), frame.contentWindow);
		fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(open).not.toHaveBeenCalled();
	});

	it("can't be asked again right after Cancel, Escape or Open site until the reader clicks in the page", async () => {
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
		const frame = await showLink();
		const closeWith = async (close: (dialog: HTMLElement) => void) => {
			clickIn(frame);
			post(ask(EXTERNAL), frame.contentWindow);
			close(await screen.findByRole("dialog"));
			await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
			// The page asks again at once, the closing click still counting as a gesture.
			expect(frame).not.toHaveFocus();
			post(ask(EXTERNAL), frame.contentWindow);
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		};
		await closeWith((dialog) => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
		await closeWith((dialog) => fireEvent.keyDown(dialog, { key: "Escape" }));
		await closeWith((dialog) => fireEvent.click(within(dialog).getByRole("button", { name: "Open site" })));
		expect(open).toHaveBeenCalledTimes(1);
		// A real click back in the page may ask again.
		clickIn(frame);
		post(ask(EXTERNAL), frame.contentWindow);
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
	});

	it("names a lookalike site by its real, xn-- host", async () => {
		const frame = await showLink();
		clickIn(frame);
		// A Cyrillic і in place of the Latin i.
		post(ask("https://gіthub.com/login"), frame.contentWindow);
		expect(within(await screen.findByRole("dialog")).getByTestId("shared-link-host")).toHaveTextContent("xn--gthub-n2e.com");
	});

	it.each([
		"javascript:alert(document.cookie)",
		"data:text/html,<script>alert(1)</script>",
		"file:///etc/passwd",
		"ao-app://shared-artifact?url=x",
		"vscode://file/etc/passwd",
		"ms-msdt:/id PCWDiagnostic",
		"https://user:pass@evil.example/",
	])("drops %s", async (url) => {
		const frame = await showLink();
		clickIn(frame);
		post(ask(url), frame.contentWindow);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(open).not.toHaveBeenCalled();
	});

	it("ignores a page asking while the reader is not using it", async () => {
		const frame = await showLink();
		post(ask(EXTERNAL), frame.contentWindow);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("ignores a page asking without a click", async () => {
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false, hasBeenActive: true } });
		const frame = await showLink();
		clickIn(frame);
		post(ask(EXTERNAL), frame.contentWindow);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("ignores any window but its own frame", async () => {
		const frame = await showLink();
		clickIn(frame);
		post(ask(EXTERNAL), window);
		post(ask(EXTERNAL), null);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(open).not.toHaveBeenCalled();
	});

	it("asks once, however often the page asks", async () => {
		const frame = await showLink();
		clickIn(frame);
		post(ask(EXTERNAL), frame.contentWindow);
		post(ask("https://evil.example/"), frame.contentWindow);
		expect(within(await screen.findByRole("dialog")).getByTestId("shared-link-host")).toHaveTextContent("github.com");
	});

	it("opens the owner's own page's links at once", async () => {
		const frame = await showLink({ owner: true });
		clickIn(frame);
		post(ask(EXTERNAL), frame.contentWindow);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(open).toHaveBeenCalledWith(EXTERNAL, "_blank", "noopener,noreferrer");
	});
});
