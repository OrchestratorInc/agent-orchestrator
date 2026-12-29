import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { useUiStore } from "../stores/ui-store";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import { useSessionImportStore } from "../stores/session-import-store";
import { peekSessionSearchReveal, resetSessionSearchReveals } from "../lib/session-search-reveal";
import { sessionUiKey } from "../lib/hosts";

const navigateMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
const choosePathMock = vi.hoisted(() => vi.fn());
const getMock = vi.hoisted(() => vi.fn());
// The other AO machines connected; none unless a test connects some.
const connectedHostsMock = vi.hoisted(() => ({ value: [] as string[] }));
const postMock = vi.hoisted(() => vi.fn());
const openExternalMock = vi.hoisted(() => vi.fn());
const writeTextMock = vi.hoisted(() => vi.fn());
const restoreMock = vi.hoisted(() => vi.fn());
const workspaceSubscriptionMock = vi.hoisted(() => vi.fn());
const sessionHostMock = vi.hoisted(() => vi.fn());
const cloudChatSearchMock = vi.hoisted(() => vi.fn());
const cloudMeMock = vi.hoisted(() => vi.fn());
const cloudListSessionsMock = vi.hoisted(() => vi.fn());
const cloudUser = vi.hoisted(() => ({ id: "user-1", baseUrl: "https://cloud.example.test" }));
const createProjectFlowMock = vi.hoisted(() => ({
	props: null as null | {
		existingProjectPaths?: readonly string[];
		onCreateStandaloneAgent?: () => void;
		onOpenExistingProject?: (path: string) => void | Promise<void>;
	},
	lastOpenSignal: 0,
}));

const ctx = vi.hoisted(() => {
	const workspaces: WorkspaceSummary[] = [
		{
			id: "proj-1",
			name: "app",
			path: "/repos/app",
			type: "main",
			orchestratorAgent: "codex",
			sessions: [
				{
					id: "w-merge",
					workspaceId: "proj-1",
					workspaceName: "app",
					title: "ship banner",
					provider: "codex",
					kind: "worker",
					branch: "feature/ship",
					status: "mergeable",
					updatedAt: "2026-06-10T00:00:00Z",
					prs: [],
				},
				{
					id: "w-fix",
					workspaceId: "proj-1",
					workspaceName: "app",
					title: "fix flake",
					provider: "codex",
					kind: "worker",
					branch: "feature/fix",
					status: "working",
					updatedAt: "2026-06-10T00:00:00Z",
					prs: [],
				},
				{
					id: "w-archived",
					workspaceId: "proj-1",
					workspaceName: "app",
					title: "archived cleanup",
					provider: "codex",
					kind: "worker",
					branch: "feature/archived",
					status: "terminated",
					updatedAt: "2026-06-10T00:00:00Z",
					prs: [],
				},
				{
					id: "orch",
					workspaceId: "proj-1",
					workspaceName: "app",
					title: "orchestrate",
					provider: "codex",
					kind: "orchestrator",
					branch: "main",
					status: "working",
					updatedAt: "2026-06-10T00:00:00Z",
					prs: [],
				},
			],
		},
		{
			id: "proj-2",
			name: "lib",
			path: "/repos/lib",
			type: "main",
			orchestratorAgent: "codex",
			sessions: [],
		},
	];
	return {
		params: {} as { hostId?: string; projectId?: string; sessionId?: string },
		workspaces,
		// The mocked route and workspace hooks subscribe here, as the real ones
		// subscribe to the router and the query cache, so the memoized palette
		// re-reads them when a test changes `params` or `workspaces`.
		version: 0,
		listeners: new Set<() => void>(),
	};
});

function subscribeCtx(listener: () => void) {
	ctx.listeners.add(listener);
	return () => ctx.listeners.delete(listener);
}

function ctxVersion() {
	return ctx.version;
}

function notifyCtxChange() {
	ctx.version += 1;
	for (const listener of ctx.listeners) listener();
}


vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigateMock,
	useParams: () => {
		useSyncExternalStore(subscribeCtx, ctxVersion);
		return ctx.params;
	},
}));

vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: { searchChats: cloudChatSearchMock, me: cloudMeMock, listSessions: cloudListSessionsMock },
		ready: true,
		baseUrl: cloudUser.baseUrl,
		userId: cloudUser.id,
	}),
}));

const artifactGroups = vi.hoisted(() => ({ current: [] as import("../lib/artifacts").ArtifactGroup[], enabled: [] as boolean[], remoteWorkspaces: [] as WorkspaceSummary[] }));
vi.mock("../hooks/useAllArtifacts", () => ({
	useAllArtifacts: (options?: { enabled?: boolean }) => {
		artifactGroups.enabled.push(options?.enabled !== false);
		return { groups: artifactGroups.current, remote: { data: artifactGroups.remoteWorkspaces } };
	},
}));

vi.mock("../hooks/useWorkspaceQuery", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useWorkspaceQuery")>(),
	useWorkspaceQuery: (options: { subscribed?: boolean }) => {
		useSyncExternalStore(subscribeCtx, ctxVersion);
		workspaceSubscriptionMock(options);
		return { data: ctx.workspaces };
	},
	useRemoteWorkspaces: () => ({ data: [], loadedProjectHostIds: [], failedHostIds: [] }),
	workspaceQueryKey: ["workspaces"],
}));

vi.mock("../lib/shell-context", () => ({
	useShell: () => ({ cloneProject: vi.fn(), createProject: vi.fn(), initializeProjectRepository: vi.fn(), daemonStatus: { state: "ready" } }),
}));

vi.mock("../lib/spawn-orchestrator", () => ({ spawnOrchestrator: spawnMock }));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		GET: getMock,
		POST: postMock,
	},
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code
			: undefined,
	apiErrorMessage: (error: unknown, fallback = "Request failed") => {
		if (error instanceof Error) return error.message;
		if (typeof error === "object" && error !== null && "message" in error) {
			return String((error as { message: unknown }).message);
		}
		return fallback;
	},
}));

// Search across machines is its own hook with its own tests; here it says what
// the other machines answered. By default there are none.
const remoteSearchMock = vi.hoisted(() => {
	const none = { answers: [] as unknown[], settled: true };
	return { none, value: none };
});
vi.mock("../hooks/useRemoteMachineSearch", () => ({
	// The answers are for the words the palette asked about.
	useRemoteMachineSearch: (request: { query: string }) => ({ query: request.query.trim(), ...remoteSearchMock.value }),
}));

vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (hostId?: string) => {
		sessionHostMock(hostId);
		return { GET: getMock, POST: postMock };
	},
	clientForHost: () => ({ GET: getMock, POST: postMock }),
	// The session menu's hooks read the connected hosts.
	subscribeConnectedHosts: () => () => {},
	connectedHost: () => undefined,
	connectedHosts: () => connectedHostsMock.value,
}));


vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: {
			openExternal: openExternalMock,
			onShortcut: (listener: Parameters<typeof appShortcutBus.subscribe>[0]) => appShortcutBus.subscribe(listener),
		},
		clipboard: { writeText: writeTextMock },
	},
}));

vi.mock("../hooks/useRestoreSession", () => ({ useRestoreSession: () => restoreMock }));

vi.mock("./CreateProjectFlow", () => ({
	CreateProjectFlow: (props: {
		openSignal?: number;
		existingProjectPaths?: readonly string[];
		onOpenExistingProject?: (path: string) => void | Promise<void>;
	}) => {
		createProjectFlowMock.props = props;
		if (props.openSignal && props.openSignal !== createProjectFlowMock.lastOpenSignal) {
			createProjectFlowMock.lastOpenSignal = props.openSignal;
			choosePathMock();
		}
		return null;
	},
}));

import { CommandPalette } from "./CommandPalette";
import { onDedicatedShortcut } from "../hooks/useAppShortcut";
import { appShortcutBus } from "../test/app-shortcut-bus";

function renderPalette(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	const wrap = () => (
		<QueryClientProvider client={queryClient}>
			<CommandPalette />
		</QueryClientProvider>
	);
	const result = render(wrap());
	return {
		...result,
		rerenderPalette: () => {
			act(() => notifyCtxChange());
			result.rerender(wrap());
		},
	};
}

function pressKey(init: KeyboardEventInit): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
	act(() => {
		window.dispatchEvent(event);
	});
	return event;
}

function pressEscape(init: KeyboardEventInit = {}): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
	act(() => {
		document.body.dispatchEvent(event);
	});
	return event;
}

const paletteInput = () => screen.queryByPlaceholderText(/search sessions/i);

/**
 * Matches a palette row by its whole title. A typed query draws the matched
 * part of a title in its own span, so the title text is no longer one node.
 */
const rowTitle = (title: string | RegExp) => (_content: string, element: Element | null) => {
	if (element?.getAttribute("data-slot") !== "command-item-title") return false;
	const text = element.textContent ?? "";
	return typeof title === "string" ? text === title : title.test(text);
};

beforeEach(() => {
	artifactGroups.remoteWorkspaces = [];
	ctx.params = {};
	ctx.workspaces[0].orchestratorAgent = "codex";
	delete ctx.workspaces[0].hostId;
	delete ctx.workspaces[0].kind;
	ctx.workspaces[1].orchestratorAgent = "codex";
	delete ctx.workspaces[1].hostId;
	delete ctx.workspaces[1].kind;
	for (const session of ctx.workspaces.flatMap((workspace) => workspace.sessions)) {
		delete session.cloud;
		delete session.hostId;
	}
	ctx.workspaces[0].sessions[0].prs = [];
	navigateMock.mockReset();
	spawnMock.mockReset();
	choosePathMock.mockReset();
	getMock.mockReset();
	// Opening the palette now asks for recent sessions, so the default mock must
	// answer the search and index-status endpoints. A test that cares about a
	// specific search response overrides this.
	getMock.mockImplementation(async (path: string) => {
		if (String(path).includes("/search/index-status")) {
			return { data: { coverage: { state: "ready" } } };
		}
		// Chat-message search (palette "Messages") answers with no hits by default.
		if (String(path) === "/api/v1/conversations/search") return { data: { results: [] } };
		if (String(path).includes("/search/sessions")) {
			return {
				data: {
					query: "",
					results: [],
					total: 0,
					limit: 8,
					offset: 0,
					sort: "recent",
					coverage: { state: "ready" },
				},
			};
		}
		return { data: {} };
	});
	postMock.mockReset();
	openExternalMock.mockReset();
	writeTextMock.mockReset();
	restoreMock.mockReset();
	workspaceSubscriptionMock.mockReset();
	sessionHostMock.mockReset();
	cloudChatSearchMock.mockReset().mockResolvedValue({ results: [] });
	cloudListSessionsMock.mockReset().mockResolvedValue({ items: [] });
	cloudMeMock.mockReset().mockResolvedValue({ user: { id: "cp-user" }, organizations: [{ id: "org-member" }] });
	cloudUser.id = "user-1";
	cloudUser.baseUrl = "https://cloud.example.test";
	createProjectFlowMock.props = null;
	createProjectFlowMock.lastOpenSignal = 0;
	restoreMock.mockResolvedValue({ status: "success" });
	act(() => {
		useSessionImportStore.setState({ dialog: null });
		useUiStore.setState({
			isCommandPaletteOpen: false,
			themePreference: "dark",
			resolvedTheme: "dark",
			restartingProjectIds: new Set(),
			settingsModal: null,
			workspaceFileOpenRequest: null,
			chatMessageFocusRequest: null,
		});
	});
});

afterEach(() => {
	document.querySelectorAll(".xterm, [data-fake-modal]").forEach((node) => node.remove());
});

