import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatLinkProvider, ChatMarkdown } from "../components/chat/ChatMarkdown";
import type { WorkspaceSession } from "../types/workspace";
import { aoBridge } from "../lib/bridge";
import { useUiStore } from "../stores/ui-store";
import { useSessionBrowserLink, ViewedSessionBrowserContext } from "./useSessionBrowserLink";

const { getMock, postMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn() }));

vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: () => ({ GET: getMock, POST: postMock }),
}));

const session = { id: "sess-1", status: "working" } as WorkspaceSession;
const catalog = ["reports/index.html"];

function Chat({ text, target = session, openInBrowser, onUnownedFile }: { text: string; target?: WorkspaceSession; openInBrowser: (uri: string) => Promise<void>; onUnownedFile: (reference: string) => void }) {
	const openLink = useSessionBrowserLink(target, openInBrowser, catalog, onUnownedFile);
	return (
		<ChatLinkProvider onLinkOpen={openLink} onFileOpen={onUnownedFile} workspacePaths={catalog}>
			<ChatMarkdown text={text} />
		</ChatLinkProvider>
	);
}

function renderChat(text: string, target?: WorkspaceSession) {
	const openInBrowser = vi.fn(async (_uri: string) => undefined);
	const onUnownedFile = vi.fn();
	render(
		<QueryClientProvider client={new QueryClient()}>
			<Chat text={text} target={target} openInBrowser={openInBrowser} onUnownedFile={onUnownedFile} />
		</QueryClientProvider>,
	);
	return { openInBrowser, onUnownedFile };
}

function resolveRequests() {
	return getMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/workspace/resolve");
}

