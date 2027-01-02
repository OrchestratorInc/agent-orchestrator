import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MainViewVisibleContext } from "../lib/main-view-visibility";
import { useUiStore } from "../stores/ui-store";
import { AppBrowserLinkContext } from "./AppLink";
import { FileContentPane } from "./FileContentPane";
import type { FileAnnotationModel } from "./WorkspaceDiffView";
import { TooltipProvider } from "./ui/tooltip";

const { artifactEventsMock, editorTexts, getMock, putMock, subscribeMock, highlightReadyMock } = vi.hoisted(() => ({ artifactEventsMock: vi.fn((_sessionId: string, _client: QueryClient) => vi.fn()), editorTexts: [] as string[], getMock: vi.fn(), putMock: vi.fn(), subscribeMock: vi.fn((_sessionId: string, _client: QueryClient, _hostId?: string) => vi.fn()), highlightReadyMock: vi.fn(() => true) }));

vi.mock("../lib/artifact-file-events", () => ({ subscribeArtifactFileChanges: artifactEventsMock }));
vi.mock("../lib/workspace-file-events", () => ({ subscribeWorkspaceFileChanges: subscribeMock }));

vi.mock("../hooks/usePierreFileHighlight", () => ({
	usePierreFileHighlightReady: highlightReadyMock,
}));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, PUT: putMock },
	getApiBaseUrl: () => "",
	apiErrorCode: (error: { code?: string } | undefined) => error?.code,
	apiErrorMessage: (error: unknown, fallback = "Request failed") => {
		if (error instanceof Error) return error.message;
		return fallback;
	},
}));

vi.mock("../lib/cloud-cp/daemon-client", () => ({
	cloudDaemonBaseUrl: () => "https://cp.test/daemon",
	cloudDaemonClient: () => ({ GET: getMock, PUT: putMock }),
}));

vi.mock("./ReadOnlyFileView", () => ({
	formatBytes: (bytes: number) => `${bytes} B`,
	ReadOnlyFileView: ({ detail, side, editing, onEditChange, annotationReady }: { annotationReady?: boolean; side?: string; detail: { content: string; path: string; imageMediaType?: string }; editing?: boolean; onEditChange?: (content: string) => void }) => (editing && editorTexts.push(`${detail.path}: ${detail.content}`), detail.imageMediaType) ? (
		<img alt={detail.path} src="/api/v1/sessions/sess-1/workspace/file/blob" />
	) : editing ? (
		<textarea
			aria-label={`Edit ${detail.path}`}
			defaultValue={detail.content}
			onChange={(event) => onEditChange?.(event.target.value)}
		/>
	) : <code data-side={side} data-annotation-ready={String(annotationReady)}>{detail.content}</code>,
}));

function renderWithQuery(children: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return { client, ...render(<QueryClientProvider client={client}><TooltipProvider>{children}</TooltipProvider></QueryClientProvider>) };
}

function noopAnnotation(): FileAnnotationModel {
	return { targets: [], status: "idle", error: "", begin: vi.fn(), draftFor: () => "", statusFor: () => "idle", setDraft: vi.fn(), cancel: vi.fn(), submit: vi.fn() };
}