describe("CommandPalette gating", () => {
	it("does not mount the project-import flow until New project is selected", async () => {
		renderPalette();
		expect(createProjectFlowMock.props).toBeNull();

		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		expect(createProjectFlowMock.props).toBeNull();

		fireEvent.click(screen.getByText(rowTitle("New project")));
		await waitFor(() => expect(createProjectFlowMock.props).not.toBeNull());
	});

	it("starts a problem report and closes", async () => {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.click(screen.getByText(rowTitle("Report a problem")));
		await waitFor(() => expect(useUiStore.getState().isCommandPaletteOpen).toBe(false));
		expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: STANDALONE_WORKSPACE_ID });
	});

	it.each(["bug", "report"])("starts a problem report when Enter follows %s", async (query) => {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.change(input, { target: { value: query } });
		await screen.findByText(rowTitle("Report a problem"));
		fireEvent.keyDown(input, { key: "Enter" });

		await waitFor(() => expect(useUiStore.getState().isCommandPaletteOpen).toBe(false));
		expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: STANDALONE_WORKSPACE_ID });
	});

	it("subscribes to workspace updates only while open", () => {
		renderPalette();
		expect(workspaceSubscriptionMock).not.toHaveBeenCalled();

		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		expect(workspaceSubscriptionMock).toHaveBeenCalledWith({ subscribed: true });
	});

	it("opens the root command palette on Cmd+K after Quick Open closes and unmounts", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		mockSearch([]);
		renderPalette();

		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		await screen.findByPlaceholderText("Search files");

		act(() => useUiStore.getState().setCommandPaletteOpen(false));
		await new Promise((resolve) => window.setTimeout(resolve, 350));

		act(() => appShortcutBus.emit({ id: "command-palette" }));
		await screen.findByPlaceholderText(/search sessions/i);
		expect(screen.queryByPlaceholderText("Search files")).toBeNull();
	});

	it("finds artifacts by name while searching and opens the picked one's preview", async () => {
		artifactGroups.current = [{
			id: "proj-1",
			name: "app",
			isScratchpad: false,
			cloud: false,
			rows: [
				{ path: "out/pricing-analysis.html", name: "pricing-analysis.html", kind: "html", updatedAt: "2026-12-01T00:00:00Z", sessionId: "w-merge", sessionTitle: "Pricing", projectId: "proj-1" },
				{ path: "out/notes.md", name: "notes.md", kind: "markdown", updatedAt: "2026-12-02T00:00:00Z", sessionId: "w-notes", sessionTitle: "Notes", projectId: "proj-1" },
				{ path: "out/report.md", name: "report.md", kind: "markdown", updatedAt: "2026-12-02T00:00:00Z", sessionId: "w-acme", sessionTitle: "Quarterly review", projectId: "proj-1", hostId: "studio" },
				{ path: "pricing-site/index.html", name: "pricing-site", kind: "html", updatedAt: "2026-12-03T00:00:00Z", sessionId: "w-merge", sessionTitle: "Pricing", projectId: "proj-1", bundle: { path: "pricing-site", fileCount: 3 } },
			],
		}];
		artifactGroups.enabled = [];
		renderPalette();
		// Closed, the palette reads no artifacts.
		expect(artifactGroups.enabled.every((enabled) => !enabled)).toBe(true);
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		// Nothing typed lists no artifacts.
		expect(screen.queryByText(rowTitle("pricing-analysis.html"))).toBeNull();

		fireEvent.change(input, { target: { value: "pricing" } });
		const row = await screen.findByText(rowTitle("pricing-analysis.html"));
		expect(artifactGroups.enabled.at(-1)).toBe(true);
		// A bundle opens on the Artifacts page, so it is offered here though it can't be attached.
		expect(screen.getByText(rowTitle("pricing-site"))).toBeTruthy();
		expect(screen.getByText("Artifacts")).toBeTruthy();
		expect(screen.queryByText(rowTitle("notes.md"))).toBeNull();

		fireEvent.click(row);
		await waitFor(() => expect(useUiStore.getState().isCommandPaletteOpen).toBe(false));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/artifacts" });
		expect(useArtifactsViewStore.getState().openArtifact).toMatchObject({ row: { name: "pricing-analysis.html" }, projectName: "app" });
		useArtifactsViewStore.getState().requestOpenArtifact(null);

		// A session title matches too, inside a word, and a remote host's row names its machine.
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "uarterl" } });
		expect(await screen.findByText(rowTitle("report.md"))).toBeTruthy();
		expect(screen.getByText("studio")).toBeTruthy();
		artifactGroups.current = [];
	});

});

/** Answers the palette's searches: file names, file contents and chats. */
function mockSearch(names: unknown[], content: unknown[] = [], messages: unknown[] = []) {
	getMock.mockImplementation(async (path: string) => {
		if (path.endsWith("/workspace/search/content")) return { data: { results: content } };
		if (path === "/api/v1/conversations/search") return { data: { results: messages } };
		if (path.endsWith("/workspace/search")) return { data: { query: "", results: names, truncated: false } };
		return { data: {} };
	});
}

describe("CommandPalette workspace file search", () => {
	it("searches the current session and requests the selected file without navigating", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		mockSearch([{ path: "src/components/App.tsx", status: "modified", size: 42, binary: false, fileFingerprint: "v1" }]);
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const input = await screen.findByPlaceholderText("Search files");
		fireEvent.change(input, { target: { value: "App" } });

		const file = await screen.findByText(rowTitle("App.tsx"), {}, { timeout: 2_000 });
		fireEvent.click(file);

		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({
			sessionId: "w-fix",
			path: "src/components/App.tsx",
		});
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it.each(["none", "input", "footer", "heading", "row"])("only opens an earlier query's file after deliberately selecting its row (pointer: %s)", async (pointerTarget) => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		getMock.mockImplementation(async (path: string, init: { params: { query: { query: string } } }) => {
			if (path.endsWith("/workspace/search")) {
				if (init.params.query.query === "zqx1") return { data: { query: "zqx1", results: [{ path: "src/zqx1.ts" }], truncated: false } };
				return new Promise(() => {});
			}
			if (path.endsWith("/workspace/search/content")) return { data: { results: [] } };
			if (path === "/api/v1/conversations/search") return { data: { results: [] } };
			return { data: {} };
		});
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const input = await screen.findByPlaceholderText("Search files");
		fireEvent.change(input, { target: { value: "zqx1" } });
		await screen.findByText(rowTitle("zqx1.ts"), {}, { timeout: 2_000 });

		fireEvent.change(input, { target: { value: "zqx2" } });
		fireEvent.keyDown(input, { key: "Enter" });
		// Past the debounce, the next search is in flight and the old row still shows.
		await waitFor(() => expect(getMock).toHaveBeenCalledWith(
			expect.stringContaining("/workspace/search"),
			expect.objectContaining({ params: expect.objectContaining({ query: { query: "zqx2", limit: 20 } }) }),
		));
		expect(screen.getByText(rowTitle("zqx1.ts"))).toBeInTheDocument();
		const targets: Record<string, Element | null> = {
			input,
			footer: document.querySelector("[data-slot='command-footer']"),
			heading: document.querySelector("[cmdk-group-heading]"),
			row: screen.getByText(rowTitle("zqx1.ts")),
		};
		if (pointerTarget !== "none") fireEvent.pointerMove(targets[pointerTarget]!);
		fireEvent.keyDown(input, { key: "Enter" });

		if (pointerTarget === "row") {
			expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "w-fix", path: "src/zqx1.ts" });
		} else {
			expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
		}
	});

	it.each(["7", ""])("does not open an earlier query's file after shortening the query to %j", async (query) => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		mockSearch([{ path: "src/77.ts" }]);
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const input = await screen.findByPlaceholderText("Search files");
		fireEvent.change(input, { target: { value: "77" } });
		await screen.findByText(rowTitle("77.ts"), {}, { timeout: 2_000 });

		fireEvent.change(input, { target: { value: query } });
		fireEvent.keyDown(input, { key: "Enter" });

		expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
	});

	it("does not show another host's file results for the same session id", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		// Only the first search (the local host) answers.
		let fileSearches = 0;
		getMock.mockImplementation(async (path: string) => {
			if (path.endsWith("/workspace/search")) {
				fileSearches += 1;
				if (fileSearches === 1) return { data: { query: "zqx1", results: [{ path: "src/local-only.ts" }], truncated: false } };
				return new Promise(() => {});
			}
			if (path.endsWith("/workspace/search/content")) return { data: { results: [] } };
			if (path === "/api/v1/conversations/search") return { data: { results: [] } };
			return { data: {} };
		});
		const { rerenderPalette } = renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const input = await screen.findByPlaceholderText("Search files");
		fireEvent.change(input, { target: { value: "zqx1" } });
		await screen.findByText(rowTitle("local-only.ts"), {}, { timeout: 2_000 });

		// The same session id, now on a remote host.
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		ctx.workspaces[0].hostId = "host-a";
		for (const session of ctx.workspaces[0].sessions) session.hostId = "host-a";
		ctx.params = { projectId: "proj-1", sessionId: "w-fix", hostId: "host-a" };
		rerenderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const remoteInput = await screen.findByPlaceholderText("Search files");
		fireEvent.change(remoteInput, { target: { value: "zqx1" } });
		await waitFor(() => expect(fileSearches).toBe(2));
		expect(screen.queryByText(rowTitle("local-only.ts"))).not.toBeInTheDocument();
	});

	it("asks for a worktree on a project page before searching", async () => {
		ctx.params = { projectId: "proj-1" };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.click(document.querySelector('[cmdk-item][data-value="current-search-files"]')!);
		expect(await screen.findByPlaceholderText("Choose a session")).toBeInTheDocument();
		expect(screen.getByText(rowTitle("ship banner"))).toBeInTheDocument();
		expect(screen.getByText(rowTitle("fix flake"))).toBeInTheDocument();
		expect(screen.queryByText(rowTitle("orchestrate"))).not.toBeInTheDocument();
		expect(getMock).not.toHaveBeenCalledWith(expect.stringContaining("/workspace/search"), expect.anything());

		fireEvent.click(screen.getByText(rowTitle("fix flake")));
		expect(await screen.findByPlaceholderText("Search files")).toBeInTheDocument();
	});

	it("opens the current project's archive over the page without navigating", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		useUiStore.setState({ archiveModal: null });
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		// On a session page the project's actions wait for a search.
		fireEvent.change(input, { target: { value: "archived" } });
		await waitFor(() => expect(document.querySelector('[cmdk-item][data-value="current-open-archive"]')).not.toBeNull());

		fireEvent.click(document.querySelector('[cmdk-item][data-value="current-open-archive"]')!);

		await waitFor(() => expect(useUiStore.getState().archiveModal).toMatchObject({ projectId: "proj-1" }));
		expect(useUiStore.getState().isCommandPaletteOpen).toBe(false);
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("does not call workspace search until two characters settle", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		getMock.mockResolvedValue({ data: { query: "", results: [], truncated: false } });
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const input = await screen.findByPlaceholderText("Search files");
		fireEvent.change(input, { target: { value: "A" } });
		await new Promise((resolve) => window.setTimeout(resolve, 250));
		expect(getMock).not.toHaveBeenCalledWith(expect.stringContaining("/workspace/search"), expect.anything());

		fireEvent.change(input, { target: { value: "Ap" } });
		await waitFor(() => expect(getMock).toHaveBeenCalledWith(
			expect.stringContaining("/workspace/search"),
			expect.objectContaining({ params: expect.objectContaining({ query: { query: "Ap", limit: 20 } }) }),
		));
	});

	it("uses Cloud workspace search for a Cloud session", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		ctx.workspaces[0].kind = "cloud";
		ctx.workspaces[0].sessions[1]!.cloud = { orgId: "org-1" };
		getMock.mockImplementation(async (path: string) => path.endsWith("/workspace/search")
			? { data: { query: "cloud", results: [{ path: "src/cloud.ts", status: "added", size: 10, binary: false, fileFingerprint: "v1" }], truncated: false } }
			: { data: { results: [] } });
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const input = await screen.findByPlaceholderText("Search files");
		fireEvent.change(input, { target: { value: "cloud" } });

		expect(await screen.findByText(rowTitle("cloud.ts"), {}, { timeout: 2_000 })).toBeInTheDocument();
		expect(sessionHostMock).toHaveBeenCalledWith("cloud:org-1");
	});

	it("goes quiet and stops asking while Cloud chat search is rate limited", async () => {
		const { CloudCpError } = await import("../lib/cloud-cp/errors");
		ctx.workspaces[0].kind = "cloud";
		ctx.workspaces[0].cloudOrgId = "org-limited";
		ctx.workspaces[0].sessions[1]!.cloud = { orgId: "org-limited" };
		try {
			cloudChatSearchMock.mockRejectedValue(new CloudCpError("Too many searches. Try again in a minute.", { status: 429, code: "rate_limited", retryAfterMs: 60_000 }));
			getMock.mockResolvedValue({ data: { results: [], truncated: false } });
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			const input = await screen.findByPlaceholderText(/search sessions/i);
			fireEvent.change(input, { target: { value: "rate" } });
			await waitFor(() => expect(cloudChatSearchMock).toHaveBeenCalledTimes(1), { timeout: 2_000 });
			for (const value of ["rate l", "rate li", "rate limit"]) {
				fireEvent.change(input, { target: { value } });
				await new Promise((resolve) => setTimeout(resolve, 600));
			}
			expect(cloudChatSearchMock).toHaveBeenCalledTimes(1);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(useUiStore.getState().globalToasts).toEqual([]);
		} finally {
			delete ctx.workspaces[0].cloudOrgId;
		}
	});

	it("navigates to the selected connected-host worktree before opening its file", async () => {
		ctx.params = { hostId: "host-a", projectId: "proj-1" };
		ctx.workspaces[0].hostId = "host-a";
		for (const session of ctx.workspaces[0].sessions) session.hostId = "host-a";
		mockSearch([{ path: "src/app.ts", status: "modified", size: 5, binary: false, fileFingerprint: "v1" }]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(document.querySelector('[cmdk-item][data-value="current-search-files"]')!);
		fireEvent.click(await screen.findByText(rowTitle("fix flake")));
		const input = await screen.findByPlaceholderText("Search files");
		fireEvent.change(input, { target: { value: "app" } });
		fireEvent.click(await screen.findByText(rowTitle("app.ts"), {}, { timeout: 2_000 }));

		expect(navigateMock).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "host-a", projectId: "proj-1", sessionId: "w-fix" },
		});
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ hostId: "host-a", sessionId: "w-fix", path: "src/app.ts" });
	});
});

