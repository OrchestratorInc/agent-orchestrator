import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { artifactDraftKeys, discardArtifactDraft, keepArtifactDraft } from "../stores/artifact-drafts-store";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "../lib/bridge";
import { apiClient } from "../lib/api-client";
import { isMacPlatform } from "../lib/platform";

// The zoom chord is Cmd on macOS and Ctrl elsewhere, never both, as in the app menu.
const primaryModifier = () => (isMacPlatform() ? { metaKey: true } : { ctrlKey: true });
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { SessionArtifact, WorkspaceSession } from "../types/workspace";
import { AppBrowserLinkContext } from "./AppLink";
import { initialArtifactsView, SessionArtifactsView, useFullscreenArtifact } from "./SessionArtifactsView";
import { TooltipProvider } from "./ui/tooltip";

// The signed-in person's control-plane user ID: only a cloud session's creator shares its files.
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => "me-1" }));
// Sessions here are chats, whose chat box is beside their artifacts, unless a test says otherwise.
const chatComposer = vi.hoisted(() => ({ open: true }));
vi.mock("../lib/chat-context-bus", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/chat-context-bus")>()), useHasChatSurface: () => chatComposer.open }));

// Share is offered only where the control plane serves share links.
vi.mock("../hooks/useSettings", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useSettings")>();
	return {
		...actual,
		useSettings: (...args: Parameters<typeof actual.useSettings>) => {
			const result = actual.useSettings(...args);
			return { ...result, settings: { ...result.settings, cloudControlPlaneUrl: "https://cp.test" } as NonNullable<typeof result.settings> };
		},
	};
});

// An HTML page larger than the artifact text read cap (256 KB): it renders as a page, but its source cannot be read.
const BIG_PAGE = vi.hoisted(() => ({
	kind: "html" as const,
	name: "big.html",
	path: "big.html",
	previewUrl: "http://artifact.localhost/big.html",
	rawUrl: "http://artifact.localhost/big.html?raw=true",
	inlineUrl: "http://ao-inline-artifact.sess-1.localhost/big.html",
	size: 554_177,
	updatedAt: "2026-09-24T00:00:00Z",
	registered: true,
}));
// A page the agent grows past the cap: its later reads are cut short.
const growingPage = vi.hoisted(() => ({ overCap: false }));
const listCommentsMock = vi.hoisted(() => vi.fn());
const { artifactFileChangesMock, capturedSave, cloudAccessMock, createArtifactAccessMock, deleteArtifactMock, deleteCloudArtifactMock, listArtifactsMock, openPreviewMock, saveCloudArtifactMock, sendSessionMessageMock } = vi.hoisted(() => ({
	artifactFileChangesMock: vi.fn(),
	capturedSave: { current: undefined as ((input: { content: string; expectedFileFingerprint: string; path: string }) => Promise<unknown>) | undefined },
	saveCloudArtifactMock: vi.fn(),
	cloudAccessMock: vi.fn(),
	createArtifactAccessMock: vi.fn(),
	listArtifactsMock: vi.fn(),
	deleteCloudArtifactMock: vi.fn(),
	sendSessionMessageMock: vi.fn(),
	deleteArtifactMock: vi.fn(),
	openPreviewMock: vi.fn(),
}));

vi.mock("../hooks/useSessionWorkspaceFiles", () => ({
	CloudArtifactAccessError: class extends Error {},
	CLOUD_TEXT_ARTIFACT: /\.(md|markdown|txt|html?)$/i,
	deleteSessionArtifactFile: deleteArtifactMock,
	sessionArtifactFileQueryOptions: (sessionId: string, path: string) => ({
		queryKey: ["artifact-file", sessionId, path],
		queryFn: async () => (/\.(png|zip)$/.test(path)
			? { binary: true, content: "" }
			// Over the text read cap: the read stops early, and its byte count is
			// what arrived by then (here 288 KB), not the file's size.
			: path === BIG_PAGE.path || (path === "grows.html" && growingPage.overCap)
				? { content: "", contentTruncated: true, editable: false, fileFingerprint: "", size: 294_912 }
				: { content: `contents of ${path}`, editable: true, fileFingerprint: "fingerprint" }),
	}),
}));
vi.mock("../hooks/useArtifactFileChanges", () => ({ useArtifactFileChanges: artifactFileChangesMock }));
const { hostServesMediaVersionsMock } = vi.hoisted(() => ({ hostServesMediaVersionsMock: vi.fn(() => false) }));
vi.mock("../hooks/useArtifactVersions", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useArtifactVersions")>()),
	useHostServesMediaVersions: hostServesMediaVersionsMock,
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: {
			sendSessionMessage: sendSessionMessageMock,
			deleteSessionArtifact: deleteCloudArtifactMock,
			saveSessionArtifact: saveCloudArtifactMock,
			listSessionArtifacts: listArtifactsMock,
			createSessionArtifactAccess: createArtifactAccessMock,
			listArtifactShareComments: listCommentsMock,
		},
		ready: true,
		baseUrl: "https://cp.test",
		userId: "u-1",
	}),
}));
// These tests are about the live preview a card draws before it is cached; the cached image path has its own tests.
vi.mock("./ArtifactSnapshotThumbnail", async () => {
	const { ArtifactThumbnail } = await import("./ArtifactThumbnail");
	return { ArtifactSnapshotThumbnail: ArtifactThumbnail };
});
vi.mock("./ArtifactFileView", async () => {
	const { useArtifactOverlay } = await import("./artifact-comments/artifact-overlay");
	const { useArtifactBar } = await import("./artifact-comments/artifact-bar");
	// Whether the file view may put its threads in the viewer's bar.
	const BarProbe = () => <span data-bar={useArtifactBar() ? "true" : "false"} data-testid="bar-probe" />;
	return {
	ArtifactFileView: ({ active = true, canSend = true, cloud, commentsElsewhere, feedbackRequestKey, initialEditing, noFeedback, onEditingChange, path, publishedSlug, rawUrl, readOnly, save, sendMessage }: { active?: boolean; canSend?: boolean; cloud?: boolean; commentsElsewhere?: boolean; noFeedback?: boolean; publishedSlug?: string | null; feedbackRequestKey?: number; initialEditing?: boolean; onEditingChange?: (editing: boolean) => void; path: string; rawUrl?: string; readOnly?: boolean; save?: typeof capturedSave.current; sendMessage?: (message: string) => Promise<void> }) => (capturedSave.current = save,
		<div data-active={active ? "true" : "false"} data-editing={initialEditing ? "true" : "false"} data-cloud={cloud ? "true" : ""} data-feedback-key={feedbackRequestKey ?? ""} data-published-slug={publishedSlug ?? ""} data-comments-elsewhere={commentsElsewhere ? "true" : "false"} data-can-send={String(canSend)} data-no-feedback={String(Boolean(noFeedback))} data-raw-url={rawUrl ?? ""} data-read-only={readOnly ? "true" : "false"} data-saves={save ? "true" : "false"} data-artifact-scroll="" data-testid="artifact-view" data-overlay={useArtifactOverlay().container === document.body ? "window" : "frame"}>
			{`viewer:${path}`}
			<BarProbe />
			<button type="button" onClick={() => onEditingChange?.(true)}>start editing</button>
			<button type="button" onClick={() => onEditingChange?.(false)}>stop editing</button>
			<input aria-label="unsent note" type="checkbox" />
			{sendMessage ? <button type="button" onClick={() => void sendMessage("looks good")}>send feedback</button> : null}
		</div>
	),
	};
});
vi.mock("./CloudArtifactFrame", () => ({
	CloudArtifactFrame: ({ url, source, onAccessRefused, onNavigate }: { url: string; source?: string; onAccessRefused?: () => void; onNavigate?: (path: string) => void }) => (
		<div data-source={source ?? "cloud"} data-testid="cloud-frame">
			{url}
			<button type="button" onClick={onAccessRefused}>refuse</button>
			<button type="button" onClick={() => onNavigate?.("docs/notes.md")}>open notes</button>
			<button type="button" onClick={() => onNavigate?.("assets/logo.png")}>open asset</button>
		</div>
	),
}));
vi.mock("../hooks/useCloudArtifacts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useCloudArtifacts")>()),
	useCloudArtifactAccess: cloudAccessMock,
}));

// The published page, framed from its share host: a plain frame naming its link.
vi.mock("./SharedArtifactFrame", () => ({
	SharedArtifactFrame: ({ linkId, onShown, title }: { linkId: string; onShown?: () => void; title: string }) => (
		<>
			<iframe data-link-id={linkId} data-testid="published-frame" title={title} />
			{/* jsdom loads a frame with no src at once; the test says when the page has loaded. */}
			<button onClick={onShown} type="button">mock: page loaded</button>
		</>
	),
}));

const shareAccessMock = vi.hoisted(() => ({ current: new Map<string, "restricted" | "anyone">() }));
vi.mock("./ShareArtifactPopover", async (importOriginal) => ({
	...(await importOriginal<typeof import("./ShareArtifactPopover")>()),
	useReconciledShareLinks: () => shareAccessMock.current,
}));

const artifacts: SessionArtifact[] = [
	{ kind: "markdown", name: "notes.md", path: "notes.md", size: 12, updatedAt: "2026-09-22T00:00:00Z", registered: true },
	{ kind: "html", name: "report.html", path: "report.html", previewUrl: "http://artifact.localhost/report.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/report.html", size: 20, updatedAt: "2026-09-23T00:00:00Z", registered: true },
	{ kind: "file", name: "plan.md", path: "reports/plan.md", size: 20, updatedAt: "2026-09-21T00:00:00Z", registered: true },
];

function session(artifactFiles: SessionArtifact[] = artifacts): WorkspaceSession {
	return { id: "sess-1", artifactFiles } as WorkspaceSession;
}

function renderView(ui: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrap = (node: ReactNode) => (
		<QueryClientProvider client={client}>
			<TooltipProvider>{node}</TooltipProvider>
		</QueryClientProvider>
	);
	const view = render(wrap(ui));
	return { ...view, client, rerender: (next: ReactNode) => view.rerender(wrap(next)) };
}

const CLOUD_ROOT = "https://cp.test/api/cloud/v1/artifact-files/token/";

function cloudSession(): WorkspaceSession {
	return {
		id: "cloud-1",
		cloud: { orgId: "org-1" },
		artifactFiles: [
			{ kind: "html", name: "report.html", path: "report.html", size: 20, updatedAt: "2026-09-23T00:00:00Z", registered: true },
			{ kind: "markdown", name: "notes.md", path: "docs/notes.md", size: 12, updatedAt: "2026-09-22T00:00:00Z", registered: true },
		],
	} as WorkspaceSession;
}

beforeEach(() => {
	// The view remembers how each session left it; every test starts with none.
	useUiStore.setState({ inspectorSessions: {} });
	vi.stubGlobal("IntersectionObserver", class {
		constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
		observe() { this.callback([{ isIntersecting: true }]); }
		disconnect() {}
	});
});
afterEach(() => vi.unstubAllGlobals());