describe("FileContentPane", () => {
	beforeEach(() => {
		getMock.mockReset();
		putMock.mockReset();
		subscribeMock.mockClear();
		artifactEventsMock.mockClear();
		highlightReadyMock.mockReturnValue(true);
		useUiStore.setState({ inspectorSessions: {} });
	});

	it("keeps inactive and covered editor drafts without letting them handle the active tab's save shortcut", async () => {
		const detail = {
			sessionId: "sess-1",
			path: "src/App.tsx",
			status: "modified",
			content: "original",
			size: 8,
			binary: false,
			deleted: false,
			contentTruncated: false,
			diff: "",
			diffTruncated: false,
			editable: true,
			fileFingerprint: "original-fingerprint",
		};
		getMock.mockResolvedValue({ data: detail });
		putMock.mockResolvedValue({ data: { ...detail, content: "draft", fileFingerprint: "saved-fingerprint" } });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const annotation = noopAnnotation();
		const pane = (active: boolean, visible = true) => (
			<QueryClientProvider client={client}>
				<TooltipProvider>
					<MainViewVisibleContext.Provider value={visible}>
						<FileContentPane active={active} annotation={annotation} initialEditing initialMode="file" path="src/App.tsx" sessionId="sess-1" split={false} />
					</MainViewVisibleContext.Provider>
				</TooltipProvider>
			</QueryClientProvider>
		);
		const view = render(pane(true));
		fireEvent.change(await screen.findByRole("textbox", { name: "Edit src/App.tsx" }), { target: { value: "draft" } });
		view.rerender(pane(false));
		fireEvent.keyDown(window, { key: "s", metaKey: true });
		view.rerender(pane(true, false));
		fireEvent.keyDown(window, { key: "s", metaKey: true });
		expect(putMock).not.toHaveBeenCalled();
		expect(screen.getByRole("textbox", { name: "Edit src/App.tsx" })).toHaveValue("draft");
		view.rerender(pane(true));
		fireEvent.keyDown(window, { key: "s", metaKey: true });
		await waitFor(() => expect(putMock).toHaveBeenCalledOnce());
	});

	it("renders the feedback Send bar in the host's footer instead of sticking it to scaled content", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "unmodified",
				content: "complete source",
				size: 15,
				binary: false,
				deleted: false,
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});
		// Two written comments bring the bar up.
		const targets = [
			{ path: "src/App.tsx", side: "file", surface: "focused", line: 1 },
			{ path: "src/App.tsx", side: "file", surface: "focused", line: 2 },
		];
		const annotation = { ...noopAnnotation(), targets, draftFor: () => "tighten this" } as unknown as FileAnnotationModel;
		const footer = document.createElement("div");
		document.body.append(footer);
		renderWithQuery(<FileContentPane annotation={annotation} footerHost={footer} initialMode="file" path="src/App.tsx" sessionId="sess-1" split={false} toolbarHost={null} />);
		const bar = await screen.findByTestId("file-feedback-bar");
		expect(footer).toContainElement(bar);
		expect(bar).not.toHaveClass("sticky");
		footer.remove();
	});

	it("offers center navigation from a full-file preview", async () => {
		const onOpenInCenter = vi.fn();
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "unmodified",
				content: "complete source",
				size: 15,
				binary: false,
				deleted: false,
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
				editable: false,
			},
		});
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" onOpenInCenter={onOpenInCenter} path="src/App.tsx" sessionId="sess-1" split={false} />);
		await userEvent.click(await screen.findByRole("button", { name: "Open in center: src/App.tsx" }));
		expect(onOpenInCenter).toHaveBeenCalledWith("file");
	});

	it("opens a historical file through the snapshot API and keeps it read-only even with editable metadata", async () => {
		const source = { kind: "snapshot" as const, view: { branch: "feature", expectedTipSha: "a".repeat(40) }, commitShas: [], label: "feature · aaaaaaa" };
		getMock.mockResolvedValue({
			data: {
				historical:true, sessionId: "sess-1",
				path: "src/App.tsx",
				status: "unmodified",
				content: "snapshot content",
				size: 16,
				binary: false,
				deleted: false,
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
				editable: true,
				fileFingerprint: "old",
			},
		});
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" initialEditing source={source} path="src/App.tsx" sessionId="sess-1" split={false} />);
		expect(await screen.findByText("snapshot content")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Edit file" })).toBeDisabled();
		expect(screen.queryByRole("textbox", { name: "Edit src/App.tsx" })).not.toBeInTheDocument();
		expect(getMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/workspace/file",
			expect.objectContaining({
				params: { path: { sessionId: "sess-1" }, query: expect.objectContaining({ path: "src/App.tsx", snapshot: true, branch: "feature", expectedTipSha: "a".repeat(40) }) },
			}),
		);
		expect(subscribeMock).not.toHaveBeenCalled();
		expect(putMock).not.toHaveBeenCalled();
	});

	it("opens a deleted snapshot file's previous content without reading the live file", async () => {
		getMock.mockResolvedValue({
			data: {
				historical:true, sessionId: "sess-1",
				path: "removed.txt",
 compareBaseSha: "a".repeat(40),
				status: "deleted",
				content: "previous content",
				size: 16,
				binary: false,
				deleted: true,
				contentTruncated: false,
				diff: "deleted patch",
				diffTruncated: false,
				editable: false,
			},
		});
		renderWithQuery(
			<FileContentPane
				annotation={noopAnnotation()}
				initialMode="file"
				source={{ kind: "snapshot", view: { branch: "feature" }, label: "feature" }}
				path="removed.txt"
				sessionId="sess-1"
				split={false}
			/>,
		);
		expect(await screen.findByText("previous content")).toHaveAttribute("data-side","before");
 expect(screen.getByText("Previous version at aaaaaaaaaaaa")).toBeInTheDocument();
		expect(getMock.mock.calls.every(([route]) => route.endsWith("/workspace/file"))).toBe(true);
	});

	it("renders snapshot images through revision-aware blobs rather than live preview URLs", async () => {
		getMock.mockResolvedValue({
			data: {
				historical:true, sessionId: "sess-1",
				path: "logo.png",
				status: "modified",
				content: "",
				size: 100,
				binary: true,
				deleted: false,
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
				editable: false,
			},
		});
		renderWithQuery(
			<FileContentPane
				annotation={noopAnnotation()}
				initialMode="file"
				source={{ kind: "snapshot", view: { prNumber: 42, sourceUrl: "https://github.com/o/r/pull/42", expectedTipSha: "b".repeat(40) }, label: "PR #42" }}
				path="logo.png"
				sessionId="sess-1"
				split={false}
			/>,
		);
		const image = await screen.findByAltText("logo.png");
		const url = new URL(image.getAttribute("src")!, "http://localhost");
		expect(url.pathname).toBe("/api/v1/sessions/sess-1/workspace/file/blob");
		expect(url.searchParams.get("snapshot")).toBe("true");
		expect(url.searchParams.get("prNumber")).toBe("42");
		expect(url.searchParams.get("expectedTipSha")).toBe("b".repeat(40));
	});

	it.each(["recording.mp4", "voice.mp3"])("streams a current workspace media file %s in the Files view", async (path) => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path, status: "added", additions: 0, deletions: 0, size: 100_000_000, binary: true, deleted: false, content: "", contentTruncated: true, diff: "", diffTruncated: false } });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" path={path} sessionId="sess-1" split={false} />);
		const media = await screen.findByLabelText(path);
		expect(media).toHaveAttribute("src", expect.stringContaining(`/api/v1/sessions/sess-1/preview/files/${path}?raw=true`));
		// Videos play under the app's own controls; audio keeps the native ones.
		if (media.tagName === "VIDEO") expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
		else expect(media).toHaveAttribute("controls");
		expect(getMock.mock.calls.some(([route]) => route.endsWith("/revision"))).toBe(false);
	});

	it.each(["recording.mp4", "voice.wav"])("preserves playback on an unchanged refetch and reloads a same-size replacement of %s", async (path) => {
		const detail = { sessionId: "sess-1", path, status: "unmodified", additions: 0, deletions: 0, size: 1000, binary: true, deleted: false, content: "", contentTruncated: false, diff: "", diffTruncated: false, fileFingerprint: "media-before" };
		getMock.mockResolvedValue({ data: detail });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" path={path} sessionId="sess-1" split={false} />);
		const player = await screen.findByLabelText<HTMLMediaElement>(path);
		const src = player.getAttribute("src");
		player.currentTime = 12;
		const client = subscribeMock.mock.calls[0]![1];
		// A focus refetch gets a new load timestamp even when its file is unchanged.
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
		onTestFinished(() => now.mockRestore());
		await act(() => client.invalidateQueries({ queryKey: ["session-workspace-file", "sess-1"] }));
		expect(getMock).toHaveBeenCalledTimes(2);
		expect(screen.getByLabelText(path)).toBe(player);
		expect(player).toHaveAttribute("src", src);
		expect(player.currentTime).toBe(12);

		getMock.mockResolvedValue({ data: { ...detail, fileFingerprint: "media-after" } });
		await act(() => client.invalidateQueries({ queryKey: ["session-workspace-file", "sess-1"] }));
		await waitFor(() => expect(screen.getByLabelText(path)).not.toBe(player));
		const replacement = screen.getByLabelText<HTMLMediaElement>(path);
		expect(getMock).toHaveBeenCalledTimes(3);
		expect(replacement).not.toHaveAttribute("src", src);
		expect(replacement.currentTime).toBe(0);
	});

	it.each([
		{ path: "recording.mp4", hostId: undefined, reads: 1, follows: true },
		{ path: "notes.txt", hostId: undefined, reads: 2, follows: false },
		{ path: "recording.mp4", hostId: "host-a", reads: 2, follows: true },
	])("reads the artifact $path (host $hostId) $reads time(s) across a window focus", async ({ path, hostId, reads, follows }) => {
		const fetchMock = vi.fn(async () => new Response("text", { headers: { etag: '"v1"' } }));
		vi.stubGlobal("fetch", fetchMock);
		onTestFinished(() => {
			focusManager.setFocused(undefined);
			vi.unstubAllGlobals();
		});
		const view = renderWithQuery(<FileContentPane annotation={noopAnnotation()} hostId={hostId} initialMode="file" path={path} sessionId="sess-1" source={{ kind: "artifact", rawUrl: `http://127.0.0.1:3001/${path}` }} split={false} />);
		await (path === "notes.txt" ? screen.findByText("text") : screen.findByLabelText(path));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await act(async () => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
		});
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(reads));
		// Without focus refetches, artifact events are what refresh it while it is open.
		expect(artifactEventsMock.mock.calls.map(([session]) => session)).toEqual(follows ? ["sess-1"] : []);
		view.unmount();
		if (follows) expect(artifactEventsMock.mock.results[0]!.value).toHaveBeenCalledOnce();
	});

	it("previews a workspace SVG while keeping its source editable", async () => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path: "diagram.svg", status: "unmodified", additions: 0, deletions: 0, size: 6, binary: false, deleted: false, content: "<svg/>", contentTruncated: false, diff: "", diffTruncated: false, editable: true, fileFingerprint: "svg-1" } });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="rendered" path="diagram.svg" sessionId="sess-1" split={false} />);
		expect(await screen.findByRole("img", { name: "diagram.svg" })).toHaveAttribute("src", expect.stringContaining("data:image/svg+xml"));
		await userEvent.click(screen.getByRole("button", { name: "Edit file" }));
		expect(screen.getByRole("textbox", { name: "Edit diagram.svg" })).toHaveValue("<svg/>");
	});

	it("refreshes a workspace image after a same-size replacement", async () => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path: "logo.png", status: "unmodified", additions: 0, deletions: 0, size: 100, binary: true, imageMediaType: "image/png", deleted: false, content: "", contentTruncated: false, diff: "", diffTruncated: false, fileFingerprint: "same-metadata" } });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" path="logo.png" sessionId="sess-1" split={false} />);
		const image = await screen.findByRole("img", { name: "logo.png" });
		const previousSrc = image.getAttribute("src");
		const client = subscribeMock.mock.calls[0]![1] as QueryClient;
		await act(() => client.invalidateQueries({ queryKey: ["session-workspace-file", "sess-1"] }));
		await waitFor(() => expect(screen.getByRole("img", { name: "logo.png" })).not.toHaveAttribute("src", previousSrc));
	});

	it.each([{ commitSha: "abc" }, { scope: "staged" as const }, { scope: "committed" as const }])("does not substitute live media for a historical view %j", async (options) => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path: "clip.mp4", status: "modified", additions: 0, deletions: 0, size: 100, binary: true, deleted: false, content: "", contentTruncated: false, diff: "", diffTruncated: false } });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" path="clip.mp4" sessionId="sess-1" split={false} {...options} />);
		await waitFor(() => expect(document.querySelector("code")).toBeInTheDocument());
		expect(screen.queryByLabelText("clip.mp4")).not.toBeInTheDocument();
	});

	it("shows readable contents while the syntax grammar is still loading and watches a standalone file", async () => {
		highlightReadyMock.mockReturnValue(false);
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path: "README.md", status: "unmodified", additions: 0, deletions: 0, size: 8, binary: false, deleted: false, content: "read now", contentTruncated: false, diff: "", diffTruncated: false } });
		const view = renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" path="README.md" sessionId="sess-1" split={false} />);
		expect(await screen.findByText("read now")).toBeInTheDocument();
		expect(subscribeMock).toHaveBeenCalledWith("sess-1", expect.any(QueryClient), undefined);
		const client = subscribeMock.mock.calls[0]![1] as QueryClient;
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path: "README.md", status: "unmodified", additions: 0, deletions: 0, size: 8, binary: false, deleted: false, content: "live edit", contentTruncated: false, diff: "", diffTruncated: false } });
		await client.invalidateQueries({ queryKey: ["session-workspace-file", "sess-1"] });
		expect(await screen.findByText("live edit")).toBeInTheDocument();
		view.unmount();
		expect(subscribeMock.mock.results[0]!.value).toHaveBeenCalled();
	});

	it("does not watch immutable commit files", async () => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path: "README.md", status: "unmodified", additions: 0, deletions: 0, size: 8, binary: false, deleted: false, content: "snapshot", contentTruncated: false, diff: "", diffTruncated: false } });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" commitSha="abc" path="README.md" sessionId="sess-1" split={false} />);
		expect(await screen.findByText("snapshot")).toBeInTheDocument();
		expect(subscribeMock).not.toHaveBeenCalled();
	});

	it("does not reuse a cached working-tree preview for an immutable commit", async () => {
		let complete: (value: unknown) => void = () => {};
		getMock.mockImplementation((route: string) => route.endsWith("/revision")
			? Promise.resolve({ data: { path: "README.md", exists: true, binary: false, truncated: false, size: 4, content: "working tree", revision: "live" } })
			: new Promise((resolve) => { complete = resolve; }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const pane = (commitSha?: string) => <QueryClientProvider client={client}><TooltipProvider><FileContentPane annotation={noopAnnotation()} initialMode="file" commitSha={commitSha} path="README.md" sessionId="sess-1" split={false} /></TooltipProvider></QueryClientProvider>;
		const view = render(pane());
		expect(await screen.findByText("working tree")).toBeInTheDocument();
		view.rerender(pane("abc"));
		expect(screen.queryByText("working tree")).not.toBeInTheDocument();
		await act(async () => complete({ data: { sessionId: "sess-1", path: "README.md", status: "unmodified", content: "commit text", binary: false, deleted: false, contentTruncated: false } }));
		expect(await screen.findByText("commit text")).toBeInTheDocument();
		expect(screen.queryByText("working tree")).not.toBeInTheDocument();
	});

	it("paints and refreshes live text while repository metadata is blocked", async () => {
		let content = "first live text";
		let finish: (value: unknown) => void = () => {};
		const metadata = new Promise((resolve) => { finish = resolve; });
		getMock.mockImplementation((path: string) => path.endsWith("/revision") ? Promise.resolve({ data: { sessionId: "sess-1", path: "README.md", side: "after", exists: true, content, size: content.length, binary: false, truncated: false, revision: content, encoding: "utf-8", workspaceVersion: "" } }) : metadata);
		const view = renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" path="README.md" sessionId="sess-1" split={false} />);
		expect(await screen.findByText("first live text")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Edit file" })).not.toBeInTheDocument();
		const client = subscribeMock.mock.calls[0]![1] as QueryClient;
		content = "new live text";
		await act(() => client.invalidateQueries({ queryKey: ["session-workspace-file-revision", "sess-1"] }));
		expect(await screen.findByText("new live text")).toBeInTheDocument();
		await act(async () => finish({ data: { sessionId: "sess-1", path: "README.md", status: "unmodified", additions: 0, deletions: 0, size: content.length, binary: false, deleted: false, content, contentTruncated: false, diff: "", diffTruncated: false, editable: true, fileFingerprint: "validated" } }));
		expect(await screen.findByRole("button", { name: "Edit file" })).toBeInTheDocument();
		expect(screen.getByText("new live text")).toBeInTheDocument();
		view.unmount();
	});

	it("prompts for a selection when no path is chosen", () => {
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path={null} sessionId="sess-1" split={false} />);
		expect(screen.getByText("Select a file to preview")).toBeInTheDocument();
		expect(document.querySelector('[data-ruto-scene="selectFile"]')).not.toBeNull();
		expect(getMock).not.toHaveBeenCalled();
	});

	it("stays blank when the tree beside it has no file to select", () => {
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} nothingToSelect path={null} sessionId="sess-1" split={false} />);
		expect(screen.queryByText("Select a file to preview")).not.toBeInTheDocument();
		expect(document.querySelector("[data-ruto-scene]")).toBeNull();
	});

	it("explains an outside-workspace path without fetching or offering Retry", () => {
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="/Users/me/notes/plan.md" sessionId="sess-1" split={false} />);
		expect(screen.getByText("This file is outside the session's workspace, so it can't be opened here.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
		expect(getMock).not.toHaveBeenCalled();
	});

	it("loads a memory file from the memory endpoint without showing the outside-workspace message", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "no-artifacts-use-repo.md",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 16,
				binary: false,
				deleted: false,
				content: "# Memory Rule\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
				editable: true,
				fileFingerprint: "fp-mem-1",
			},
		});

		const cancel = vi.fn();
		const annotation = {
			...noopAnnotation(),
			cancel,
			targets: [{ path: "no-artifacts-use-repo.md", side: "file" as const, scope: "combined" as const, surface: "focused" as const }],
		};
		renderWithQuery(<FileContentPane annotation={annotation} initialMode="file" path="no-artifacts-use-repo.md" sessionId="sess-1" source={{ kind: "memory", rootId: "root-1" }} split={false} />);
		expect(await screen.findByText(/# Memory Rule/)).toBeInTheDocument();
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/memory/file", {
			params: { path: { sessionId: "sess-1" }, query: { path: "no-artifacts-use-repo.md", rootId: "root-1" } },
		});
		expect(screen.queryByText("This file is outside the session's workspace, so it can't be opened here.")).toBeNull();
		expect(screen.queryByRole("button", { name: /add feedback/i })).toBeNull();
		expect(cancel).not.toHaveBeenCalled();
	});

	it("renders the diff view for a changed file", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 1,
				size: 10,
				binary: false,
				deleted: false,
				content: "",
				contentTruncated: false,
				diff: "@@ -1,1 +1,1 @@\n-old\n+new\n",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="src/App.tsx" sessionId="sess-1" split={false} />);

		expect(
			await screen.findByText(
				(_, el) => el != null && /whitespace-pre/.test(el.className) && el.textContent === "new",
			),
		).toBeInTheDocument();
	});

	it("renders the read-only view for an untouched file", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "README.md",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 10,
				binary: false,
				deleted: false,
				content: "hello\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="README.md" sessionId="sess-1" split={false} />);

		expect(await screen.findByText("hello")).toBeInTheDocument();
	});

	it("opens a workspace HTML file in the session Browser from its toolbar", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "reports/index.html",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 20,
				binary: false,
				deleted: false,
				content: "<h1>Report</h1>\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});
		const openInBrowser = vi.fn();

		renderWithQuery(
			<AppBrowserLinkContext.Provider value={openInBrowser}>
				<FileContentPane annotation={noopAnnotation()} path="reports/index.html" sessionId="sess-1" split={false} />
			</AppBrowserLinkContext.Provider>,
		);

		await userEvent.click(await screen.findByRole("button", { name: "Open in Orchestrator Browser" }));
		expect(openInBrowser).toHaveBeenCalledExactlyOnceWith("reports/index.html");
	});

	it("renders an image without waiting for syntax highlighting", async () => {
		highlightReadyMock.mockReturnValue(false);
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "assets/logo.png",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 128,
				binary: true,
				imageMediaType: "image/png",
				deleted: false,
				content: "",
				contentTruncated: true,
				diff: "",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="assets/logo.png" sessionId="sess-1" split={false} />);

		expect(await screen.findByRole("img", { name: "assets/logo.png" })).toBeInTheDocument();
		expect(screen.queryByText("Loading files...")).not.toBeInTheDocument();
		expect(getMock).toHaveBeenCalledTimes(1);
	});

	it("shows the filename instead of a redundant File tab for an untouched non-Markdown file", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/config.ts",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 18,
				binary: false,
				deleted: false,
				content: "export const x = 1;\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="src/config.ts" sessionId="sess-1" split={false} />);

		expect((await screen.findByText("config.ts")).closest("[title]"))?.toHaveAttribute("title", "src/config.ts");
		expect(screen.queryByRole("tab", { name: "File" })).not.toBeInTheDocument();
		expect(screen.queryByRole("tablist", { name: "File display mode" })).not.toBeInTheDocument();
	});

	it("switches a changed file from its diff to the complete file", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 1,
				size: 18,
				binary: false,
				deleted: false,
				content: "export const next = 2;\n",
				contentTruncated: false,
				diff: "@@ -1,1 +1,1 @@\n-export const next = 1;\n+export const next = 2;\n",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="src/App.tsx" sessionId="sess-1" split={false} />);

		await userEvent.click(await screen.findByRole("tab", { name: "File" }));
		expect(await screen.findByText((_, element) => element?.tagName === "CODE" && element.textContent === "export const next = 2;\n")).toBeInTheDocument();
	});

	it("uses a breadcrumb and icon mode switches in the compact Files-panel toolbar", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 1,
				size: 18,
				binary: false,
				deleted: false,
				content: "export const next = 2;\n",
				contentTruncated: false,
				diff: "@@ -1,1 +1,1 @@\n-export const next = 1;\n+export const next = 2;\n",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="src/App.tsx" sessionId="sess-1" split={false} toolbar="compact" />);

		const breadcrumb = await screen.findByRole("navigation", { name: "File path" });
		expect(breadcrumb).toHaveTextContent("src/App.tsx");
		// Status and change counts live beside the name, replacing the diff's own header row.
		expect(breadcrumb).toHaveTextContent("M+1−1");
		expect(screen.getByRole("tab", { name: "Diff" })).toHaveAttribute("aria-selected", "true");
		await userEvent.click(screen.getByRole("tab", { name: "File" }));
		expect(await screen.findByText((_, element) => element?.tagName === "CODE" && element.textContent === "export const next = 2;\n")).toBeInTheDocument();
	});

	it("collapses deep directories and lets a long filename truncate before and during editing", async () => {
		const fileName = "quarterly-inventory-reconciliation-summary-for-the-north-warehouse.txt";
		const deepPath = `d1/d2/d3/d4/d5/d6/d7/d8/d9/d10/d11/d12/${fileName}`;
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: deepPath,
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 10,
				binary: false,
				deleted: false,
				content: "inventory\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
				editable: true,
				fileFingerprint: "fp-1",
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path={deepPath} sessionId="sess-1" split={false} toolbar="compact" />);

		const breadcrumb = await screen.findByRole("navigation", { name: "File path" });
		const label = screen.getByText(fileName);
		const directory = screen.getByText("…/d12");

		expect(breadcrumb).toHaveAttribute("title", deepPath);
		expect(breadcrumb).toHaveClass("overflow-hidden");
		expect(directory).toHaveClass("min-w-0", "truncate");
		expect(directory.parentElement).toHaveClass("flex", "min-w-0", "shrink-999", "items-center", "overflow-hidden");
		expect(label).toHaveClass("min-w-0", "shrink", "truncate");
		expect(label).not.toHaveClass("shrink-0");
		expect(breadcrumb.textContent).toBe(`…/d12/${fileName}`);

		await userEvent.click(screen.getByRole("button", { name: "Edit file" }));

		expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
		expect(breadcrumb).toHaveAttribute("title", deepPath);
		expect(breadcrumb).toHaveClass("overflow-hidden");
		expect(label).toHaveClass("min-w-0", "shrink", "truncate");
	});

	it("preserves the leading slash for an absolute root file path", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "/notes.txt",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 5,
				binary: false,
				deleted: false,
				content: "note\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="notes.txt" sessionId="sess-1" split={false} toolbar="compact" />);

		const breadcrumb = await screen.findByRole("navigation", { name: "File path" });
		expect(breadcrumb.textContent).toBe("/notes.txt");
		expect(breadcrumb).toHaveAttribute("title", "/notes.txt");
	});

	it("opens a changed markdown file directly in rendered mode while retaining its status", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "README.md",
				status: "modified",
				additions: 1,
				deletions: 0,
				size: 8,
				binary: false,
				deleted: false,
				content: "# Hello\n",
				contentTruncated: false,
				diff: "@@ -0,0 +1,1 @@\n+# Hello\n",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="rendered" path="README.md" sessionId="sess-1" split={false} />);

		expect(await screen.findByRole("heading", { name: "Hello" })).toBeInTheDocument();
		expect(screen.getByText("M")).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: "Rich preview" })).toHaveAttribute("aria-selected", "true");
	});

	it("starts whole-file feedback from the focused file header", async () => {
		const model = noopAnnotation();
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 0,
				size: 18,
				binary: false,
				deleted: false,
				editable: true,
				content: "export const x = 1;\n",
				contentTruncated: false,
				diff: "@@ -0,0 +1,1 @@\n+export const x = 1;\n",
				diffTruncated: false,
				workspaceVersion: "workspace-1",
				fileFingerprint: "file-1",
			},
		});

		renderWithQuery(<FileContentPane annotation={model} path="src/App.tsx" sessionId="sess-1" split={false} />);
		await userEvent.click(await screen.findByRole("button", { name: "Add feedback" }));

		expect(model.begin).toHaveBeenCalledWith(expect.objectContaining({
			fileFingerprint: "file-1",
			path: "src/App.tsx",
			side: "file",
			workspaceVersion: "workspace-1",
		}));
	});

	it("edits and saves a text file with optimistic stale-write protection", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 0,
				size: 18,
				binary: false,
				deleted: false,
				editable: true,
				content: "export const x = 1;\n",
				contentTruncated: false,
				diff: "@@ -0,0 +1,1 @@\n+export const x = 1;\n",
				diffTruncated: false,
				workspaceVersion: "workspace-1",
				fileFingerprint: "file-1",
			},
		});
		putMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 0,
				size: 18,
				binary: false,
				deleted: false,
				editable: true,
				content: "export const x = 2;\n",
				contentTruncated: false,
				diff: "@@ -0,0 +1,1 @@\n+export const x = 2;\n",
				diffTruncated: false,
				workspaceVersion: "workspace-2",
				fileFingerprint: "file-2",
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="src/App.tsx" sessionId="sess-1" split={false} />);
		await userEvent.click(await screen.findByRole("tab", { name: "File" }));
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		expect(screen.queryByTestId("unsaved-file-indicator")).not.toBeInTheDocument();
		const editor = screen.getByRole("textbox", { name: "Edit src/App.tsx" });
		await userEvent.clear(editor);
		await userEvent.type(editor, "export const x = 2;\n");
		expect(screen.getByTestId("unsaved-file-indicator")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Save" }));

		await waitFor(() => expect(putMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/workspace/file",
			expect.objectContaining({
				body: {
					content: "export const x = 2;\n",
					expectedFileFingerprint: "file-1",
					path: "src/App.tsx",
				},
			}),
		));
		expect(screen.queryByRole("textbox", { name: "Edit src/App.tsx" })).not.toBeInTheDocument();
		expect(screen.queryByTestId("unsaved-file-indicator")).not.toBeInTheDocument();
	});

	it("opens the editor with the file's text when the edit started before it loaded", async () => {
		editorTexts.length = 0;
		getMock.mockResolvedValue({ data: {
			sessionId: "sess-1", path: "a.ts", status: "modified", additions: 1, deletions: 0, size: 8, binary: false, deleted: false, editable: true,
			content: "original", contentTruncated: false, diff: "", diffTruncated: false, workspaceVersion: "v1", fileFingerprint: "file-1",
		} });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialEditing initialMode="file" path="a.ts" sessionId="sess-1" split={false} />);
		await screen.findByRole("textbox", { name: "Edit a.ts" });
		expect(new Set(editorTexts)).toEqual(new Set(["a.ts: original"]));
	});

	it("never puts one file's unsaved text in the editor of the next file", async () => {
		editorTexts.length = 0;
		getMock.mockImplementation(async (_url: string, options: { params: { query: { path: string } } }) => ({ data: {
			sessionId: "sess-1", path: options.params.query.path, status: "modified", additions: 1, deletions: 0, size: 8, binary: false, deleted: false, editable: true,
			content: `text of ${options.params.query.path}`, contentTruncated: false, diff: "", diffTruncated: false, workspaceVersion: "v1", fileFingerprint: options.params.query.path,
		} }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		const pane = (path: string) => <QueryClientProvider client={client}><TooltipProvider><FileContentPane annotation={noopAnnotation()} initialMode="file" path={path} sessionId="sess-1" split={false} /></TooltipProvider></QueryClientProvider>;
		const view = render(pane("b.ts"));
		await screen.findByRole("button", { name: "Edit file" });
		view.rerender(pane("a.ts"));
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit a.ts" }), { target: { value: "typed in a" } });
		view.rerender(pane("b.ts"));
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		expect(new Set(editorTexts.filter((text) => text.startsWith("b.ts")))).toEqual(new Set(["b.ts: text of b.ts"]));
	});

	it.each(["SESSION_PAUSED", "SESSION_TERMINATED"])("keeps an open Cloud file and its edit when reads and saves answer %s", async (code) => {
		const detail = {
			sessionId: "sess-1", path: "a.ts", status: "modified", additions: 1, deletions: 0, size: 8, binary: false, deleted: false, editable: true,
			content: "original", contentTruncated: false, diff: "", diffTruncated: false, workspaceVersion: "v1", fileFingerprint: "file-1",
		};
		getMock.mockResolvedValue({ data: detail });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><FileContentPane annotation={noopAnnotation()} hostId="cloud:org-1" initialMode="file" path="a.ts" sessionId="sess-1" split={false} /></TooltipProvider></QueryClientProvider>);
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit a.ts" }), { target: { value: "mine" } });
		const refused = { error: { code, message: "refused" }, response: { status: 409 } };
		getMock.mockResolvedValue(refused);
		putMock.mockResolvedValue(refused);
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toBeInTheDocument();
		expect(putMock).toHaveBeenCalledOnce();
		expect(screen.getByRole("textbox", { name: "Edit a.ts" })).toHaveValue("mine");
		await act(async () => {
			await client.invalidateQueries();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(client.getQueryCache().getAll().some((query) => query.state.status === "error")).toBe(true);
		expect(screen.getByRole("textbox", { name: "Edit a.ts" })).toHaveValue("mine");
	});

	it("lets a Cloud save be tried again when the newer version cannot be read", async () => {
		getMock.mockResolvedValue({ data: {
			sessionId: "sess-1", path: "a.ts", status: "modified", additions: 1, deletions: 0, size: 8, binary: false, deleted: false, editable: true,
			content: "original", contentTruncated: false, diff: "", diffTruncated: false, workspaceVersion: "v1", fileFingerprint: "file-1",
		} });
		putMock.mockResolvedValue({ error: { code: "WORKSPACE_FILE_STALE", message: "stale" } });
		renderWithQuery(<FileContentPane annotation={noopAnnotation()} hostId="cloud:org-1" initialMode="file" path="a.ts" sessionId="sess-1" split={false} />);
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		fireEvent.change(screen.getByRole("textbox", { name: "Edit a.ts" }), { target: { value: "mine" } });
		getMock.mockResolvedValue({ error: { code: "SESSION_PAUSED", message: "paused" }, response: { status: 409 } });
		await userEvent.click(screen.getByRole("button", { name: "Save" }));

		expect(await screen.findByRole("alert")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Allow overwrite" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
		expect(screen.getByRole("textbox", { name: "Edit a.ts" })).toHaveValue("mine");
	});

	it("asks before a Cloud save overwrites a newer version of the file", async () => {
		const detail = {
			sessionId: "sess-1", path: "a.ts", status: "unmodified", additions: 0, deletions: 0, size: 8, binary: false, deleted: false, editable: true,
			content: "original", contentTruncated: false, diff: "", diffTruncated: false, workspaceVersion: "v1", fileFingerprint: "file-1",
		};
		getMock.mockResolvedValue({ data: detail });
		putMock.mockResolvedValueOnce({ error: { code: "WORKSPACE_FILE_STALE", message: "stale" } })
			.mockResolvedValue({ data: { ...detail, content: "mine", fileFingerprint: "file-3" } });
		const fingerprints = () => putMock.mock.calls.map(([, options]) => options.body.expectedFileFingerprint);

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} hostId="cloud:org-1" initialMode="file" path="a.ts" sessionId="sess-1" split={false} />);
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		getMock.mockResolvedValue({ data: { ...detail, status: "modified", content: "the agent's", fileFingerprint: "file-2" } });
		fireEvent.change(screen.getByRole("textbox", { name: "Edit a.ts" }), { target: { value: "mine" } });
		await userEvent.click(screen.getByRole("button", { name: "Save" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("The file changed. Saving will overwrite the newer version.");
		expect(screen.getByRole("textbox", { name: "Edit a.ts" })).toHaveValue("mine");
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		fireEvent.keyDown(window, { key: "s", metaKey: true });
		expect(fingerprints()).toEqual(["file-1"]);

		await userEvent.click(screen.getByRole("button", { name: "Allow overwrite" }));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(fingerprints()).toEqual(["file-1", "file-2"]));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it.each([
		["Command+S", { metaKey: true }],
		["Control+S", { ctrlKey: true }],
	] as const)("saves a dirty editor with %s", async (_label, modifier) => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 18,
				binary: false,
				deleted: false,
				editable: true,
				content: "export const x = 1;\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
				workspaceVersion: "workspace-1",
				fileFingerprint: "file-1",
			},
		});
		putMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 1,
				size: 18,
				binary: false,
				deleted: false,
				editable: true,
				content: "export const x = 2;\n",
				contentTruncated: false,
				diff: "@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;\n",
				diffTruncated: false,
				workspaceVersion: "workspace-2",
				fileFingerprint: "file-2",
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="src/App.tsx" sessionId="sess-1" split={false} />);
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		const editor = screen.getByRole("textbox", { name: "Edit src/App.tsx" });
		await userEvent.clear(editor);
		await userEvent.type(editor, "export const x = 2;\n");
		fireEvent.keyDown(window, { key: "s", ...modifier });

		await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
		expect(screen.queryByRole("textbox", { name: "Edit src/App.tsx" })).not.toBeInTheDocument();
	});

	it("anchors whole-file feedback below the focused header", async () => {
		const model = noopAnnotation();
		model.targets = [{ path: "src/App.tsx", side: "file", scope: "combined", surface: "focused" }];
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "src/App.tsx",
				status: "modified",
				additions: 1,
				deletions: 0,
				size: 18,
				binary: false,
				deleted: false,
				content: "export const x = 1;\n",
				contentTruncated: false,
				diff: "@@ -0,0 +1,1 @@\n+export const x = 1;\n",
				diffTruncated: false,
				workspaceVersion: "workspace-1",
				fileFingerprint: "file-1",
			},
		});

		renderWithQuery(<FileContentPane annotation={model} path="src/App.tsx" sessionId="sess-1" split={false} />);

		const composer = await screen.findByRole("textbox", { name: /Feedback for src\/App\.tsx/ });
		// In the page flow right under the sticky toolbar, not floating over the code.
		expect(composer.closest(".absolute")).toBeNull();
		expect(screen.getByRole("navigation", { name: "File path" }).closest(".sticky")?.nextElementSibling).toContainElement(composer);
	});

	it("loads the PR before revision when opening the complete view of a deleted file", async () => {
		getMock.mockImplementation(async (path: string) => path.endsWith("/revision") ? {
			data: {
				sessionId: "sess-1",
				path: "removed.txt",
				side: "before",
				revision: "old-1",
				workspaceVersion: "workspace-1",
				size: 12,
				exists: true,
				binary: false,
				truncated: false,
				content: "removed text\n",
			},
		} : {
			data: {
				sessionId: "sess-1",
				path: "removed.txt",
				status: "deleted",
				additions: 0,
				deletions: 1,
				size: 12,
				binary: false,
				deleted: true,
				content: "",
				contentTruncated: false,
				diff: "@@ -1,1 +0,0 @@\n-removed text\n",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="removed.txt" sessionId="sess-1" source={{ kind: "pull_request", number: 42, url: "https://example.test/acme/repo/pull/42", label: "PR #42 · files" }} split={false} />);
		await userEvent.click(await screen.findByRole("tab", { name: "File" }));

		expect(await screen.findByText("removed text")).toBeInTheDocument();
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/pr/{prNumber}/file/revision", expect.objectContaining({
			params: expect.objectContaining({ path: { sessionId: "sess-1", prNumber: 42 }, query: expect.objectContaining({ path: "removed.txt", side: "before", sourceUrl: "https://example.test/acme/repo/pull/42" }) }),
		}));
	});

	it("reads one PR commit's file and revision when a commit is picked", async () => {
		getMock.mockImplementation(async (path: string) => path.endsWith("/revision") ? {
			data: { sessionId: "sess-1", path: "README.md", side: "after", revision: "after-1", size: 2000000, exists: true, binary: false, truncated: false, content: "complete commit content\n" },
		} : {
			data: { sessionId: "sess-1", path: "README.md", status: "modified", additions: 1, deletions: 1, size: 2000000, binary: false, deleted: false, content: "", contentTruncated: true, diff: "@@ -1 +1 @@\n-hello\n+first\n", diffTruncated: false, historical: true },
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} commitSha="abc123" initialMode="file" path="README.md" sessionId="sess-1" source={{ kind: "pull_request", number: 42, url: "https://example.test/acme/repo/pull/42", label: "PR #42 · files" }} split={false} />);

		expect(await screen.findByText("complete commit content")).toBeInTheDocument();
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/pr/{prNumber}/file", expect.objectContaining({
			params: expect.objectContaining({ query: expect.objectContaining({ commitSha: "abc123", path: "README.md" }) }),
		}));
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/pr/{prNumber}/file/revision", expect.objectContaining({
			params: expect.objectContaining({ query: expect.objectContaining({ commitSha: "abc123", path: "README.md", side: "after" }) }),
		}));
	});

	it("loads the PR after revision for a truncated file", async () => {
		getMock.mockImplementation(async (path: string) => path.endsWith("/revision") ? {
			data: {
				sessionId: "sess-1",
				path: "large.txt",
				side: "after",
				revision: "head-1",
				size: 2000000,
				exists: true,
				binary: false,
				truncated: false,
				content: "complete pull request content\n",
			},
		} : {
			data: {
				sessionId: "sess-1",
				path: "large.txt",
				status: "modified",
				additions: 1,
				deletions: 1,
				size: 2000000,
				binary: false,
				deleted: false,
				content: "",
				contentTruncated: true,
				diff: "@@ -1 +1 @@\n-old\n+new\n",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="file" path="large.txt" sessionId="sess-1" source={{ kind: "pull_request", number: 42, url: "https://example.test/acme/repo/pull/42", label: "PR #42 · files" }} split={false} />);

		expect(await screen.findByText("complete pull request content")).toBeInTheDocument();
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/pr/{prNumber}/file/revision", expect.objectContaining({
			params: expect.objectContaining({ query: expect.objectContaining({ path: "large.txt", side: "after", sourceUrl: "https://example.test/acme/repo/pull/42" }) }),
		}));
	});

	it("shows the first part of a file cut short, and never opens it for editing", async () => {
		getMock.mockImplementation(async (path: string) => ({
			data: path.endsWith("/revision")
				? { sessionId: "sess-1", path: "big.txt", side: "after", revision: "r-1", size: 9_000_000, exists: true, binary: false, truncated: true, content: "first line\nunfinished li" }
				: { sessionId: "sess-1", path: "big.txt", status: "unmodified", additions: 0, deletions: 0, size: 9_000_000, binary: false, deleted: false, content: "first", contentTruncated: true, editable: true, fileFingerprint: "f-1", workspaceVersion: "file-only", diff: "", diffTruncated: false },
		}));

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialEditing initialMode="file" path="big.txt" sessionId="sess-1" split={false} />);

		expect(await screen.findByText("first line")).toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("Showing the first 11 B of 9000000 B.");
		// The daemon refuses a live read that sends the file's own version as the workspace's.
		for (const [, options] of getMock.mock.calls.filter(([route]) => route.endsWith("/revision"))) expect(options.params.query.workspaceVersion).toBeUndefined();
		expect(screen.queryByRole("button", { name: "Edit file" })).toBeNull();
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("falls back to current content when a changed extensionless file has no renderable diff", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				path: "build",
				status: "modified",
				additions: 0,
				deletions: 0,
				size: 24,
				binary: false,
				deleted: false,
				content: "#!/usr/bin/env bash\necho ok\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="build" sessionId="sess-1" split={false} />);

		expect(await screen.findByText(/echo ok/)).toBeInTheDocument();
	});

	it("shows a retryable error instead of a blank pane when a successful response has no body", async () => {
		getMock.mockResolvedValue({ data: undefined });

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="README.md" sessionId="sess-1" split={false} />);

		expect(await screen.findByText("Unable to load workspace file")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
	});

	it.each([403, 404])("keeps a file during a failed refresh until a %i response", async (status) => {
		getMock.mockResolvedValue({ data: { sessionId: "sess-1", path: "file.txt", status: "unmodified", content: "cached", diff: "", size: 6 } });
		const { client } = renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="file.txt" sessionId="sess-1" split={false} />);
		await screen.findByText("cached");
		const refresh = () => client.invalidateQueries({ queryKey: ["session-workspace-file"] });
		getMock.mockRejectedValue(new Error("offline"));
		await act(refresh);
		await screen.findByText("offline");
		expect(screen.getByText("cached")).toBeInTheDocument();
		getMock.mockResolvedValue({ error: new Error("unavailable"), response: { status } });
		await act(refresh);
		await screen.findByText("unavailable");
		expect(screen.queryByText("cached")).not.toBeInTheDocument();
	});

	it("shows a retry action on load failure and refetches on click", async () => {
		getMock.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({
			data: {
				sessionId: "sess-1",
				path: "README.md",
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 10,
				binary: false,
				deleted: false,
				content: "recovered\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});

		renderWithQuery(<FileContentPane annotation={noopAnnotation()} path="README.md" sessionId="sess-1" split={false} />);

		expect(await screen.findByText("boom")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(screen.getByText("recovered")).toBeInTheDocument());
	});
	describe("remembers the display mode per session and file", () => {
		const markdown = (sessionId: string, path: string) => ({
			data: {
				sessionId,
				path,
				status: "unmodified",
				additions: 0,
				deletions: 0,
				size: 8,
				binary: false,
				deleted: false,
				content: "# Hello\n",
				contentTruncated: false,
				diff: "",
				diffTruncated: false,
			},
		});
		const pane = (sessionId: string, path: string, requestKey = 1) => (
			<FileContentPane annotation={noopAnnotation()} initialMode="file" initialRequestKey={requestKey} path={path} rememberDisplayMode sessionId={sessionId} split={false} />
		);
		const richPreviewTab = () => screen.findByRole("tab", { name: "Rich preview" });

		beforeEach(() => {
			getMock.mockImplementation(async (_route: string, init: { params: { path: { sessionId: string }; query: { path: string } } }) =>
				markdown(init.params.path.sessionId, init.params.query.path));
		});

		it("keeps Rich preview when the pane unmounts and comes back", async () => {
			const first = renderWithQuery(pane("sess-1", "README.md"));
			await userEvent.click(await richPreviewTab());
			expect(await screen.findByRole("heading", { name: "Hello" })).toBeInTheDocument();
			first.unmount();

			renderWithQuery(pane("sess-1", "README.md"));
			expect(await richPreviewTab()).toHaveAttribute("aria-selected", "true");
			expect(await screen.findByRole("heading", { name: "Hello" })).toBeInTheDocument();
		});

		it("keeps Rich preview after switching to another session and back", async () => {
			const view = renderWithQuery(pane("sess-1", "README.md"));
			await userEvent.click(await richPreviewTab());
			expect(await richPreviewTab()).toHaveAttribute("aria-selected", "true");

			view.rerender(<QueryClientProvider client={new QueryClient()}><TooltipProvider>{pane("sess-2", "docs/guide.md")}</TooltipProvider></QueryClientProvider>);
			expect(await screen.findByRole("tab", { name: "File" })).toHaveAttribute("aria-selected", "true");

			view.rerender(<QueryClientProvider client={new QueryClient()}><TooltipProvider>{pane("sess-1", "README.md")}</TooltipProvider></QueryClientProvider>);
			expect(await richPreviewTab()).toHaveAttribute("aria-selected", "true");
		});

		it("does not carry the mode over to the same path in another session", async () => {
			const first = renderWithQuery(pane("sess-1", "README.md"));
			await userEvent.click(await richPreviewTab());
			first.unmount();

			renderWithQuery(pane("sess-2", "README.md"));
			expect(await screen.findByRole("tab", { name: "File" })).toHaveAttribute("aria-selected", "true");
		});

		it("leaves panes that do not opt in unchanged", async () => {
			getMock.mockResolvedValue({
				data: {
					sessionId: "sess-1", path: "README.md", status: "modified", additions: 1, deletions: 0, size: 8,
					binary: false, deleted: false, content: "# Hello\n", contentTruncated: false,
					diff: "@@ -0,0 +1,1 @@\n+# Hello\n", diffTruncated: false,
				},
			});
			// Centre tab, request #1: switched to Rich preview.
			const centre = renderWithQuery(pane("sess-1", "README.md", 1));
			await userEvent.click(await richPreviewTab());
			centre.unmount();

			// The maximized Files panel keeps its own request numbers and does not
			// opt in, so its explicit diff request #1 still opens as a diff.
			renderWithQuery(<FileContentPane annotation={noopAnnotation()} initialMode="diff" initialRequestKey={1} path="README.md" sessionId="sess-1" split={false} />);
			expect(await screen.findByRole("tab", { name: "Diff" })).toHaveAttribute("aria-selected", "true");
			// Nor does it record its own picks over the centre tab's.
			await userEvent.click(screen.getByRole("tab", { name: "File" }));
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.fileDisplayModes?.["README.md"]).toEqual({ mode: "rendered", requestKey: 1 });
		});

		it("does not carry an unsaved edit into another session's file at the same path", async () => {
			getMock.mockImplementation(async (_route: string, init: { params: { path: { sessionId: string } } }) => ({
				data: {
					sessionId: init.params.path.sessionId, path: "README.md", status: "unmodified", additions: 0, deletions: 0, size: 8,
					binary: false, deleted: false, editable: true, content: "# Hello\n", contentTruncated: false, diff: "", diffTruncated: false,
					workspaceVersion: "workspace-1", fileFingerprint: "file-1",
				},
			}));
			const view = renderWithQuery(pane("sess-1", "README.md"));
			await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
			expect(screen.getByRole("textbox", { name: "Edit README.md" })).toBeInTheDocument();

			view.rerender(<QueryClientProvider client={new QueryClient()}><TooltipProvider>{pane("sess-2", "README.md")}</TooltipProvider></QueryClientProvider>);
			expect(await screen.findByRole("button", { name: "Edit file" })).toBeInTheDocument();
			expect(screen.queryByRole("textbox", { name: "Edit README.md" })).not.toBeInTheDocument();
		});

		it("lets a new open request choose its own mode", async () => {
			const first = renderWithQuery(pane("sess-1", "README.md", 1));
			await userEvent.click(await richPreviewTab());
			first.unmount();

			renderWithQuery(pane("sess-1", "README.md", 2));
			expect(await screen.findByRole("tab", { name: "File" })).toHaveAttribute("aria-selected", "true");
		});
	});
});