describe("CommandPalette session menu", () => {
	it("keeps the palette open on Rename, with the name in the field", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.click(await screen.findByText(rowTitle("Rename"), {}, { timeout: 2_000 }));

		await waitFor(() => expect(document.querySelector<HTMLInputElement>("[cmdk-input]")?.value).toBe("fix flake"));
		expect(useUiStore.getState().isCommandPaletteOpen).toBe(true);
	});
});

describe("CommandPalette content search", () => {
	const contentHit = { path: "src/lib/palette.ts", line: 12, text: "export function \x02closePalette\x03() {}" };
	const chatHit = { messageId: "msg-1", sessionId: "w-fix", projectId: "proj-1", title: "Palette cleanup", text: "we should \x02close\x03 the \x02palette\x03 on Escape" };

	it("opens a file at its matched line, from Go to file", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		mockSearch([], [contentHit]);
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		fireEvent.change(await screen.findByPlaceholderText("Search files"), { target: { value: "close palette" } });

		fireEvent.click(await screen.findByText(rowTitle("palette.ts:12"), {}, { timeout: 2_000 }));
		expect(getMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/workspace/search/content",
			expect.objectContaining({ params: expect.objectContaining({ query: { query: "close palette" } }) }),
		);
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "w-fix", path: "src/lib/palette.ts", line: 12 });
	});

	it("opens a chat scrolled to its message, from any page", async () => {
		ctx.params = {};
		mockSearch([], [], [chatHit]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "close the palette" } });

		fireEvent.click(await screen.findByText(rowTitle("Palette cleanup"), {}, { timeout: 2_000 }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "proj-1", sessionId: "w-fix" } });
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject({ sessionId: "w-fix", messageId: "msg-1", text: "we should close the palette on Escape" });
	});

	it("hides chat hits without a loaded session instead of guessing a route", async () => {
		mockSearch([], [], [
			chatHit,
			{ ...chatHit, messageId: "missing", sessionId: "removed", title: "Removed session hit" },
			{ ...chatHit, messageId: "unbound", sessionId: undefined, title: "Unbound conversation hit" },
		]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "close palette" } });
		await screen.findByText(rowTitle("Palette cleanup"), {}, { timeout: 2_000 });
		expect(screen.queryByText(rowTitle("Removed session hit"))).not.toBeInTheDocument();
		expect(screen.queryByText(rowTitle("Unbound conversation hit"))).not.toBeInTheDocument();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it.each(["remote", "cloud"])("does not open a local chat hit in a %s session with the same ID", async (location) => {
		const localSession = ctx.workspaces[0].sessions[0];
		const originalSessions = ctx.workspaces[1].sessions;
		ctx.workspaces[1].sessions = [{ ...localSession, id: "local-result", workspaceId: "proj-2" }];
		if (location === "remote") ctx.workspaces[0].hostId = "other-host";
		else ctx.workspaces[0].kind = "cloud";
		try {
			mockSearch([], [], [chatHit, { ...chatHit, messageId: "local", sessionId: "local-result", title: "Local chat hit" }]);
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "close palette" } });
			await screen.findByText(rowTitle("Local chat hit"), {}, { timeout: 2_000 });
			expect(screen.queryByText(rowTitle("Palette cleanup"))).not.toBeInTheDocument();
		} finally {
			ctx.workspaces[1].sessions = originalSessions;
		}
	});

	it.each([
		["/workspace/search/content", "Unable to search file contents."],
		["/api/v1/conversations/search", "Unable to search chats."],
	])("shows errors from %s only for the current query", async (failedPath, message) => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		getMock.mockImplementation(async (path: string) => path.endsWith(failedPath)
			? { error: {} }
			: { data: { results: [], truncated: false } });
		renderPalette();
		// Text inside files is searched from Go to file; chats from the main list.
		const inFiles = failedPath.endsWith("/content");
		act(() => (inFiles ? appShortcutBus.emit({ id: "quick-open-file" }) : useUiStore.getState().setCommandPaletteOpen(true)));
		const input = await screen.findByPlaceholderText(inFiles ? "Search files" : /search sessions/i);
		fireEvent.change(input, { target: { value: "close palette" } });
		expect(await screen.findByRole("alert", {}, { timeout: 2_000 })).toHaveTextContent(message);
		fireEvent.change(input, { target: { value: "new query" } });
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("leaves file name and content search to Go to file", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		mockSearch(
			[{ path: "src/components/Sidebar.tsx", status: "clean", size: 42, binary: false, fileFingerprint: "v1" }],
			[{ path: "src/Sidebar.tsx", line: 3, text: "// \x02hide\x03 \x02sidebar\x03" }],
		);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "hide sidebar" } });
		expect(await screen.findByText(rowTitle("Toggle sidebar"), {}, { timeout: 2_000 })).toBeInTheDocument();
		await new Promise((resolve) => window.setTimeout(resolve, 250));
		expect(screen.queryByText(rowTitle("Sidebar.tsx"))).not.toBeInTheDocument();
		expect(screen.queryByText(rowTitle("Sidebar.tsx:3"))).not.toBeInTheDocument();
		expect(getMock).not.toHaveBeenCalledWith(expect.stringContaining("/workspace/search"), expect.anything());
	});
});

// Chords are matched in the main process (see main/app-shortcuts.ts and its
// tests, which also cover the Windows/Linux terminal yield); the palette only
// reacts to the resulting command.
describe("CommandPalette shortcuts", () => {
	it("opens on the palette command and toggles closed on a second one", async () => {
		renderPalette();
		act(() => appShortcutBus.emit({ id: "command-palette" }));
		expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();
		act(() => appShortcutBus.emit({ id: "command-palette" }));
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("quick-opens file search for the session on screen and toggles closed on a second press", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		expect(await screen.findByPlaceholderText("Search files")).toBeInTheDocument();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("quick-open falls back to the plain palette when no session is on screen", async () => {
		ctx.params = {};
		renderPalette();
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();
	});

	it("does not open over an already-open modal", () => {
		renderPalette();
		const modal = document.createElement("div");
		modal.setAttribute("role", "dialog");
		modal.setAttribute("data-state", "open");
		modal.setAttribute("data-fake-modal", "");
		document.body.appendChild(modal);
		act(() => appShortcutBus.emit({ id: "command-palette" }));
		expect(useUiStore.getState().isCommandPaletteOpen).toBe(false);
	});

	it.each([
		{ label: "Cmd", init: { key: "1", metaKey: true } satisfies KeyboardEventInit },
		{ label: "Ctrl", init: { key: "1", ctrlKey: true } satisfies KeyboardEventInit },
	])("swallows $label+digit project-switch while the palette is open", async ({ init }) => {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		expect(pressKey(init).defaultPrevented).toBe(true);
	});

	it("does not swallow Cmd+digit while the palette is closed (project switch still works)", () => {
		renderPalette();
		const event = pressKey({ key: "1", metaKey: true });
		expect(event.defaultPrevented).toBe(false);
	});
});

describe("CommandPalette drill-in + Enter", () => {
	it("jumps straight to a session on Enter", async () => {
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.change(input, { target: { value: "ship" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("ship banner");
		});
		fireEvent.keyDown(input, { key: "Enter" });

		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "w-merge" },
		});
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("opens a session's actions with Cmd+Enter", async () => {
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.change(input, { target: { value: "ship" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("ship banner");
		});
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });

		const actionsInput = await screen.findByPlaceholderText(/search actions/i);
		expect(navigateMock).not.toHaveBeenCalled();
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("Jump to session");
		});
		fireEvent.keyDown(actionsInput, { key: "Enter" });

		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "w-merge" },
		});
	});

	it("places the highest-scoring match at the top of the list and opens it on Enter", async () => {
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);

		// "app" is the exact project title and also a weaker hit on sessions/general;
		// the selected match should be promoted to the very first row.
		fireEvent.change(input, { target: { value: "app" } });
		await waitFor(() => {
			const items = document.querySelectorAll("[cmdk-item]");
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.getAttribute("data-value")).toBe("project:proj-1");
			expect(items[0]?.getAttribute("data-value")).toBe("project:proj-1");
		});
		const orderBeforeArrow = Array.from(document.querySelectorAll("[cmdk-item]")).map((el) => el.getAttribute("data-value"));
		// Moving selection with ArrowDown must not reorder the list.
		fireEvent.keyDown(input, { key: "ArrowDown" });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.getAttribute("data-value")).toBe(orderBeforeArrow[1]);
		});
		expect(Array.from(document.querySelectorAll("[cmdk-item]")).map((el) => el.getAttribute("data-value"))).toEqual(orderBeforeArrow);

		fireEvent.keyDown(input, { key: "ArrowUp" });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.getAttribute("data-value")).toBe("project:proj-1");
		});
		fireEvent.keyDown(input, { key: "Enter" });

		expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-1" } });
	});

	it("keeps workspace files out of root Cmd+K and searches them in Cmd+P instead", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
		mockSearch([{ path: "src/components/Sidebar.tsx", status: "clean", size: 42, binary: false, fileFingerprint: "v1" }]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.change(input, { target: { value: "sidebar" } });
		await waitFor(() => {
			const first = document.querySelector("[cmdk-item]")?.getAttribute("data-value") ?? null;
			const selected = document.querySelector('[cmdk-item][data-selected="true"]')?.getAttribute("data-value") ?? null;
			expect(first).toBe("shortcut:toggle-sidebar");
			expect(selected).toBe("shortcut:toggle-sidebar");
		});
		await new Promise((resolve) => window.setTimeout(resolve, 250));
		expect(screen.queryByText(rowTitle("Sidebar.tsx"))).not.toBeInTheDocument();
		expect(getMock).not.toHaveBeenCalledWith(expect.stringContaining("/workspace/search"), expect.anything());

		// Cmd+P (quick-open-file) still searches workspace files and selects the match at row 1.
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		act(() => appShortcutBus.emit({ id: "quick-open-file" }));
		const fileInput = await screen.findByPlaceholderText("Search files");
		fireEvent.change(fileInput, { target: { value: "sidebar" } });
		await screen.findByText(rowTitle("Sidebar.tsx"), {}, { timeout: 2_000 });
		expect(document.querySelector('[cmdk-item][data-selected="true"]')?.textContent).toContain("Sidebar.tsx");
	});

	it("jumps to an archived (terminated) session via search + Enter", async () => {
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.change(input, { target: { value: "archived cleanup" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("archived cleanup");
		});
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });

		await screen.findByPlaceholderText(/search actions/i);
		expect(screen.getByText(rowTitle("Resume agent"))).toBeInTheDocument();
		expect(screen.getByText(rowTitle("Jump to session"))).toBeInTheDocument();

		pressEscape();
		expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();
	});

	it("does not offer Resume for a live worker", async () => {
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);

		fireEvent.change(input, { target: { value: "flake" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("fix flake");
		});
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });

		await screen.findByPlaceholderText(/search actions/i);
		expect(screen.queryByText(rowTitle("Resume agent"))).toBeNull();
		expect(screen.getByText(rowTitle("Copy branch name"))).toBeInTheDocument();
	});

	it("dispatches restore when Resume is selected and closes the palette on success", async () => {
		restoreMock.mockResolvedValue({ status: "success" });
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "archived cleanup" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("archived cleanup");
		});
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });
		await screen.findByPlaceholderText(/search actions/i);

		fireEvent.click(screen.getByText(rowTitle("Resume agent")));
		await waitFor(() => expect(restoreMock).toHaveBeenCalledWith("w-archived"));
		await waitFor(() =>
			expect(navigateMock).toHaveBeenCalledWith({
				to: "/projects/$projectId/sessions/$sessionId",
				params: { projectId: "proj-1", sessionId: "w-archived" },
			}),
		);
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("restates a not-resumable refusal instead of echoing the daemon envelope", async () => {
		restoreMock.mockResolvedValue({ status: "not_resumable", message: "SESSION_NOT_RESUMABLE" });
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "archived cleanup" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("archived cleanup");
		});
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });
		await screen.findByPlaceholderText(/search actions/i);

		fireEvent.click(screen.getByText(rowTitle("Resume agent")));
		expect(await screen.findByRole("alert")).toHaveTextContent(/no saved agent session or prompt/i);
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("surfaces an inline error and stays open when resume is rejected", async () => {
		restoreMock.mockResolvedValue({ status: "error", message: "Session is not restorable" });
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "archived cleanup" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("archived cleanup");
		});
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });
		await screen.findByPlaceholderText(/search actions/i);

		fireEvent.click(screen.getByText(rowTitle("Resume agent")));
		expect(await screen.findByRole("alert")).toHaveTextContent("not restorable");
		expect(useUiStore.getState().isCommandPaletteOpen).toBe(true);
	});
});