describe("SessionArtifactsView for a cloud session", () => {
	beforeEach(() => {
		openPreviewMock.mockReset();
		cloudAccessMock.mockReset().mockReturnValue({ data: CLOUD_ROOT, isError: false, refetch: vi.fn() });
		sendSessionMessageMock.mockReset().mockResolvedValue({});
	});

	it("lists the session's artifacts two to a row without repeating the session name", () => {
		const current = cloudSession();
		current.title = "Quarterly planning";
		current.artifactFiles = [
			{ kind: "markdown", name: "plan.md", path: "plan.md", size: 20, updatedAt: "2026-09-23T00:00:00Z" },
			{ kind: "markdown", name: "notes.md", path: "notes.md", size: 20, updatedAt: "2026-09-22T00:00:00Z" },
		];
		renderView(<SessionArtifactsView session={current} />);

		const gallery = screen.getAllByRole("listitem")[0]!.closest("ul")!;
		expect(gallery).toHaveClass("grid-cols-2");
		expect(within(gallery).getAllByRole("listitem")).toHaveLength(2);
		expect(within(gallery).queryByText("Quarterly planning")).not.toBeInTheDocument();
	});

	it("previews metadata-only HTML in the session gallery with at most four live pages", async () => {
		const current = cloudSession();
		current.artifactFiles = Array.from({ length: 6 }, (_, index) => ({
			kind: "html",
			name: `page-${index}.html`,
			path: `page-${index}.html`,
			size: 20,
			updatedAt: "2026-09-23T00:00:00Z",
		}));
		renderView(<SessionArtifactsView session={current} />);

		expect(await screen.findAllByTestId("cloud-frame")).toHaveLength(4);
		expect(screen.getAllByTitle("No preview available")).toHaveLength(2);
	});

	it("gives a cloud session's videos no live preview slot", async () => {
		const current = cloudSession();
		current.artifactFiles = ["a.mp4", "b.mp4", "c.mp4", "d.mp4", "page.html"].map((name, index) => ({ kind: name.endsWith(".html") ? "html" : "file", name, path: name, size: 20, updatedAt: `2026-09-23T00:0${9 - index}:00Z` }));
		const { container } = renderView(<SessionArtifactsView session={current} />);

		expect(await screen.findAllByTestId("cloud-frame")).toHaveLength(1);
		expect(container.querySelector("video")).toBeNull();
	});

	it("adds a note on an unpublished html artifact to the chat box, sending nothing to the worker", async () => {
		const key = artifactCommentsKey("cloud-1", "report.html");
		try {
			renderView(<SessionArtifactsView session={cloudSession()} />);
			await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
			// The file's actions are in its name menu.
			await userEvent.click(screen.getByRole("button", { name: "report.html" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Add feedback" }));
			await userEvent.type(screen.getByRole("textbox"), "make the chart wider");
			// Enter leaves the note on the file as a thread; nothing goes to the chat box or the worker.
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map(({ place, comments }) => ({ place, body: comments[0]!.body }))).toEqual([{ place: { kind: "file" }, body: "make the chart wider" }]));
			expect(useArtifactCommentsStore.getState().pending[key]?.comments).toEqual([]);
			expect(useArtifactCommentsStore.getState().pending[key]).toMatchObject({ sessionId: "cloud-1", path: "report.html", name: "report.html" });
			await waitFor(() => expect(screen.queryByTestId("artifact-note-box")).not.toBeInTheDocument());
			expect(sendSessionMessageMock).not.toHaveBeenCalled();

			// Opened again, it has no place on the page: its thread sits above the bar, where the threads join the zoom controls.
			act(() => useArtifactCommentsStore.getState().setShown({ key, id: useArtifactCommentsStore.getState().pending[key]!.threads![0]!.id }));
			const bar = screen.getByRole("group", { name: "Zoom" });
			expect(bar).toHaveClass("bottom-3");
			expect(bar).toContainElement(screen.getByTestId("local-threads-footer"));
			// The threads list ahead of the zoom controls, Send in chat after them.
			expect(within(bar).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Review", "Zoom out", "Reset zoom", "Zoom in", "Send 1 in chat"]);
			expect(bar).toHaveAttribute("data-state", "visible");
			expect((await screen.findByTestId("local-thread-card")).closest(".bottom-14")).not.toBeNull();
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
		}
	});

	it("opens html feedback when it was requested", async () => {
		renderView(<SessionArtifactsView request={{ feedback: true, key: 3, path: "report.html" }} session={cloudSession()} />);

		expect(await screen.findByRole("textbox")).toBeInTheDocument();
	});

	it("sends feedback on a markdown artifact to the worker through the control plane", async () => {
		renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.click(screen.getByRole("button", { name: "send feedback" }));

		expect(sendSessionMessageMock).toHaveBeenCalledWith("org-1", "cloud-1", { text: "looks good" });
	});

	it("opens a shown note of a local html page over the page once, with the hidden file view taking none", async () => {
		const key = artifactCommentsKey("sess-1", "report.html");
		const id = useArtifactCommentsStore.getState().addThread(key, { sessionId: "sess-1", path: "report.html", name: "report.html" }, { place: { kind: "file" }, body: "Round these" });
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			// The file view under the page keeps no second box: two would open and close each other.
			expect(await screen.findByTestId("artifact-view")).toHaveAttribute("data-comments-elsewhere", "true");
			act(() => useArtifactCommentsStore.getState().setShown({ key, id }));
			const cards = await screen.findAllByTestId("local-thread-card");
			expect(cards).toHaveLength(1);
			expect(within(cards[0]!).getByText("Round these")).toBeInTheDocument();
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
		}
	});

	it("takes new comments on an archived session's registered html page, sending none to its finished worker", async () => {
		const key = artifactCommentsKey("cloud-1", "report.html");
		const id = useArtifactCommentsStore.getState().addThread(key, { sessionId: "cloud-1", path: "report.html", name: "report.html" }, { place: { kind: "file" }, body: "Left over" });
		useArtifactCommentsStore.getState().setShown({ key, id });
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={{ ...cloudSession(), isTerminated: true }} />);
			expect(await screen.findByTestId("cloud-frame")).toBeInTheDocument();
			// Its thread stays, with no session to send it to.
			expect(within(await screen.findByTestId("local-thread-card")).getByText("Left over")).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Send 1 in chat" })).toBeDisabled();
			await userEvent.click(screen.getByRole("button", { name: "report.html" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Add feedback" }));
			await userEvent.type(await screen.findByRole("textbox", { name: /^Feedback for report\.html/ }), "Shorter title");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]?.threads?.map((thread) => thread.comments[0]!.body)).toEqual(["Left over", "Shorter title"]));
			expect(useArtifactCommentsStore.getState().pending[key]?.comments).toEqual([]);
			expect(sendSessionMessageMock).not.toHaveBeenCalled();
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
		}
	});

	it("frames an html artifact from its access URL instead of the Browser panel", async () => {
		renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));

		expect(screen.getByTestId("cloud-frame")).toHaveTextContent(`${CLOUD_ROOT}report.html?v=2026-09-23T00%3A00%3A00Z`);
		expect(openPreviewMock).not.toHaveBeenCalled();
	});

	it("reloads an open html artifact when the file changes", async () => {
		const { rerender } = renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));

		const changed = cloudSession();
		changed.artifactFiles = changed.artifactFiles!.map((file) => (file.path === "report.html" ? { ...file, updatedAt: "2026-09-24T00:00:00Z" } : file));
		rerender(<SessionArtifactsView session={changed} />);

		expect(screen.getByTestId("cloud-frame")).toHaveTextContent(`${CLOUD_ROOT}report.html?v=2026-09-24T00%3A00%3A00Z`);
	});

	it("keeps an open file's URL while the access prefix is refreshed", async () => {
		const { rerender } = renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		cloudAccessMock.mockReturnValue({ data: "https://cp.test/api/cloud/v1/artifact-files/fresh/", isError: false, refetch: vi.fn() });
		rerender(<SessionArtifactsView session={cloudSession()} />);

		expect(screen.getByTestId("cloud-frame")).toHaveTextContent(`${CLOUD_ROOT}report.html`);
	});

	it("takes a fresh access prefix after the open file's link was refused", async () => {
		const refetch = vi.fn();
		cloudAccessMock.mockReturnValue({ data: CLOUD_ROOT, isError: false, refetch });
		const { rerender } = renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		await userEvent.click(screen.getByRole("button", { name: "refuse" }));
		expect(refetch).toHaveBeenCalled();
		const fresh = "https://cp.test/api/cloud/v1/artifact-files/fresh/";
		cloudAccessMock.mockReturnValue({ data: fresh, isError: false, refetch });
		rerender(<SessionArtifactsView session={cloudSession()} />);

		expect(screen.getByTestId("cloud-frame")).toHaveTextContent(`${fresh}report.html`);
	});

	it("offers a retry when the access prefix cannot be fetched", async () => {
		const refetch = vi.fn();
		cloudAccessMock.mockReturnValue({ data: undefined, isError: true, refetch });
		renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		await userEvent.click(screen.getByRole("button", { name: /retry/i }));

		expect(refetch).toHaveBeenCalled();
	});

	it("opens a markdown artifact in the viewer through the cloud fetch", async () => {
		renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));

		const viewer = screen.getByTestId("artifact-view");
		expect(viewer).toHaveAttribute("data-cloud", "true");
		expect(viewer).toHaveAttribute("data-raw-url", `${CLOUD_ROOT}docs/notes.md?v=2026-09-22T00%3A00%3A00Z`);
	});

	it("says when the files cannot be reached", async () => {
		cloudAccessMock.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() });
		renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));

		expect(screen.getByText("Couldn’t load this session’s artifacts. Try again.")).toBeInTheDocument();
	});

	it("names the file a framed page opened in the header", async () => {
		renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		await userEvent.click(screen.getByRole("button", { name: "open asset" }));
		expect(screen.getByRole("button", { name: "report.html" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "open notes" }));
		expect(screen.getByRole("button", { name: "notes.md" })).toBeInTheDocument();
	});

	it("downloads a cloud file from the session's current access link", async () => {
		const fetchFile = vi.spyOn(aoBridge.cloudArtifact, "fetch").mockResolvedValue(new Uint8Array([1, 2]));
		const save = vi.spyOn(aoBridge.chatImage, "save").mockResolvedValue(true);
		const session = cloudSession();
		session.artifactFiles = [{ kind: "file", name: "report.pdf", path: "report.pdf", size: 2, updatedAt: "2026-09-24T00:00:00Z" }];
		renderView(<SessionArtifactsView session={session} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.pdf/ }));
		await userEvent.click(screen.getByRole("button", { name: "report.pdf" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Download" }));

		expect(fetchFile).toHaveBeenCalledWith(`${CLOUD_ROOT}report.pdf?v=2026-09-24T00%3A00%3A00Z`);
		expect(save).toHaveBeenCalledWith({ name: "report.pdf", bytes: new Uint8Array([1, 2]) });
		fetchFile.mockRestore();
		save.mockRestore();
	});

	it("opens a cloud session's artifacts in a folder, with no terminal action", async () => {
		renderView(<SessionArtifactsView session={cloudSession()} />);
		expect(screen.getAllByRole("button", { name: /^Open in / })).toHaveLength(1);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		expect(screen.getAllByRole("menuitem", { name: /^Show in / })).toHaveLength(1);
		expect(screen.queryByRole("menuitem", { name: "Show in Terminal" })).toBeNull();
	});

	it("copies only the artifact a Show in action is for", async () => {
		createArtifactAccessMock.mockReset().mockResolvedValue({ filesPrefix: "/api/cloud/v1/artifact-files/token/", expiresAt: "2026-09-30T00:00:00Z" });
		listArtifactsMock.mockReset().mockResolvedValue({ artifacts: cloudSession().artifactFiles });
		const openFolder = vi.spyOn(aoBridge.cloudArtifact, "openFolder").mockResolvedValue(undefined);
		try {
			renderView(<SessionArtifactsView session={cloudSession()} />);
			await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
			await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
			await userEvent.click(screen.getByRole("menuitem", { name: /^Show in / }));

			await vi.waitFor(() => expect(openFolder).toHaveBeenCalledTimes(1));
			expect(openFolder).toHaveBeenCalledWith({
				sessionId: "cloud-1",
				files: [{ path: "docs/notes.md", url: `${CLOUD_ROOT}docs/notes.md?v=2026-09-22T00%3A00%3A00Z` }],
				reveal: "docs/notes.md",
			});
			expect(listArtifactsMock).not.toHaveBeenCalled();
		} finally {
			openFolder.mockRestore();
		}
	});

	it("copies every artifact when the session's folder is opened", async () => {
		createArtifactAccessMock.mockReset().mockResolvedValue({ filesPrefix: "/api/cloud/v1/artifact-files/token/", expiresAt: "2026-09-30T00:00:00Z" });
		listArtifactsMock.mockReset().mockResolvedValue({ artifacts: cloudSession().artifactFiles });
		const openFolder = vi.spyOn(aoBridge.cloudArtifact, "openFolder").mockResolvedValue(undefined);
		try {
			renderView(<SessionArtifactsView session={cloudSession()} />);
			await userEvent.click(screen.getByRole("button", { name: /^Open in / }));

			await vi.waitFor(() => expect(openFolder).toHaveBeenCalledTimes(1));
			expect(openFolder.mock.calls[0][0].files.map((file) => file.path)).toEqual(["report.html", "docs/notes.md"]);
			expect(openFolder.mock.calls[0][0].reveal).toBeUndefined();
		} finally {
			openFolder.mockRestore();
		}
	});

	it("deletes a cloud file from cloud storage and the sandbox after confirming", async () => {
		deleteCloudArtifactMock.mockReset().mockResolvedValue(undefined);
		useArtifactsViewStore.setState({ pinnedArtifactIds: [JSON.stringify(["cloud-1", "docs/notes.md"])] });
		renderView(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Delete artifact" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog).toHaveTextContent("from the session's cloud storage and from its sandbox");
		expect(deleteCloudArtifactMock).not.toHaveBeenCalled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete artifact" }));

		await vi.waitFor(() => expect(deleteCloudArtifactMock).toHaveBeenCalledWith("org-1", "cloud-1", "docs/notes.md"));
		await vi.waitFor(() => expect(useArtifactsViewStore.getState().pinnedArtifactIds).toEqual([]));
		expect(deleteArtifactMock).not.toHaveBeenCalled();
	});
});

