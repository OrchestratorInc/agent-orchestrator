import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shellTerminalsQueryKey, type ShellTerminal } from "../hooks/useShellTerminals";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { moveKey, useMoveStore } from "../lib/move-runner";
import type { AttachableTerminal } from "../hooks/useTerminalSession";
import type { TerminalMux } from "../lib/terminal-mux";
import { beginTerminalTypeAhead, bindTerminalTypeAhead } from "../lib/terminal-type-ahead";
import type { TerminalTarget } from "../types/terminal";
import type { WorkspaceSession } from "../types/workspace";
import { useUiStore } from "../stores/ui-store";
import { useTerminalResetStore } from "../stores/terminal-reset-store";
import { useContentExpiredSessionsStore } from "../stores/content-expired-sessions-store";
import { ViewedSessionBrowserContext, type ViewedSessionBrowser } from "../hooks/useSessionBrowserLink";
import { CloudCpError } from "../lib/cloud-cp";
import {
	cloudTerminalKind,
	TerminalCacheProvider,
	TerminalPane,
	providerScrollsByKeyboard,
} from "./TerminalPane";
import { TooltipProvider } from "./ui/tooltip";

const {
	attachMock,
	captureInputMock,
	getMock,
	postMock,
	prepareForActivationMock,
	requestActivationFocusMock,
	sendUserInputMock,
	terminalError,
	terminalState,
	replaySettled,
	hasAttached,
	terminalSessionOptions,
	cloudMuxOptions,
	cloudTicketMock,
	xtermMounts,
	xtermUnmounts,
	xtermFocusRequests,
	visibleContentCallback,
	xtermInitError,
} = vi.hoisted(
	() => ({
		attachMock: vi.fn(() => vi.fn()),
		captureInputMock: vi.fn(),
		getMock: vi.fn(async (_path: string, _options: unknown) => ({ data: undefined })),
		postMock: vi.fn(),
		prepareForActivationMock: vi.fn(async (): Promise<void> => undefined),
		requestActivationFocusMock: vi.fn(),
		sendUserInputMock: vi.fn(),
		terminalError: { value: undefined as string | undefined },
		xtermInitError: { value: undefined as Error | undefined },
		terminalState: { value: "idle" },
		replaySettled: { value: true },
		hasAttached: { value: false },
		terminalSessionOptions: [] as Array<{
			coverInitialReplay?: boolean;
			createMux?: () => unknown;
			exitNotice?: string;
			waitForInitialOutput?: boolean;
			shellTerminalHandleId?: string;
			awaitingHandle?: boolean;
		}>,
		cloudMuxOptions: [] as Array<{
			kind: "agent" | "workspace";
			mintTicket: (kind: "agent" | "workspace") => Promise<string>;
		}>,
		cloudTicketMock: vi.fn(async () => ({ ticket: "ticket" })),
		xtermMounts: { value: 0 },
		xtermUnmounts: { value: 0 },
		xtermFocusRequests: { value: 0 },
		visibleContentCallback: { value: undefined as (() => void) | undefined },
	}),
);
let terminalLinkHandler: ((uri: string) => void) | undefined;
// What the pane hands the terminal for dropped files, and the session organization's attachment limit.
const dropSetup = vi.hoisted(() => ({
	maxAttachmentBytes: undefined as number | undefined,
	props: undefined as { saveDroppedFile?: unknown; droppedFileMaxBytes?: number } | undefined,
}));
// Read through a function: an assignment in a test would otherwise narrow it for the checks that follow.
const droppedFileProps = () => dropSetup.props;
const adoptedShells = vi.hoisted(() => new Map<string, string>());
vi.mock("../hooks/useShellTerminals", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useShellTerminals")>()),
	adoptedShellHandle: (handleId: string) => adoptedShells.get(handleId),
	shellTabIdentity: (handleId: string) => [...adoptedShells].find(([, adopted]) => adopted === handleId)?.[0] ?? handleId,
}));

vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ features: dropSetup.maxAttachmentBytes === undefined ? [] : ["attachments"], maxAttachmentBytes: dropSetup.maxAttachmentBytes }),
}));

const cloudRestoreMock = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../hooks/useCloudCp", () => ({
	createRendererCloudCpClient: () => ({ restoreSession: cloudRestoreMock }),
	useCloudCp: () => ({
		baseUrl: "https://cloud.example.test",
		client: { createTerminalTicket: cloudTicketMock },
		ready: true,
	}),
}));

vi.mock("../lib/cloud-terminal-mux", () => ({
	createCloudTerminalMux: (options: { kind: "agent" | "workspace"; mintTicket: () => Promise<string> }) => {
		cloudMuxOptions.push(options);
		return {};
	},
}));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		GET: (
			path: string,
			options: { params?: { path?: { sessionId?: string } } },
		) => getMock(path, options),
		POST: (...args: unknown[]) => postMock(...args),
	},
	hasTrustedApiBaseUrl: () => false,
	apiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

vi.mock("./XtermTerminal", () => ({
	XtermTerminal: (props: {
		focusRequested?: boolean;
		isVisible?: boolean;
		onVisibleContent?: () => void;
		onLinkOpen?: (uri: string) => void;
		onError?: (error: unknown) => void;
		onReady?: (terminal: AttachableTerminal) => void;
		supportsCursorColorScheme?: boolean;
		saveDroppedFile?: unknown;
		droppedFileMaxBytes?: number;
	}) => {
		terminalLinkHandler = props.onLinkOpen;
		dropSetup.props = { saveDroppedFile: props.saveDroppedFile, droppedFileMaxBytes: props.droppedFileMaxBytes };
		visibleContentCallback.value = props.onVisibleContent;
		const instance = useRef(0);
		if (instance.current === 0) {
			xtermMounts.value += 1;
			instance.current = xtermMounts.value;
		}
		useEffect(() => {
			if (props.focusRequested && props.isVisible !== false) xtermFocusRequests.value += 1;
		}, [props.focusRequested, props.isVisible]);
		useEffect(() => {
			if (xtermInitError.value) {
				props.onError?.(xtermInitError.value);
				return;
			}
			const disposable = { dispose: vi.fn() };
			props.onReady?.({
				cols: 80,
				rows: 24,
				write: vi.fn((_data, done) => done?.()),
				writeln: vi.fn(),
				showLatestOutput: vi.fn(),
				hasMeasuredGrid: true,
				prepareForActivation: prepareForActivationMock,
				requestActivationFocus: requestActivationFocusMock,
				notifyCursorColorScheme: vi.fn(),
				sendUserInput: sendUserInputMock,
				onUserInput: vi.fn(() => disposable),
				onResize: vi.fn(() => disposable),
			});
			return () => {
				xtermUnmounts.value += 1;
			};
		}, []);
		return (
			<div
				data-supports-cursor-color-scheme={String(props.supportsCursorColorScheme ?? false)}
				data-testid="xterm"
				data-xterm-instance={instance.current}
				tabIndex={-1}
			/>
		);
	},
}));

vi.mock("../hooks/useTerminalSession", () => ({
	useTerminalSession: (
		_session: WorkspaceSession | undefined,
		options: {
			coverInitialReplay?: boolean;
			createMux?: () => unknown;
			exitNotice?: string;
			waitForInitialOutput?: boolean;
			shellTerminalHandleId?: string;
			awaitingHandle?: boolean;
		},
	) => {
		terminalSessionOptions.push(options);
		return {
			attach: attachMock,
			captureInput: captureInputMock,
			state: terminalState.value,
			error: terminalError.value,
			replaySettled: replaySettled.value,
			hasAttached: hasAttached.value,
		};
	},
}));

const worker = {
	id: "sess-1",
	workspaceId: "proj-1",
	workspaceName: "my-app",
	title: "do the thing",
	provider: "claude-code",
	kind: "worker",
	branch: "ao/sess-1",
	status: "working",
	updatedAt: "2026-06-10T00:00:00Z",
	prs: [],
} satisfies WorkspaceSession;

const orchestrator = {
	...worker,
	id: "sess-orch",
	title: "orchestrate",
	kind: "orchestrator",
} satisfies WorkspaceSession;

beforeEach(() => {
	getMock.mockClear();
	postMock.mockReset();
	postMock.mockResolvedValue({ data: {} });
	terminalError.value = undefined;
	xtermInitError.value = undefined;
	terminalState.value = "idle";
	replaySettled.value = true;
	hasAttached.value = false;
	terminalLinkHandler = undefined;
	terminalSessionOptions.length = 0;
	cloudMuxOptions.length = 0;
	cloudTicketMock.mockClear();
	attachMock.mockClear();
	prepareForActivationMock.mockReset();
	prepareForActivationMock.mockResolvedValue(undefined);
	requestActivationFocusMock.mockReset();
	sendUserInputMock.mockReset();
	sendUserInputMock.mockReturnValue(true);
	xtermMounts.value = 0;
	xtermUnmounts.value = 0;
	xtermFocusRequests.value = 0;
	visibleContentCallback.value = undefined;
	useUiStore.setState({ inspectorSessions: {} });
	useTerminalResetStore.setState({ stallNonces: {}, lastStallRebuildAt: {} });
});