describe("CommandPalette actions", () => {
	it("opens folder import with Enter from home and closes the palette", async () => {
		mockSearch([]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "import claude code" } });
		await waitFor(() => expect(document.querySelector('[cmdk-item][data-selected="true"]')?.textContent).toContain("Import projects and their chats"));
		fireEvent.keyDown(input, { key: "Enter" });
		expect(useSessionImportStore.getState().dialog).toEqual({ kind: "folders" });
		await waitFor(() => expect(paletteInput()).toBeNull());
		expect(postMock).not.toHaveBeenCalled();
	});

	it("opens chat import for the selected project", async () => {
		ctx.params = { projectId: "proj-1" };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("Import chats…")));
		expect(useSessionImportStore.getState().dialog).toEqual({ kind: "project", projectId: "proj-1" });
		await waitFor(() => expect(paletteInput()).toBeNull());
		expect(postMock).not.toHaveBeenCalled();
	});

	it("runs New task off a project the way ⌘N does", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const newSession = vi.fn();
		// The shell's ⌘N handler, as the palette reaches it.
		const dispose = onDedicatedShortcut("new-session", () => () => {}, newSession);
		try {
			ctx.params = {};
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			await screen.findByPlaceholderText(/search sessions/i);
			const row = document.querySelector('[cmdk-item][data-value="current-new-task"]');
			expect(row?.getAttribute("aria-disabled")).not.toBe("true");
			fireEvent.click(row!);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1);
			});
			expect(newSession).toHaveBeenCalledTimes(1);
			expect(spawnMock).not.toHaveBeenCalled();
		} finally {
			dispose();
			vi.useRealTimers();
		}
	});

	it("does not spawn Open orchestrator while the project is restarting", async () => {
		ctx.params = { projectId: "proj-1" };
		act(() => useUiStore.setState({ restartingProjectIds: new Set(["proj-1"]) }));
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("Open orchestrator")));
		expect(spawnMock).not.toHaveBeenCalled();
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("starts the orchestrator of a project with no orchestrator agent instead of opening settings", async () => {
		ctx.params = { projectId: "proj-2" };
		ctx.workspaces[1].orchestratorAgent = undefined;
		spawnMock.mockResolvedValue("proj-2-orch-new");
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("Open orchestrator")));

		// The daemon fills the empty role as it starts the orchestrator.
		await waitFor(() => expect(spawnMock).toHaveBeenCalledWith("proj-2", "command_palette"));
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	it("opens local project agent settings when the daemon requires an orchestrator agent", async () => {
		ctx.params = { projectId: "proj-2" };
		ctx.workspaces[1].orchestratorAgent = undefined;
		spawnMock.mockRejectedValueOnce(Object.assign(new Error("Configure an orchestrator agent"), { code: "AGENT_REQUIRED" }));
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("Open orchestrator")));

		await waitFor(() => expect(useUiStore.getState().settingsModal).toEqual({
			scope: "project", projectId: "proj-2", section: "agents",
		}));
		await waitFor(() => expect(paletteInput()).toBeNull());
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("navigates and closes when selecting a project", async () => {
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		// Projects wait for a search.
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "lib" } });
		fireEvent.click(await screen.findByText(rowTitle("lib")));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId", params: { projectId: "proj-2" } });
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("re-highlights the first result after the query changes", async () => {
		ctx.params = { projectId: "proj-1" };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "ship" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("ship banner");
		});
		fireEvent.change(input, { target: { value: "fix" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("fix flake");
		});
	});

	it("spawns only once when Open orchestrator is selected twice (in-flight guard)", async () => {
		ctx.params = { projectId: "proj-2" };
		spawnMock.mockReturnValueOnce(new Promise<string>(() => {}));
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		const item = screen.getByText(rowTitle("Open orchestrator"));
		fireEvent.click(item);
		fireEvent.click(item);
		expect(spawnMock).toHaveBeenCalledTimes(1);
	});

	it("keeps a newer action locked when an older one finishes after a reopen", async () => {
		ctx.params = { projectId: "proj-2" };
		let finishFirst: (value: string) => void = () => {};
		spawnMock
			.mockReturnValueOnce(new Promise<string>((resolve) => {
				finishFirst = resolve;
			}))
			.mockReturnValueOnce(new Promise<string>(() => {}));
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("Open orchestrator")));
		pressEscape();
		await waitFor(() => expect(useUiStore.getState().isCommandPaletteOpen).toBe(false));

		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("Open orchestrator")));
		await act(async () => finishFirst("orch-1"));
		fireEvent.click(screen.getByText(rowTitle("Open orchestrator")));

		expect(spawnMock).toHaveBeenCalledTimes(2);
	});

	it("keeps the palette open and shows an error when spawning an orchestrator fails", async () => {
		ctx.params = { projectId: "proj-2" };
		spawnMock.mockRejectedValueOnce(new Error("daemon down"));
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("Open orchestrator")));
		expect(await screen.findByRole("alert")).toHaveTextContent("daemon down");
		expect(spawnMock).toHaveBeenCalledWith("proj-2", "command_palette");
		expect(useUiStore.getState().isCommandPaletteOpen).toBe(true);
	});

	it("navigates home from search and closes", async () => {
		ctx.params = { projectId: "proj-1" };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "home" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(navigateMock).toHaveBeenCalledWith({ to: "/" });
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("toggles the theme and closes", async () => {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "toggle theme" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(input).toHaveValue("toggle theme");
		// The toggle reads the OS appearance first, so the switch lands a tick later.
		await waitFor(() => expect(useUiStore.getState().resolvedTheme).toBe("light"));
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("opens the new-project path picker and closes the palette", async () => {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("New project")));
		await waitFor(() => expect(choosePathMock).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("offers standalone agent creation from the new-project picker", async () => {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("New project")));
		await waitFor(() => expect(createProjectFlowMock.props?.onCreateStandaloneAgent).toBeTypeOf("function"));

		act(() => createProjectFlowMock.props?.onCreateStandaloneAgent?.());
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/new",
			search: { project: undefined, host: undefined, report: undefined },
			replace: false,
		});
	});

	it("opens an already registered project selected by the import flow", async () => {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(screen.getByText(rowTitle("New project")));
		await waitFor(() => expect(createProjectFlowMock.props).not.toBeNull());

		expect(createProjectFlowMock.props?.existingProjectPaths).toEqual(["/repos/app", "/repos/lib"]);
		await act(async () => createProjectFlowMock.props?.onOpenExistingProject?.("/repos/lib"));

		expect(useUiStore.getState().isCommandPaletteOpen).toBe(false);
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId",
			params: { projectId: "proj-2" },
		});
	});
});