describe("SessionArtifactsView", () => {
	beforeEach(() => {
		cloudAccessMock.mockReset().mockReturnValue({ data: undefined, isError: false, refetch: vi.fn() });
		openPreviewMock.mockReset();
		deleteArtifactMock.mockReset().mockResolvedValue(undefined);
		artifactFileChangesMock.mockReset();
	});

	it("marks each published card by who its link opens for, as on the Artifacts page", () => {
		shareAccessMock.current = new Map([["https://viewer.test/artifact/notes", "restricted"], ["https://viewer.test/artifact/report", "anyone"]]);
		const files = artifacts.map((file, index) => index === 0 ? { ...file, shareUrl: "https://viewer.test/artifact/notes" }
			: index === 1 ? { ...file, shareUrl: "https://viewer.test/artifact/report" } : file);
		renderView(<SessionArtifactsView session={session(files)} />);
		const card = (name: RegExp) => screen.getByRole("button", { name }).closest("li")!;
		const privateMark = within(card(/^notes\.md/)).getByRole("img", { name: "Shared privately" });
		expect(privateMark).toHaveClass("text-status-in-review");
		expect(privateMark.querySelector("svg")).toHaveClass("icon-link");
		const publicMark = within(card(/^report\.html/)).getByRole("img", { name: "Published" });
		expect(publicMark).toHaveClass("text-success");
		expect(publicMark.querySelector("svg")).toHaveClass("icon-globe");
		expect(within(card(/^plan\.md/)).queryByRole("img")).toBeNull();
		shareAccessMock.current = new Map();
	});

	it("marks a card by the access recorded with its link before the link list is read", () => {
		const files = artifacts.map((file, index) => index === 0 ? { ...file, shareUrl: "https://viewer.test/artifact/notes", shareAccess: "anyone" as const } : file);
		renderView(<SessionArtifactsView session={session(files)} />);
		const mark = within(screen.getByRole("button", { name: /^notes\.md/ }).closest("li")!).getByRole("img", { name: "Published" });
		expect(mark).toHaveClass("text-success");
		expect(mark.querySelector("svg")).toHaveClass("icon-globe");
	});

	it("follows an open local file's changes on disk only while it is open", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), false);

		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), true);

		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), false);
	});

	it("follows an open cloud file through its session, and a remote host's file through its host", async () => {
		const { rerender } = renderView(<SessionArtifactsView hostId="host-1" session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1", hostId: "host-1" }), true);

		rerender(<SessionArtifactsView session={cloudSession()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "cloud-1", cloud: { orgId: "org-1" } }), true);
	});

	it("lists only the registered files, and still opens another file by its link", () => {
		const files: SessionArtifact[] = [
			{ kind: "html", name: "brand.html", path: "brand.html", size: 20, updatedAt: "2026-09-23T00:00:00Z", registered: true },
			{ kind: "markdown", name: "draft.md", path: "draft.md", size: 12, updatedAt: "2026-09-24T00:00:00Z" },
			{ kind: "file", name: "a.png", path: "assets/a.png", size: 20, updatedAt: "2026-09-25T00:00:00Z" },
		];
		const { unmount } = renderView(<SessionArtifactsView session={session(files)} />);
		expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(1);
		expect(screen.getByRole("button", { name: /^brand\.html/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^draft\.md/ })).not.toBeInTheDocument();
		unmount();

		renderView(<SessionArtifactsView request={{ key: 1, path: "assets/a.png" }} session={session(files)} />);
		expect(screen.queryByText("No artifacts")).not.toBeInTheDocument();
		expect(screen.queryByRole("list")).not.toBeInTheDocument();
	});

	it("keeps a renamed file open, and opens it by a link from before the rename", () => {
		const before: SessionArtifact[] = [
			{ id: "art-1", kind: "markdown", name: "draft.md", path: "draft.md", size: 12, updatedAt: "2026-09-24T00:00:00Z", registered: true },
		];
		const after: SessionArtifact[] = [
			{ id: "art-1", kind: "markdown", name: "summary.md", path: "final/summary.md", size: 12, updatedAt: "2026-09-24T00:00:00Z", registered: true, previousPaths: ["draft.md"] },
		];
		const view = renderView(<SessionArtifactsView request={{ key: 1, path: "draft.md" }} session={session(before)} />);
		expect(screen.getByRole("button", { name: "draft.md" })).toBeInTheDocument();
		view.rerender(<SessionArtifactsView request={{ key: 1, path: "draft.md" }} session={session(after)} />);
		expect(screen.getByRole("button", { name: "summary.md" })).toBeInTheDocument();
		view.unmount();

		renderView(<SessionArtifactsView request={{ key: 2, path: "draft.md" }} session={session(after)} />);
		expect(screen.getByRole("button", { name: "summary.md" })).toBeInTheDocument();
	});

	it("keeps a page's unsent comments with it through a rename", async () => {
		// Written before AO tracked the page: kept by its path.
		const byPath = artifactCommentsKey("sess-1", "draft.html");
		useArtifactCommentsStore.getState().addThread(byPath, { sessionId: "sess-1", path: "draft.html", name: "draft.html" }, { place: { kind: "file" }, body: "Tighten the intro" });
		const after: SessionArtifact[] = [
			{ id: "art-1", kind: "html", name: "summary.html", path: "final/summary.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/final/summary.html", size: 12, updatedAt: "2026-09-25T00:00:00Z", registered: true, previousPaths: ["draft.html"] },
		];
		const byId = artifactCommentsKey("sess-1", "final/summary.html", undefined, "art-1");
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "final/summary.html" }} session={session(after)} />);
			await waitFor(() => expect(useArtifactCommentsStore.getState().pending[byId]?.threads?.map((thread) => thread.comments[0]!.body)).toEqual(["Tighten the intro"]));
			expect(useArtifactCommentsStore.getState().pending[byId]).toMatchObject({ path: "final/summary.html", name: "summary.html", artifactId: "art-1" });
			expect(useArtifactCommentsStore.getState().pending[byPath]).toBeUndefined();
			expect(await screen.findByTestId("local-artifact-comments-count")).toHaveTextContent("1");
			expect(screen.getByRole("button", { name: /Comments, 1 open$/ })).toBeInTheDocument();
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
		}
	});

	it("leaves comments on a file now at a page's old path with that file", async () => {
		// The agent renamed draft.html, then wrote a new draft.html; this comment is on the new one.
		const newcomer = artifactCommentsKey("sess-1", "draft.html");
		useArtifactCommentsStore.getState().add(newcomer, { sessionId: "sess-1", path: "draft.html", name: "draft.html" }, { place: { kind: "file" }, feedback: "On the new draft" });
		const files: SessionArtifact[] = [
			{ id: "art-1", kind: "html", name: "summary.html", path: "final/summary.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/final/summary.html", size: 12, updatedAt: "2026-09-25T00:00:00Z", registered: true, previousPaths: ["draft.html"] },
			{ kind: "html", name: "draft.html", path: "draft.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/draft.html", size: 12, updatedAt: "2026-09-26T00:00:00Z", registered: true },
		];
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "final/summary.html" }} session={session(files)} />);
			expect(await screen.findByTestId("local-artifact-comments-count").catch(() => null)).toBeNull();
			expect(useArtifactCommentsStore.getState().pending[newcomer]?.comments).toHaveLength(1);
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
		}
	});

	it("leaves notes kept under a path another file was renamed from where they are when the tracked file now at that path opens", async () => {
		// Kept by path, before AO tracked either file: they may be on the file renamed away or on the new one.
		const byPath = artifactCommentsKey("sess-1", "draft.html");
		useArtifactCommentsStore.getState().add(byPath, { sessionId: "sess-1", path: "draft.html", name: "draft.html" }, { place: { kind: "file" }, feedback: "Whose is this?" });
		const renamed: SessionArtifact = { id: "X", kind: "html", name: "final.html", path: "final.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/final.html", size: 12, updatedAt: "2026-09-25T00:00:00Z", registered: true, previousPaths: ["draft.html"] };
		const newcomer: SessionArtifact = { id: "Y", kind: "html", name: "draft.html", path: "draft.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/draft.html", size: 12, updatedAt: "2026-09-26T00:00:00Z", registered: true };
		const byY = artifactCommentsKey("sess-1", "draft.html", undefined, "Y");
		try {
			const view = renderView(<SessionArtifactsView request={{ key: 1, path: "draft.html" }} session={session([renamed, newcomer])} />);
			await screen.findByRole("button", { name: "draft.html" });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(useArtifactCommentsStore.getState().pending[byPath]?.comments.map((comment) => comment.feedback)).toEqual(["Whose is this?"]);
			expect(useArtifactCommentsStore.getState().pending[byY]).toBeUndefined();
			expect(screen.queryByTestId("local-artifact-comments-count")).not.toBeInTheDocument();
			view.unmount();

			// With no other file renamed from its path, the file at that path takes them.
			renderView(<SessionArtifactsView request={{ key: 2, path: "draft.html" }} session={session([newcomer])} />);
			await waitFor(() => expect(useArtifactCommentsStore.getState().pending[byY]?.comments.map((comment) => comment.feedback)).toEqual(["Whose is this?"]));
			expect(useArtifactCommentsStore.getState().pending[byPath]).toBeUndefined();
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
		}
	});

	it("falls back to the root files when nothing is registered", () => {
		const files: SessionArtifact[] = [
			{ kind: "html", name: "brand.html", path: "brand.html", size: 20, updatedAt: "2026-09-23T00:00:00Z" },
			{ kind: "file", name: "a.png", path: "assets/a.png", size: 20, updatedAt: "2026-09-25T00:00:00Z" },
		];
		renderView(<SessionArtifactsView session={session(files)} />);
		expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(1);
	});

	it("lists a bundle as one card with no file actions", () => {
		const files: SessionArtifact[] = [
			{ kind: "file", name: "icon.json", path: "app.icon/icon.json", size: 20, updatedAt: "2026-09-23T00:00:00Z", registered: true },
			{ kind: "file", name: "mark.png", path: "app.icon/mark.png", size: 20, updatedAt: "2026-09-23T00:00:00Z", registered: true },
		];
		renderView(<SessionArtifactsView session={session(files)} />);
		expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(1);
		expect(screen.getByRole("button", { name: /^app\.icon/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /actions/i })).not.toBeInTheDocument();
	});

	it("lists every registered artifact newest first", () => {
		renderView(<SessionArtifactsView session={session()} />);

		expect(within(screen.getByRole("list")).getAllByRole("listitem").map((item) => within(item).getAllByRole("button")[0].textContent)).toEqual([
			expect.stringContaining("report.html"),
			expect.stringContaining("notes.md"),
			expect.stringContaining("plan.md"),
		]);
	});

	it("shares the sidebar gallery's four live previews between pages and local videos, and unloads them while hidden", async () => {
		vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
		const names = ["no-url.mp4", "clip-0.mp4", "page.html", "clip-1.webm", "clip-2.mov", "clip-3.mp4"];
		const files: SessionArtifact[] = names.map((name, index) => ({
			kind: name.endsWith(".html") ? "html" : "file",
			name,
			path: name,
			inlineUrl: name.endsWith(".html") ? `http://ao-inline-artifact.sess-1.localhost/${name}` : undefined,
			rawUrl: name === "no-url.mp4" ? undefined : `http://127.0.0.1:3002/${name}?raw=true`,
			size: 20,
			updatedAt: `2026-09-23T00:0${9 - index}:00Z`,
		}));
		vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response("<h1>Page</h1>")));
		const { container, rerender, unmount } = renderView(<SessionArtifactsView active session={session(files)} />);

		await vi.waitFor(() => expect(container.querySelectorAll("iframe")).toHaveLength(1));
		expect(screen.getAllByRole("listitem")).toHaveLength(6);
		expect([...container.querySelectorAll("video")].map((video) => new URL(video.src).pathname)).toEqual(["/clip-0.mp4", "/clip-1.webm", "/clip-2.mov"]);

		rerender(<SessionArtifactsView active={false} session={session(files)} />);
		expect(container.querySelector("video")).toBeNull();
		unmount();
		vi.restoreAllMocks();
	});

	it("caps the sidebar gallery at four live HTML previews", async () => {
		const pages: SessionArtifact[] = Array.from({ length: 6 }, (_, index) => ({
			kind: "html",
			name: `page-${index}.html`,
			path: `page-${index}.html`,
			inlineUrl: `http://ao-inline-artifact.sess-1.localhost/page-${index}.html`,
			rawUrl: `http://127.0.0.1:3002/page-${index}.html?raw=true`,
			size: 20,
			updatedAt: "2026-09-23T00:00:00Z",
		}));
		const fetch = vi.fn().mockImplementation(async () => new Response("<h1>Preview</h1>"));
		vi.stubGlobal("fetch", fetch);
		const { container } = renderView(<SessionArtifactsView session={session(pages)} />);

		await vi.waitFor(() => expect(container.querySelectorAll("iframe")).toHaveLength(4));
		expect(screen.getAllByRole("listitem")).toHaveLength(6);
		expect(screen.getAllByTitle("No preview available")).toHaveLength(2);
		expect(fetch).toHaveBeenCalledTimes(4);
	});

	it("shows an empty state when the session has no artifacts", () => {
		renderView(<SessionArtifactsView session={session([])} />);

		expect(screen.getByText("No artifacts in this session yet.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^Open in (?!session)/ })).not.toBeInTheDocument();
	});

	it("opens the artifact folder in the file manager and the terminal", async () => {
		const openArtifacts = vi.spyOn(aoBridge.editorHandoff, "openArtifacts");
		renderView(<SessionArtifactsView session={session()} />);

		const [fileManager, terminal] = screen.getAllByRole("button", { name: /^Open in (?!session)/ });
		await userEvent.click(fileManager);
		await userEvent.click(terminal);

		expect(openArtifacts).toHaveBeenNthCalledWith(1, { sessionId: "sess-1", targetId: "file-manager" });
		expect(openArtifacts).toHaveBeenNthCalledWith(2, { sessionId: "sess-1", targetId: "terminal" });
		openArtifacts.mockRestore();
	});

	it("shows why the artifact folder could not open", async () => {
		const openArtifacts = vi.spyOn(aoBridge.editorHandoff, "openArtifacts").mockRejectedValue(
			new Error("Error invoking remote method 'editorHandoff:openArtifacts': Error: This session has no artifacts folder yet."),
		);
		renderView(<SessionArtifactsView session={session()} />);

		await userEvent.click(screen.getAllByRole("button", { name: /^Open in (?!session)/ })[0]);

		expect(await screen.findByRole("alert")).toHaveTextContent("This session has no artifacts folder yet.");
		openArtifacts.mockRestore();
	});

	it("clears a failed open after a few seconds", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const openArtifacts = vi.spyOn(aoBridge.editorHandoff, "openArtifacts").mockRejectedValue(new Error("Could not open Terminal."));
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={session()} />);

			await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Show in Terminal" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("Could not open Terminal.");

			await act(() => vi.advanceTimersByTimeAsync(5_000));
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		} finally {
			openArtifacts.mockRestore();
			vi.useRealTimers();
		}
	});

	it("hides the folder actions for a session on a remote host", () => {
		renderView(<SessionArtifactsView hostId="remote-1" session={session()} />);

		expect(screen.queryByRole("button", { name: /^Open in (?!session)/ })).not.toBeInTheDocument();
	});

	it("renders a remote host's HTML page in the viewer, framed from its proxy URL, never from an inline origin", async () => {
		const proxied = "http://ao-preview-abc123.localhost:4100/report.html?raw=true";
		const page: SessionArtifact = { kind: "html", name: "report.html", path: "report.html", rawUrl: proxied, size: 20, updatedAt: "2026-09-23T00:00:00Z", registered: true };
		renderView(<SessionArtifactsView hostId="remote-1" session={session([page])} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		const frame = await screen.findByTestId("cloud-frame");
		expect(frame).toHaveAttribute("data-source", "host");
		expect(frame).toHaveTextContent(proxied);
		expect(screen.getByTestId("artifact-view").parentElement).toHaveClass("hidden");
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		expect(screen.getByRole("menuitemradio", { name: "Rich preview" })).toHaveAttribute("aria-checked", "true");
		await userEvent.click(screen.getByRole("menuitemradio", { name: "View source" }));
		expect(screen.queryByTestId("cloud-frame")).toBeNull();
	});

	it("opens HTML in the artifact viewer and can switch to its source", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(document.querySelector("iframe")).toHaveAttribute("src", "http://ao-inline-artifact.sess-1.localhost/report.html");
		expect(document.querySelector("iframe")).toHaveAttribute("sandbox", "allow-scripts allow-same-origin");
		expect(screen.getByTestId("artifact-view").parentElement).toHaveClass("hidden");
		// Page and source are a single choice in the file's name menu.
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		expect(screen.getByRole("menuitemradio", { name: "Rich preview" })).toHaveAttribute("aria-checked", "true");
		await userEvent.click(screen.getByRole("menuitemradio", { name: "View source" }));
		expect(screen.getByTestId("artifact-view").parentElement).not.toHaveClass("hidden");
		expect(document.querySelector("iframe")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Rich preview" }));
		expect(document.querySelector("iframe")).not.toBeNull();
		// The header keeps only Share and full screen beside the menu.
		expect(screen.queryByRole("button", { name: "View source" })).not.toBeInTheDocument();
	});

	it("offers the page in place of an HTML source too large to read", async () => {
		renderView(<SessionArtifactsView session={session([...artifacts, BIG_PAGE])} />);
		await userEvent.click(screen.getByRole("button", { name: /^big\.html/ }));
		expect(document.querySelector('iframe[title="big.html"]')).not.toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "big.html" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "View source" }));
		// Not the file view's dead end: the source cannot be read, so the page is offered.
		expect(await screen.findByText("This page's source is too large to show (541 KB).")).toBeInTheDocument();
		expect(screen.getByTestId("artifact-view").closest(".hidden")).not.toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Rich preview" }));
		expect(document.querySelector('iframe[title="big.html"]')).not.toBeNull();
		expect(screen.queryByText(/too large to show/)).toBeNull();
	});

	it("offers the page when an HTML file too large to read is opened to edit", async () => {
		renderView(<SessionArtifactsView session={session([...artifacts, BIG_PAGE])} />);
		await userEvent.click(screen.getByRole("button", { name: "Edit file: big.html" }));
		expect(await screen.findByText("This page's source is too large to show (541 KB).")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Rich preview" }));
		expect(document.querySelector('iframe[title="big.html"]')).not.toBeNull();
	});

	it("says an HTML source is too large without a size when the list has none", async () => {
		renderView(<SessionArtifactsView session={session([...artifacts, { ...BIG_PAGE, size: undefined } as unknown as SessionArtifact])} />);
		await userEvent.click(screen.getByRole("button", { name: "Edit file: big.html" }));
		expect(await screen.findByText("This page's source is too large to show.")).toBeInTheDocument();
		expect(screen.queryByText(/288 KB/)).toBeNull();
	});

	it("keeps the file view of an open edit, not the page offer, when the page grows past the read cap", async () => {
		growingPage.overCap = false;
		const page: SessionArtifact = { ...BIG_PAGE, name: "grows.html", path: "grows.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/grows.html", size: 20 };
		const { client } = renderView(<SessionArtifactsView session={session([...artifacts, page])} />);
		await userEvent.click(screen.getByRole("button", { name: /^grows\.html/ }));
		await userEvent.click(screen.getByRole("button", { name: "grows.html" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "View source" }));
		await userEvent.click(await screen.findByRole("button", { name: "start editing" }));
		// The agent grows the file; the file-change stream reads it again, cut short.
		growingPage.overCap = true;
		await act(() => client.invalidateQueries({ queryKey: ["artifact-file"] }));
		await waitFor(() => expect(client.getQueryData(["artifact-file", "sess-1", "grows.html"])).toMatchObject({ contentTruncated: true }));
		await act(async () => {});
		// The file view that holds the edit stays mounted.
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:grows.html");
		expect(screen.queryByText(/too large to show/)).toBeNull();
		// Once the edit is closed, the page is offered.
		await userEvent.click(screen.getByRole("button", { name: "stop editing" }));
		expect(await screen.findByText(/too large to show/)).toBeInTheDocument();
		growingPage.overCap = false;
	});

	it("keeps unsent feedback in the file view when the page grows past the read cap", async () => {
		growingPage.overCap = false;
		const page: SessionArtifact = { ...BIG_PAGE, name: "grows.html", path: "grows.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/grows.html", size: 20 };
		const { client } = renderView(<SessionArtifactsView session={session([...artifacts, page])} />);
		await userEvent.click(screen.getByRole("button", { name: /^grows\.html/ }));
		await userEvent.click(screen.getByRole("button", { name: "grows.html" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "View source" }));
		// The mock's stand-in for a note box's local state, lost if the file view unmounts.
		await userEvent.click(await screen.findByRole("checkbox", { name: "unsent note" }));
		growingPage.overCap = true;
		await act(() => client.invalidateQueries({ queryKey: ["artifact-file"] }));
		expect(await screen.findByText(/too large to show/)).toBeInTheDocument();
		// Offered the page, the file view stays mounted, hidden, with what was typed in it.
		expect(screen.getByTestId("artifact-view").closest(".hidden")).not.toBeNull();
		expect(screen.getByRole("checkbox", { name: "unsent note", hidden: true })).toBeChecked();
		growingPage.overCap = false;
	});

	it("opens a page too large to read on its source while an unsaved edit is kept for it", async () => {
		const drafts = artifactDraftKeys("sess-1", "big.html");
		keepArtifactDraft(drafts, { content: "<p>mine</p>", edit: "edit-1", fingerprint: "fingerprint" });
		onTestFinished(() => discardArtifactDraft(drafts));
		renderView(<SessionArtifactsView request={{ key: 1, path: "big.html" }} session={session([...artifacts, BIG_PAGE])} />);
		expect(await screen.findByTestId("artifact-view")).toHaveTextContent("viewer:big.html");
		await act(async () => {});
		expect(screen.queryByText(/too large to show/)).toBeNull();
	});

	it("still shows the source of an HTML file small enough to read", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "View source" }));
		expect(await screen.findByTestId("artifact-view")).toHaveTextContent("viewer:report.html");
		expect(screen.queryByText(/too large to show/)).toBeNull();
	});

	it("scopes Find to the viewer body, so its floating bar stays below the header", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		const scope = document.querySelector<HTMLElement>("[data-artifact-find-scope]")!;
		expect(scope).not.toBeNull();
		expect(scope).toContainElement(document.querySelector("iframe"));
		expect(scope).not.toContainElement(screen.getByRole("button", { name: "report.html" }));
	});

	it("offers feedback on a local HTML artifact shown as its page", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Add feedback" }));

		expect(screen.getByRole("textbox")).toBeInTheDocument();
		expect(document.querySelector("iframe")).not.toBeNull();
	});

	it("opens requested feedback over a local HTML artifact's page, not its hidden source", async () => {
		renderView(<SessionArtifactsView request={{ feedback: true, key: 4, path: "report.html" }} session={session()} />);

		expect(await screen.findByRole("textbox")).toBeInTheDocument();
		expect(screen.getByTestId("artifact-view")).toHaveAttribute("data-feedback-key", "");
	});

	it("opens an HTML artifact in the session Browser from its menu", async () => {
		const openInBrowser = vi.fn();
		renderView(<AppBrowserLinkContext.Provider value={openInBrowser}><SessionArtifactsView session={session()} /></AppBrowserLinkContext.Provider>);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		expect(screen.queryByRole("menuitem", { name: "Open in Orchestrator Browser" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		expect(screen.queryByRole("button", { name: "Open in Orchestrator Browser" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Open in Orchestrator Browser" }));
		expect(openInBrowser).toHaveBeenCalledExactlyOnceWith("http://artifact.localhost/report.html");
	});

	it("opens a page in the default browser from the file's menu", async () => {
		const openExternal = vi.spyOn(aoBridge.editorHandoff, "openArtifactInBrowser");
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		// A Markdown file is not one a browser renders.
		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		expect(screen.queryByRole("menuitem", { name: "Open in browser" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		await userEvent.click(screen.getByRole("button", { name: /^report\.html/ }));
		// The file's actions stay in its menu, not the header.
		expect(screen.queryByRole("button", { name: "Open in browser" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Open in browser" }));
		expect(openExternal).toHaveBeenCalledExactlyOnceWith({ sessionId: "sess-1", path: "report.html" });
		openExternal.mockRestore();
	});

	it("opens a cloud session's page in the default browser from its copy", async () => {
		listArtifactsMock.mockResolvedValue({ artifacts: [{ path: "report.html", updatedAt: "2026-09-23T00:00:00Z" }, { path: "chart.png", updatedAt: "2026-09-23T00:00:00Z" }] });
		createArtifactAccessMock.mockResolvedValue({ filesPrefix: "/api/cloud/v1/artifact-files/token/" });
		const openFolder = vi.spyOn(aoBridge.cloudArtifact, "openFolder").mockResolvedValue(undefined);
		renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={{ ...cloudSession(), cloud: { orgId: "org-1", createdByUserId: "me-1" } } as WorkspaceSession} />);
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Open in browser" }));
		// Every file is copied, so the page's own files load beside it.
		await vi.waitFor(() => expect(openFolder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "cloud-1", reveal: "report.html", open: "browser", files: expect.arrayContaining([expect.objectContaining({ path: "chart.png" })]) })));
		openFolder.mockRestore();
	});

	it("shows why the artifact could not open in the browser", async () => {
		const openExternal = vi.spyOn(aoBridge.editorHandoff, "openArtifactInBrowser").mockRejectedValue(new Error("This file does not open in a browser."));
		renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Open in browser" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("This file does not open in a browser.");
		openExternal.mockRestore();
	});

	it("zooms an HTML page from the toolbar and its shortcuts, and resets to fit", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		const reset = screen.getByRole("button", { name: "Reset zoom" });
		const zoomOut = screen.getByRole("button", { name: "Zoom out" });
		expect(reset).toHaveTextContent("100%");
		expect(zoomOut).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
		expect(reset).toHaveTextContent("110%");
		expect(zoomOut).toBeEnabled();
		await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
		expect(reset).toHaveTextContent("125%");
		await userEvent.click(zoomOut);
		expect(reset).toHaveTextContent("110%");
		await userEvent.click(reset);
		expect(reset).toHaveTextContent("100%");
		expect(zoomOut).toBeDisabled();
		act(() => { screen.getByRole("button", { name: "Zoom in" }).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...primaryModifier(), key: "=" })); });
		expect(reset).toHaveTextContent("110%");
	});

	it("fades the zoom controls out when idle and brings them back on a zoom", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			const toolbar = screen.getByRole("group", { name: "Zoom" });
			expect(toolbar).toHaveAttribute("data-state", "visible");
			await act(() => vi.advanceTimersByTimeAsync(1_500));
			expect(toolbar).toHaveAttribute("data-state", "hidden");
			act(() => { toolbar.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...primaryModifier(), key: "=" })); });
			expect(toolbar).toHaveAttribute("data-state", "visible");
			expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("110%");
		} finally {
			vi.useRealTimers();
		}
	});

	it("brings the zoom controls back when the pointer nears the bottom of a framed page", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			const toolbar = screen.getByRole("group", { name: "Zoom" });
			await act(() => vi.advanceTimersByTimeAsync(1_500));
			expect(toolbar).toHaveAttribute("data-state", "hidden");
			// Pointer moves inside the cross-origin page reach the viewer only through its bridge.
			const frame = document.querySelector("iframe")!;
			act(() => {
				window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { jsonrpc: "2.0", method: "ao/zoom", params: { reveal: true } } }));
			});
			expect(toolbar).toHaveAttribute("data-state", "visible");
		} finally {
			vi.useRealTimers();
		}
	});

	it("brings the faded zoom controls back when the pointer reaches them, over any page", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			const toolbar = screen.getByRole("group", { name: "Zoom" });
			await act(() => vi.advanceTimersByTimeAsync(1_500));
			expect(toolbar).toHaveAttribute("data-state", "hidden");
			// Hidden, it still takes the pointer, so it can be found over a cloud page too.
			expect(toolbar).not.toHaveClass("pointer-events-none");
			fireEvent.pointerEnter(toolbar);
			expect(toolbar).toHaveAttribute("data-state", "visible");
		} finally {
			vi.useRealTimers();
		}
	});

	it("takes zoom shortcuts the desktop app claims while the viewer is under the pointer", () => {
		let shortcut: ((action: "in" | "out" | "reset") => void) | undefined;
		const onShortcut = vi.spyOn(aoBridge.artifactZoom, "onShortcut").mockImplementation((listener) => {
			shortcut = listener;
			return () => undefined;
		});
		const setEngaged = vi.spyOn(aoBridge.artifactZoom, "setEngaged");
		renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		const frame = screen.getByRole("button", { name: "Back to artifacts" }).closest<HTMLElement>("[tabindex='-1']")!;
		fireEvent.pointerEnter(frame);
		expect(setEngaged).toHaveBeenLastCalledWith(true);
		act(() => shortcut?.("in"));
		expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("110%");
		const fullscreen = renderView(<SessionArtifactsView onClose={() => undefined} request={{ key: 2, path: "report.html" }} session={session()} />);
		fireEvent.pointerLeave(frame);
		expect(setEngaged).toHaveBeenLastCalledWith(true);
		fullscreen.unmount();
		expect(setEngaged).toHaveBeenLastCalledWith(false);
		onShortcut.mockRestore();
		setEngaged.mockRestore();
	});

	it("shows no zoom controls when the open file cannot zoom", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={session()} />);
		expect(screen.queryByRole("button", { name: "Reset zoom" })).not.toBeInTheDocument();
	});

	it("never frames an HTML artifact from the daemon's own origin", () => {
		const html: SessionArtifact = { kind: "html", name: "report.html", path: "report.html", inlineUrl: "http://127.0.0.1:3002/report.html", size: 20, updatedAt: "2026-09-23T00:00:00Z" };
		renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session([html])} />);
		expect(document.querySelector("iframe")).toBeNull();
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:report.html");
	});

	it("opens a file artifact in the viewer and returns to the list", async () => {
		renderView(<SessionArtifactsView session={session()} />);

		await userEvent.click(screen.getByRole("button", { name: /^plan\.md/ }));
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:reports/plan.md");

		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^notes\.md/ })).toBeInTheDocument();
	});

	it("says a requested file is not listed yet, and opens it once the session lists it", () => {
		// A chat link to a file the agent just wrote opens Artifacts before the
		// session's list has it.
		const request = { key: 1, path: "notes/fresh.md" };
		const view = renderView(<SessionArtifactsView request={request} session={session()} />);
		expect(screen.getByText("notes/fresh.md isn't in this session's artifacts yet. It opens here once the session lists it.")).toBeInTheDocument();
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		// The pending view must listen for the daemon's ready/change events so the
		// workspace query can discover a file written before this tab opened.
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), true);

		view.rerender(<SessionArtifactsView request={request} session={session([...artifacts, { kind: "markdown", name: "fresh.md", path: "notes/fresh.md", size: 5, updatedAt: "2026-09-24T00:00:00Z" }])} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes/fresh.md");
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), true);
	});

	it("stops following an absent file on Back and follows it again on a new request", async () => {
		const view = renderView(<SessionArtifactsView request={{ key: 1, path: "missing.html" }} session={session()} />);
		expect(screen.getByText(/missing\.html isn't in this session's artifacts yet/)).toBeInTheDocument();
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), true);

		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		expect(screen.queryByText(/isn't in this session's artifacts yet/)).not.toBeInTheDocument();
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), false);

		view.rerender(<SessionArtifactsView request={{ key: 2, path: "missing.html" }} session={session()} />);
		expect(screen.getByText(/missing\.html isn't in this session's artifacts yet/)).toBeInTheDocument();
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), true);
	});

	it("opens a requested file listed under a new name, not the not-listed-yet note", () => {
		// A link written before the agent renamed the file names its old path.
		const request = { key: 1, path: "notes/draft.md" };
		const view = renderView(<SessionArtifactsView request={request} session={session()} />);
		expect(screen.getByText(/notes\/draft\.md isn't in this session's artifacts yet/)).toBeInTheDocument();

		view.rerender(<SessionArtifactsView request={request} session={session([...artifacts, { kind: "markdown", name: "final.md", path: "notes/final.md", size: 5, updatedAt: "2026-09-24T00:00:00Z", previousPaths: ["notes/draft.md"] }])} />);
		expect(screen.queryByText(/isn't in this session's artifacts yet/)).not.toBeInTheDocument();
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes/final.md");
	});

	it("returns to the gallery, not the not-listed-yet note, when the open file leaves the list", async () => {
		// Deleted from the viewer's menu, or by the agent: the file is gone, not on its way.
		const view = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		const remaining = artifacts.filter((artifact) => artifact.path !== "notes.md");
		view.rerender(<SessionArtifactsView session={session(remaining)} />);
		expect(screen.queryByText(/isn't in this session's artifacts yet/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^plan\.md/ })).toBeInTheDocument();

		// A requested file that was listed and then removed goes back to the gallery too.
		const request = { key: 1, path: "notes/fresh.md" };
		const fresh: SessionArtifact = { kind: "markdown", name: "fresh.md", path: "notes/fresh.md", size: 5, updatedAt: "2026-09-24T00:00:00Z" };
		view.rerender(<SessionArtifactsView request={request} session={session([...remaining, fresh])} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes/fresh.md");
		view.rerender(<SessionArtifactsView request={request} session={session(remaining)} />);
		expect(screen.queryByText(/isn't in this session's artifacts yet/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^plan\.md/ })).toBeInTheDocument();
		expect(artifactFileChangesMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: "sess-1" }), false);
	});

	it("returns to the gallery from a requested file that is not listed", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "missing.md" }} session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		expect(screen.queryByText(/isn't in this session's artifacts yet/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^notes\.md/ })).toBeInTheDocument();
	});

	it("opens a file card directly in the artifact viewer", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("edits a card in the artifact viewer without pin or open-in-session controls", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		expect(screen.queryByRole("button", { name: /^Pin artifact:/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^Open in session:/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit file: notes.md" }));
		expect(await screen.findByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		await vi.waitFor(() => expect(screen.getByTestId("artifact-view")).toHaveAttribute("data-editing", "true"));
	});

	it("limits the card menu to showing the file in the file manager", async () => {
		const openArtifacts = vi.spyOn(aoBridge.editorHandoff, "openArtifacts");
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: "More actions: notes.md" }));
		const items = screen.getAllByRole("menuitem");
		expect(items).toHaveLength(1);
		expect(items[0]).toHaveTextContent(/^Show in /);
		await userEvent.click(items[0]);
		expect(openArtifacts).toHaveBeenCalledWith({ sessionId: "sess-1", targetId: "file-manager", path: "notes.md" });
		openArtifacts.mockRestore();
	});

	it("confirms a card deletion before removing the artifact", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete artifact: notes.md" }));
		expect(deleteArtifactMock).not.toHaveBeenCalled();
		const dialog = screen.getByRole("dialog");
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete artifact" }));
		await vi.waitFor(() => expect(deleteArtifactMock).toHaveBeenCalledWith({ path: "notes.md", sessionId: "sess-1", hostId: undefined }));
	});

	it("gives cloud cards the edit, delete and folder actions a local card has", async () => {
		deleteCloudArtifactMock.mockReset().mockResolvedValue(undefined);
		renderView(<SessionArtifactsView session={{ ...session(), cloud: { orgId: "org-1" } } as WorkspaceSession} />);
		expect(screen.getAllByRole("button", { name: /^Edit file:/ }).length).toBeGreaterThan(0);
		expect(screen.getAllByRole("button", { name: /^More actions:/ }).length).toBeGreaterThan(0);
		await userEvent.click(screen.getByRole("button", { name: "Delete artifact: notes.md" }));
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent("from the session's cloud storage and from its sandbox");
		expect(deleteCloudArtifactMock).not.toHaveBeenCalled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete artifact" }));
		await vi.waitFor(() => expect(deleteCloudArtifactMock).toHaveBeenCalledWith("org-1", "sess-1", "notes.md"));
		expect(deleteArtifactMock).not.toHaveBeenCalled();
	});

	it("offers a remote media file's history only when its host serves media versions", async () => {
		const image: SessionArtifact = { kind: "file", name: "chart.png", path: "chart.png", size: 30, updatedAt: "2026-09-20T00:00:00Z" };
		hostServesMediaVersionsMock.mockReturnValue(true);
		renderView(<SessionArtifactsView hostId="remote-1" request={{ key: 1, path: "chart.png" }} session={session([image])} />);
		await userEvent.click(screen.getByRole("button", { name: "chart.png" }));
		expect(await screen.findByRole("menuitem", { name: "Version history" })).toBeInTheDocument();
		expect(hostServesMediaVersionsMock).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, hostId: "remote-1", path: "chart.png" }));
		hostServesMediaVersionsMock.mockReturnValue(false);
	});

	it("offers version history for text and local media files but not for another binary file", async () => {
		const image: SessionArtifact = { kind: "file", name: "chart.png", path: "chart.png", size: 30, updatedAt: "2026-09-20T00:00:00Z", registered: true };
		const archive: SessionArtifact = { kind: "file", name: "bundle.zip", path: "bundle.zip", size: 30, updatedAt: "2026-09-20T00:00:00Z", registered: true };
		renderView(<SessionArtifactsView session={session([...artifacts, image, archive])} />);

		await userEvent.click(screen.getByRole("button", { name: /^plan\.md/ }));
		expect(screen.queryByRole("button", { name: "Version history" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /^plan\.md/ }));
		expect(await screen.findByRole("menuitem", { name: "Version history" })).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");

		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		await userEvent.click(screen.getByRole("button", { name: /^chart\.png/ }));
		await userEvent.click(screen.getByRole("button", { name: /^chart\.png/ }));
		expect(await screen.findByRole("menuitem", { name: "Version history" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Copy contents" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");

		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		await userEvent.click(screen.getByRole("button", { name: /^bundle\.zip/ }));
		await userEvent.click(screen.getByRole("button", { name: /^bundle\.zip/ }));
		expect(screen.queryByRole("menuitem", { name: "Version history" })).not.toBeInTheDocument();
	});

	it("opens the artifact in full screen, keeping the same viewer, until Escape", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		const viewer = screen.getByTestId("artifact-view");

		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));

		const overlay = screen.getByRole("dialog", { name: "notes.md" });
		expect(overlay.parentElement).toBe(document.body);
		expect(overlay).toHaveClass("inset-0");
		expect(within(overlay).getByTestId("artifact-view")).toBe(viewer);
		expect(overlay.contains(document.activeElement)).toBe(true);
		expect(within(overlay).getByRole("button", { name: "Return to panel" })).toBeInTheDocument();

		await userEvent.keyboard("{Escape}");

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByTestId("artifact-view")).toBe(viewer);
		expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
	});

	it.each(["Escape", "Close"])("opens straight in full screen beside an untouched panel, and %s returns to the opener", async (how) => {
		const Chat = () => {
			const { fullscreenArtifact, openFullscreenArtifact } = useFullscreenArtifact(session());
			return <><button onClick={() => openFullscreenArtifact("notes.md")} type="button">card</button>{fullscreenArtifact}</>;
		};
		const panel = { isOpen: false, view: "summary" as const, artifactsView: { path: "report.html", zoom: 2 } };
		useUiStore.setState({ inspectorSessions: { "sess-1": panel } });
		renderView(<Chat />);
		await userEvent.click(screen.getByRole("button", { name: "card" }));

		const overlay = screen.getByRole("dialog", { name: "notes.md" });
		expect(overlay.parentElement).toBe(document.body);
		expect(within(overlay).queryByRole("button", { name: "Return to panel" })).not.toBeInTheDocument();
		await userEvent.click(within(overlay).getByRole("button", { name: "start editing" }));
		await userEvent.keyboard("{Escape}");
		expect(overlay).toBeInTheDocument();
		expect(within(overlay).getByRole("button", { name: "Close" })).toBeDisabled();
		await userEvent.click(within(overlay).getByRole("button", { name: "stop editing" }));

		if (how === "Escape") await userEvent.keyboard("{Escape}");
		else await userEvent.click(within(overlay).getByRole("button", { name: "Close" }));

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "card" })).toHaveFocus();
		expect(useUiStore.getState().inspectorSessions["sess-1"]).toBe(panel);
	});

	it("steps through the list with Left and Right or its buttons in full screen, wrapping at its ends, but not from a text field or with a modifier", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.keyboard("{ArrowRight}");
		expect(screen.getByRole("button", { name: /^notes\.md/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Next artifact" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		await userEvent.click(screen.getByRole("button", { name: "Previous artifact" }));
		expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Next artifact" }));
		expect(screen.getByRole("dialog", { name: "notes.md" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Next artifact" })).toHaveFocus();

		await userEvent.keyboard("{ArrowRight}");
		expect(screen.getByRole("dialog", { name: "plan.md" })).toBeInTheDocument();
		await userEvent.keyboard("{ArrowRight}");
		expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();
		await userEvent.keyboard("{ArrowLeft}");
		expect(screen.getByRole("dialog", { name: "plan.md" })).toBeInTheDocument();
		await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}{Alt>}{ArrowRight}{/Alt}");
		expect(screen.getByRole("dialog", { name: "plan.md" })).toBeInTheDocument();

		const scroller = document.createElement("div");
		scroller.tabIndex = 0;
		scroller.style.overflowX = "auto";
		Object.defineProperties(scroller, { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
		screen.getByTestId("artifact-view").append(scroller);
		scroller.focus();
		await userEvent.keyboard("{ArrowRight}");
		expect(screen.getByRole("dialog", { name: "plan.md" })).toBeInTheDocument();
		scroller.remove();

		const message = within(screen.getByTestId("artifact-chat-dock")).getByRole("textbox", { name: "Message the agent…" });
		await userEvent.type(message, "ab{ArrowLeft}");
		expect(screen.getByRole("dialog", { name: "plan.md" })).toBeInTheDocument();
		await userEvent.clear(message);
	});

	it("brings a terminal session's chat box beside its artifacts, as it has none of its own", async () => {
		chatComposer.open = false;
		onTestFinished(() => { chatComposer.open = true; });
		const send = vi.fn(async () => ({ data: {}, error: undefined }));
		vi.spyOn(apiClient, "POST").mockImplementation(send as never);
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		const dock = within(screen.getByTestId("artifact-chat-dock"));
		await userEvent.type(dock.getByRole("textbox", { name: "Message the agent…" }), "Looks good{Enter}");
		await waitFor(() => expect(send).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/send", expect.objectContaining({ body: { message: "Looks good", userAuthored: true } })));
		// It is the session already: a send offers nowhere to go.
		await dock.findByText(/^Sent/);
		expect(dock.queryByRole("button", { name: "Open in session" })).not.toBeInTheDocument();
	});

	it("brings the session's chat box into full screen only, leaving it with Open in session after a send", async () => {
		const send = vi.fn(async () => ({ data: {}, error: undefined }));
		vi.spyOn(apiClient, "POST").mockImplementation(send as never);
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(screen.queryByTestId("artifact-chat-dock")).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		const overlay = within(screen.getByRole("dialog", { name: "notes.md" }));
		const dock = within(overlay.getByTestId("artifact-chat-dock"));
		await userEvent.type(dock.getByRole("textbox", { name: "Message the agent…" }), "Looks good{Enter}");
		await waitFor(() => expect(send).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/send", expect.objectContaining({ body: { message: "Looks good", userAuthored: true } })));
		// Comment boxes go inside full screen, and back to the window after it.
		expect(overlay.getByTestId("artifact-view")).toHaveAttribute("data-overlay", "frame");
		await userEvent.click(await dock.findByRole("button", { name: "Open in session" }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.getByTestId("artifact-view")).toHaveAttribute("data-overlay", "window");
		expect(screen.queryByTestId("artifact-chat-dock")).not.toBeInTheDocument();
	});

	it("leaves comment mode before full screen on Escape from full screen's toolbar", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		const overlay = within(screen.getByRole("dialog", { name: "notes.md" }));
		await userEvent.click(overlay.getByRole("button", { name: "Comment on part of this file" }));
		expect(useArtifactCommentsStore.getState().pickingFor).not.toBeNull();
		try {
			await userEvent.keyboard("{Escape}");
			expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
			expect(screen.getByRole("dialog", { name: "notes.md" })).toBeInTheDocument();
			await userEvent.keyboard("{Escape}");
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		} finally {
			useArtifactCommentsStore.setState({ pickingFor: null, shown: null });
		}
	});

	it("leaves full screen on Escape pressed inside the framed page, which main reports", async () => {
		let escape: (() => void) | undefined;
		const onEscape = vi.spyOn(aoBridge.artifactEscape, "onEscape").mockImplementation((listener) => {
			escape = listener;
			return () => undefined;
		});
		const setArmed = vi.spyOn(aoBridge.artifactEscape, "setArmed");
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			expect(setArmed).not.toHaveBeenCalled();
			await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
			const overlay = screen.getByRole("dialog", { name: "report.html" });
			expect(setArmed).toHaveBeenLastCalledWith(true);

			// A click in the page leaves its cross-origin frame as this document's
			// activeElement, and its keys never reach this document.
			const page = overlay.querySelector("iframe")!;
			Object.defineProperty(document, "activeElement", { configurable: true, get: () => page });
			act(() => escape?.());

			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
			expect(setArmed).toHaveBeenLastCalledWith(false);
		} finally {
			delete (document as { activeElement?: Element | null }).activeElement;
			onEscape.mockRestore();
			setArmed.mockRestore();
		}
	});

	it("closes only a menu opened over the page while focus stayed in it, then leaves full screen", async () => {
		let escape: (() => void) | undefined;
		const onEscape = vi.spyOn(aoBridge.artifactEscape, "onEscape").mockImplementation((listener) => {
			escape = listener;
			return () => undefined;
		});
		try {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
			const overlay = screen.getByRole("dialog", { name: "report.html" });
			await userEvent.click(within(overlay).getByRole("button", { name: /^report\.html/ }));
			expect(await screen.findByRole("menu")).toBeInTheDocument();
			// Opening the menu with a click can leave focus in the page, so the
			// Escape reaches only main, which reports it.
			const page = overlay.querySelector("iframe")!;
			Object.defineProperty(document, "activeElement", { configurable: true, get: () => page });

			act(() => escape?.());
			await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
			expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();

			act(() => escape?.());
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		} finally {
			delete (document as { activeElement?: Element | null }).activeElement;
			onEscape.mockRestore();
		}
	});

	describe("Escape from inside the page with Find open", () => {
		let escape: (() => void) | undefined;
		beforeEach(() => {
			vi.spyOn(aoBridge.artifactEscape, "onEscape").mockImplementation((listener) => {
				escape = listener;
				return () => { if (escape === listener) escape = undefined; };
			});
			// jsdom lays nothing out; Find only takes a visible reader.
			vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
			// Find focuses its input a frame after opening; slow frames, as on a loaded CI
			// machine, must not let a later click race that focus.
			vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 60));
		});
		afterEach(() => {
			vi.unstubAllGlobals();
			delete (document as { activeElement?: Element | null }).activeElement;
			escape = undefined;
			vi.restoreAllMocks();
		});
		async function openFind(container: HTMLElement) {
			const page = container.querySelector("iframe")!;
			fireEvent.pointerDown(page);
			fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
			const input = await screen.findByRole("searchbox", { name: "Find in artifact" });
			// Let Find finish taking focus, or that late focus would close a menu opened next.
			await waitFor(() => expect(input).toHaveFocus());
			// Back in the page: its cross-origin frame is this document's activeElement, and its keys reach only main.
			Object.defineProperty(document, "activeElement", { configurable: true, get: () => page });
			return page;
		}
		it("closes Find first, then full screen", async () => {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
			await openFind(screen.getByRole("dialog", { name: "report.html" }));

			act(() => escape?.());
			expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
			expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();

			act(() => escape?.());
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		});
		it("closes only a menu opened over the page, then Find, then full screen", async () => {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
			const overlay = screen.getByRole("dialog", { name: "report.html" });
			const page = await openFind(overlay);
			delete (document as { activeElement?: Element | null }).activeElement;
			await userEvent.click(within(overlay).getByRole("button", { name: /^report\.html/ }));
			expect(await screen.findByRole("menu")).toBeInTheDocument();
			Object.defineProperty(document, "activeElement", { configurable: true, get: () => page });

			act(() => escape?.());
			await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
			expect(screen.getByRole("searchbox", { name: "Find in artifact" })).toBeInTheDocument();
			expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();

			act(() => escape?.());
			expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
			expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();
		});
		it("leaves an Escape typed in the page's own field to the page, keeping Find and full screen", async () => {
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
			const page = await openFind(screen.getByRole("dialog", { name: "report.html" })) as HTMLIFrameElement;
			// The page reports that focus is in one of its own text fields.
			act(() => { window.dispatchEvent(new MessageEvent("message", { source: page.contentWindow, data: { jsonrpc: "2.0", method: "ao/find-focus", params: { editable: true } } })); });
			act(() => escape?.());
			expect(screen.getByRole("searchbox", { name: "Find in artifact" })).toBeInTheDocument();
			expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();

			// Back on the page's text, Escape closes Find again.
			act(() => { window.dispatchEvent(new MessageEvent("message", { source: page.contentWindow, data: { jsonrpc: "2.0", method: "ao/find-focus", params: { editable: false } } })); });
			act(() => escape?.());
			expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
			expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();
		});
		it("closes Find in the inline viewer, where Find alone arms main's forwarding", async () => {
			const setArmed = vi.spyOn(aoBridge.artifactEscape, "setArmed");
			renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
			await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
			expect(setArmed).not.toHaveBeenCalled();
			await openFind(document.body);
			expect(setArmed).toHaveBeenLastCalledWith(true);

			act(() => escape?.());
			expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
			expect(setArmed).toHaveBeenLastCalledWith(false);
		});
	});

	it("keeps full screen when Escape closes a menu open over the artifact", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
		const overlay = screen.getByRole("dialog", { name: "report.html" });
		await userEvent.click(within(overlay).getByRole("button", { name: /^report\.html/ }));
		expect(await screen.findByRole("menu")).toBeInTheDocument();

		await userEvent.keyboard("{Escape}");

		expect(screen.queryByRole("menu")).not.toBeInTheDocument();
		expect(screen.getByRole("dialog", { name: "report.html" })).toBeInTheDocument();
	});

	it("hides the back button in full screen and shows it again when returned to the panel", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));

		const dialog = screen.getByRole("dialog", { name: "notes.md" });
		expect(within(dialog).queryByRole("button", { name: "Back to artifacts" })).not.toBeInTheDocument();

		await userEvent.click(within(dialog).getByRole("button", { name: "Return to panel" }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		expect(screen.getByRole("list")).toBeInTheDocument();
	});

	it("keeps the live file's threads out of the bar while an older version shows", async () => {
		const { client } = renderView(<SessionArtifactsView request={{ key: 1, path: "reports/plan.md" }} session={session()} />);
		const key = ["session-artifact-versions", "", "sess-1", "reports/plan.md"];
		const versions = [2, 1].map(version => ({ version, source: "agent", harness: "codex", createdAt: new Date(version * 60000).toISOString(), size: 10, fileFingerprint: String(version) }));
		client.setQueryDefaults(key, { staleTime: Infinity });
		client.setQueryData(key, versions);
		client.setQueryData([...key, 1], { ...versions[1], content: "# Older revision" });
		expect(await screen.findByTestId("bar-probe")).toHaveAttribute("data-bar", "true");
		await userEvent.click(screen.getByRole("button", { name: "plan.md" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Version history" }));
		const history = await screen.findByRole("menu", { name: "Version history" });
		await userEvent.click(within(history).getAllByRole("menuitem")[1]!);
		await waitFor(() => expect(screen.getByTestId("bar-probe")).toHaveAttribute("data-bar", "false"));
	});

	it("leaves an older version for the live file when the file is asked for, as by a chat note on it", async () => {
		const { client, rerender } = renderView(<SessionArtifactsView request={{ key: 1, path: "reports/plan.md" }} session={session()} />);
		const key = ["session-artifact-versions", "", "sess-1", "reports/plan.md"];
		const versions = [2, 1].map(version => ({ version, source: "agent", harness: "codex", createdAt: new Date(version * 60000).toISOString(), size: 10, fileFingerprint: String(version) }));
		client.setQueryDefaults(key, { staleTime: Infinity });
		client.setQueryData(key, versions);
		client.setQueryData([...key, 1], { ...versions[1], content: "# Older revision" });
		await userEvent.click(await screen.findByRole("button", { name: "plan.md" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Version history" }));
		const history = await screen.findByRole("menu", { name: "Version history" });
		await userEvent.click(within(history).getAllByRole("menuitem")[1]!);
		await waitFor(() => expect(screen.getByTestId("bar-probe")).toHaveAttribute("data-bar", "false"));

		rerender(<SessionArtifactsView request={{ key: 2, path: "reports/plan.md" }} session={session()} />);
		await waitFor(() => expect(screen.getByTestId("bar-probe")).toHaveAttribute("data-bar", "true"));
	});

	it("keeps full screen open and interactive when interacting with a portaled artifact comment composer", async () => {
		renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));

		const dialog = screen.getByRole("dialog", { name: "notes.md" });
		await new Promise((resolve) => setTimeout(resolve, 0));

		const composerHost = document.createElement("div");
		composerHost.setAttribute("data-artifact-comment-ui", "");
		const textarea = document.createElement("textarea");
		composerHost.append(textarea);
		document.body.append(composerHost);
		try {
			fireEvent.pointerDown(textarea);
			textarea.focus();
			expect(textarea).toHaveFocus();
			expect(dialog).toBeInTheDocument();

			fireEvent.keyDown(textarea, { key: "Escape", bubbles: true });
			expect(screen.getByRole("dialog", { name: "notes.md" })).toBeInTheDocument();
		} finally {
			composerHost.remove();
		}
	});

	it("identifies the latest version in both the menu and confirmation when viewing an older revision", async () => {
		const { client } = renderView(<SessionArtifactsView request={{ key: 1, path: "reports/plan.md" }} session={session()} />);
		const key = ["session-artifact-versions", "", "sess-1", "reports/plan.md"];
		const versions = [2, 1].map(version => ({ version, source: "agent", harness: "codex", createdAt: new Date(version * 60000).toISOString(), size: 10, fileFingerprint: String(version) }));
		client.setQueryDefaults(key, { staleTime: Infinity });
		client.setQueryData(key, versions);
		client.setQueryData([...key, 1], { ...versions[1], content: "# Older revision" });
		const filename = screen.getByRole("button", { name: "plan.md" });
		await userEvent.click(filename);
		await userEvent.click(screen.getByRole("menuitem", { name: "Version history" }));
		const history = await screen.findByRole("menu", { name: "Version history" });
		await userEvent.click(within(history).getAllByRole("menuitem")[1]!);
		await userEvent.click(filename);
		const label = "Add latest version to GitHub issue";
		await userEvent.click(screen.getByRole("menuitem", { name: label }));
		expect(screen.getByRole("dialog", { name: label })).toBeVisible();
	});

	it("returns keyboard focus to the filename after closing the GitHub issue dialog", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "reports/plan.md" }} session={session()} />);
		const filename = screen.getByRole("button", { name: "plan.md" });
		await userEvent.click(filename);
		await userEvent.click(screen.getByRole("menuitem", { name: "Add to GitHub issue" }));
		expect(screen.getByRole("dialog", { name: "Add to GitHub issue" })).toBeVisible();
		await userEvent.keyboard("{Escape}");
		await vi.waitFor(() => expect(filename).toHaveFocus());
	});

	it("names the open artifact once, as a menu that reveals it in the file manager and the terminal", async () => {
		const openArtifacts = vi.spyOn(aoBridge.editorHandoff, "openArtifacts");
		renderView(<SessionArtifactsView request={{ key: 1, path: "reports/plan.md" }} session={session()} />);

		expect(screen.getByRole("button", { name: "Back to artifacts" })).toBeInTheDocument();
		expect(screen.getAllByText("plan.md")).toHaveLength(1);
		await userEvent.click(screen.getByRole("button", { name: "plan.md" }));
		const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
		expect(items).toEqual(["Version history", "Add to GitHub issue", expect.stringMatching(/^Show in /), expect.stringMatching(/^Show in /), "Copy as Markdown", "Delete artifact"]);
		await userEvent.click(screen.getByRole("menuitem", { name: /^Show in (?!Terminal)/ }));
		await userEvent.click(screen.getByRole("button", { name: "plan.md" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Show in Terminal" }));

		expect(openArtifacts).toHaveBeenNthCalledWith(1, { sessionId: "sess-1", targetId: "file-manager", path: "reports/plan.md" });
		expect(openArtifacts).toHaveBeenNthCalledWith(2, { sessionId: "sess-1", targetId: "terminal", path: "reports/plan.md" });
		openArtifacts.mockRestore();
	});

	it.each([
		{ location: "local", hostId: undefined, cloud: undefined, shown: true },
		{ location: "remote", hostId: "remote-1", cloud: undefined, shown: true },
		{ location: "cloud", hostId: undefined, cloud: { orgId: "org-1", createdByUserId: "me-1" }, shown: true },
		{ location: "another member's cloud", hostId: undefined, cloud: { orgId: "org-1", createdByUserId: "someone-else" }, shown: false },
		{ location: "creatorless cloud", hostId: undefined, cloud: { orgId: "org-1" }, shown: false },
		{ location: "shared project's", hostId: undefined, cloud: { orgId: "org-1", shared: true }, shown: false },
	])("puts Share beside Edit for a $location artifact: $shown", async ({ hostId, cloud, shown }) => {
		const currentSession = { ...session(), ...(cloud ? { cloud } : {}) } as WorkspaceSession;
		renderView(<SessionArtifactsView hostId={hostId} request={{ key: 1, path: "notes.md" }} session={currentSession} />);

		await screen.findByRole("button", { name: "notes.md" });
		const share = screen.queryByRole("button", { name: "Publish: notes.md" });
		if (!shown) {
			expect(share).not.toBeInTheDocument();
			return;
		}
		expect(share).toHaveTextContent("Publish");
		// After the file's menu and the viewer's own buttons (Edit), before full screen.
		const after = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
		expect(after(screen.getByRole("button", { name: "notes.md" }), share!)).toBe(true);
		expect(after(share!, screen.getByRole("button", { name: "Maximize" }))).toBe(true);
		await userEvent.click(share!);
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
	});

	it("hides Publish while the open file is being edited", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={session()} />);
		expect(await screen.findByRole("button", { name: "Publish: notes.md" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "start editing" }));
		expect(screen.queryByRole("button", { name: "Publish: notes.md" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "stop editing" }));
		expect(screen.getByRole("button", { name: "Publish: notes.md" })).toBeInTheDocument();
	});

	it("disables Publish for a video browsers cannot play and says why", async () => {
		const video: SessionArtifact = { kind: "file", name: "clip.mkv", path: "clip.mkv", size: 2, updatedAt: "2026-09-24T00:00:00Z" };
		renderView(<SessionArtifactsView request={{ key: 1, path: "clip.mkv" }} session={session([video])} />);

		expect(await screen.findByRole("button", { name: "Publish: clip.mkv" })).toBeDisabled();
	});

	it("tells the open file whether the view is showing, so a video pauses when the inspector closes", async () => {
		const video: SessionArtifact = { kind: "file", name: "clip.mp4", path: "clip.mp4", size: 2, updatedAt: "2026-09-24T00:00:00Z" };
		const view = renderView(<SessionArtifactsView active request={{ key: 1, path: "clip.mp4" }} session={session([video])} />);
		expect(await screen.findByTestId("artifact-view")).toHaveAttribute("data-active", "true");

		view.rerender(<SessionArtifactsView active={false} request={{ key: 1, path: "clip.mp4" }} session={session([video])} />);

		expect(screen.getByTestId("artifact-view")).toHaveAttribute("data-active", "false");
	});

	it("copies a markdown artifact as Markdown", async () => {
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		renderView(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={session()} />);

		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Copy as Markdown" }));

		await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("contents of notes.md"));
		writeText.mockRestore();
	});

	it.each([
		{ location: "local", hostId: undefined, cloud: false, path: "chart.png", separators: 1, actions: [expect.stringMatching(/^Show in /), expect.stringMatching(/^Show in /), "Open in browser", "Delete artifact"] },
		{ location: "remote", hostId: "remote-1", cloud: false, path: "chart.png", separators: 0, actions: ["Delete artifact"] },
		{ location: "cloud", hostId: undefined, cloud: true, path: "chart.png", separators: 2, actions: [expect.stringMatching(/^Show in /), "Open in browser", "Download", "Delete artifact"] },
		{ location: "local", hostId: undefined, cloud: false, path: "notes.md", separators: 3, actions: ["Add to GitHub issue", expect.stringMatching(/^Show in /), expect.stringMatching(/^Show in /), "Copy as Markdown", "Delete artifact"] },
		{ location: "remote", hostId: "remote-1", cloud: false, path: "notes.md", separators: 2, actions: ["Add to GitHub issue", "Copy as Markdown", "Delete artifact"] },
		{ location: "cloud", hostId: undefined, cloud: true, path: "notes.md", separators: 3, actions: ["Add to GitHub issue", expect.stringMatching(/^Show in /), "Copy as Markdown", "Download", "Delete artifact"] },
	])("separates only populated action groups for $location $path", async ({ hostId, cloud, path, separators, actions }) => {
		const artifact: SessionArtifact = { kind: "file", name: path, path, size: 2, updatedAt: "2026-09-24T00:00:00Z" };
		const currentSession = { ...session([artifact]), ...(cloud ? { cloud: { orgId: "org-1" } } : {}) } as WorkspaceSession;
		renderView(<SessionArtifactsView hostId={hostId} request={{ key: 1, path }} session={currentSession} />);

		await userEvent.click(screen.getByRole("button", { name: path }));
		const menu = screen.getByRole("menu");
		// A media file's versions are reachable locally, or on a host that says it serves them.
		const hasHistory = !(path.endsWith(".png") && (cloud || hostId));
		expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(hasHistory ? ["Version history", ...actions] : actions);
		expect(within(menu).queryAllByRole("separator")).toHaveLength(separators + (hasHistory ? 1 : 0));
		const children = Array.from(menu.children);
		expect(children[0]).not.toHaveAttribute("role", "separator");
		expect(children.at(-1)).not.toHaveAttribute("role", "separator");
		for (let index = 1; index < children.length; index += 1) {
			if (children[index].getAttribute("role") === "separator") expect(children[index - 1]).not.toHaveAttribute("role", "separator");
		}
	});

	it("copies other artifact contents on a remote host without local reveal actions", async () => {
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const other: SessionArtifact = { kind: "file", name: "data.json", path: "data.json", size: 2, updatedAt: "2026-09-24T00:00:00Z" };
		renderView(<SessionArtifactsView hostId="remote-1" request={{ key: 1, path: "data.json" }} session={session([other])} />);

		await userEvent.click(screen.getByRole("button", { name: "data.json" }));
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Version history", "Copy contents", "Delete artifact"]);
		await userEvent.click(screen.getByRole("menuitem", { name: "Copy contents" }));

		await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("contents of data.json"));
		writeText.mockRestore();
	});

	it("deletes the open artifact after confirming", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "reports/plan.md" }} session={session()} />);

		await userEvent.click(screen.getByRole("button", { name: "plan.md" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Delete artifact" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog).toHaveTextContent("This permanently deletes plan.md");
		expect(deleteArtifactMock).not.toHaveBeenCalled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete artifact" }));

		await vi.waitFor(() => expect(deleteArtifactMock).toHaveBeenCalledWith({ path: "reports/plan.md", sessionId: "sess-1", hostId: undefined }));
		await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	});

	it("keeps the confirm open with the reason when the delete fails", async () => {
		deleteArtifactMock.mockRejectedValue(new Error("artifact file not found"));
		renderView(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={session()} />);

		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Delete artifact" }));
		const dialog = await screen.findByRole("dialog");
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete artifact" }));

		expect(await within(dialog).findByText("artifact file not found")).toBeInTheDocument();
	});

	it("offers only viewing on another member's cloud session", async () => {
		cloudAccessMock.mockReturnValue({ data: CLOUD_ROOT, isError: false, refetch: vi.fn() });
		renderView(<SessionArtifactsView session={{ ...session(), cloud: { orgId: "org-1", createdByUserId: "someone-else" } } as WorkspaceSession} />);

		// The list's cards: no edit, delete or copy to this machine.
		expect(screen.getAllByRole("button", { name: /^More actions:/ }).length).toBeGreaterThan(0);
		expect(screen.queryByRole("button", { name: /^Edit file:/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Delete artifact:/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Open in / })).toBeNull();

		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		const viewer = await screen.findByTestId("artifact-view");
		expect(viewer).toHaveAttribute("data-read-only", "true");
		expect(viewer).toHaveAttribute("data-saves", "false");
		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Version history"]);
		expect(screen.getByText("View only. Only the person who started this session can change, download or copy its files.")).toBeInTheDocument();
	});

	it("offers every action on the person's own cloud session", async () => {
		cloudAccessMock.mockReturnValue({ data: CLOUD_ROOT, isError: false, refetch: vi.fn() });
		renderView(<SessionArtifactsView session={{ ...session(), cloud: { orgId: "org-1", createdByUserId: "me-1" } } as WorkspaceSession} />);

		expect(screen.getAllByRole("button", { name: /^Edit file:/ }).length).toBeGreaterThan(0);
		expect(screen.getAllByRole("button", { name: /^Delete artifact:/ }).length).toBeGreaterThan(0);
		expect(screen.getAllByRole("button", { name: /^Open in / })).toHaveLength(1);

		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		const viewer = await screen.findByTestId("artifact-view");
		expect(viewer).toHaveAttribute("data-read-only", "false");
		expect(viewer).toHaveAttribute("data-saves", "true");
		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Version history", "Add to GitHub issue", expect.stringMatching(/^Show in /), "Copy as Markdown", "Download", "Delete artifact"]);
		expect(screen.queryByText(/^View only\./)).toBeNull();
	});

	// A session with no creator on record offers these, and the server refuses them.
	it("reads a refused delete of a cloud file as view only", async () => {
		deleteCloudArtifactMock.mockReset().mockRejectedValue(new CloudCpError("Only the person who started this session can change its files.", { status: 403, code: "artifact_not_owner" }));
		renderView(<SessionArtifactsView session={{ ...session(), cloud: { orgId: "org-1" } } as WorkspaceSession} />);

		await userEvent.click(screen.getByRole("button", { name: "Delete artifact: notes.md" }));
		const dialog = screen.getByRole("dialog");
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete artifact" }));

		expect(await within(dialog).findByText("View only. Only the person who started this session can change, download or copy its files.")).toBeInTheDocument();
	});

	it("reads a refused save of a cloud file as view only", async () => {
		cloudAccessMock.mockReturnValue({ data: CLOUD_ROOT, isError: false, refetch: vi.fn() });
		saveCloudArtifactMock.mockReset().mockRejectedValue(new CloudCpError("Only the person who started this session can change its files.", { status: 403, code: "artifact_not_owner" }));
		renderView(<SessionArtifactsView session={{ ...session(), cloud: { orgId: "org-1" } } as WorkspaceSession} />);

		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		await screen.findByTestId("artifact-view");

		await expect(capturedSave.current?.({ content: "x", expectedFileFingerprint: "f", path: "notes.md" })).rejects.toThrow(/^View only\./);
	});

	it("offers copy, download and delete for a cloud session", async () => {
		renderView(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={{ ...session(), cloud: { orgId: "org-1" } } as WorkspaceSession} />);

		await userEvent.click(screen.getByRole("button", { name: "notes.md" }));
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Version history", "Add to GitHub issue", expect.stringMatching(/^Show in /), "Copy as Markdown", "Download", "Delete artifact"]);
	});

	it("opens a requested artifact and passes its feedback request through", () => {
		renderView(<SessionArtifactsView request={{ feedback: true, key: 7, path: "notes.md" }} session={session()} />);

		const viewer = screen.getByTestId("artifact-view");
		expect(viewer).toHaveTextContent("viewer:notes.md");
		expect(viewer).toHaveAttribute("data-feedback-key", "7");
	});
});