describe("cloud terminal routing", () => {
	it("uses an agent stream for the session terminal and a workspace stream for shell tabs", () => {
		expect(cloudTerminalKind({ kind: "worker" })).toBe("agent");
		expect(
			cloudTerminalKind({
				kind: "shell",
				handleId: "cloud-shell-1",
				generation: "2026-09-01T00:00:00Z",
				sessionId: "cloud-session",
				title: "Terminal 1",
			}),
		).toBe("workspace");
	});

	it("mints a workspace ticket for a cloud shell tab", async () => {
		const cloudSession = {
			...worker,
			cloud: { orgId: "cloud-org" },
			terminalHandleId: "cloud-session",
		} satisfies WorkspaceSession;
		const shell = {
			cloud: { orgId: "cloud-org" },
			createdAt: "2026-09-01T00:00:00Z",
			handleId: "cloud-shell-1",
			projectId: "proj-1",
			sessionId: cloudSession.id,
			title: "Terminal 1",
			workingDir: "/workspace/repository",
		} satisfies ShellTerminal;
		const target = {
			kind: "shell",
			handleId: shell.handleId,
			generation: shell.createdAt,
			sessionId: cloudSession.id,
			title: shell.title,
		} satisfies TerminalTarget;
		const view = renderCachedPane({
			session: cloudSession,
			sessions: [cloudSession],
			shellTerminals: [shell],
			terminalTarget: target,
		});
		try {
			const createMux = [...terminalSessionOptions].reverse().find(
				(options) => options.shellTerminalHandleId === shell.handleId,
			)?.createMux;
			expect(createMux).toBeTypeOf("function");
			const before = cloudMuxOptions.length;
			createMux?.();
			expect(cloudMuxOptions).toHaveLength(before + 1);
			expect(cloudMuxOptions.at(-1)?.kind).toBe("workspace");
			await cloudMuxOptions.at(-1)?.mintTicket("workspace");
			expect(cloudTicketMock).toHaveBeenCalledWith("cloud-org", cloudSession.id, {
				kind: "workspace",
			});
		} finally {
			view.restore();
		}
	});
});

describe("TerminalPane dropped files", () => {
	it("takes drops on a Cloud terminal only while the control plane takes files, up to its limit", async () => {
		const cloudSession = { ...worker, cloud: { orgId: "cloud-org" } } as WorkspaceSession;
		dropSetup.maxAttachmentBytes = undefined;
		const without = renderPane(cloudSession);
		try {
			await waitFor(() => expect(droppedFileProps()).toBeDefined());
			// A path on this machine means nothing in the sandbox: no drops at all.
			expect(droppedFileProps()?.saveDroppedFile).toBeNull();
		} finally {
			without.restore();
			without.unmount();
		}
		dropSetup.maxAttachmentBytes = 25 * 1024 * 1024;
		dropSetup.props = undefined;
		const withFiles = renderPane(cloudSession);
		try {
			await waitFor(() => expect(droppedFileProps()?.saveDroppedFile).toBeTypeOf("function"));
			expect(droppedFileProps()?.droppedFileMaxBytes).toBe(25 * 1024 * 1024);
		} finally {
			withFiles.restore();
			withFiles.unmount();
			dropSetup.maxAttachmentBytes = undefined;
		}
	});

	it("leaves a local terminal's drops to this machine", async () => {
		dropSetup.props = undefined;
		const view = renderPane(worker);
		try {
			await waitFor(() => expect(droppedFileProps()).toBeDefined());
			expect(droppedFileProps()?.saveDroppedFile).toBeUndefined();
			expect(droppedFileProps()?.droppedFileMaxBytes).toBeUndefined();
		} finally {
			view.restore();
		}
	});
});

describe("TerminalPane Cloud reviewer connections", () => {
	it("dials each Cloud reviewer through the control plane by its own terminal ID", async () => {
		const cloudSession = { ...worker, cloud: { orgId: "cloud-org" } } as WorkspaceSession;
		const reviewer = (handleId: string) => ({ kind: "reviewer", handleId, harness: "codex", sessionId: cloudSession.id }) satisfies TerminalTarget;
		const connect = async () => {
			// A reviewer pane mounts fresh, outside the retained cache, yet must not
			// fall back to the local daemon mux.
			await waitFor(() => expect(terminalSessionOptions.at(-1)?.createMux).toBeTypeOf("function"));
			terminalSessionOptions.at(-1)?.createMux?.();
			await cloudMuxOptions.at(-1)?.mintTicket("agent");
			return (cloudTicketMock.mock.calls.at(-1) as unknown[] | undefined)?.[2];
		};
		const view = renderCachedPane({ session: cloudSession, sessions: [cloudSession], terminalTarget: reviewer("reviewer-1") });
		try {
			expect(await connect()).toEqual({ kind: "agent", terminalId: "reviewer-1" });
			view.show(cloudSession, reviewer("reviewer-2"));
			expect(await connect()).toEqual({ kind: "agent", terminalId: "reviewer-2" });
		} finally {
			view.restore();
		}
	});

	it("keeps local reviewer panes on the local daemon", () => {
		const view = renderCachedPane({ session: worker, sessions: [worker], terminalTarget: { kind: "reviewer", handleId: "local-reviewer", harness: "codex", sessionId: worker.id } });
		try {
			expect(terminalSessionOptions.at(-1)?.createMux).toBeUndefined();
		} finally {
			view.restore();
		}
	});
});

function renderPane(
	session?: WorkspaceSession,
	inputRequest?: { id: number; data: string },
	onInputRequestResult?: (id: number, accepted: boolean) => void,
	terminalTarget?: TerminalTarget,
	onTerminalContentReadyChange?: (ready: boolean) => void,
	onLinkOpen?: (uri: string) => void,
) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const previousAO = window.ao;
	window.ao = {} as typeof window.ao;
	const result = render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<TerminalPane
					daemonReady
					fontSize={12}
					inputRequest={inputRequest}
					onInputRequestResult={onInputRequestResult}
					onTerminalContentReadyChange={onTerminalContentReadyChange}
					onLinkOpen={onLinkOpen}
					session={session}
					terminalTarget={terminalTarget}
					theme="dark"
				/>
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return {
		...result,
		queryClient,
		restore: () => {
			window.ao = previousAO;
		},
	};
}

function workspaceWithSessions(sessions: WorkspaceSession[]) {
	return [
		{
			id: "proj-1",
			name: "my-app",
			kind: "single_repo" as const,
			path: "/repo/my-app",
			type: "main" as const,
			sessions,
		},
	];
}

function renderCachedPane({
	session,
	sessions,
	shellTerminals = [],
	terminalTarget,
	focusRequested = false,
	createMux,
	onLinkOpen,
	viewedBrowser,
}: {
	session?: WorkspaceSession;
	viewedBrowser?: ViewedSessionBrowser;
	sessions: WorkspaceSession[];
	shellTerminals?: ShellTerminal[];
	terminalTarget?: TerminalTarget;
	focusRequested?: boolean;
	createMux?: () => TerminalMux;
	onLinkOpen?: (uri: string) => void;
}) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryDefaults(shellTerminalsQueryKey, { staleTime: Infinity });
	queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions(sessions));
	queryClient.setQueryData(shellTerminalsQueryKey, shellTerminals);
	const previousAO = window.ao;
	window.ao = {} as typeof window.ao;
	const viewedBrowserRef = { current: viewedBrowser };

	const tree = (nextSession?: WorkspaceSession, nextTarget?: TerminalTarget, showPane = true) => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<TerminalCacheProvider daemonReady theme="dark">
					{showPane ? (
						<ViewedSessionBrowserContext.Provider value={viewedBrowserRef}>
							<TerminalPane
								daemonReady
								fontSize={12}
								session={nextSession}
								terminalTarget={nextTarget}
								theme="dark"
								focusRequested={focusRequested}
								createMux={createMux}
								onLinkOpen={onLinkOpen}
							/>
						</ViewedSessionBrowserContext.Provider>
					) : (
						<div data-testid="away" />
					)}
				</TerminalCacheProvider>
			</TooltipProvider>
		</QueryClientProvider>
	);
	const result = render(tree(session, terminalTarget));
	return {
		...result,
		queryClient,
		show: (nextSession?: WorkspaceSession, nextTarget?: TerminalTarget) =>
			result.rerender(tree(nextSession, nextTarget)),
		restore: () => {
			window.ao = previousAO;
		},
	};
}

function activeXterm(): HTMLElement {
	return within(screen.getByTestId("session-terminal-slot")).getByTestId("xterm");
}