describe("CommandPalette PR and review actions", () => {
	const openPr = {
		url: "https://github.com/o/r/pull/7",
		number: 7,
		state: "open" as const,
		ci: "passing",
		review: "pending",
		mergeability: "clean",
		reviewComments: false,
		updatedAt: "2026-06-10T00:00:00Z",
	};

	const reviewState = (status: string) => ({
		prNumber: 7,
		prUrl: openPr.url,
		status,
		targetSha: "sha",
		title: "PR 7",
	});

	const mockReviews = (reviews: unknown[]) => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/reviews") {
				return { data: { reviewerHandleId: "", reviews } };
			}
			return { data: undefined };
		});
	};

	beforeEach(() => {
		ctx.workspaces[0].sessions[0].prs = [openPr];
		mockReviews([]);
		postMock.mockResolvedValue({ data: { reviewerHandleId: "", reviews: [] } });
	});

	async function openPaletteWithQuery(value: string) {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value } });
		return input;
	}

	it("opens the PR URL externally and closes", async () => {
		await openPaletteWithQuery("open pr");
		fireEvent.click(await screen.findByText(rowTitle("Open PR #7")));
		await waitFor(() => expect(openExternalMock).toHaveBeenCalledWith("https://github.com/o/r/pull/7"));
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("copies the PR URL to the clipboard and closes", async () => {
		await openPaletteWithQuery("copy pr");
		fireEvent.click(await screen.findByText(rowTitle("Copy PR URL #7")));
		await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("https://github.com/o/r/pull/7"));
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("triggers a review for the PR's session and closes", async () => {
		mockReviews([reviewState("needs_review")]);
		await openPaletteWithQuery("review");
		fireEvent.click(await screen.findByText(rowTitle("Review latest commit #7")));
		await waitFor(() =>
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/reviews/trigger", {
				params: { path: { sessionId: "w-merge" } },
			}),
		);
		await waitFor(() => expect(paletteInput()).toBeNull());
	});

	it("puts a chat that names the PR above past sessions that only hold the number", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/conversations/search") {
				return { data: { results: [{ messageId: "chat-1", sessionId: "w-fix", projectId: "proj-1", title: "Release chat", text: "merged #\x0213300\x03 today" }] } };
			}
			if (path === "/api/v1/search/sessions") {
				return { data: { results: [
					{ sessionId: "w-archived", projectId: "proj-1", harness: "codex", kind: "tool", messageId: "m1", seq: 1, snippet: "took 13300 ms", highlights: [{ start: 5, end: 10 }], sessionName: "timing run", rank: 1, createdAt: "2026-06-10T00:00:00Z" },
					{ sessionId: "w-fix", projectId: "proj-1", harness: "codex", kind: "tool", messageId: "m2", seq: 2, snippet: "line 13300", highlights: [{ start: 5, end: 10 }], sessionName: "fix flake", rank: 2, createdAt: "2026-06-10T00:00:00Z" },
				], total: 2, sort: "relevance", coverage: { state: "ready" } } };
			}
			return { data: undefined };
		});
		await openPaletteWithQuery("#13300");
		await screen.findByText(rowTitle("timing run"), {}, { timeout: 2_000 });
		await waitFor(() => {
			const titles = [...document.querySelectorAll('[data-slot="command-item-title"]')].map((node) => node.textContent);
			expect(titles).toEqual(["Release chat", "timing run"]);
		});
	});

	it("opens the PR's worker on Enter before and after late transcript matches land", async () => {
		const archived = ctx.workspaces[0].sessions[2];
		archived.prs = [{ ...openPr, number: 13300, state: "merged", url: "https://github.com/o/r/pull/13300" }];
		let answer = () => {};
		const late = new Promise<void>((resolve) => { answer = resolve; });
		getMock.mockImplementation(async (path: string) => {
			if (path !== "/api/v1/conversations/search" && path !== "/api/v1/search/sessions") return { data: undefined };
			await late;
			return path === "/api/v1/conversations/search"
				? { data: { results: [{ messageId: "chat-1", sessionId: "w-fix", projectId: "proj-1", title: "Release chat", text: "merged #\x0213300\x03 today" }] } }
				: { data: { results: [{ sessionId: "w-merge", projectId: "proj-1", harness: "codex", kind: "tool", messageId: "m1", seq: 1, snippet: "took 13300 ms", highlights: [{ start: 5, end: 10 }], sessionName: "timing run", rank: 1, createdAt: "2026-06-10T00:00:00Z" }], total: 1, sort: "relevance", coverage: { state: "ready" } } };
		});
		const worker = { to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "proj-1", sessionId: "w-archived" } };
		try {
			const input = await openPaletteWithQuery("#13300");
			fireEvent.keyDown(input, { key: "Enter" });
			expect(navigateMock).toHaveBeenLastCalledWith(worker);
			await waitFor(() => expect(paletteInput()).toBeNull());
			navigateMock.mockClear();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			const reopened = await screen.findByPlaceholderText(/search sessions/i);
			fireEvent.change(reopened, { target: { value: "#13300" } });
			await waitFor(() => expect(getMock.mock.calls.some(([path]) => path === "/api/v1/conversations/search")).toBe(true), { timeout: 2_000 });
			await act(async () => answer());
			await screen.findByText(rowTitle("timing run"), {}, { timeout: 2_000 });
			await screen.findByText(rowTitle("Release chat"), {}, { timeout: 2_000 });
			fireEvent.keyDown(reopened, { key: "Enter" });
			expect(navigateMock).toHaveBeenLastCalledWith(worker);
			expect(restoreMock).not.toHaveBeenCalled();
		} finally {
			archived.prs = [];
		}
	});

	it("reads the current state of an archived worker's PR once it is named, and opening the worker only navigates", async () => {
		const archived = ctx.workspaces[0].sessions[2];
		archived.prs = [{ ...openPr, number: 88, url: "https://github.com/o/r/pull/88" }];
		getMock.mockImplementation(async (path: string) => path === "/api/v1/pr-preview" ? { data: { state: "merged" } } : { data: undefined });
		try {
			await openPaletteWithQuery("#88");
			expect(await screen.findByText("Merged · Archived", {}, { timeout: 2_000 })).toBeInTheDocument();
			fireEvent.keyDown(await screen.findByPlaceholderText(/search sessions/i), { key: "Enter" });
			expect(navigateMock).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "proj-1", sessionId: "w-archived" } });
			expect(restoreMock).not.toHaveBeenCalled();
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			archived.prs = [];
		}
	});

	const chatHit = (sessionId: string, title: string) => ({ messageId: `chat-${sessionId}`, sessionId, projectId: "proj-1", title, text: "the \x02needle\x03 here" });
	const pastHit = (sessionId: string, sessionName: string) => ({ sessionId, projectId: "proj-1", harness: "codex", kind: "tool", messageId: `m-${sessionId}`, seq: 1, snippet: "a needle", highlights: [{ start: 2, end: 8 }], sessionName, rank: 1, createdAt: "2026-06-10T00:00:00Z" });
	const selectedTitle = () => document.querySelector("[cmdk-item][aria-selected='true'] [data-slot='command-item-title']")?.textContent;

	it("keeps a PR owner's chat match when its past-session row matched nothing itself", async () => {
		ctx.workspaces[0].sessions[1].prs = [{ ...openPr, number: 13300, url: "https://github.com/o/r/pull/13300" }];
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/conversations/search") return { data: { results: [chatHit("w-fix", "Release chat")] } };
			if (path === "/api/v1/search/sessions") {
				return { data: { results: [{ ...pastHit("w-fix", "past fix"), messageId: "", kind: "session", snippet: "", highlights: [] }, pastHit("w-archived", "other run")], total: 2, sort: "relevance", coverage: { state: "ready" } } };
			}
			return { data: undefined };
		});
		try {
			await openPaletteWithQuery("https://github.com/o/r/pull/13300");
			await screen.findByText(rowTitle("other run"), {}, { timeout: 2_000 });
			expect(await screen.findByText(rowTitle("Release chat"))).toBeInTheDocument();
			expect(screen.queryByText(rowTitle("past fix"))).toBeNull();
		} finally {
			ctx.workspaces[0].sessions[1].prs = [];
		}
	});

	it("keeps an owner's past-session row when the list is too full to show its PR row", async () => {
		const project = ctx.workspaces[0];
		const kept = project.sessions;
		project.sessions = [...kept, ...Array.from({ length: 21 }, (_, index) => ({
			...kept[2], id: `w-old-${index}`, title: `old ${index}`,
			prs: [{ ...openPr, number: 13300, state: "merged" as const, url: `https://github.com/o/r${index}/pull/13300` }],
		}))];
		const past = (index: number) => ({ ...pastHit(`w-old-${index}`, `past ${index}`), messageId: "", kind: "session", snippet: "", highlights: [] });
		getMock.mockImplementation(async (path: string) => path === "/api/v1/search/sessions"
			? { data: { results: [past(0), past(20)], total: 2, sort: "relevance", coverage: { state: "ready" } } }
			: { data: undefined });
		try {
			await openPaletteWithQuery("#13300");
			expect(await screen.findByText(rowTitle("past 20"), {}, { timeout: 2_000 })).toBeInTheDocument();
			expect(screen.queryByText(rowTitle("past 0"))).toBeNull();
		} finally {
			project.sessions = kept;
		}
	});

	it.each([
		["the row chosen with the arrow keys", "arrow", "Second chat", "past fix"],
		["the row chosen with the pointer", "pointer", "Second chat", "past fix"],
		["the row highlighted on its own", "none", "First chat", "First chat"],
	])("keeps %s when past sessions arrive after chats", async (_name, choose, before, after) => {
		let answerPast = () => {};
		const past = new Promise<void>((resolve) => { answerPast = resolve; });
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/conversations/search") return { data: { results: [chatHit("w-merge", "First chat"), chatHit("w-fix", "Second chat")] } };
			if (path === "/api/v1/search/sessions") {
				await past;
				return { data: { results: [pastHit("w-archived", "unrelated run"), pastHit("w-fix", "past fix")], total: 2, sort: "relevance", coverage: { state: "ready" } } };
			}
			return { data: undefined };
		});
		const input = await openPaletteWithQuery("needle");
		await screen.findByText(rowTitle("Second chat"), {}, { timeout: 2_000 });
		if (choose === "arrow") fireEvent.keyDown(input, { key: "ArrowDown" });
		if (choose === "pointer") fireEvent.pointerMove(screen.getByText(rowTitle("Second chat")).closest("[cmdk-item]")!);
		await waitFor(() => expect(selectedTitle()).toBe(before));
		expect(input).toHaveAttribute("aria-activedescendant", document.querySelector("[cmdk-item][aria-selected='true']")?.id);
		await act(async () => answerPast());
		await screen.findByText(rowTitle("unrelated run"), {}, { timeout: 2_000 });
		expect(selectedTitle()).toBe(after);
	});

	it("says so when Cloud chats could not be searched", async () => {
		ctx.workspaces[1].kind = "cloud";
		ctx.workspaces[1].cloudOrgId = "org-a";
		cloudChatSearchMock.mockRejectedValue(new Error("offline"));
		getMock.mockImplementation(async (path: string) => path === "/api/v1/conversations/search" ? { data: { results: [] } } : { data: { results: [], total: 0, coverage: { state: "ready" } } });
		try {
			await openPaletteWithQuery("needle");
			await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Unable to search chats."), { timeout: 3_000 });
		} finally {
			delete ctx.workspaces[1].cloudOrgId;
		}
	});

	describe("chats of Cloud organizations", () => {
		const cloudWorkspace = (id: string, orgId: string, shared: boolean): WorkspaceSummary => ({
			id, name: id, path: "", kind: "cloud", cloudOrgId: orgId,
			...(shared ? { shared: { byName: "Sam", sessions: {} } } : {}),
			sessions: [{ ...ctx.workspaces[0].sessions[1]!, id: `${id}-worker`, workspaceId: id, workspaceName: id, title: `${id} chat`, cloud: { orgId, ...(shared ? { shared: true } : {}) }, prs: [] }],
		});
		const cloudHit = (workspaceId: string) => ({ sessionId: `${workspaceId}-worker`, sessionTitle: `${workspaceId} chat`, projectId: workspaceId, sequence: 3, role: "user", snippet: "the needle here", createdAt: "2026-06-10T00:00:00Z" });
		const searchedOrgs = () => [...new Set(cloudChatSearchMock.mock.calls.map(([orgId]) => orgId))].sort();
		const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
		let kept: WorkspaceSummary[];
		beforeEach(() => {
			kept = ctx.workspaces;
			getMock.mockImplementation(async (path: string) => path === "/api/v1/conversations/search"
				? { data: { results: [chatHit("w-fix", "Local chat")] } }
				: { data: { results: [], total: 0, coverage: { state: "ready" } } });
		});
		afterEach(() => { ctx.workspaces = kept; });

		it("finds an idle Cloud session no list has loaded, once, and opens it with the keyboard", async () => {
			ctx.workspaces = [...kept, cloudWorkspace("own", "org-member", false)];
			const row = { id: "idle", orgId: "org-member", projectId: "own", displayName: "Rework billing export", kind: "worker", harness: "codex", status: "idle", isTerminated: false, createdAt: "2026-01-10T00:00:00Z", updatedAt: "2026-01-10T00:00:00Z", prs: [] };
			cloudListSessionsMock.mockResolvedValue({ items: [row, { ...row, id: "own-worker", displayName: "own chat" }, { ...row, id: "elsewhere", projectId: "unlisted" }] });
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			const input = await screen.findByPlaceholderText(/search sessions/i);
			fireEvent.change(input, { target: { value: "billing export" } });
			expect(await screen.findAllByText(rowTitle("Rework billing export"), {}, { timeout: 2_000 })).toHaveLength(1);
			expect(cloudListSessionsMock).toHaveBeenCalledExactlyOnceWith("org-member", { q: "billing export", limit: 50 }, expect.anything());
			// It arrived above a highlighted chat, which keeps Enter until the person moves.
			fireEvent.keyDown(input, { key: "ArrowUp" });
			fireEvent.keyDown(input, { key: "Enter" });
			await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ params: { projectId: "own", sessionId: "idle" } })));
		});

		it("asks for a pasted pull request exactly, and says when Cloud could not be searched", async () => {
			ctx.workspaces = [...kept, cloudWorkspace("own", "org-member", false)];
			cloudListSessionsMock.mockRejectedValue(new Error("offline"));
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "https://github.com/Acme/App/pull/872" } });
			expect(await screen.findByText("Could not search older Cloud sessions.", {}, { timeout: 4_000 })).toBeInTheDocument();
			expect(cloudListSessionsMock).toHaveBeenCalledWith("org-member", { pullRequest: "https://github.com/acme/app/pull/872", limit: 50 }, expect.anything());
		});

		it("never asks an organization that only shared a project, and still opens local and shared results from the keyboard", async () => {
			ctx.workspaces = [...kept, cloudWorkspace("guest", "org-guest", true)];
			const input = await openPaletteWithQuery("needle");
			await screen.findByText(rowTitle("Local chat"), {}, { timeout: 2_000 });
			await settle();
			expect(cloudChatSearchMock).not.toHaveBeenCalled();
			expect(screen.queryByRole("alert")).toBeNull();
			fireEvent.change(input, { target: { value: "guest chat" } });
			await waitFor(() => expect(selectedTitle()).toBe("guest chat"));
			fireEvent.keyDown(input, { key: "Enter" });
			expect(navigateMock).toHaveBeenLastCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "guest", sessionId: "guest-worker" } });
		});

		it("searches the organizations this person belongs to, shared project or not, beside one that only shared", async () => {
			ctx.workspaces = [...kept, cloudWorkspace("own", "org-own", false), cloudWorkspace("joined", "org-member", true), cloudWorkspace("guest", "org-guest", true)];
			cloudChatSearchMock.mockImplementation(async (orgId: string) => ({ results: [cloudHit(orgId === "org-own" ? "own" : "joined")] }));
			await openPaletteWithQuery("needle");
			expect(await screen.findByText(rowTitle("own chat"), {}, { timeout: 2_000 })).toBeInTheDocument();
			expect(await screen.findByText(rowTitle("joined chat"), {}, { timeout: 2_000 })).toBeInTheDocument();
			expect(searchedOrgs()).toEqual(["org-member", "org-own"]);
			expect(screen.queryByRole("alert")).toBeNull();
		});

		it("still says so when a member organization's search fails beside one that only shared", async () => {
			ctx.workspaces = [...kept, cloudWorkspace("own", "org-own", false), cloudWorkspace("guest", "org-guest", true)];
			cloudChatSearchMock.mockRejectedValue(new Error("offline"));
			await openPaletteWithQuery("needle");
			await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Unable to search chats."), { timeout: 3_000 });
			expect(searchedOrgs()).toEqual(["org-own"]);
			expect(screen.getByText(rowTitle("Local chat"))).toBeInTheDocument();
		});

		it("stays quiet when access ends before the membership list says so", async () => {
			const { CloudCpError } = await import("../lib/cloud-cp/errors");
			ctx.workspaces = [...kept, cloudWorkspace("own", "org-own", false)];
			cloudChatSearchMock.mockRejectedValue(new CloudCpError("You do not have access to this organization.", { status: 403, code: "forbidden" }));
			await openPaletteWithQuery("needle");
			await waitFor(() => expect(cloudChatSearchMock).toHaveBeenCalled(), { timeout: 2_000 });
			await settle();
			expect(screen.queryByRole("alert")).toBeNull();
		});

		it("drops an organization's matches once this person no longer belongs to it", async () => {
			const { cloudMeQueryKey } = await import("../lib/cloud-offering");
			ctx.workspaces = [...kept, cloudWorkspace("joined", "org-member", true)];
			cloudChatSearchMock.mockResolvedValue({ results: [cloudHit("joined")] });
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			renderPalette(queryClient);
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "needle" } });
			await screen.findByText(rowTitle("joined chat"), {}, { timeout: 2_000 });
			act(() => queryClient.setQueryData([...cloudMeQueryKey, "https://cloud.example.test", "user-1"], { user: { id: "cp-user" }, organizations: [] }));
			await waitFor(() => expect(screen.queryByText(rowTitle("joined chat"))).toBeNull());
			expect(screen.getByText(rowTitle("Local chat"))).toBeInTheDocument();
		});

		it("drops one control plane's matches when the app moves to another", async () => {
			ctx.workspaces = [...kept, cloudWorkspace("own", "org-own", false)];
			cloudChatSearchMock.mockResolvedValue({ results: [cloudHit("own")] });
			const { rerenderPalette } = renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "needle" } });
			await screen.findByText(rowTitle("own chat"), {}, { timeout: 2_000 });
			cloudChatSearchMock.mockReturnValue(new Promise(() => {}));
			cloudUser.baseUrl = "https://other.example.test";
			rerenderPalette();
			await waitFor(() => expect(screen.queryByText(rowTitle("own chat"))).toBeNull());
			expect(screen.getByText(rowTitle("Local chat"))).toBeInTheDocument();
		});

		it("asks again for the next account, with its own memberships and without the last account's matches", async () => {
			ctx.workspaces = [...kept, cloudWorkspace("joined", "org-member", true), cloudWorkspace("other", "org-other", true)];
			cloudChatSearchMock.mockImplementation(async (orgId: string) => ({ results: [cloudHit(orgId === "org-member" ? "joined" : "other")] }));
			const { rerenderPalette } = renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "needle" } });
			await screen.findByText(rowTitle("joined chat"), {}, { timeout: 2_000 });
			expect(searchedOrgs()).toEqual(["org-member"]);
			cloudChatSearchMock.mockClear();
			cloudMeMock.mockResolvedValue({ user: { id: "cp-user" }, organizations: [{ id: "org-other" }] });
			cloudUser.id = "user-2";
			rerenderPalette();
			await waitFor(() => expect(screen.queryByText(rowTitle("joined chat"))).toBeNull());
			expect(await screen.findByText(rowTitle("other chat"), {}, { timeout: 2_000 })).toBeInTheDocument();
			expect(searchedOrgs()).toEqual(["org-other"]);
		});
	});

	it("shows an open session's PR commands once", async () => {
		ctx.params = { projectId: "proj-1", sessionId: "w-merge" };
		await openPaletteWithQuery("#7");
		expect(await screen.findAllByText(rowTitle("Open PR #7"))).toHaveLength(1);
		expect(screen.getAllByText(rowTitle("Copy PR URL #7"))).toHaveLength(1);
	});

	it("starts a local project's new task on this machine while a remote session is open", async () => {
		ctx.params = { hostId: "host-b", projectId: "remote-project", sessionId: "remote-session" };
		const requestNewTask = vi.spyOn(useUiStore.getState(), "requestNewTask");
		const input = await openPaletteWithQuery("lib");
		await screen.findByText(rowTitle("lib"));
		fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
		fireEvent.click(await screen.findByText(rowTitle("New task")));
		await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ to: "/new", search: expect.objectContaining({ project: "proj-2" }) })));
		expect(requestNewTask).not.toHaveBeenCalled();
	});

	it("does not post when the review item is not eligible to run", async () => {
		await openPaletteWithQuery("review");
		expect(await screen.findByText("Not eligible for review")).toBeInTheDocument();
		fireEvent.click(screen.getByText(rowTitle("Run review #7")));
		expect(postMock).not.toHaveBeenCalled();
	});

	it("shows Not eligible for review once the session review state loads", async () => {
		await openPaletteWithQuery("review");
		expect(await screen.findByText("Not eligible for review")).toBeInTheDocument();
		fireEvent.click(screen.getByText(rowTitle("Run review #7")));
		expect(postMock).not.toHaveBeenCalled();
	});

	it("disables the review action with Review already running once the session review state loads", async () => {
		mockReviews([reviewState("running")]);
		await openPaletteWithQuery("review");
		expect(await screen.findByText("Review already running")).toBeInTheDocument();
		fireEvent.click(screen.getByText(rowTitle("Reviewing... #7")));
		expect(postMock).not.toHaveBeenCalled();
		expect(useUiStore.getState().isCommandPaletteOpen).toBe(true);
	});

	it("hides the review action until the session's review state loads, then keeps it stable for the rest of the open", async () => {
		let resolveReviews: (value: { data: { reviewerHandleId: string; reviews: unknown[] } }) => void = () => {};
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/reviews") {
				return new Promise((resolve) => {
					resolveReviews = resolve;
				});
			}
			return { data: undefined };
		});
		await openPaletteWithQuery("#7");
		// Open PR / Copy PR URL don't depend on review state; the mutating
		// review action must not render until we actually know it's safe.
		expect(await screen.findByText(rowTitle("Open PR #7"))).toBeInTheDocument();
		expect(screen.queryByText(rowTitle(/run review|re-run review|reviewing/i))).toBeNull();
		await waitFor(() =>
			expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/reviews", {
				params: { path: { sessionId: "w-merge" } },
			}),
		);
		await act(async () => {
			resolveReviews({ data: { reviewerHandleId: "", reviews: [reviewState("running")] } });
		});
		expect(await screen.findByText("Review already running")).toBeInTheDocument();
		// A later poll reflecting a finished review must not retitle the row —
		// this session is frozen for the remainder of this open.
		mockReviews([reviewState("up_to_date")]);
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.getByText(rowTitle("Reviewing... #7"))).toBeInTheDocument();
		expect(screen.queryByText(rowTitle("Re-run review #7"))).toBeNull();
	});

	it("does not expose Run review from stale cached data while a background refetch is settling", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(
			["session-reviews", "w-merge"],
			{ reviewerHandleId: "", reviews: [reviewState("needs_review")] },
			// Force this cached value to look well past the palette's 60s
			// staleTime so opening the palette triggers a background refetch
			// while still returning this (now-outdated) data synchronously.
			{ updatedAt: Date.now() - 120_000 },
		);

		let resolveReviews: (value: { data: { reviewerHandleId: string; reviews: unknown[] } }) => void = () => {};
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/reviews") {
				return new Promise((resolve) => {
					resolveReviews = resolve;
				});
			}
			return { data: undefined };
		});

		render(
			<QueryClientProvider client={queryClient}>
				<CommandPalette />
			</QueryClientProvider>,
		);
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "#7" } });

		// The stale cached "needs_review" data must not surface as an enabled
		// Run review action while the background refetch is still settling.
		expect(await screen.findByText(rowTitle("Open PR #7"))).toBeInTheDocument();
		expect(screen.queryByText(rowTitle(/run review|re-run review/i))).toBeNull();
		await waitFor(() =>
			expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/reviews", {
				params: { path: { sessionId: "w-merge" } },
			}),
		);

		await act(async () => {
			resolveReviews({ data: { reviewerHandleId: "", reviews: [reviewState("running")] } });
		});

		// Once the refetch settles with the true state, the row must reflect it.
		expect(await screen.findByText("Review already running")).toBeInTheDocument();
		fireEvent.click(screen.getByText(rowTitle("Reviewing... #7")));
		expect(postMock).not.toHaveBeenCalled();
	});

	it("does not expose Run review from stale cached data when a background refetch fails", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(
			["session-reviews", "w-merge"],
			{ reviewerHandleId: "", reviews: [reviewState("needs_review")] },
			// Force this cached value to look well past the palette's 60s
			// staleTime so opening the palette triggers a background refetch
			// while still returning this (now-outdated) data synchronously.
			{ updatedAt: Date.now() - 120_000 },
		);
		let rejectReviews: (error: Error) => void = () => {};
		getMock.mockImplementation(async (path: string) => {
			if (path === "/api/v1/sessions/{sessionId}/reviews") {
				return new Promise((_resolve, reject) => {
					rejectReviews = reject;
				});
			}
			return { data: undefined };
		});
		render(
			<QueryClientProvider client={queryClient}>
				<CommandPalette />
			</QueryClientProvider>,
		);
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "#7" } });
		expect(await screen.findByText(rowTitle("Open PR #7"))).toBeInTheDocument();
		expect(screen.queryByText(rowTitle(/run review|re-run review/i))).toBeNull();
		await act(async () => {
			rejectReviews(new Error("network error"));
		});
		// TanStack Query keeps the stale cached data and flips isFetching back
		// to false on a failed refetch — the stale "needs_review" value must
		// still not be treated as resolved, so the row must stay hidden rather
		// than reappearing as an enabled Run review.
		await waitFor(() => expect(getMock).toHaveBeenCalled());
		expect(screen.queryByText(rowTitle(/run review|re-run review/i))).toBeNull();
	});
});