describe("SessionArtifactsView comments", () => {
	const published = (files: SessionArtifact[] = artifacts) => files.map((file) => ({ ...file, shareUrl: `https://viewer.test/artifact/${file.name.replace(/\W/g, "-")}` }));
	const snapshotResult = () => ({
		notModified: false,
		etag: "\"r1-v2\"",
		snapshot: {
			version: 2, currentVersion: 2, revision: 1, you: { userId: "me-1", isOwner: true },
			threads: [
				{ id: "t1", version: 2, status: "open", anchor: { path: "body>h1:1", tag: "p", textHash: "000000000000000a", excerpt: "" }, createdAt: "2026-11-23T00:00:00Z", updatedAt: "2026-11-23T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0, comments: [{ id: "c-t1", threadId: "t1", clientId: "k-t1", author: { id: "sam", name: "Sam" }, body: "Note t1", createdAt: "2026-11-23T00:00:00Z", editedAt: null, deleted: false }] },
				{ id: "t2", version: 2, status: "open", anchor: { path: "body>p:1", tag: "p", textHash: "000000000000000b", excerpt: "" }, createdAt: "2026-11-23T00:00:00Z", updatedAt: "2026-11-23T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0, comments: [{ id: "c-t2", threadId: "t2", clientId: "k-t2", author: { id: "sam", name: "Sam" }, body: "Note t2", createdAt: "2026-11-23T00:00:00Z", editedAt: null, deleted: false }] },
				{ id: "t3", version: 2, status: "resolved", anchor: { path: "body>p:2", tag: "p", textHash: "000000000000000c", excerpt: "" }, createdAt: "2026-11-23T00:00:00Z", updatedAt: "2026-11-23T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0, comments: [{ id: "c-t3", threadId: "t3", clientId: "k-t3", author: { id: "sam", name: "Sam" }, body: "Note t3", createdAt: "2026-11-23T00:00:00Z", editedAt: null, deleted: false }] },
			],
		},
	});
	const renderWithComments = (node: ReactNode) => ({ ...renderView(node), commentsClient: { list: listCommentsMock } });

	beforeEach(() => {
		cloudAccessMock.mockReset().mockReturnValue({ data: CLOUD_ROOT, isError: false, refetch: vi.fn() });
		listCommentsMock.mockReset().mockResolvedValue(snapshotResult());
	});

	it("puts Comments between Publish and Full screen with the link's open-thread count", async () => {
		const { commentsClient: client } = renderWithComments(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={session(published())} />);
		const comments = await screen.findByRole("button", { name: "Comment on part of this file · Comments, 2 open" });
		const after = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
		expect(after(screen.getByRole("button", { name: /^(Published|Republish|Publish): notes\.md$/ }), comments)).toBe(true);
		expect(after(comments, screen.getByRole("button", { name: "Maximize" }))).toBe(true);
		expect(within(comments).getByTestId("local-artifact-comments-count")).toHaveTextContent("2");
		expect(client.list).toHaveBeenCalledWith("notes-md", expect.objectContaining({ allVersions: true }));
		// A published file's comments are its link's threads, in the same views as an unpublished file's.
		expect(screen.getByTestId("artifact-view")).toHaveAttribute("data-published-slug", "notes-md");
	});

	it.each([
		{ why: "an unpublished file", files: artifacts, path: "notes.md", cloud: undefined },
		{ why: "a published file that takes no comments (PDF)", files: published([{ kind: "file", name: "report.pdf", path: "report.pdf", size: 1, updatedAt: "2026-09-22T00:00:00Z" }]), path: "report.pdf", cloud: undefined },
		{ why: "another member's cloud session", files: published(), path: "notes.md", cloud: { orgId: "org-1", createdByUserId: "someone-else" } },
		{ why: "a shared project's session", files: published(), path: "notes.md", cloud: { orgId: "org-1", shared: true } },
	])("shows no link's comments for $why", async ({ files, path, cloud }) => {
		const { commentsClient: client } = renderWithComments(<SessionArtifactsView request={{ key: 1, path }} session={{ ...session(files), ...(cloud ? { cloud } : {}) } as WorkspaceSession} />);
		await screen.findByRole("button", { name: path.split("/").pop()! });
		expect(screen.queryByRole("button", { name: /Comments, \d+ open/ })).not.toBeInTheDocument();
		expect(client.list).not.toHaveBeenCalled();
		// Without a link of its own, the file's comments are kept here.
		expect(screen.getByTestId("artifact-view")).toHaveAttribute("data-published-slug", "");
	});

	it("brings a terminal session's chat box to every published file, with or without comments on its link", async () => {
		chatComposer.open = false;
		onTestFinished(() => { chatComposer.open = true; });
		const files = published([...artifacts, { kind: "file", name: "report.pdf", path: "report.pdf", size: 1, updatedAt: "2026-09-22T00:00:00Z" }]);
		const { rerender } = renderWithComments(<SessionArtifactsView request={{ key: 1, path: "report.pdf" }} session={session(files)} />);
		expect(await screen.findByTestId("artifact-chat-dock")).toBeInTheDocument();

		rerender(<SessionArtifactsView request={{ key: 2, path: "notes.md" }} session={session(files)} />);
		await screen.findByRole("button", { name: "Comment on part of this file · Comments, 2 open" });
		expect(screen.getByTestId("artifact-chat-dock")).toBeInTheDocument();
	});

	it("shows Comments for the owner's published cloud file", async () => {
		const current = { ...cloudSession(), cloud: { orgId: "org-1", createdByUserId: "me-1" } } as WorkspaceSession;
		current.artifactFiles = published(current.artifactFiles);
		renderWithComments(<SessionArtifactsView request={{ key: 1, path: "docs/notes.md" }} session={current} />);
		expect(await screen.findByRole("button", { name: "Comment on part of this file · Comments, 2 open" })).toBeInTheDocument();
		expect(screen.getByTestId("artifact-view")).toHaveAttribute("data-published-slug", "notes-md");
	});

	it("shows an archived session's published page's threads from its link and takes new ones, with nothing to send", async () => {
		const current = { ...cloudSession(), isTerminated: true, cloud: { orgId: "org-1", createdByUserId: "me-1" } } as WorkspaceSession;
		current.artifactFiles = published(current.artifactFiles);
		const { commentsClient: client } = renderWithComments(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={current} />);
		expect(await screen.findByTestId("local-threads-footer")).toBeInTheDocument();
		expect(client.list).toHaveBeenCalledWith("report-html", expect.objectContaining({ allVersions: true }));
		expect(screen.getByRole("button", { name: "Send 2 in chat" })).toBeDisabled();
		expect(screen.getByRole("button", { name: /^Comment on part of this file/ })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "report.html" }));
		expect(screen.getByRole("menuitem", { name: "Add feedback" })).toBeInTheDocument();
	});

	it("takes new comments only on registered files, not on one a chat link opens or the list shows when nothing is registered, keeping the comments those have", async () => {
		const at = "2026-09-25T00:00:00Z";
		const files: SessionArtifact[] = [
			...artifacts,
			{ kind: "markdown", name: "scratch.md", path: "scratch.md", size: 5, updatedAt: at },
			{ kind: "html", name: "scratch.html", path: "scratch.html", inlineUrl: "http://ao-inline-artifact.sess-1.localhost/scratch.html", size: 5, updatedAt: at },
		];
		const key = artifactCommentsKey("sess-1", "scratch.html");
		useArtifactCommentsStore.getState().addThread(key, { sessionId: "sess-1", path: "scratch.html", name: "scratch.html" }, { place: { kind: "file" }, body: "Old note" });
		const addComment = { name: /^Comment on part of this file/ };
		const shown = async (path: string) => {
			await screen.findByText(`viewer:${path}`);
			return screen.getByTestId("artifact-view");
		};
		try {
			const view = renderView(<SessionArtifactsView request={{ key: 1, path: "notes.md" }} session={session(files)} />);
			expect(await shown("notes.md")).toHaveAttribute("data-no-feedback", "false");
			expect(screen.getByRole("button", addComment)).toBeInTheDocument();

			view.rerender(<SessionArtifactsView request={{ key: 2, path: "scratch.md" }} session={session(files)} />);
			const scratch = await shown("scratch.md");
			expect(scratch).toHaveAttribute("data-no-feedback", "true");
			expect(scratch).toHaveAttribute("data-can-send", "true");
			expect(screen.queryByRole("button", addComment)).not.toBeInTheDocument();

			// An unregistered page's own comment stays, to read, resolve and send; it takes no new one.
			view.rerender(<SessionArtifactsView request={{ key: 3, path: "scratch.html" }} session={session(files)} />);
			expect(await screen.findByRole("button", { name: "Send 1 in chat" })).toBeEnabled();
			expect(screen.queryByRole("button", addComment)).not.toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "scratch.html" }));
			expect(screen.queryByRole("menuitem", { name: "Add feedback" })).not.toBeInTheDocument();
			await userEvent.keyboard("{Escape}");

			// Archived, a registered file still takes comments, and nothing is sent.
			view.rerender(<SessionArtifactsView request={{ key: 4, path: "notes.md" }} session={{ ...session(files), isTerminated: true }} />);
			const archived = await shown("notes.md");
			expect(archived).toHaveAttribute("data-no-feedback", "false");
			expect(archived).toHaveAttribute("data-can-send", "false");
			expect(screen.getByRole("button", addComment)).toBeInTheDocument();
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
		}
	});

	it("takes no new comments on the files it lists when its session registered none", async () => {
		const unregistered = artifacts.map(({ registered: _registered, ...file }) => file);
		renderView(<SessionArtifactsView session={session(unregistered)} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(await screen.findByTestId("artifact-view")).toHaveAttribute("data-no-feedback", "true");
		expect(screen.queryByRole("button", { name: /^Comment on part of this file/ })).not.toBeInTheDocument();
	});

});