describe("TerminalPane empty states", () => {
	it("does not send Cursor theme protocol to a standalone shell owned by a Cursor session", () => {
		const cursorSession = { ...worker, provider: "cursor" } satisfies WorkspaceSession;
		const shell = {
			handleId: "shell-handle",
			sessionId: cursorSession.id,
			workingDir: "/repo/my-app",
			title: "Terminal 1",
			createdAt: "2026-10-02T00:00:00Z",
		} satisfies ShellTerminal;
		const view = renderCachedPane({
			session: cursorSession,
			sessions: [cursorSession],
			shellTerminals: [shell],
			terminalTarget: {
				generation: shell.createdAt,
				kind: "shell",
				handleId: shell.handleId,
				sessionId: cursorSession.id,
				title: shell.title,
			},
		});
		try {
			expect(activeXterm()).toHaveAttribute("data-supports-cursor-color-scheme", "false");
		} finally {
			view.restore();
		}
	});

	it("reports terminal attachment state changes to an optional observer", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const previousAO = window.ao;
		window.ao = {} as typeof window.ao;
		const onTerminalStateChange = vi.fn();
		const target = {
			kind: "shell" as const,
			handleId: "shellterm-login-1",
			generation: "2026-08-29T12:00:00Z",
			title: "Codex login",
		};
		const view = render(
			<QueryClientProvider client={queryClient}>
				<TerminalPane daemonReady fontSize={12} onTerminalStateChange={onTerminalStateChange} terminalTarget={target} theme="dark" />
			</QueryClientProvider>,
		);
		try {
			await waitFor(() => expect(onTerminalStateChange).toHaveBeenLastCalledWith("idle"));
			terminalState.value = "exited";
			view.rerender(
				<QueryClientProvider client={queryClient}>
					<TerminalPane daemonReady fontSize={12} onTerminalStateChange={onTerminalStateChange} terminalTarget={target} theme="dark" />
				</QueryClientProvider>,
			);
			await waitFor(() => expect(onTerminalStateChange).toHaveBeenLastCalledWith("exited"));
		} finally {
			window.ao = previousAO;
		}
	});

	it("shows a delivered reviewer as completed instead of terminal ended", () => {
		const previousAO = window.ao;
		window.ao = {} as typeof window.ao;
		terminalState.value = "exited";
		try {
			render(
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<TerminalPane
						daemonReady
						fontSize={12}
						session={worker}
						terminalTarget={{
							handleId: "reviewer-1",
							harness: "codex",
							kind: "reviewer",
							reviewStatus: "delivered",
							sessionId: worker.id,
						}}
						theme="dark"
					/>
				</QueryClientProvider>,
			);
			expect(screen.getByText("Review completed")).toBeInTheDocument();
			expect(screen.getByText("Review completed and posted to the pull request.")).toBeInTheDocument();
			expect(terminalSessionOptions.at(-1)?.exitNotice).toContain("reviewer terminal finished");
		} finally {
			window.ao = previousAO;
		}
	});

	it("shows the boot spinner instead of the ended strip while an interface switch starts the terminal", () => {
		const previousAO = window.ao;
		window.ao = {} as typeof window.ao;
		terminalState.value = "exited";
		try {
			render(
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<TerminalPane
						booting
						daemonReady
						fontSize={12}
						session={worker}
						terminalTarget={{ kind: "worker" }}
						theme="dark"
					/>
				</QueryClientProvider>,
			);
			expect(screen.getByRole("status")).toHaveTextContent("Preparing the agent");
			expect(screen.queryByText("Terminal ended")).not.toBeInTheDocument();
		} finally {
			window.ao = previousAO;
		}
	});

	it("covers a terminal an account move restarts until the agent draws", () => {
		const previousAO = window.ao;
		window.ao = {} as typeof window.ao;
		terminalState.value = "attached";
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const pane = (switchingLabel?: string) => (
			<QueryClientProvider client={client}>
				<TerminalPane
					daemonReady
					fontSize={12}
					session={{ ...worker, terminalHandleId: "term-2" }}
					switchingLabel={switchingLabel}
					terminalTarget={{ kind: "worker" }}
					theme="dark"
				/>
			</QueryClientProvider>
		);
		try {
			const { rerender } = render(pane("Switching to b@example.com…"));
			expect(screen.getByRole("status")).toHaveTextContent("Switching to b@example.com…");
			// The move commits before the restarted agent has drawn: still covered.
			rerender(pane());
			expect(screen.getByRole("status")).toHaveTextContent("Switching to b@example.com…");
			act(() => visibleContentCallback.value?.());
			expect(screen.queryByRole("status")).not.toBeInTheDocument();
		} finally {
			window.ao = previousAO;
		}
	});

	it("refreshes cloud review state without showing a false terminal-ended banner", async () => {
		const previousAO = window.ao;
		window.ao = {} as typeof window.ao;
		terminalState.value = "exited";
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidateQueries = vi.spyOn(queryClient, "invalidateQueries");
		const cloudSession = {
			...worker,
			cloud: { orgId: "cloud-org" },
		} satisfies WorkspaceSession;
		try {
			render(
				<QueryClientProvider client={queryClient}>
					<TerminalPane
						daemonReady
						fontSize={12}
						session={cloudSession}
						terminalTarget={{
							handleId: "reviewer-1",
							harness: "codex",
							kind: "reviewer",
							reviewStatus: "running",
							sessionId: cloudSession.id,
						}}
						theme="dark"
					/>
				</QueryClientProvider>,
			);

			await waitFor(() =>
				expect(invalidateQueries).toHaveBeenCalledWith({
					queryKey: ["cloud-session-reviews"],
				}),
			);
			expect(screen.queryByText("Terminal ended")).not.toBeInTheDocument();
			expect(screen.queryByText("Review terminal has ended.")).not.toBeInTheDocument();
		} finally {
			window.ao = previousAO;
		}
	});

	it("uses the full top, right, and bottom extent for the terminal grid", () => {
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			expect(screen.getByTestId("xterm").parentElement).toHaveClass("pl-2");
			expect(screen.getByTestId("xterm").parentElement).not.toHaveClass("pt-2", "pr-2", "pb-2", "p-2");
		} finally {
			view.restore();
		}
	});

	it("forwards an explicit input request after the terminal is attached", async () => {
		terminalState.value = "attached";
		const onInputRequestResult = vi.fn();
		const view = renderPane(
			{ ...worker, terminalHandleId: "term-1" },
			{ id: 1, data: "/login\r" },
			onInputRequestResult,
		);
		try {
			await waitFor(() => expect(sendUserInputMock).toHaveBeenCalledWith("/login\r"));
			expect(onInputRequestResult).toHaveBeenCalledWith(1, true);
		} finally {
			view.restore();
		}
	});

	it("reports rejected input requests without consuming them", async () => {
		terminalState.value = "attached";
		sendUserInputMock.mockReturnValue(false);
		const onInputRequestResult = vi.fn();
		const view = renderPane(
			{ ...worker, terminalHandleId: "term-1" },
			{ id: 1, data: "/login\r" },
			onInputRequestResult,
		);
		try {
			await waitFor(() => expect(onInputRequestResult).toHaveBeenCalledWith(1, false));
		} finally {
			view.restore();
		}
	});

	it("shows an error message when the terminal fails to initialize", () => {
		xtermInitError.value = new Error("WebGL is unavailable");
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			expect(screen.getByText(/Terminal failed to initialize/)).toBeInTheDocument();
			expect(screen.queryByTestId("xterm")).not.toBeInTheDocument();
		} finally {
			view.restore();
			consoleError.mockRestore();
		}
	});

	it("shows a no-selection message when no session is selected", () => {
		const view = renderPane();
		try {
			expect(screen.getByText("Orchestrator")).toBeInTheDocument();
			expect(screen.getByText("No worker selected. Pick a worker to attach its terminal.")).toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("shows a startup message when a selected session has no terminal handle yet", () => {
		const view = renderPane(worker);
		try {
			expect(screen.getByRole("status")).toHaveTextContent("Preparing the agent");
			expect(screen.queryByText("No worker selected. Pick a worker to attach its terminal.")).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("shows orchestrator-specific startup copy for a pending orchestrator terminal", () => {
		const view = renderPane(orchestrator);
		try {
			expect(screen.getByRole("status")).toHaveTextContent("Preparing the orchestrator");
			console.log("HTMLDUMP", screen.getByRole("status").outerHTML);
			expect(screen.queryByText(/worker terminal/i)).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("keeps one xterm from a pending shell tab to the shell the daemon creates", async () => {
		const pending = {
			handleId: "pending-shell:test",
			sessionId: worker.id,
			workingDir: "",
			title: "Terminal 1",
			createdAt: "2026-08-31T00:00:00Z",
			optimistic: true,
		} satisfies ShellTerminal;
		const created = {
			handleId: "shell-1",
			sessionId: worker.id,
			workingDir: "/repo",
			title: "Terminal 1",
			createdAt: "2026-08-31T00:00:01Z",
		} satisfies ShellTerminal;
		const targetFor = (shell: ShellTerminal) =>
			({
				generation: shell.createdAt,
				kind: "shell",
				handleId: shell.handleId,
				sessionId: worker.id,
				title: shell.title,
			}) satisfies TerminalTarget;
		const view = renderCachedPane({
			session: worker,
			sessions: [worker],
			shellTerminals: [pending],
			terminalTarget: targetFor(pending),
		});
		try {
			const terminal = await waitFor(() => activeXterm());
			expect(terminalSessionOptions.at(-1)?.awaitingHandle).toBe(true);
			expect(terminalSessionOptions.at(-1)?.shellTerminalHandleId).toBeUndefined();
			const mounts = xtermMounts.value;

			adoptedShells.set(pending.handleId, created.handleId);
			act(() => {
				view.queryClient.setQueryData(shellTerminalsQueryKey, [created]);
			});
			view.show(worker, targetFor(created));

			expect(activeXterm()).toBe(terminal);
			expect(xtermMounts.value).toBe(mounts);
			expect(xtermUnmounts.value).toBe(0);
			expect(terminalSessionOptions.at(-1)?.awaitingHandle).toBe(false);
			expect(terminalSessionOptions.at(-1)?.shellTerminalHandleId).toBe(created.handleId);
		} finally {
			adoptedShells.clear();
			view.restore();
		}
	});

	it("hands keys typed before a new tab's xterm mounted to that xterm, in order", async () => {
		const pending = {
			handleId: "pending-shell:typed",
			sessionId: worker.id,
			workingDir: "",
			title: "Terminal 1",
			createdAt: "2026-08-31T00:00:00Z",
			optimistic: true,
		} satisfies ShellTerminal;
		captureInputMock.mockClear();
		beginTerminalTypeAhead();
		bindTerminalTypeAhead(pending.handleId);
		const field = document.activeElement as HTMLTextAreaElement;
		field.value = "ls";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));

		const view = renderCachedPane({
			session: worker,
			sessions: [worker],
			shellTerminals: [pending],
			terminalTarget: {
				generation: pending.createdAt,
				kind: "shell",
				handleId: pending.handleId,
				sessionId: worker.id,
				title: pending.title,
			},
		});
		try {
			await waitFor(() => expect(sendUserInputMock).toHaveBeenCalledTimes(2));
			expect(sendUserInputMock.mock.calls).toEqual([
				["ls", "keyboard"],
				["\r", "keyboard"],
			]);
			expect(captureInputMock.mock.invocationCallOrder[0]).toBeLessThan(sendUserInputMock.mock.invocationCallOrder[0]);
		} finally {
			field.blur();
			view.restore();
		}
	});
});

// Initial-replay cover (issue #3160): xterm stays mounted and ingesting behind
// a blank cover so the pane is revealed already drawn at the tail.
describe("TerminalPane replay cover", () => {
	beforeEach(() => {
		// The cover is scoped to an attachment that is actually expecting a
		// replay, so these cases have to be in a connecting/attached state.
		terminalState.value = "connecting";
	});

	it("covers the terminal while the attachment is still buffering the replay", () => {
		replaySettled.value = false;
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			const cover = screen.getByTestId("terminal-replay-cover");
			expect(cover).toBeInTheDocument();
			expect(cover).toHaveClass("bg-terminal-opaque", "pointer-events-none");
			expect(cover).not.toHaveClass("terminal-surface");
			// xterm keeps rendering underneath — covered, never unmounted, so the
			// grid it measures stays correct.
			expect(screen.getByTestId("xterm")).toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("keeps Cloud startup on Connecting until the agent terminal draws", () => {
		replaySettled.value = false;
		const view = renderPane({ ...worker, terminalHandleId: "term-1", cloud: { orgId: "org-1" } });
		try {
			// Before the first attach, a cloud terminal shows the single opaque
			// connecting cover (not the replay cover), with a bare "Connecting".
			expect(screen.getByTestId("terminal-connecting-cover")).toHaveTextContent("Connecting");
			expect(terminalSessionOptions.at(-1)?.waitForInitialOutput).toBe(true);
		} finally {
			view.restore();
		}
	});

	it("reports the cloud agent ready only after its first replay is painted", async () => {
		const onContentReady = vi.fn();
		let finishPaint: (() => void) | undefined;
		prepareForActivationMock.mockImplementation(() => new Promise<void>((resolve) => { finishPaint = resolve; }));
		terminalState.value = "attached";
		hasAttached.value = true;
		replaySettled.value = false;
		const session = { ...worker, terminalHandleId: "term-1", cloud: { orgId: "org-1" } };
		const view = renderPane(session, undefined, undefined, undefined, onContentReady);
		try {
			expect(onContentReady).toHaveBeenLastCalledWith(false);
			replaySettled.value = true;
			view.rerender(
				<QueryClientProvider client={view.queryClient}>
					<TooltipProvider>
						<TerminalPane daemonReady fontSize={12} onTerminalContentReadyChange={onContentReady} session={{ ...session }} theme="dark" />
					</TooltipProvider>
				</QueryClientProvider>,
			);
			expect(onContentReady).toHaveBeenLastCalledWith(false);
			await act(async () => finishPaint?.());
			expect(onContentReady).toHaveBeenLastCalledWith(false);
			expect(screen.getByTestId("terminal-connecting-cover")).toBeInTheDocument();
			act(() => visibleContentCallback.value?.());
			await waitFor(() => expect(onContentReady).toHaveBeenLastCalledWith(true));
		} finally {
			view.restore();
		}
	});

	it("uncovers once the replay has settled", () => {
		replaySettled.value = true;
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			expect(screen.queryByTestId("terminal-replay-cover")).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("keeps the cover through the first complete replay paint", async () => {
		let finishPaint: (() => void) | undefined;
		prepareForActivationMock.mockImplementation(
			() => new Promise<void>((resolve) => {
				finishPaint = resolve;
			}),
		);
		replaySettled.value = false;
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			await waitFor(() => expect(screen.getByTestId("terminal-replay-cover")).toBeInTheDocument());
			replaySettled.value = true;
			view.rerender(
				<QueryClientProvider client={view.queryClient}>
					<TooltipProvider>
						<TerminalPane
							daemonReady
							fontSize={12}
							session={{ ...worker, terminalHandleId: "term-1" }}
							theme="dark"
						/>
					</TooltipProvider>
				</QueryClientProvider>,
			);
			expect(screen.getByTestId("terminal-replay-cover")).toBeInTheDocument();
			expect(prepareForActivationMock).toHaveBeenCalled();

			await act(async () => finishPaint?.());
			expect(screen.queryByTestId("terminal-replay-cover")).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("attaches and lifts the cover even when activation preparation rejects", async () => {
		prepareForActivationMock.mockRejectedValue(new Error("viewport gone"));
		replaySettled.value = false;
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			await waitFor(() => expect(attachMock).toHaveBeenCalled());
			replaySettled.value = true;
			view.rerender(
				<QueryClientProvider client={view.queryClient}>
					<TooltipProvider>
						<TerminalPane
							daemonReady
							fontSize={12}
							session={{ ...worker, terminalHandleId: "term-1" }}
							theme="dark"
						/>
					</TooltipProvider>
				</QueryClientProvider>,
			);
			await waitFor(() =>
				expect(screen.queryByTestId("terminal-replay-cover")).not.toBeInTheDocument(),
			);
		} finally {
			view.restore();
		}
	});

	it("says the session is moving instead of showing the empty terminal the move leaves", () => {
		replaySettled.value = true;
		const key = moveKey(undefined, worker.id);
		useMoveStore.setState({ moves: { [key]: { phase: "moving", targetHostId: "h_b", targetProjectId: "proj-1", targetLabel: "MacBook B" } }, shown: {} });
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			expect(screen.getByText("Moving to MacBook B")).toBeInTheDocument();
			act(() => useMoveStore.setState({ moves: {}, shown: {} }));
			expect(screen.queryByText("Moving to MacBook B")).not.toBeInTheDocument();
		} finally {
			view.restore();
			useMoveStore.setState({ moves: {}, shown: {} });
		}
	});

	it("says Connecting while a session on another computer replays", () => {
		replaySettled.value = false;
		const view = renderPane({ ...worker, terminalHandleId: "term-1", hostId: "h_b" });
		try {
			expect(screen.getByTestId("terminal-replay-cover")).toHaveTextContent("Connecting");
		} finally {
			view.restore();
		}
	});

	it("keeps the replay cover silent even when attachment takes longer", () => {
		vi.useFakeTimers();
		try {
			replaySettled.value = false;
			const view = renderPane({ ...worker, terminalHandleId: "term-1" });
			try {
				act(() => vi.advanceTimersByTime(1_000));
				expect(screen.getByTestId("terminal-replay-cover")).toHaveAttribute("aria-hidden", "true");
				expect(screen.queryByText("Loading latest output…")).not.toBeInTheDocument();
			} finally {
				view.restore();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("stays out of the way while the pane is visibly reattaching", () => {
		replaySettled.value = false;
		terminalState.value = "reattaching";
		hasAttached.value = true;
		const view = renderPane({ ...worker, terminalHandleId: "term-1" });
		try {
			// An open timeout lifts the cover and the backoff reconnect would pull
			// it straight back down; the banner explains this window better.
			expect(screen.queryByTestId("terminal-replay-cover")).not.toBeInTheDocument();
			expect(screen.getByText("Terminal disconnected — reattaching…")).toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("words a Cloud terminal's reconnect as a reconnect, not a disconnect", () => {
		const shellTarget = {
			kind: "shell",
			handleId: "cloud-shell-1",
			generation: "2026-09-01T00:00:00Z",
			sessionId: worker.id,
			title: "Terminal 1",
		} satisfies TerminalTarget;
		const running = { ...worker, terminalHandleId: "term-1", cloud: { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "running", observedState: "running" } } as WorkspaceSession;
		const paused = { ...running, cloud: { orgId: "cloud-org", sandboxProvider: "freestyle", desiredState: "paused", observedState: "stopped" } } as WorkspaceSession;
		// A new Cloud shell tab has no connecting cover, so the banner says it is
		// connecting, on its first attach and while that attach is retried.
		hasAttached.value = false;
		terminalState.value = "connecting";
		let view = renderPane(running, undefined, undefined, shellTarget);
		try {
			expect(screen.getByText("Connecting to terminal…")).toBeInTheDocument();
		} finally {
			// Each case renders its own pane; unmount so the next one is alone.
			view.unmount();
			view.restore();
		}
		terminalState.value = "reattaching";
		view = renderPane(running, undefined, undefined, shellTarget);
		try {
			expect(screen.getByText("Connecting to terminal…")).toBeInTheDocument();
			expect(screen.queryByText("Terminal disconnected — reattaching…")).not.toBeInTheDocument();
		} finally {
			view.unmount();
			view.restore();
		}

		hasAttached.value = true;
		view = renderPane(running, undefined, undefined, shellTarget);
		try {
			expect(screen.getByText("Reconnecting terminal…")).toBeInTheDocument();
		} finally {
			view.unmount();
			view.restore();
		}

		view = renderPane(paused, undefined, undefined, shellTarget);
		try {
			expect(screen.getByText("Session paused — the terminal reconnects when it resumes")).toBeInTheDocument();
		} finally {
			view.unmount();
			view.restore();
		}

		// A paused session refuses a first attach too, so it says paused, not connecting.
		hasAttached.value = false;
		terminalState.value = "connecting";
		view = renderPane(paused, undefined, undefined, shellTarget);
		try {
			expect(screen.getByText("Session paused — the terminal reconnects when it resumes")).toBeInTheDocument();
			expect(screen.queryByText("Connecting to terminal…")).not.toBeInTheDocument();
		} finally {
			view.unmount();
			view.restore();
		}
	});

	it("keeps the startup card, not the blank cover, when there is no terminal handle yet", () => {
		replaySettled.value = false;
		const view = renderPane(worker);
		try {
			expect(screen.getByRole("status")).toBeInTheDocument();
			expect(screen.queryByTestId("terminal-replay-cover")).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});
});

describe("TerminalCacheProvider", () => {
	const sessionA = { ...worker, id: "sess-a", title: "session A", terminalHandleId: "handle-a" };
	const sessionB = { ...worker, id: "sess-b", title: "session B", terminalHandleId: "handle-b" };
	it("opens a cached terminal's link in the Browser of the session it is shown beside", async () => {
		const openLink = vi.fn(async () => undefined);
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB], viewedBrowser: { session: sessionB, openLink } });
		try {
			await waitFor(() => expect(activeXterm()).toBeInTheDocument(), { timeout: 10_000 });
			act(() => terminalLinkHandler?.("https://example.com/docs"));
			expect(openLink).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			view.restore();
		}
	});

	it("opens a standalone Cline link from the cached terminal", async () => {
		const shell = { handleId: "cline-login", title: "Cline login", workingDir: "/repo", createdAt: "2026-11-22T00:00:00Z" } satisfies ShellTerminal;
		const onLinkOpen = vi.fn();
		const view = renderCachedPane({
			sessions: [], shellTerminals: [shell], onLinkOpen,
			terminalTarget: { kind: "shell", handleId: shell.handleId, generation: shell.createdAt, title: shell.title },
		});
		try {
			await waitFor(() => expect(activeXterm()).toBeInTheDocument(), { timeout: 10_000 });
			act(() => terminalLinkHandler?.("https://app.cline.bot/auth/device"));
			expect(onLinkOpen).toHaveBeenCalledExactlyOnceWith("https://app.cline.bot/auth/device");
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			view.restore();
		}
	});

	it("uses a caller-provided mux without retaining a remote shell in the local cache", async () => {
		const shell = { handleId: "auth-a", title: "Log in", workingDir: "/host-a", createdAt: "2026-09-29T00:00:00Z" } satisfies ShellTerminal;
		const createMux = vi.fn(() => ({} as TerminalMux));
		const view = renderCachedPane({
			sessions: [], shellTerminals: [shell], createMux,
			terminalTarget: { kind: "shell", handleId: shell.handleId, generation: `box-a:${shell.createdAt}`, title: shell.title },
		});
		try {
			await waitFor(() => expect(terminalSessionOptions.find((options) => options.shellTerminalHandleId === shell.handleId)?.createMux).toBe(createMux));
			expect(document.querySelector("[data-terminal-cache-key]")).toBeNull();
			const unmounts = xtermUnmounts.value;
			act(() => { view.queryClient.setQueryData(shellTerminalsQueryKey, []); });
			// Transient auth commands may exit before attachment; list pruning must
			// leave the caller-owned pane mounted to receive the mux exit event.
			expect(xtermUnmounts.value).toBe(unmounts);
		} finally {
			view.restore();
		}
	});

	it("removes externally-created terminal hosts when the shell provider unmounts", async () => {
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB] });
		try {
			await waitFor(() => activeXterm());
			view.show(sessionB);
			await waitFor(() => expect(screen.getAllByTestId("xterm")).toHaveLength(2));
			view.unmount();
			expect(document.querySelectorAll("[data-terminal-cache-key]")).toHaveLength(0);
			expect(xtermUnmounts.value).toBe(2);
		} finally {
			view.restore();
		}
	});

	it("reveals a returning retained terminal even when its preparation rejects", async () => {
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB] });
		try {
			await waitFor(() => activeXterm());
			view.show(sessionB);
			await waitFor(() => expect(screen.getAllByTestId("xterm")).toHaveLength(2));

			// Returning to a retained terminal runs the cached preparation path. A
			// rejection there must not strand the entry in "preparing", which stays
			// visibility:hidden and reads as a permanently black pane.
			prepareForActivationMock.mockRejectedValue(new Error("viewport gone"));
			view.show(sessionA);
			await waitFor(() => {
				const container = document.querySelector<HTMLElement>(
					`[data-terminal-cache-key^="session:${sessionA.id}:worker|"]`,
				);
				expect(container?.dataset.terminalActivationPhase).toBe("visible");
				expect(container?.style.visibility).not.toBe("hidden");
			});
		} finally {
			view.restore();
		}
	});

	it("replaces only the stalled terminal on a write-stall rebuild", async () => {
		const shell = { createdAt: "2026-09-01T00:00:00Z", handleId: "shell-a", projectId: "proj-1", sessionId: sessionA.id, title: "Shell A", workingDir: "/repo" } satisfies ShellTerminal;
		const shellTarget = { kind: "shell", handleId: shell.handleId, generation: shell.createdAt, sessionId: sessionA.id, title: shell.title } satisfies TerminalTarget;
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA], shellTerminals: [shell] });
		const workerSelector = `[data-terminal-cache-key^="session:${sessionA.id}:worker|"]`;
		const shellSelector = `[data-terminal-cache-key^="shell:${sessionA.id}:shell-a|"]`;
		try {
			await waitFor(() => activeXterm());
			const workerHost = document.querySelector(workerSelector);
			view.show(sessionA, shellTarget);
			await waitFor(() => expect(document.querySelector(shellSelector)).not.toBeNull());
			const mounts = xtermMounts.value;

			// The session's shell keeps stalling. The rebuild is keyed by the
			// shell's own handle: the shell is replaced, the parked agent
			// terminal of the same session is not.
			act(() => { useTerminalResetStore.getState().rebuildForWriteStall(shell.handleId); });
			await waitFor(() => expect(xtermMounts.value).toBe(mounts + 1));
			expect(document.querySelector(workerSelector)).toBe(workerHost);

			// And the other way round: a stalled agent terminal must not remount
			// the session's healthy shell.
			const shellHost = document.querySelector(shellSelector);
			view.show(sessionA);
			act(() => { useTerminalResetStore.getState().rebuildForWriteStall(sessionA.terminalHandleId); });
			await waitFor(() => expect(xtermMounts.value).toBe(mounts + 2));
			expect(document.querySelector(shellSelector)).toBe(shellHost);
		} finally {
			view.restore();
		}
	});

	it("gives a terminal rebuilt for a write stall a fresh Cloud mux factory", async () => {
		const cloudSession = { ...sessionA, cloud: { orgId: "cloud-org" } } satisfies WorkspaceSession;
		const view = renderCachedPane({ session: cloudSession, sessions: [cloudSession] });
		try {
			// The rebuilt pane mounts an empty xterm. A factory shared with the
			// stalled one would resume from its replay cursor and never repaint.
			const stalledFactory = terminalSessionOptions.at(-1)?.createMux;
			act(() => { useTerminalResetStore.getState().rebuildForWriteStall(sessionA.terminalHandleId); });
			await waitFor(() => expect(terminalSessionOptions.at(-1)?.createMux).not.toBe(stalledFactory));
		} finally {
			view.restore();
		}
	});

	it("retains every visited terminal until an authoritative lifecycle cleanup", async () => {
		const sessions = Array.from({ length: 7 }, (_, index) => ({
			...worker,
			id: `sess-retained-${index}`,
			title: `session ${index}`,
			terminalHandleId: `handle-retained-${index}`,
		}));
		const view = renderCachedPane({ session: sessions[0], sessions });
		try {
			const oldest = await waitFor(() => activeXterm());
			for (const session of sessions.slice(1)) {
				view.show(session);
				await waitFor(() =>
					expect(
						document.querySelector(`[data-terminal-cache-key^="session:${session.id}:worker|"]`),
					).not.toBeNull(),
				);
			}
			expect(document.querySelectorAll("[data-terminal-cache-key]")).toHaveLength(7);
			expect(oldest.isConnected).toBe(true);
			expect(xtermUnmounts.value).toBe(0);

			view.show(sessions[0]);
			await waitFor(() => expect(activeXterm()).toBe(oldest));
			expect(xtermMounts.value).toBe(7);
		} finally {
			view.restore();
		}
	});

	it("skips layout for a retained terminal while it is parked", async () => {
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB] });
		try {
			await waitFor(() => activeXterm());
			view.show(sessionB);
			await waitFor(() => expect(activeXterm()).not.toBeNull());

			const parked = document.querySelector<HTMLElement>(
				`[data-terminal-cache-key^="session:${sessionA.id}:worker|"]`,
			);
			expect(parked).toHaveAttribute("data-terminal-activation-phase", "parked");
			expect(parked?.style.contentVisibility).toBe("hidden");

			view.show(sessionA);
			await waitFor(() => expect(activeXterm()).toBeInTheDocument());
			expect(parked?.style.contentVisibility).toBe("");
		} finally {
			view.restore();
		}
	});

	it("shows a terminal in each split pane and moves one between panes without remounting it", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([sessionA, sessionB]));
		queryClient.setQueryData(shellTerminalsQueryKey, []);
		const previousAO = window.ao;
		window.ao = {} as typeof window.ao;
		const tree = (left?: WorkspaceSession, right?: WorkspaceSession) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<TerminalCacheProvider daemonReady theme="dark">
						<div data-testid="left-pane">
							{left ? <TerminalPane daemonReady fontSize={12} session={left} theme="dark" /> : null}
						</div>
						<div data-testid="right-pane">
							{right ? <TerminalPane daemonReady fontSize={12} session={right} theme="dark" /> : null}
						</div>
					</TerminalCacheProvider>
				</TooltipProvider>
			</QueryClientProvider>
		);
		const view = render(tree(sessionA, sessionB));
		try {
			await waitFor(() => expect(within(screen.getByTestId("left-pane")).getByTestId("xterm")).toBeInTheDocument());
			await waitFor(() => expect(within(screen.getByTestId("right-pane")).getByTestId("xterm")).toBeInTheDocument());
			const hostA = document.querySelector<HTMLElement>(`[data-terminal-cache-key^="session:${sessionA.id}:worker|"]`);
			const hostB = document.querySelector<HTMLElement>(`[data-terminal-cache-key^="session:${sessionB.id}:worker|"]`);
			// Both panes are on screen at once: neither terminal is parked.
			expect(hostA).toHaveAttribute("data-terminal-activation-phase", "visible");
			expect(hostB).toHaveAttribute("data-terminal-activation-phase", "visible");
			const mounts = xtermMounts.value;

			// A moves to the right pane and B leaves: A's live renderer is re-parented.
			view.rerender(tree(undefined, sessionA));
			await waitFor(() => expect(screen.getByTestId("right-pane").contains(hostA)).toBe(true));
			expect(hostA).toHaveAttribute("data-terminal-activation-phase", "visible");
			expect(hostB).toHaveAttribute("data-terminal-activation-phase", "parked");
			expect(xtermMounts.value).toBe(mounts);
		} finally {
			window.ao = previousAO;
		}
	});

	it("focuses each retained TUI terminal when switching among TUI sessions", async () => {
		const tuiA = { ...sessionA, mode: "tui" as const };
		const tuiB = { ...sessionB, mode: "tui" as const };
		const view = renderCachedPane({
			focusRequested: true,
			session: tuiA,
			sessions: [tuiA, tuiB],
		});
		try {
			await waitFor(() => expect(xtermFocusRequests.value).toBe(1));

			view.show(tuiB);
			await waitFor(() => expect(xtermFocusRequests.value).toBe(2));

			view.show(tuiA);
			await waitFor(() => expect(xtermFocusRequests.value).toBe(3));
		} finally {
			view.restore();
		}
	});

	it("asks a retained terminal to restore focus on every re-activation", async () => {
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB] });
		try {
			await waitFor(() => expect(requestActivationFocusMock).toHaveBeenCalledTimes(1));

			view.show(sessionB);
			await waitFor(() => expect(requestActivationFocusMock).toHaveBeenCalledTimes(2));

			view.show(sessionA);
			await waitFor(() => expect(requestActivationFocusMock).toHaveBeenCalledTimes(3));
		} finally {
			view.restore();
		}
	});

	it("reveals a cached terminal immediately while its activation preparation is still pending", async () => {
		prepareForActivationMock.mockImplementation(() => new Promise<void>(() => undefined));
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB] });
		try {
			const terminalA = await waitFor(() => activeXterm());
			view.show(sessionB);
			await waitFor(() => expect(activeXterm()).not.toBe(terminalA));

			view.show(sessionA);
			const host = document.querySelector<HTMLElement>(`[data-terminal-cache-key^="session:${sessionA.id}:worker|"]`);
			expect(host).toHaveAttribute("data-terminal-activation-phase", "visible");
			expect(host?.style.visibility).not.toBe("hidden");
		} finally {
			view.restore();
		}
	});

	it("disposes an old handle generation instead of reusing its terminal state", async () => {
		const replacement = { ...sessionA, terminalHandleId: "handle-a-generation-2" };
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA] });
		try {
			const oldGeneration = await waitFor(() => activeXterm());
			act(() => {
				view.queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([replacement]));
			});
			view.show(replacement);

			await waitFor(() => expect(oldGeneration.isConnected).toBe(false));
			expect(activeXterm()).not.toBe(oldGeneration);
			expect(xtermMounts.value).toBe(2);
			await waitFor(() => expect(xtermUnmounts.value).toBe(1));
			expect(attachMock).toHaveBeenCalledTimes(2);
		} finally {
			view.restore();
		}
	});

	it("disposes an exited PTY attachment when the controller generation changes on the same handle", async () => {
		const first = { ...sessionA, terminalGeneration: "launch-1" };
		const replacement = { ...first, terminalGeneration: "launch-2" };
		const view = renderCachedPane({ session: first, sessions: [first] });
		try {
			const oldGeneration = await waitFor(() => activeXterm());
			act(() => {
				view.queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([replacement]));
			});
			view.show(replacement);

			await waitFor(() => expect(oldGeneration.isConnected).toBe(false));
			expect(activeXterm()).not.toBe(oldGeneration);
			expect(xtermMounts.value).toBe(2);
			expect(attachMock).toHaveBeenCalledTimes(2);
		} finally {
			view.restore();
		}
	});

	it("adopts a fresh cloud worker's first epoch in place without remounting", async () => {
		// A fresh cloud worker attaches before its sandbox is up, while the epoch is
		// still unknown; the moment the worker comes online the polled epoch flips
		// from undefined to its first value. That must NOT remount the just-attached
		// pane, which the user would see as connected -> blank -> terminal.
		const cloud = { orgId: "cloud-org" } as const;
		const connecting = { ...sessionA, cloud, terminalGeneration: undefined };
		const online = { ...connecting, terminalGeneration: "5605" };
		const view = renderCachedPane({ session: connecting, sessions: [connecting] });
		try {
			const terminal = await waitFor(() => activeXterm());
			expect(xtermMounts.value).toBe(1);
			act(() => {
				view.queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([online]));
			});
			view.show(online);
			// The reconcile loop runs on the query update; adoption is synchronous, so
			// no remount and no second attach should ever occur.
			expect(activeXterm()).toBe(terminal);
			expect(xtermMounts.value).toBe(1);
			expect(xtermUnmounts.value).toBe(0);
			expect(attachMock).toHaveBeenCalledTimes(1);

			// A genuine later epoch advance (idle-resume) still re-mints, proving the
			// adopted epoch was recorded rather than ignored.
			const resumed = { ...online, terminalGeneration: "5606" };
			act(() => {
				view.queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([resumed]));
			});
			view.show(resumed);
			await waitFor(() => expect(activeXterm()).not.toBe(terminal));
			expect(xtermMounts.value).toBe(2);
			expect(attachMock).toHaveBeenCalledTimes(2);
		} finally {
			view.restore();
		}
	});

	it("disposes parked entries when their session is removed", async () => {
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB] });
		try {
			const terminalA = await waitFor(() => activeXterm());
			view.show(sessionB);
			await waitFor(() => expect(activeXterm()).not.toBe(terminalA));
			act(() => {
				view.queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([sessionB]));
			});

			await waitFor(() => expect(terminalA.isConnected).toBe(false));
			await waitFor(() => expect(xtermUnmounts.value).toBe(1));
		} finally {
			view.restore();
		}
	});

	it("keeps the terminal on screen for a session the snapshot does not list yet", async () => {
		// A session opened before the snapshot lists it (created through the API,
		// or in a project the list has not fetched yet): its slot activates an
		// entry only when it mounts, so disposing it would leave the pane empty
		// (and the startup loader up) until the user navigated away and back.
		const view = renderCachedPane({ session: sessionA, sessions: [sessionB] });
		try {
			const terminalA = await waitFor(() => activeXterm());
			act(() => {
				view.queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([{ ...sessionB, title: "renamed" }]));
			});
			await act(async () => {});
			expect(terminalA.isConnected).toBe(true);
			expect(activeXterm()).toBe(terminalA);
			expect(xtermUnmounts.value).toBe(0);

			// Leaving it disposes it, though no later snapshot arrives: parked,
			// it would outlive its session until one did.
			view.show(sessionB);
			await waitFor(() => expect(activeXterm()).not.toBe(terminalA));
			await waitFor(() => expect(terminalA.isConnected).toBe(false));
			expect(xtermUnmounts.value).toBe(1);
		} finally {
			view.restore();
		}
	});

	it("disposes a terminal opened before the snapshot lists its session when it leaves the screen", async () => {
		// No snapshot arrives while it is on screen or after: leaving must not
		// park it for good.
		const view = renderCachedPane({ session: sessionA, sessions: [sessionB] });
		try {
			const terminalA = await waitFor(() => activeXterm());
			view.show(sessionB);
			await waitFor(() => expect(activeXterm()).not.toBe(terminalA));
			await waitFor(() => expect(terminalA.isConnected).toBe(false));
			expect(xtermUnmounts.value).toBe(1);
		} finally {
			view.restore();
		}
	});

	it("parks a terminal opened before the snapshot listed its session once a snapshot lists it", async () => {
		const view = renderCachedPane({ session: sessionA, sessions: [sessionB] });
		try {
			const terminalA = await waitFor(() => activeXterm());
			act(() => {
				view.queryClient.setQueryData(workspaceQueryKey, workspaceWithSessions([sessionA, sessionB]));
			});
			await act(async () => {});
			view.show(sessionB);
			await waitFor(() => expect(activeXterm()).not.toBe(terminalA));
			expect(terminalA.isConnected).toBe(true);
			expect(xtermUnmounts.value).toBe(0);

			view.show(sessionA);
			await waitFor(() => expect(activeXterm()).toBe(terminalA));
		} finally {
			view.restore();
		}
	});

	it("disposes a parked shell when the shell lifecycle removes its handle", async () => {
		const shell: ShellTerminal = {
			handleId: "shell-handle",
			sessionId: sessionA.id,
			workingDir: "/repo/my-app",
			title: "scratch",
			createdAt: "2026-07-30T00:00:00Z",
		};
		const shellTarget: TerminalTarget = {
			generation: shell.createdAt,
			kind: "shell",
			handleId: shell.handleId,
			sessionId: sessionA.id,
			title: shell.title,
		};
		const view = renderCachedPane({
			session: sessionA,
			sessions: [sessionA],
			shellTerminals: [shell],
			terminalTarget: shellTarget,
		});
		try {
			const shellXterm = await waitFor(() => activeXterm());
			view.show(sessionA, { kind: "worker" });
			await waitFor(() => expect(activeXterm()).not.toBe(shellXterm));
			act(() => {
				view.queryClient.setQueryData(shellTerminalsQueryKey, []);
			});

			await waitFor(() => expect(shellXterm.isConnected).toBe(false));
			await waitFor(() => expect(xtermUnmounts.value).toBe(1));
		} finally {
			view.restore();
		}
	});

	it("does not retain reviewer terminals in the worker cache", async () => {
		const reviewer = {
			handleId: "stable-reviewer-handle",
			harness: "codex",
			kind: "reviewer",
			sessionId: sessionA.id,
		} satisfies TerminalTarget;
		const view = renderCachedPane({
			session: sessionA,
			sessions: [sessionA],
			terminalTarget: reviewer,
		});
		try {
			const first = await waitFor(() => screen.getByTestId("xterm"));
			expect(document.querySelector("[data-terminal-cache-key*='reviewer']")).toBeNull();
			expect(terminalSessionOptions.at(-1)?.coverInitialReplay).toBe(false);
			view.show(sessionA, { kind: "worker" });
			await waitFor(() => expect(first.isConnected).toBe(false));
		} finally {
			view.restore();
		}
	});

	it("keeps an attachment error inspectable until the pane leaves", async () => {
		terminalState.value = "error";
		terminalError.value = "attach failed";
		const view = renderCachedPane({ session: sessionA, sessions: [sessionA, sessionB] });
		try {
			await waitFor(() => expect(screen.getByText("Terminal error: attach failed")).toBeInTheDocument());
			expect(activeXterm()).toBeInTheDocument();
			expect(xtermUnmounts.value).toBe(0);
			expect(xtermMounts.value).toBe(1);
			terminalState.value = "attached";
			terminalError.value = undefined;
			view.show(sessionB);

			await waitFor(() => activeXterm());
			expect(xtermMounts.value).toBe(2);
		} finally {
			view.restore();
		}
	});
});