it("resumes annotation readiness when Retry succeeds after the initial refresh fails", async () => {
	const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
	const detail={sessionId:"sess-1",path:"src/retry.ts",status:"modified",content:"captured();",size:11,binary:false,deleted:false,contentTruncated:false,diff:"",diffTruncated:false};
	let failing=true;
	getMock.mockImplementation(async(path:string)=>failing?{error:{message:"temporary failure"}}:{data:path.endsWith("/revision")?{exists:true,binary:false,truncated:false,content:detail.content,size:11,revision:"fresh"}:detail});
	const range={requestKey:10,side:"file" as const,line:1,endLine:1,lines:[{kind:"context" as const,oldNo:1,newNo:1,text:"captured();"}]};
	renderWithQuery(<FileContentPane annotation={noopAnnotation()} sessionId="sess-1" path="src/retry.ts" split={false} initialMode="file" annotationRange={range}/>);
	const retry=await screen.findByRole("button",{name:"Retry"});
	failing=false;
	await userEvent.click(retry);
	await waitFor(()=>expect(screen.getByText("captured();")).toHaveAttribute("data-annotation-ready","true"));
	client.clear();
});

it("waits for fresh content on an annotation open instead of verifying cached rows", async () => {
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const old={sessionId:"sess-1",path:"src/demo.ts",status:"modified",content:"cached row",size:10,binary:false,deleted:false,contentTruncated:false,diff:"",diffTruncated:false,fileFingerprint:"old"};
 getMock.mockImplementation(async (path:string)=>({data:path.endsWith("/revision")?{exists:true,binary:false,truncated:false,content:old.content,size:10,revision:"old"}:old}));
 const panel=(range?:import("../../shared/chat-file-reference").FileAnnotationRange)=><QueryClientProvider client={client}><TooltipProvider><FileContentPane annotation={noopAnnotation()} sessionId="sess-1" path="src/demo.ts" split={false} initialMode="file" annotationRange={range}/></TooltipProvider></QueryClientProvider>;
 const view=render(panel());
 await screen.findByText("cached row");
 const pending:Array<()=>void>=[];
 getMock.mockImplementation((path:string)=>new Promise(resolve=>pending.push(()=>resolve({data:path.endsWith("/revision")?{exists:true,binary:false,truncated:false,content:"captured();",size:11,revision:"fresh"}:{...old,content:"captured();",size:11,fileFingerprint:"fresh"}}))));
 const range={requestKey:9,side:"file" as const,line:2,endLine:2,lines:[{kind:"context" as const,oldNo:2,newNo:2,text:"captured();"}]};
 view.rerender(panel(range));
 await waitFor(()=>expect(pending.length).toBeGreaterThan(0));
 expect(screen.getByText("cached row")).toHaveAttribute("data-annotation-ready","false");
 await act(async()=>{for(const finish of pending)finish()});
 await waitFor(()=>expect(screen.getByText("captured();")).toHaveAttribute("data-annotation-ready","true"));
});