/** Every element the DOM gained while `run` ran, kept even if later removed: catches a list shown for a frame. */
function addedDuring(run: () => void): Element[] {
	const added: Element[] = [];
	const collect = (records: MutationRecord[]) => {
		for (const record of records) for (const node of record.addedNodes) if (node instanceof Element) added.push(node);
	};
	const observer = new MutationObserver(collect);
	observer.observe(document.body, { childList: true, subtree: true });
	try {
		run();
	} finally {
		collect(observer.takeRecords());
		observer.disconnect();
	}
	return added;
}

const showedList = (added: Element[]) => added.some((node) => node.matches("ul[data-artifact-scroll]") || node.querySelector("ul[data-artifact-scroll]") !== null);

/** jsdom does not scroll: give elements a scroll position that sticks, for the scroll memory tests. */
function stickyScroll() {
	const positions = new WeakMap<Element, { top: number; left: number }>();
	const at = (element: Element) => positions.get(element) ?? { top: 0, left: 0 };
	Object.defineProperties(HTMLElement.prototype, {
		scrollTop: { configurable: true, get() { return at(this).top; }, set(value: number) { positions.set(this, { ...at(this), top: value }); } },
		scrollLeft: { configurable: true, get() { return at(this).left; }, set(value: number) { positions.set(this, { ...at(this), left: value }); } },
	});
	return () => {
		delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
		delete (HTMLElement.prototype as { scrollLeft?: number }).scrollLeft;
	};
}