describe("terminal restore", () => {
	it("does not show the terminal-ended strip for a Cloud agent", () => {
		terminalState.value = "exited";
		const view = renderPane({ ...worker, cloud: { orgId: "org-1" }, terminalHandleId: "term-1" });
		try {
			expect(screen.queryByText("This terminal process ended, but the session is not marked terminated yet.")).not.toBeInTheDocument();
			expect(screen.queryByText("TERMINAL ENDED")).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("restores an archived Cloud session from the strip through the control plane", async () => {
		terminalState.value = "exited";
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", cloud: { orgId: "org-1" }, terminalHandleId: "term-1" });
		// Restore finds a Cloud session in the Cloud listing, which keeps archived rows.
		view.queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cloud.example.test" });
		view.queryClient.setQueryData(["cloud-sessions", "https://cloud.example.test", "org-1"], [{ id: worker.id, kind: "worker", workerEpoch: 3 }]);
		try {
			expect(screen.getByText("Session terminated")).toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Restore session" }));
			await waitFor(() => expect(cloudRestoreMock).toHaveBeenCalledWith("org-1", worker.id));
			expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", expect.anything());
		} finally {
			view.restore();
			// The restore leaves the session waiting for its new box; later tests reuse its id.
			useTerminalResetStore.getState().markConnected(worker.id);
		}
	});

	it("discloses raw Cloud restore failures and request IDs in the strip", async () => {
		terminalState.value = "exited";
		cloudRestoreMock.mockRejectedValueOnce(new CloudCpError("restore exploded", { status: 503, requestId: "req-restore" }));
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", cloud: { orgId: "org-1" }, terminalHandleId: "term-1" });
		view.queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cloud.example.test" });
		view.queryClient.setQueryData(["cloud-sessions", "https://cloud.example.test", "org-1"], [{ id: worker.id, kind: "worker", workerEpoch: 3 }]);
		try {
			await userEvent.click(screen.getByRole("button", { name: "Restore session" }));
			const raw = await screen.findByText(/restore exploded/);
			expect(raw).toHaveTextContent("req-restore");
			expect(raw).not.toBeVisible();
			await userEvent.click(screen.getByText("Details"));
			expect(raw).toBeVisible();
		} finally {
			view.restore();
		}
	});

	it("says a Cloud session past its data retention can't be restored, and stops offering Restore", async () => {
		terminalState.value = "exited";
		cloudRestoreMock.mockRejectedValueOnce(new CloudCpError(
			"This session is older than its creator's data retention period, so its content is being deleted. It can't be restored.",
			{ status: 410, code: "SESSION_CONTENT_EXPIRED" },
		));
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", cloud: { orgId: "org-1" }, terminalHandleId: "term-1" });
		view.queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cloud.example.test" });
		view.queryClient.setQueryData(["cloud-sessions", "https://cloud.example.test", "org-1"], [{ id: worker.id, kind: "worker", workerEpoch: 3 }]);
		try {
			await userEvent.click(screen.getByRole("button", { name: "Restore session" }));
			expect(await screen.findByText(
				"This session is past its data retention period, so its content is being removed. It can't be restored.",
			)).toBeInTheDocument();
			expect(screen.queryByText(/older than its creator's data retention period/)).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Restore session" })).not.toBeInTheDocument();
			expect(screen.getByText("Session terminated")).toBeInTheDocument();
			expect(useContentExpiredSessionsStore.getState().ids[worker.id]).toBe(true);
		} finally {
			view.restore();
			useContentExpiredSessionsStore.setState({ ids: {} });
		}
	});

	it("says a Cloud session that moved to another computer continues there when its restore is refused", async () => {
		terminalState.value = "exited";
		cloudRestoreMock.mockRejectedValueOnce(new CloudCpError("moved away (CP text)", { status: 409, code: "SESSION_MOVED_AWAY" }));
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", cloud: { orgId: "org-1" }, terminalHandleId: "term-1" });
		view.queryClient.setQueryData(["settings"], { cloudControlPlaneUrl: "https://cloud.example.test" });
		view.queryClient.setQueryData(["cloud-sessions", "https://cloud.example.test", "org-1"], [{ id: worker.id, kind: "worker", workerEpoch: 3 }]);
		try {
			await userEvent.click(screen.getByRole("button", { name: "Restore session" }));
			expect(await screen.findByText(
				"This session moved to another computer and continues there. To use Orchestrator Cloud again, move it from that computer.",
			)).toBeInTheDocument();
			expect(screen.queryByText("moved away (CP text)")).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});

	it("offers no Restore on a Cloud session marked as moved away, and says where it continues", () => {
		terminalState.value = "exited";
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", cloud: { orgId: "org-1", movedAway: true }, terminalHandleId: "term-1" });
		try {
			expect(screen.queryByRole("button", { name: "Restore session" })).not.toBeInTheDocument();
			expect(screen.getByTestId("moved-away")).toHaveTextContent("This session moved to another computer and continues there.");
		} finally {
			view.restore();
		}
	});

	it("offers no Restore to a guest on an archived Cloud session shared with them", () => {
		// Only the sharer's organization restores a session; a guest's restore
		// would not even reach the control plane (the session is not in their
		// own Cloud listing), it would go to this machine's daemon instead.
		terminalState.value = "exited";
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", cloud: { orgId: "org-1", shared: true }, terminalHandleId: "term-1" });
		try {
			expect(screen.queryByRole("button", { name: "Restore session" })).not.toBeInTheDocument();
			expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", expect.anything());
		} finally {
			view.restore();
		}
	});

	it.each([
		["exited", undefined],
		["error", "terminal handle missing"],
		["idle", undefined],
	])("posts restore from the terminal-ended strip when mux state is %s", async (state, error) => {
		terminalState.value = state;
		terminalError.value = error;
		const view = renderPane({ ...worker, status: "terminated", terminalHandleId: "term-1" });
		const invalidate = vi.spyOn(view.queryClient, "invalidateQueries").mockResolvedValue(undefined);
		try {
			await userEvent.click(screen.getByRole("button", { name: "Restore session" }));

			await waitFor(() =>
				expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", {
					params: { path: { sessionId: "sess-1" } },
				}),
			);
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["workspaces"] });
		} finally {
			view.restore();
		}
	});

	// The agent process died but the session row did not. Recovery here is
	// resume-agent (keeps worktree + native conversation), never restore.
	describe("agent exited while the session row is alive", () => {
		const exited = {
			activity: { state: "exited", lastActivityAt: "2026-06-10T00:00:00Z" },
			isTerminated: false,
			terminalHandleId: "term-1",
		} as const;

		it.each([
			["worker", worker],
			["orchestrator", orchestrator],
		])("posts resume-agent from the strip for a %s", async (_kind, session) => {
			terminalState.value = "exited";
			const view = renderPane({ ...session, ...exited });
			try {
				expect(screen.getByText("Agent exited")).toBeInTheDocument();
				await userEvent.click(screen.getByRole("button", { name: "Resume agent" }));
				await waitFor(() =>
					expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
						params: { path: { sessionId: session.id } },
					}),
				);
			} finally {
				view.restore();
			}
		});

		// An agent can exit while its pane survives on a keep-alive, so the mux
		// never reports "exited". Without sessionAgentExited in showEndedState the
		// whole strip stays hidden and the only recovery control goes with it.
		it("shows the strip even when the mux never reported an exit", () => {
			terminalState.value = "attached";
			const view = renderPane({ ...orchestrator, ...exited });
			try {
				expect(screen.getByRole("button", { name: "Resume agent" })).toBeInTheDocument();
			} finally {
				view.restore();
			}
		});

		it.each([
			["shell", { kind: "shell", handleId: "shell-1", generation: "2026-06-10T00:00:00Z", sessionId: worker.id, title: "Terminal 1" }],
			["reviewer", { kind: "reviewer", handleId: "reviewer-1", harness: "codex", sessionId: worker.id }],
		] satisfies Array<[string, TerminalTarget]>)(
			"does not show the ended strip over an attached %s terminal",
			(_kind, terminalTarget) => {
				terminalState.value = "attached";
				const view = renderPane({ ...worker, ...exited }, undefined, undefined, terminalTarget);
				try {
					expect(screen.getByTestId("xterm")).toBeInTheDocument();
					expect(screen.queryByText("Terminal ended")).not.toBeInTheDocument();
				} finally {
					view.restore();
				}
			},
		);

		// A Cloud session's exited agent restarts in its live worker through the
		// control plane (ResumeAgentControl), never through the local daemon.
		it("offers resume for a cloud session whose agent exited", () => {
			terminalState.value = "exited";
			const view = renderPane({
				...worker,
				...exited,
				cloud: { orgId: "org-1" },
			});
			try {
				expect(screen.getByText("Agent exited")).toBeInTheDocument();
				expect(screen.getByRole("button", { name: "Resume agent" })).toBeInTheDocument();
			} finally {
				view.restore();
			}
		});

		it("offers restore and not resume once the row is terminated", () => {
			terminalState.value = "exited";
			const view = renderPane({
				...worker,
				activity: { state: "exited", lastActivityAt: "2026-06-10T00:00:00Z" },
				isTerminated: true,
				status: "terminated",
				terminalHandleId: "term-1",
			});
			try {
				expect(screen.getByRole("button", { name: "Restore session" })).toBeInTheDocument();
				expect(screen.queryByRole("button", { name: "Resume agent" })).not.toBeInTheDocument();
			} finally {
				view.restore();
			}
		});
	});

	it("offers restore when a merged session is terminated", () => {
		const view = renderPane({
			...worker,
			status: "merged",
			isTerminated: true,
			terminalHandleId: "term-1",
		});
		try {
			const restore = screen.getByRole("button", { name: "Restore session" });
			expect(restore).toBeInTheDocument();
			// The restore action must be a visible labeled CTA, not an icon-only
			// button floating in the corner of the strip (issue #3300).
			expect(restore).toHaveTextContent("Restore session");
		} finally {
			view.restore();
		}
	});

	it("explains a terminated session with a visible recovery action", () => {
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", terminalHandleId: "term-1" });
		try {
			expect(screen.getByText("Session terminated")).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Restore session" })).toHaveTextContent("Restore session");
		} finally { view.restore(); }
	});

	it("shows the recorded startup failure rather than guessing an exit reason", () => {
		const view = renderPane({ ...worker, isTerminated: true, status: "terminated", provisionState: "failed", provisionError: "Workspace checkout failed", terminalHandleId: "term-1" });
		try {
			expect(screen.getByText("Session failed to start")).toBeInTheDocument();
			expect(screen.getByText("Workspace checkout failed")).toBeInTheDocument();
		} finally { view.restore(); }
	});

	it("preserves Restore controls after a cached attachment reports a fatal pane error", async () => {
		terminalState.value = "error";
		terminalError.value = "terminal handle missing";
		const terminated = {
			...worker,
			status: "terminated",
			terminalHandleId: "term-1",
		} satisfies WorkspaceSession;
		const view = renderCachedPane({ session: terminated, sessions: [terminated] });
		try {
			expect(await screen.findByRole("button", { name: "Restore session" })).toBeInTheDocument();
			expect(screen.getByTestId("xterm")).toBeInTheDocument();
			expect(screen.getByText("Session terminated")).toBeInTheDocument();
			expect(screen.queryByText("Terminal error: terminal handle missing")).not.toBeInTheDocument();
		} finally {
			view.restore();
		}
	});
});