describe("CommandPalette back navigation", () => {
	async function drillIntoTest() {
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "archived cleanup" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("archived cleanup");
		});
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });
		return screen.findByPlaceholderText(/search actions/i);
	}

	it("pops to root on Backspace at an empty query", async () => {
		ctx.params = {};
		const actionsInput = await drillIntoTest();
		fireEvent.keyDown(actionsInput, { key: "Backspace" });
		expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();
	});

	it("blocks a duplicate resume while one is in flight", async () => {
		restoreMock.mockReturnValueOnce(new Promise<never>(() => {}));
		ctx.params = {};
		await drillIntoTest();
		fireEvent.click(screen.getByText(rowTitle("Resume agent")));
		expect(restoreMock).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByText(rowTitle("Resume agent")));
		expect(restoreMock).toHaveBeenCalledTimes(1);
	});

	it("still dismisses while a command hangs, and drops the late result", async () => {
		let reject: (err: Error) => void = () => undefined;
		restoreMock.mockReturnValueOnce(new Promise<never>((_resolve, r) => (reject = r)));
		ctx.params = {};
		await drillIntoTest();
		fireEvent.click(screen.getByText(rowTitle("Resume agent")));

		pressEscape();
		expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();

		await act(async () => {
			reject(new Error("daemon went away"));
			await Promise.resolve();
		});
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("lets an IME consume Escape instead of popping the view", async () => {
		ctx.params = {};
		await drillIntoTest();
		const composing = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		Object.defineProperty(composing, "isComposing", { value: true });
		act(() => {
			document.body.dispatchEvent(composing);
		});
		expect(screen.getByPlaceholderText(/search actions/i)).toBeInTheDocument();
		pressEscape();
		expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();
	});

	it("auto-pops to root when the scoped session disappears", async () => {
		ctx.params = {};
		const original = ctx.workspaces;
		try {
			const { rerenderPalette } = renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			const input = await screen.findByPlaceholderText(/search sessions/i);
			fireEvent.change(input, { target: { value: "archived cleanup" } });
			await waitFor(() => {
				const selected = document.querySelector('[cmdk-item][data-selected="true"]');
				expect(selected?.textContent).toContain("archived cleanup");
			});
			fireEvent.keyDown(input, { key: "Enter", metaKey: true });
			await screen.findByPlaceholderText(/search actions/i);

			ctx.workspaces = original.map((w) => ({ ...w, sessions: w.sessions.filter((s) => s.id !== "w-archived") }));
			act(() => rerenderPalette());

			expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();
			expect(await screen.findByRole("alert")).toHaveTextContent(/no longer available/i);
		} finally {
			ctx.workspaces = original;
		}
	});
});

describe("CommandPalette focus", () => {
	it("returns focus to where it was when the palette closes", async () => {
		ctx.params = {};
		const opener = document.createElement("button");
		document.body.appendChild(opener);
		opener.focus();
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		await waitFor(() => expect(input).toHaveFocus());

		pressEscape();
		await waitFor(() => expect(opener).toHaveFocus());
		opener.remove();
	});

	it("opens a session's actions with Right at the end of the query, but not with a modifier held", async () => {
		ctx.params = {};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "ship" } });
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("ship banner");
		});

		fireEvent.keyDown(input, { key: "ArrowRight", metaKey: true });
		expect(screen.queryByPlaceholderText(/search actions/i)).toBeNull();

		fireEvent.keyDown(input, { key: "ArrowRight" });
		expect(await screen.findByPlaceholderText(/search actions/i)).toBeInTheDocument();
	});
});