describe("SessionArtifactsView comes back as it was left", () => {
	// Set here too, so this block runs on its own (as with -t), not only after the blocks above.
	beforeEach(() => {
		cloudAccessMock.mockReset().mockReturnValue({ data: undefined, isError: false, refetch: vi.fn() });
	});
	const otherSession = (): WorkspaceSession => ({ id: "sess-2", artifactFiles: artifacts } as WorkspaceSession);

	it("shows the file opened from the gallery again on return, with no list in between", async () => {
		const first = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		first.unmount();

		const added = addedDuring(() => { renderView(<SessionArtifactsView session={session()} />); });
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		expect(showedList(added)).toBe(false);
	});

	it("keeps each session's own open file across switches", async () => {
		// The inspector keys the view per session, as a switch does.
		const view = renderView(<SessionArtifactsView key="sess-1" session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		view.rerender(<SessionArtifactsView key="sess-2" session={otherSession()} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /^plan\.md/ }));
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:reports/plan.md");

		view.rerender(<SessionArtifactsView key="sess-1" session={session()} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		view.rerender(<SessionArtifactsView key="sess-2" session={otherSession()} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:reports/plan.md");
	});

	it("comes back to the list when the list was showing, without acting on an open request again", async () => {
		const request = { key: 1, path: "notes.md" };
		const first = renderView(<SessionArtifactsView request={request} session={session()} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
		await userEvent.click(screen.getByRole("button", { name: "Back to artifacts" }));
		first.unmount();

		renderView(<SessionArtifactsView request={request} session={session()} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^notes\.md/ })).toBeInTheDocument();
	});

	it("opens a file asked for while the view was away instead of the one left open", async () => {
		const first = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		first.unmount();

		renderView(<SessionArtifactsView request={{ key: 7, path: "reports/plan.md" }} session={session()} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:reports/plan.md");
	});

	it("follows a file renamed while the view was away", async () => {
		const first = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		first.unmount();

		const renamed = artifacts.map((artifact) => artifact.path === "notes.md" ? { ...artifact, name: "minutes.md", path: "docs/minutes.md", previousPaths: ["notes.md"] } : artifact);
		renderView(<SessionArtifactsView session={session(renamed)} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:docs/minutes.md");
		expect(screen.getByRole("button", { name: "minutes.md" })).toBeInTheDocument();
	});

	it("shows the list when the file left open was deleted meanwhile, and stays there if it comes back", async () => {
		const first = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		first.unmount();

		const remaining = artifacts.filter((artifact) => artifact.path !== "notes.md");
		const view = renderView(<SessionArtifactsView session={session(remaining)} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		expect(screen.queryByText(/isn't in this session's artifacts yet/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^plan\.md/ })).toBeInTheDocument();
		view.rerender(<SessionArtifactsView session={session()} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
	});

	it("lets go of a file left open once a still-loading list comes in without it", async () => {
		const first = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		first.unmount();

		const remaining = artifacts.filter((artifact) => artifact.path !== "notes.md");
		const loading = (files: SessionArtifact[], pending: boolean) => ({ ...session(files), artifactFilesPending: pending } as WorkspaceSession);
		const view = renderView(<SessionArtifactsView session={loading([], true)} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		view.rerender(<SessionArtifactsView session={loading(remaining, false)} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		// Gone when the list came in: a file by that name later is not reopened.
		view.rerender(<SessionArtifactsView session={loading(artifacts, false)} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
	});

	it("keeps a request that arrives as a still-loading list comes in without the file left open", async () => {
		const first = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		first.unmount();

		const remaining = artifacts.filter((artifact) => artifact.path !== "notes.md");
		const view = renderView(<SessionArtifactsView session={{ ...session([]), artifactFilesPending: true } as WorkspaceSession} />);
		view.rerender(<SessionArtifactsView request={{ key: 7, path: "reports/plan.md" }} session={session(remaining)} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:reports/plan.md");
	});

	it("opens a file left open once a still-loading list lists it", async () => {
		const first = renderView(<SessionArtifactsView session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
		first.unmount();

		const view = renderView(<SessionArtifactsView session={{ ...session([]), artifactFilesPending: true } as WorkspaceSession} />);
		expect(screen.queryByTestId("artifact-view")).not.toBeInTheDocument();
		view.rerender(<SessionArtifactsView session={session()} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:notes.md");
	});

	it("brings back a page's zoom, and its source when the source was showing", async () => {
		const first = renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
		await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
		expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("125%");
		first.unmount();
		expect(useUiStore.getState().inspectorSessions["sess-1"]?.artifactsView).toEqual({ path: "report.html", zoom: 1.25, requestKey: 1 });

		const second = renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		expect(document.querySelector('iframe[title="report.html"]')).not.toBeNull();
		expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("125%");
		second.unmount();

		act(() => useUiStore.getState().setArtifactsView("sess-1", { path: "report.html", htmlSource: true, requestKey: 1 }));
		renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		expect(screen.getByTestId("artifact-view")).toHaveTextContent("viewer:report.html");
		expect(document.querySelector('iframe[title="report.html"]')).toBeNull();
	});

	it("opens a page on its source while an unsaved edit is kept for it", async () => {
		const drafts = artifactDraftKeys("sess-1", "report.html");
		keepArtifactDraft(drafts, { content: "<p>mine</p>", edit: "edit-1", fingerprint: "fingerprint" });
		onTestFinished(() => discardArtifactDraft(drafts));
		const view = renderView(<SessionArtifactsView request={{ key: 1, path: "report.html" }} session={session()} />);
		expect(document.querySelector('iframe[title="report.html"]')).toBeNull();
		view.rerender(<SessionArtifactsView request={{ key: 2, path: "report.html" }} session={session()} />);
		expect(document.querySelector('iframe[title="report.html"]')).toBeNull();
	});

	it("comes back to a page, not its source, when the source is too large to read", () => {
		act(() => useUiStore.getState().setArtifactsView("sess-1", { path: "big.html", htmlSource: true }));
		renderView(<SessionArtifactsView session={session([...artifacts, BIG_PAGE])} />);
		expect(document.querySelector('iframe[title="big.html"]')).not.toBeNull();
		expect(screen.queryByText(/too large/)).toBeNull();
	});

	it("comes back to a page, not its source, when its list arrives after the view and the source is too large to read", async () => {
		act(() => useUiStore.getState().setArtifactsView("sess-1", { path: "big.html", htmlSource: true }));
		const view = renderView(<SessionArtifactsView session={{ ...session([]), artifactFiles: undefined, artifactFilesPending: true } as WorkspaceSession} />);
		view.rerender(<SessionArtifactsView session={session([...artifacts, BIG_PAGE])} />);
		await waitFor(() => expect(document.querySelector('iframe[title="big.html"]')).not.toBeNull());
		expect(screen.queryByText(/too large/)).toBeNull();
	});

	it("keeps a page's source left open when its list arrives after the view and the source can be read", async () => {
		act(() => useUiStore.getState().setArtifactsView("sess-1", { path: "report.html", htmlSource: true }));
		const view = renderView(<SessionArtifactsView session={{ ...session([]), artifactFiles: undefined, artifactFilesPending: true } as WorkspaceSession} />);
		view.rerender(<SessionArtifactsView session={session()} />);
		expect(await screen.findByTestId("artifact-view")).toHaveTextContent("viewer:report.html");
		expect(document.querySelector('iframe[title="report.html"]')).toBeNull();
	});

	it("scrolls the open file, and the list, back to where they were left", async () => {
		const restoreScroll = stickyScroll();
		try {
			const first = renderView(<SessionArtifactsView session={session()} />);
			const list = screen.getByRole("list");
			list.scrollTop = 180;
			fireEvent.scroll(list);
			first.unmount();
			expect(useUiStore.getState().inspectorSessions["sess-1"]?.artifactsView?.scroll).toEqual({ x: 0, y: 180 });

			const second = renderView(<SessionArtifactsView session={session()} />);
			expect(screen.getByRole("list").scrollTop).toBe(180);
			await userEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
			const scroller = screen.getByTestId("artifact-view");
			// A file opens at its top, not at the list's scroll.
			expect(scroller.scrollTop).toBe(0);
			scroller.scrollTop = 240;
			fireEvent.scroll(scroller);
			second.unmount();

			renderView(<SessionArtifactsView session={session()} />);
			expect(screen.getByTestId("artifact-view").scrollTop).toBe(240);
		} finally {
			restoreScroll();
		}
	});
});

describe("initialArtifactsView", () => {
	it("keeps a file left open while the session's list is still loading", () => {
		expect(initialArtifactsView({ path: "notes.md", zoom: 2 }, null, [], true)).toMatchObject({ path: "notes.md", zoom: 2 });
		const fallback = initialArtifactsView({ path: "notes.md", zoom: 2 }, null, [], false);
		expect(fallback.path).toBeNull();
		expect(fallback.zoom).toBeUndefined();
	});

	it("keeps waiting for a requested file the list did not have yet", () => {
		expect(initialArtifactsView({ path: "fresh.md", awaited: true, requestKey: 3 }, { key: 3, path: "fresh.md" }, artifacts, false))
			.toMatchObject({ path: "fresh.md", awaited: true });
	});

	it("brings back an HTML file's source only when the source can be read", () => {
		expect(initialArtifactsView({ path: "report.html", htmlSource: true }, null, artifacts, false).htmlSource).toBe(true);
		expect(initialArtifactsView({ path: "big.html", htmlSource: true }, null, [...artifacts, BIG_PAGE], false).htmlSource).toBe(false);
	});

	it("drops a saved version for a renamed file, which belongs to the old path", () => {
		const renamed = [{ ...artifacts[0], path: "docs/notes.md", previousPaths: ["notes.md"] }];
		expect(initialArtifactsView({ path: "notes.md", previewVersion: 4 }, null, renamed, false)).toMatchObject({ path: "docs/notes.md", previewVersion: null });
	});
});