describe("useSessionBrowserLink", () => {
	beforeEach(() => {
		getMock.mockReset();
		postMock.mockReset();
		postMock.mockResolvedValue({ data: {}, error: undefined });
	});

	it("does not preview a same-suffix workspace page for an absolute HTML link outside the session", async () => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", kind: "outside", path: "" }, error: undefined });
		const { openInBrowser, onUnownedFile } = renderChat("Open [preview](/other-repo/reports/index.html).");

		await userEvent.click(screen.getByRole("link", { name: "preview" }));

		await waitFor(() => expect(onUnownedFile).toHaveBeenCalledWith("/other-repo/reports/index.html"));
		expect(resolveRequests()).toEqual([[
			"/api/v1/sessions/{sessionId}/workspace/resolve",
			{ params: { path: { sessionId: "sess-1" }, query: { path: "/other-repo/reports/index.html" } } },
		]]);
		expect(openInBrowser).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("previews the workspace page the daemon resolves an absolute HTML link to", async () => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", kind: "workspace", path: "reports/index.html" }, error: undefined });
		const { openInBrowser, onUnownedFile } = renderChat("Open [preview](/Users/me/worktrees/s/reports/index.html).");

		await userEvent.click(screen.getByRole("link", { name: "preview" }));

		await waitFor(() => expect(openInBrowser).toHaveBeenCalledTimes(1));
		expect(openInBrowser.mock.calls[0]?.[0]).toMatch(/\/sessions\/sess-1\/preview\/files\/reports\/index\.html$/);
		expect(onUnownedFile).not.toHaveBeenCalled();
	});

	it("leaves an unclassified absolute HTML link to the daemon preview instead of the file list", async () => {
		getMock.mockResolvedValue({ data: undefined, error: { code: "NOT_FOUND" } });
		const { openInBrowser, onUnownedFile } = renderChat("Open [preview](/other-repo/reports/index.html).");

		await userEvent.click(screen.getByRole("link", { name: "preview" }));

		await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", {
			params: { path: { sessionId: "sess-1" } },
			body: { url: "/other-repo/reports/index.html", requireWorkspaceFile: true },
		}));
		expect(openInBrowser).not.toHaveBeenCalled();
		expect(onUnownedFile).not.toHaveBeenCalled();
	});

	it("previews a relative HTML link without asking the daemon to classify it", async () => {
		const { openInBrowser } = renderChat("Open [preview](reports/index.html).");

		await userEvent.click(screen.getByRole("link", { name: "preview" }));

		await waitFor(() => expect(openInBrowser).toHaveBeenCalledTimes(1));
		expect(openInBrowser.mock.calls[0]?.[0]).toMatch(/\/sessions\/sess-1\/preview\/files\/reports\/index\.html$/);
		expect(resolveRequests()).toEqual([]);
	});

	it("opens a cloud session's web link in the Browser tab and never asks the local daemon about its files", async () => {
		const cloudSession = { ...session, cloud: { orgId: "org-1" } } as WorkspaceSession;
		const { openInBrowser } = renderChat("See [the PR](https://github.com/o/r/pull/1) and [report](reports/index.html).", cloudSession);

		await userEvent.click(screen.getByRole("link", { name: "the PR" }));
		await userEvent.click(screen.getByRole("link", { name: "report" }));

		await waitFor(() => expect(openInBrowser).toHaveBeenCalledExactlyOnceWith("https://github.com/o/r/pull/1"));
		expect(getMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("never opens a Cloud session's localhost link on this computer", () => {
		useUiStore.setState({ globalToast: null });
		const cloudSession = { ...session, cloud: { orgId: "org-1" } } as WorkspaceSession;
		const openInBrowser = vi.fn(async (_uri: string) => undefined);
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={new QueryClient()}>
				<ViewedSessionBrowserContext.Provider value={{ current: { session: cloudSession, openLink: openInBrowser } }}>{children}</ViewedSessionBrowserContext.Provider>
			</QueryClientProvider>
		);
		for (const opener of [undefined, openInBrowser]) {
			const { result } = renderHook(() => useSessionBrowserLink(cloudSession, opener), { wrapper });
			act(() => result.current("http://localhost:3000/"));
			expect(useUiStore.getState().globalToast).not.toBeNull();
			act(() => useUiStore.setState({ globalToast: null }));
		}
		expect(openInBrowser).not.toHaveBeenCalled();
	});

	describe("in a session shown beside the viewed one", () => {
		const viewed = { id: "viewed-1", status: "working" } as WorkspaceSession;

		function openBeside(uri: string, { target = session, viewedSession = viewed, onUnownedFile }: { target?: WorkspaceSession; viewedSession?: WorkspaceSession; onUnownedFile?: (reference: string) => void } = {}) {
			const openInViewed = vi.fn(async (_uri: string) => undefined);
			const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
			const openDefault = vi.spyOn(aoBridge.localFile, "openInDefaultApp").mockResolvedValue({ outcome: "opened" });
			const viewedBrowser = { current: { session: viewedSession, openLink: openInViewed } };
			const wrapper = ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={new QueryClient()}>
					<ViewedSessionBrowserContext.Provider value={viewedBrowser}>{children}</ViewedSessionBrowserContext.Provider>
				</QueryClientProvider>
			);
			const { result } = renderHook(() => useSessionBrowserLink(target, undefined, catalog, onUnownedFile), { wrapper });
			act(() => result.current(uri));
			return { openInViewed, openExternal, openDefault, viewedBrowser };
		}

		beforeEach(() => useUiStore.setState({ inspectorSessions: {}, globalToast: null }));
		afterEach(() => vi.restoreAllMocks());

		it.each([
			["a local session", session],
			["an ended session", { ...session, isTerminated: true } as WorkspaceSession],
			["a Cloud session", { ...session, cloud: { orgId: "org-1" } } as WorkspaceSession],
		])("opens the web link of %s in the viewed session's Browser", (_name, target) => {
			const { openInViewed, openExternal } = openBeside("https://example.com/docs", { target });
			expect(openInViewed).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
			expect(openExternal).not.toHaveBeenCalled();
			expect(postMock).not.toHaveBeenCalled();
			const { inspectorSessions } = useUiStore.getState();
			expect(inspectorSessions["viewed-1"]).toMatchObject({ view: "browser", isOpen: true });
			expect(inspectorSessions["sess-1"]).toBeUndefined();
		});

		it("uses the system browser when the viewed session has ended", () => {
			const { openInViewed, openExternal } = openBeside("https://example.com/docs", { viewedSession: { ...viewed, isTerminated: true } });
			expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
			expect(openInViewed).not.toHaveBeenCalled();
		});

		const remote = { ...session, hostId: "host-1" } as WorkspaceSession;
		it.each([
			["a remote session's localhost link", "http://localhost:3000/", remote, viewed],
			["a Cloud session's localhost link", "http://localhost:3000/", { ...session, cloud: { orgId: "org-1" } } as WorkspaceSession, viewed],
			["a remote session's own preview page", " http://user@ao-preview.onsxg4zngi.localhost:3001/reports/index.html", remote, { ...viewed, hostId: "host-1" } as WorkspaceSession],
		])("says it cannot open %s instead of sending it to the wrong place", (_name, url, target, viewedSession) => {
			const { openInViewed, openExternal } = openBeside(url, { target, viewedSession });
			expect(postMock).not.toHaveBeenCalled();
			expect(openInViewed).not.toHaveBeenCalled();
			expect(openExternal).not.toHaveBeenCalled();
			expect(useUiStore.getState().globalToast).not.toBeNull();
		});

		it("sends a link to the viewed session's preview on the remote host they share", async () => {
			const { openInViewed } = openBeside("http://localhost:3000/", { target: { ...session, hostId: "host-1" }, viewedSession: { ...viewed, hostId: "host-1" } });
			await waitFor(() => expect(postMock).toHaveBeenCalledExactlyOnceWith("/api/v1/sessions/{sessionId}/preview", {
				params: { path: { sessionId: "viewed-1" } },
				body: { url: "http://localhost:3000/" },
			}));
			expect(openInViewed).not.toHaveBeenCalled();
		});

		it("resolves file links against its own workspace, never the viewed one", () => {
			const page = openBeside("reports/index.html");
			expect(page.openInViewed.mock.calls[0]?.[0]).toMatch(/\/sessions\/sess-1\/preview\/files\/reports\/index\.html$/);
			const source = openBeside("src/app.ts:12");
			expect(source.openDefault).toHaveBeenCalledExactlyOnceWith({ sessionId: "sess-1", path: "src/app.ts" });
			expect(source.openInViewed).not.toHaveBeenCalled();
		});

		it("asks the daemon for the file an HTML link names, without its fragment or encoding", async () => {
			const { openDefault } = openBeside("./release:notes/user%20guide.html#setup");
			await waitFor(() => expect(postMock).toHaveBeenCalledExactlyOnceWith("/api/v1/sessions/{sessionId}/preview", {
				params: { path: { sessionId: "sess-1" } },
				body: { url: "./release:notes/user guide.html", requireWorkspaceFile: true },
			}));
			expect(openDefault).not.toHaveBeenCalled();
		});

		it("opens a page in the session viewed once it resolves", async () => {
			let resolvePreview = (_result: unknown) => {};
			postMock.mockReturnValue(new Promise((resolve) => { resolvePreview = resolve; }));
			const { openInViewed, viewedBrowser } = openBeside("docs/guide.html");
			const openInNext = vi.fn(async (_uri: string) => undefined);
			viewedBrowser.current = { session: { ...viewed, id: "viewed-2" }, openLink: openInNext };
			resolvePreview({ data: { session: { previewUrl: "http://127.0.0.1:3001/guide.html" } } });
			await waitFor(() => expect(openInNext).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:3001/guide.html"));
			expect(openInViewed).not.toHaveBeenCalled();
			expect(useUiStore.getState().inspectorSessions["viewed-1"]).toBeUndefined();
		});

		it("never hands a file outside its workspace to the default app", async () => {
			getMock.mockResolvedValue({ data: { sessionId: "sess-1", kind: "outside", path: "" }, error: undefined });
			const { openDefault } = openBeside("/other-repo/notes.md");
			await waitFor(() => expect(useUiStore.getState().globalToast).not.toBeNull());
			expect(openDefault).not.toHaveBeenCalled();
			const onUnownedFile = vi.fn();
			openBeside("/other-repo/notes.md", { onUnownedFile });
			await waitFor(() => expect(onUnownedFile).toHaveBeenCalledExactlyOnceWith("/other-repo/notes.md"));
			expect(openDefault).not.toHaveBeenCalled();
		});
	});

	it("opens an ended session's web link in the system browser", async () => {
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		const { openInBrowser } = renderChat("See [docs](https://example.com/docs).", { ...session, isTerminated: true });
		await userEvent.click(screen.getByRole("link", { name: "docs" }));
		expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
		expect(openInBrowser).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});
});