describe("CommandPalette New task", () => {
	it("closes the palette and opens the new chat page for the current project", async () => {
		ctx.params = { projectId: "proj-1" };
		act(() => useUiStore.setState({ newTaskRequest: null }));
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.click(document.querySelector('[cmdk-item][data-value="current-new-task"]')!);

		await waitFor(() => expect(paletteInput()).toBeNull());
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/new",
			search: { project: "proj-1", host: undefined, report: undefined },
			replace: false,
		});
	});

	it("treats /new with a fragment hash as the new chat route without confusing /sessions#new", async () => {
		ctx.params = { projectId: "proj-1" };
		const original = `${window.location.pathname}${window.location.search}${window.location.hash}`;
		try {
			window.history.replaceState(null, "", "/new#composer");
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			await screen.findByPlaceholderText(/search sessions/i);
			fireEvent.click(document.querySelector('[cmdk-item][data-value="current-new-task"]')!);

			await waitFor(() => expect(paletteInput()).toBeNull());
			expect(navigateMock).toHaveBeenLastCalledWith({
				to: "/new",
				search: { project: "proj-1", host: undefined, report: undefined },
				replace: true,
			});

			navigateMock.mockClear();
			window.history.replaceState(null, "", "/sessions/s-1#new");
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			await screen.findByPlaceholderText(/search sessions/i);
			fireEvent.click(document.querySelector('[cmdk-item][data-value="current-new-task"]')!);

			await waitFor(() => expect(paletteInput()).toBeNull());
			expect(navigateMock).toHaveBeenLastCalledWith({
				to: "/new",
				search: { project: "proj-1", host: undefined, report: undefined },
				replace: false,
			});
		} finally {
			window.history.replaceState(null, "", original || "/");
		}
	});
});