describe("providerScrollsByKeyboard", () => {
	// opencode, its derivatives kilocode and MiMo Code, and grok use TUIs that scroll their own transcripts
	// by keyboard and ignore SGR wheel reports, so they must opt into the
	// PageUp/PageDown wheel routing (see XtermTerminal's paneScrollsByKeyboard).
	it("is true for keyboard-scroll TUIs", () => {
		expect(providerScrollsByKeyboard("opencode")).toBe(true);
		expect(providerScrollsByKeyboard("opencode-v2")).toBe(true);
		expect(providerScrollsByKeyboard("kilocode")).toBe(true);
		expect(providerScrollsByKeyboard("grok")).toBe(true);
		expect(providerScrollsByKeyboard("mimo-code")).toBe(true);
	});

	it("is false for mouse-report/native-scroll providers", () => {
		expect(providerScrollsByKeyboard("codex")).toBe(false);
		expect(providerScrollsByKeyboard("claude-code")).toBe(false);
		// Muse writes its transcript to the normal buffer. PageUp is ignored by
		// Muse, so wheel input must stay on the SGR path.
		expect(providerScrollsByKeyboard("muse")).toBe(false);
	});

	it("is false when the provider is unknown", () => {
		expect(providerScrollsByKeyboard(undefined)).toBe(false);
	});
});