it("offers Retry when only the live revision fails during annotation navigation", async () => {
 const detail={sessionId:"sess-1",path:"src/revision.ts",status:"modified",content:"captured();",size:11,binary:false,deleted:false,contentTruncated:false,diff:"",diffTruncated:false};
 let failing=true;
 getMock.mockImplementation(async(path:string)=>path.endsWith("/revision")
  ? failing?{error:new Error("revision failed"),response:{status:422}}:{data:{exists:true,binary:false,truncated:false,content:detail.content,size:11,revision:"fresh"}}
  :{data:detail});
 const range={requestKey:21,side:"file" as const,line:1,endLine:1,lines:[{kind:"context" as const,oldNo:1,newNo:1,text:"captured();"}]};
 renderWithQuery(<FileContentPane annotation={noopAnnotation()} sessionId="sess-1" path={detail.path} split={false} initialMode="file" annotationRange={range}/>);
 const retry=await screen.findByRole("button",{name:"Retry"});
 expect(screen.getByText("revision failed")).toBeInTheDocument();
 expect(retry.closest('[data-file-annotation-retry]')).toHaveAttribute("data-file-annotation-retry","21");
 failing=false;await userEvent.click(retry);
 await waitFor(()=>expect(screen.getByText("captured();")).toHaveAttribute("data-annotation-ready","true"));
});