describe("CommandPalette session-text search", () => {
	beforeEach(() => {
		resetSessionSearchReveals();
		remoteSearchMock.value = remoteSearchMock.none;
		connectedHostsMock.value = [];
	});

	function searchResponse(results: unknown[], coverage: Record<string, unknown> = { state: "ready" }) {
		return {
			data: {
				query: "flaky",
				results,
				total: results.length,
				limit: 8,
				offset: 0,
				sort: "relevance",
				coverage,
			},
		};
	}

	const hit = {
		sessionId: "w-fix",
		projectId: "proj-1",
		harness: "codex",
		kind: "user",
		messageId: "msg-1",
		seq: 3,
		snippet: "the flaky login test",
		highlights: [{ start: 4, end: 9 }],
		rank: -0.4,
		createdAt: "2026-06-10T00:00:00Z",
		sessionName: "fix flake",
		projectName: "app",
		sessionState: "active",
	};

	function mockSearch(results: unknown[], coverage?: Record<string, unknown>) {
		getMock.mockImplementation(async (path: string) => {
			if (path.includes("/search/index-status")) {
				return { data: { coverage: coverage ?? { state: "ready" } } };
			}
			if (path.includes("/search/sessions")) return searchResponse(results, coverage);
			if (path === "/api/v1/conversations/search") return { data: { results: [] } };
			return { data: {} };
		});
	}

	// The row's snippet line is the palette's own: the matched word is its own
	// span, drawn in the foreground, inside the line holding the message.
	async function matchedWordIn(line: string, word: string) {
		const matched = await screen.findByText(word, { selector: "[cmdk-item] span span" }, { timeout: 2_000 });
		expect(matched.parentElement?.textContent).toBe(line);
		expect(matched).toHaveClass("text-foreground");
		return matched;
	}

	it("shows a matching past session with the match marked", async () => {
		mockSearch([hit]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "flaky" } });

		await matchedWordIn("the flaky login test", "flaky");
		expect(screen.getByText("fix flake")).toBeInTheDocument();
	});

	it("keeps one row per session across Past sessions and Messages", async () => {
		// Both searches find the session; only its session-text row stays, with
		// its message count. The reviewer chat's matches are counted in that row
		// too, so its Messages row would be a second row for the same session.
		const chatHits = [
			{ messageId: "chat-main", sessionId: "w-fix", projectId: "proj-1", title: "Main chat twin", text: "the \x02flaky\x03 login test" },
			{ messageId: "chat-review", sessionId: "w-fix", projectId: "proj-1", reviewId: "review-1", title: "Reviewer thread", text: "a \x02flaky\x03 retry" },
		];
		getMock.mockImplementation(async (path: string) => {
			if (path.includes("/search/index-status")) return { data: { coverage: { state: "ready" } } };
			if (path.includes("/search/sessions")) return searchResponse([{ ...hit, sessionMatches: 7 }]);
			if (path === "/api/v1/conversations/search") return { data: { results: chatHits } };
			return { data: {} };
		});
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		expect(await screen.findByText("fix flake", {}, { timeout: 2_000 })).toBeInTheDocument();
		// The row shows the best-matching message with the query marked, and the count.
		await matchedWordIn("the flaky login test", "flaky");
		expect(screen.getByText("you · 7 matches · app · codex")).toBeInTheDocument();
		expect(screen.queryByText("Main chat twin")).not.toBeInTheDocument();
		expect(screen.queryByText("Reviewer thread")).not.toBeInTheDocument();
	});

	it("opens a reviewer-chat match in the reviewer chat", async () => {
		mockSearch([{ ...hit, messageId: "review-msg", reviewId: "review-1", snippet: "the flaky retry" }]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		fireEvent.click(await screen.findByText("fix flake", {}, { timeout: 2_000 }));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "w-fix" },
		});
		expect(useUiStore.getState().chatMessageFocusRequest).toMatchObject({
			sessionId: "w-fix", messageId: "review-msg", reviewId: "review-1",
		});
		expect(peekSessionSearchReveal("w-fix")).toBeUndefined();
	});

	it("opens the session at the matched message", async () => {
		mockSearch([hit]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "flaky" } });

		const row = await screen.findByText("fix flake", {}, { timeout: 2_000 });
		fireEvent.click(row);

		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "w-fix" },
		});
		// Opening is not enough: the palette must hand the matched message to the
		// session, or the Chat timeline has nothing to scroll to and the row would
		// behave like a plain session jump.
		// The matched word: the opened message marks it, and the session opens
		// find in chat on it.
		expect(peekSessionSearchReveal("w-fix")).toEqual({
			messageId: "msg-1",
			text: "flaky",
			find: true,
		});
		await waitFor(() => expect(useUiStore.getState().isCommandPaletteOpen).toBe(false));
	});

	// A standalone session has no project, so its hit carries an empty project
	// id. It must open on the standalone route, not "/projects//sessions/…".
	it("opens a standalone session's match on the standalone route", async () => {
		mockSearch([{ ...hit, sessionId: "standalone-3", projectId: "", projectName: undefined, sessionName: "kettle notes" }]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		fireEvent.click(await screen.findByText("kettle notes", {}, { timeout: 2_000 }));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "standalone-3" } });
		expect(peekSessionSearchReveal("standalone-3")).toMatchObject({ messageId: "msg-1" });
	});

	it.each([
		["Archive sessions from the mobile view", "agent-orchestrator · Cloud"],
		["Archive sessions after review", "agent-orchestrator · Cloud"],
		["Archive sessions from the mobile view", "Long project ".repeat(30)],
		["Archive sessions after review", "Long project ".repeat(30)],
		["archive ".repeat(40), "Long project ".repeat(30)],
	])("keeps titles ahead of project labels and preserves conversation age (%#)", async (title, projectName) => {
		const session = ctx.workspaces[0].sessions[1];
		const original = { ...session };
		const name = ctx.workspaces[0].name;
		try {
			session.title = title;
			ctx.workspaces[0].name = projectName;
			session.lastInteractionAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));
			fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "archive" } });
			const row = document.querySelector('[cmdk-item][data-value="session:w-fix"]');
			const time = row?.querySelector("time");
			expect(time).toHaveTextContent("2d");
			expect(time).toHaveAttribute("datetime", session.lastInteractionAt);
			expect(time).toHaveClass("shrink-0", "whitespace-nowrap");
			const titleElement = row?.querySelector('[data-slot="command-item-title"]');
			expect(titleElement).toHaveClass("truncate", "max-w-full", "shrink-0");
			expect(titleElement?.nextElementSibling).toHaveTextContent(projectName.trim());
			expect(titleElement?.nextElementSibling).toHaveClass("min-w-0", "truncate");
			expect(titleElement?.nextElementSibling).not.toHaveClass("shrink-0");
		} finally {
			Object.assign(session, original);
			delete session.lastInteractionAt;
			ctx.workspaces[0].name = name;
		}
	});

	it("shows activity for loaded remote workspaces and leaves unloaded hits undated", async () => {
		const at = new Date(Date.now() - 2 * 86_400_000).toISOString();
		artifactGroups.remoteWorkspaces = [{
			...ctx.workspaces[0], hostId: "h_azure",
			sessions: [{ ...ctx.workspaces[0].sessions[1], lastInteractionAt: at }],
		}];
		mockSearch([]);
		remoteSearchMock.value = { settled: true, answers: [
			{ hostId: "h_azure", label: "AzureLinux", outcome: "searched", total: 1, results: [{ ...hit, sessionName: "Loaded remote conversation" }] },
			{ hostId: "h_other", label: "Other host", outcome: "searched", total: 1, results: [{ ...hit, sessionName: "Unloaded remote conversation" }] },
		] };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });
		const loaded = (await screen.findByText("Loaded remote conversation", {}, { timeout: 2_000 })).closest("[cmdk-item]");
		expect(loaded?.querySelector("time")).toHaveTextContent("2d");
		expect(loaded?.querySelector("time")).toHaveAttribute("datetime", at);
		const unloaded = (await screen.findByText("Unloaded remote conversation")).closest("[cmdk-item]");
		expect(unloaded?.querySelector("time")).toBeNull();
	});

	it("searches every connected machine and opens a remote session on its machine", async () => {
		mockSearch([hit]);
		remoteSearchMock.value = { settled: true, answers: [
			{ hostId: "h_azure", label: "AzureLinux", outcome: "searched", total: 1, results: [{ ...hit, messageId: "remote-msg", sessionName: "fix flake on azure" }] },
			{ hostId: "h_old", label: "Old desk", outcome: "needs_update", total: 0, results: [] },
		] };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		// The same session id on two machines is two sessions: both rows stay,
		// and the remote one says where it is.
		const remoteRow = await screen.findByText("fix flake on azure", {}, { timeout: 2_000 });
		expect(screen.getByText("fix flake")).toBeInTheDocument();
		// The machine is a badge beside the title, so a long title cannot hide it.
		const remoteItem = remoteRow.closest("[cmdk-item]");
		expect(remoteItem?.querySelector('[data-slot="command-item-machine"]')?.textContent).toBe("AzureLinux");
		expect(remoteItem?.textContent).toContain("you · app · codex");
		expect(screen.getByTestId("palette-machines-not-searched").textContent).toBe("Not searched on Old desk (update AO there to search it).");

		fireEvent.click(remoteRow);
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/host/$hostId/project/$projectId/session/$sessionId",
			params: { hostId: "h_azure", projectId: "proj-1", sessionId: "w-fix" },
		});
		// The match is handed to that machine's session, keyed by host and id.
		expect(peekSessionSearchReveal(sessionUiKey("w-fix", "h_azure"))).toMatchObject({ messageId: "remote-msg" });
		expect(peekSessionSearchReveal("w-fix")).toBeUndefined();
	});

	// QA: one slow machine held every other machine's rows back for six seconds.
	it("shows the machines that have answered without waiting for a slow one", async () => {
		mockSearch([hit]);
		remoteSearchMock.value = { settled: false, answers: [
			{ hostId: "h_azure", label: "AzureLinux", outcome: "searched", total: 1, results: [{ ...hit, sessionName: "fix flake on azure" }] },
			{ hostId: "h_home", label: "Laptop", outcome: "offline", total: 0, results: [] },
		] };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		expect(await screen.findByText("fix flake on azure", {}, { timeout: 2_000 })).toBeInTheDocument();
		expect(screen.getByText("fix flake")).toBeInTheDocument();
		// The slow machine is still being asked, and the one whose reason is known
		// is named at once.
		expect(screen.getByText("Searching past sessions…")).toBeInTheDocument();
		expect(screen.getByTestId("palette-machines-not-searched").textContent).toBe("Not searched on Laptop (offline).");
	});

	// This machine's index can be off (AO_SESSION_SEARCH=off) or unopenable while
	// its daemon runs on. That is one machine not answering: the machines that
	// did answer still show, and the local failure is still said.
	it("shows other machines' matches when this machine's search is unavailable", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path.includes("/search/index-status")) return { data: { coverage: { state: "unavailable" } } };
			if (path.includes("/search/sessions")) {
				return { error: { code: "SESSION_SEARCH_UNAVAILABLE", message: "Session search is not available on this daemon" } };
			}
			if (path === "/api/v1/conversations/search") return { data: { results: [] } };
			return { data: {} };
		});
		remoteSearchMock.value = { settled: true, answers: [
			{ hostId: "h_azure", label: "AzureLinux", outcome: "searched", total: 1, results: [{ ...hit, sessionName: "fix flake on azure" }] },
		] };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		expect(await screen.findByText("fix flake on azure", {}, { timeout: 2_000 })).toBeInTheDocument();
		expect(screen.getByText(/Session search is not available on this daemon/)).toBeInTheDocument();
	});

	// QA: at 150 ms a steady typist sent one search per keystroke to every machine.
	it("waits for a longer pause before searching while other machines are connected", async () => {
		mockSearch([hit]);
		connectedHostsMock.value = ["h_azure"];
		useUiStore.setState({ remoteHosts: true });
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		const searchedFor = (q: string) => getMock.mock.calls.some(([path, init]) =>
			path === "/api/v1/search/sessions" && (init as { params?: { query?: { q?: string } } })?.params?.query?.q === q);
		vi.useFakeTimers();
		try {
			fireEvent.change(input, { target: { value: "flaky" } });
			await act(async () => { await vi.advanceTimersByTimeAsync(200); });
			expect(searchedFor("flaky")).toBe(false);
			await act(async () => { await vi.advanceTimersByTimeAsync(60); });
			expect(searchedFor("flaky")).toBe(true);
		} finally {
			vi.useRealTimers();
			useUiStore.setState({ remoteHosts: false });
		}
	});

	it("opens a remote standalone session's match on that machine's standalone route", async () => {
		mockSearch([]);
		remoteSearchMock.value = { settled: true, answers: [
			{ hostId: "h_azure", label: "AzureLinux", outcome: "searched", total: 1, results: [{ ...hit, sessionId: "standalone-9", projectId: "", sessionName: "kettle on azure" }] },
		] };
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		fireEvent.click(await screen.findByText("kettle on azure", {}, { timeout: 2_000 }));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/host/$hostId/session/$sessionId",
			params: { hostId: "h_azure", sessionId: "standalone-9" },
		});
	});

	// QA: a span past the end of the snippet cut the whole line down to "…".
	it("still shows the snippet when a matched span does not fit it", async () => {
		mockSearch([{ ...hit, snippet: "a longer line that mentions the flaky login test in passing", highlights: [{ start: 9_999, end: 10_010 }] }]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });

		const row = (await screen.findByText("fix flake", {}, { timeout: 2_000 })).closest("[cmdk-item]");
		expect(row?.textContent).toContain("a longer line that mentions the flaky login test in passing");
	});

	it("opens a tool-output match without inventing a message anchor", async () => {
		mockSearch([{ ...hit, kind: "command", messageId: undefined, snippet: "TS2304: cannot find name" }]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "flaky" } });

		const row = await screen.findByText("fix flake", {}, { timeout: 2_000 });
		fireEvent.click(row);

		expect(navigateMock).toHaveBeenCalled();
		// A command-output hit has no message bubble; the session opens plainly
		// rather than scrolling to a guessed anchor.
		expect(peekSessionSearchReveal("w-fix")).toBeUndefined();
	});

	// Review: rows kept from the previous query while a slower answer loads were
	// still picked automatically, so Enter could open a session the new query
	// does not match.
	it("does not open a row kept from the previous query until the new answer lands", async () => {
		let answerFlaky2: (value: unknown) => void = () => {};
		getMock.mockImplementation((path: string, init?: { params?: { query?: { q?: string } } }) => {
			if (path.includes("/search/index-status")) return Promise.resolve({ data: { coverage: { state: "ready" } } });
			if (path.includes("/search/sessions")) {
				if (init?.params?.query?.q === "flaky2") return new Promise((resolve) => { answerFlaky2 = resolve; });
				return Promise.resolve(searchResponse([hit]));
			}
			if (path === "/api/v1/conversations/search") return Promise.resolve({ data: { results: [] } });
			return Promise.resolve({ data: {} });
		});
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "flaky" } });
		await screen.findByText("fix flake", {}, { timeout: 2_000 });

		fireEvent.change(input, { target: { value: "flaky2" } });
		await waitFor(() => expect(getMock.mock.calls.some(([path, init]) =>
			path === "/api/v1/search/sessions" && (init as { params?: { query?: { q?: string } } })?.params?.query?.q === "flaky2")).toBe(true), { timeout: 2_000 });
		// The kept row is still shown while "flaky2" loads, but disabled: Enter,
		// the arrow keys and a click all leave it.
		const kept = screen.getByText("fix flake").closest("[cmdk-item]");
		expect(kept?.getAttribute("data-disabled")).toBe("true");
		fireEvent.keyDown(input, { key: "Enter" });
		fireEvent.keyDown(input, { key: "ArrowDown" });
		fireEvent.keyDown(input, { key: "Enter" });
		fireEvent.click(kept!);
		expect(navigateMock).not.toHaveBeenCalled();

		await act(async () => {
			answerFlaky2(searchResponse([{ ...hit, sessionId: "w-two", messageId: "msg-2", sessionName: "flaky two" }]));
		});
		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("flaky two");
		}, { timeout: 2_000 });
		fireEvent.keyDown(input, { key: "Enter" });
		await waitFor(() => expect(navigateMock).toHaveBeenCalled());
		expect(JSON.stringify(navigateMock.mock.calls.at(-1))).toContain("w-two");
	});

	it("copies the resume command on ⌘↵ instead of opening", async () => {
		mockSearch([hit]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "flaky" } });

		await waitFor(() => {
			const selected = document.querySelector('[cmdk-item][data-selected="true"]');
			expect(selected?.textContent).toContain("fix flake");
		}, { timeout: 2_000 });
		// The footer names what ⌘↵ does on this row.
		expect(screen.getByText("Copy resume command")).toBeInTheDocument();
		fireEvent.keyDown(input, { key: "Enter", metaKey: true });

		await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("ao session resume-agent w-fix"));
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("does not send a one-character text query", async () => {
		mockSearch([hit]);
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		await screen.findByPlaceholderText(/search sessions/i);
		// Clear the recents request so only the typed query is measured.
		getMock.mockClear();
		fireEvent.change(input, { target: { value: "f" } });

		await act(async () => { await Promise.resolve(); });
		const searchCalls = getMock.mock.calls.filter(([path]) => String(path).includes("/search/sessions"));
		expect(searchCalls).toHaveLength(0);
	});

	it("shows recent sessions before anything is typed", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (String(path).includes("/search/index-status")) {
				return { data: { coverage: { state: "ready" } } };
			}
			if (String(path).includes("/search/sessions")) {
				return {
					data: {
						query: "",
						results: [{ ...hit, messageId: "", kind: "title", snippet: "fix flake" }],
						total: 1,
						limit: 8,
						offset: 0,
						sort: "recent",
						coverage: { state: "ready" },
					},
				};
			}
			return { data: {} };
		});
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));

		expect(await screen.findByText("fix flake", {}, { timeout: 2_000 })).toBeInTheDocument();
		// The request is a recency browse, not a text search.
		const searchCall = getMock.mock.calls.find(([path]) => String(path).includes("/search/sessions"));
		expect(searchCall?.[1]).toMatchObject({ params: { query: { sort: "recent", limit: 20 } } });
	});

	function groupText(heading: string): string | undefined {
		const node = [...document.querySelectorAll("[cmdk-group-heading]")].find((candidate) => candidate.textContent === heading);
		return node?.closest("[cmdk-group]")?.textContent ?? undefined;
	}

	it("leaves the open session and Needs attention rows out of Recent sessions", async () => {
		const flagged = ctx.workspaces[0].sessions[0];
		const status = flagged.status;
		flagged.status = "ci_failed";
		try {
			ctx.params = { projectId: "proj-1", sessionId: "w-fix" };
			const recent = (sessionId: string, sessionName: string) => ({ ...hit, sessionId, sessionName, messageId: "", kind: "title", snippet: "" });
			mockSearch([recent("w-merge", "ship banner"), recent("w-fix", "fix flake"), recent("w-archived", "archived cleanup")]);
			renderPalette();
			act(() => useUiStore.getState().setCommandPaletteOpen(true));

			await waitFor(() => expect(groupText("Recent sessions")).toContain("archived cleanup"), { timeout: 2_000 });
			expect(groupText("Needs attention")).toContain("ship banner");
			expect(groupText("Recent sessions")).not.toContain("ship banner");
			expect(groupText("Recent sessions")).not.toContain("fix flake");
		} finally {
			flagged.status = status;
		}
	});

	it("lists past-session matches after commands and sessions, ahead of chats", async () => {
		getMock.mockImplementation(async (path: string) => {
			if (path.includes("/search/index-status")) return { data: { coverage: { state: "ready" } } };
			if (path.includes("/search/sessions")) {
				return searchResponse([{ ...hit, sessionId: "w-merge", sessionName: "ship banner", snippet: "fix the banner", highlights: [{ start: 0, end: 3 }] }]);
			}
			if (path === "/api/v1/conversations/search") {
				return { data: { results: [{ messageId: "chat-1", sessionId: "w-archived", projectId: "proj-1", title: "Archived chat", text: "\x02fix\x03 it later" }] } };
			}
			return { data: {} };
		});
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "fix" } });

		await waitFor(() => {
			const headings = [...document.querySelectorAll("[cmdk-group-heading]")].map((node) => node.textContent);
			expect(headings).toContain("Past sessions");
			expect(headings).toContain("In chats");
			expect(headings.indexOf("Sessions")).toBeGreaterThanOrEqual(0);
			expect(headings.indexOf("Sessions")).toBeLessThan(headings.indexOf("Past sessions"));
			expect(headings.indexOf("Past sessions")).toBeLessThan(headings.indexOf("In chats"));
		}, { timeout: 2_000 });
	});

	it.each([
		["once when both rows only open it", { kind: "title", messageId: "" }, 0],
		["again when that row opens at a message", {}, 1],
	])("lists a session found by name %s, and keeps the same id on another machine", async (_name, match, rows) => {
		const named = { ...hit, ...match, sessionName: "fix flake", namedForQuery: true };
		mockSearch([named, { ...hit, sessionId: "w-archived", sessionName: "archived cleanup" }]);
		remoteSearchMock.value = {
			settled: true,
			answers: [{ hostId: "h_air", label: "MacBook Air", outcome: "searched", results: [{ ...named, snippet: "on the other machine" }], total: 1 }],
		};
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "fix" } });

		await waitFor(() => expect(groupText("Past sessions")).toContain("archived cleanup"), { timeout: 2_000 });
		expect(groupText("Sessions")).toContain("fix flake");
		expect(document.querySelectorAll('[cmdk-item][data-value^="search::w-fix:"]')).toHaveLength(rows);
		expect(document.querySelectorAll('[cmdk-item][data-value^="search:h_air:w-fix:"]')).toHaveLength(1);
	});

	// The recent sessions once sat under Past sessions while a typed search
	// loaded, as if they were its matches.
	it("does not show recents as matches while a typed search loads", async () => {
		getMock.mockImplementation((path: string, init?: { params?: { query?: { q?: string } } }) => {
			if (String(path).includes("/search/index-status")) return Promise.resolve({ data: { coverage: { state: "ready" } } });
			if (String(path).includes("/search/sessions")) {
				if (init?.params?.query?.q) return new Promise(() => {});
				return Promise.resolve({
					data: {
						query: "",
						results: [{ ...hit, messageId: "", kind: "title", snippet: "fix flake" }],
						total: 1,
						limit: 8,
						offset: 0,
						sort: "recent",
						coverage: { state: "ready" },
					},
				});
			}
			return Promise.resolve({ data: {} });
		});
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		expect(await screen.findByText("fix flake", {}, { timeout: 2_000 })).toBeInTheDocument();

		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "zebra" } });
		expect(await screen.findByText("Searching past sessions…", {}, { timeout: 2_000 })).toBeInTheDocument();
		expect(screen.queryByText("fix flake")).not.toBeInTheDocument();
	});

	it("explains an incomplete index instead of implying nothing exists", async () => {
		mockSearch([], { state: "backfilling", pendingSources: 3, unindexedHarnesses: ["aider"] });
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		const input = await screen.findByPlaceholderText(/search sessions/i);
		fireEvent.change(input, { target: { value: "flaky" } });

		await waitFor(() => {
			expect(screen.getByText(/still backfilling/)).toBeInTheDocument();
		}, { timeout: 2_000 });
		expect(screen.getByText(/aider/)).toBeInTheDocument();
	});

	// A failed first build leaves nothing filling the index: "no matches" there
	// is not the complete answer it reads as.
	it("says when the index could not finish building", async () => {
		mockSearch([], { state: "unavailable" });
		renderPalette();
		act(() => useUiStore.getState().setCommandPaletteOpen(true));
		fireEvent.change(await screen.findByPlaceholderText(/search sessions/i), { target: { value: "flaky" } });
		expect(await screen.findByText(/could not finish building/, {}, { timeout: 2_000 })).toBeInTheDocument();
	});
});