describe("terminal link preview", () => {
	it.each(["http://localhost:3000/simple", "https://app.localhost:5173", "http://127.0.0.1:8080", "http://[::1]:4173"])(
		"mirrors worker loopback link %s into the session Browser preview",
		async (url) => {
			const view = renderPane(worker);
			try {
				expect(terminalLinkHandler).toBeTypeOf("function");
				act(() => terminalLinkHandler?.(url));

				await waitFor(() =>
					expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", {
						params: { path: { sessionId: "sess-1" } },
						body: { url },
					}),
				);
			} finally {
				view.restore();
			}
		},
	);

	it("mirrors an external (non-loopback) terminal link into the Browser preview", async () => {
		const view = renderPane(worker);
		try {
			act(() => terminalLinkHandler?.("https://example.com/pull/42"));
			expect(useUiStore.getState().inspectorSessions[worker.id]).toMatchObject({
				isOpen: true,
				view: "browser",
			});
			await waitFor(() =>
				expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", {
					params: { path: { sessionId: "sess-1" } },
					body: { url: "https://example.com/pull/42" },
				}),
			);
		} finally {
			view.restore();
		}
	});

	it("does not mirror a non-web (mailto:) link", () => {
		const view = renderPane(worker);
		try {
			act(() => terminalLinkHandler?.("mailto:dev@example.com"));
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			view.restore();
		}
	});

	it("does not POST without a selected session", () => {
		const view = renderPane();
		try {
			act(() => terminalLinkHandler?.("http://localhost:3000"));
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			view.restore();
		}
	});

	it("uses the standalone terminal's link handler when supplied", () => {
		const onLinkOpen = vi.fn();
		const view = renderPane(undefined, undefined, undefined, { kind: "shell", handleId: "cline-login", generation: "2026-11-22T00:00:00Z", title: "Cline login" }, undefined, onLinkOpen);
		try {
			act(() => terminalLinkHandler?.("https://app.cline.bot/auth/device"));
			expect(onLinkOpen).toHaveBeenCalledExactlyOnceWith("https://app.cline.bot/auth/device");
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			view.restore();
		}
	});

	it("opens orchestrator links in its Browser inspector", () => {
		const view = renderPane(orchestrator);
		try {
			act(() => terminalLinkHandler?.("http://localhost:3000"));
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/preview", {
				params: { path: { sessionId: orchestrator.id } }, body: { url: "http://localhost:3000" },
			});
		} finally {
			view.restore();
		}
	});

	it("does not mirror links for terminated workers because their Browser inspector is cleared", () => {
		const view = renderPane({ ...worker, status: "terminated" });
		try {
			act(() => terminalLinkHandler?.("http://localhost:3000"));
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			view.restore();
		}
	});

	it("does not mirror links for merged workers whose session is terminated", () => {
		const view = renderPane({ ...worker, status: "merged", isTerminated: true });
		try {
			act(() => terminalLinkHandler?.("http://localhost:3000"));
			expect(postMock).not.toHaveBeenCalled();
		} finally {
			view.restore();
		}
	});

	it("does not invalidate workspace data when the preview endpoint returns an error", async () => {
		postMock.mockResolvedValueOnce({ error: { code: "INVALID_PREVIEW_URL" } });
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const view = renderPane(worker);
		const invalidate = vi.spyOn(view.queryClient, "invalidateQueries");
		try {
			act(() => terminalLinkHandler?.("http://localhost:3000"));
			await waitFor(() => expect(warning).toHaveBeenCalled());
			expect(invalidate).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
			view.restore();
		}
	});

	it("handles a rejected preview request without an unhandled rejection", async () => {
		const error = new Error("daemon unavailable");
		postMock.mockRejectedValueOnce(error);
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const view = renderPane(worker);
		const invalidate = vi.spyOn(view.queryClient, "invalidateQueries");
		try {
			act(() => terminalLinkHandler?.("http://localhost:3000"));
			await waitFor(() =>
				expect(warning).toHaveBeenCalledWith("Unable to open link in Browser preview", error),
			);
			expect(invalidate).not.toHaveBeenCalled();
		} finally {
			warning.mockRestore();
			view.restore();
		}
	});
});
