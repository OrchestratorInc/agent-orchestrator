import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { useState, type ComponentProps, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CreateProjectFlow, type CloneProjectInput, type CreateProjectInput } from "./CreateProjectFlow";
import { useUiStore } from "../stores/ui-store";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { ShellProvider, type ShellContextValue } from "../lib/shell-context";
import { TooltipProvider } from "./ui/tooltip";
import { CloudCpError } from "../lib/cloud-cp";
import { resetTileCopyBucketForTest } from "../lib/cloud-tile-bucket";

// Import preparation assumes GitHub is ready. The setup panel's real auth and
// terminal lifecycle are covered in the board empty states integration suite.
vi.mock("../hooks/useSystemRequirementsGate", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useSystemRequirementsGate")>()),
	useSystemRequirementsGate: () => ({
		query: { isSuccess: true, isError: false },
		requirements: [{ id: "gh", satisfied: true }],
	}),
	useGitHubAuthRequirement: () => ({ isSuccess: true, isError: false, data: { satisfied: true } }),
}));

const bridgeMocks = vi.hoisted(() => ({
	checkAncestorRepo: vi.fn(),
	checkGitRepository: vi.fn(),
	checkGitHubRepositoryAvailability: vi.fn(),
	chooseDirectory: vi.fn(),
	getGitHubLogin: vi.fn(),
	getCachedGitHubOwners: vi.fn(),
	refreshGitHubOwners: vi.fn(),
	getRepositoryBranch: vi.fn(),
	scanImportFolder: vi.fn(),
	connectProviderAuth: vi.fn(),
	openExternal: vi.fn(),
	pushFolderToRepository: vi.fn(),
}));

const apiMocks = vi.hoisted(() => ({
	POST: vi.fn(),
	apiErrorMessage: vi.fn((error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error !== null && "message" in error ? String((error as { message?: unknown }).message) : fallback,
	),
}));

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: {
			checkAncestorRepo: bridgeMocks.checkAncestorRepo,
			checkGitRepository: bridgeMocks.checkGitRepository,
			checkGitHubRepositoryAvailability: bridgeMocks.checkGitHubRepositoryAvailability,
		chooseDirectory: bridgeMocks.chooseDirectory,
		getGitHubLogin: bridgeMocks.getGitHubLogin,
		getCachedGitHubOwners: bridgeMocks.getCachedGitHubOwners,
		refreshGitHubOwners: bridgeMocks.refreshGitHubOwners,
		getRepositoryBranch: bridgeMocks.getRepositoryBranch,
			scanImportFolder: bridgeMocks.scanImportFolder,
			openExternal: bridgeMocks.openExternal,
		},
		cloud: {
			connectProviderAuth: bridgeMocks.connectProviderAuth,
			pushFolderToRepository: bridgeMocks.pushFolderToRepository,
		},
	},
}));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		POST: apiMocks.POST,
	},
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && "code" in error ? error.code : undefined,
	apiErrorMessage: apiMocks.apiErrorMessage,
}));

const hostMocks = vi.hoisted(() => ({
	aGet: vi.fn(), aPost: vi.fn(), bGet: vi.fn(), bPost: vi.fn(),
}));
vi.mock("../lib/host-clients", () => {
	const client = (hostId: string) => hostId === "host-a"
		? { GET: hostMocks.aGet, POST: hostMocks.aPost }
		: { GET: hostMocks.bGet, POST: hostMocks.bPost };
	return { clientForHost: client, clientForSessionHost: client };
});

const githubDaemonMocks = vi.hoisted(() => ({
	getGitHubStatus: vi.fn().mockResolvedValue({ connected: false }),
	listGitHubRepos: vi.fn().mockResolvedValue({ repos: [] }),
}));

vi.mock("../lib/github-daemon", () => ({
	getGitHubStatus: githubDaemonMocks.getGitHubStatus,
	listGitHubRepos: githubDaemonMocks.listGitHubRepos,
	isGitHubAuthInvalidError: (error: unknown) =>
		typeof error === "object" && error !== null && "code" in error && error.code === "GITHUB_AUTH_INVALID",
}));

// Cloud stand-ins: the flow only consumes the gate flag, the session status,
// and the typed client's createProject; everything else stays out of scope.
const cloudMocks = vi.hoisted(() => ({
	cloudEnabled: false,
	// The settings query behind the cloud gate has not settled yet.
	gateLoading: false,
	coderAvailable: false,
	// Whether the control plane's default sandbox provider is coder.
	coderDefault: false,
	// Overrides the org's providers outright (null = derive from coderAvailable).
	providers: null as string[] | null,
	// Coder templates the picker lists (empty = deployment offers none / unreachable).
	coderTemplates: [] as { id: string; name: string; displayName?: string; description?: string; parameters?: string[] }[],
	orgCoderConfig: null as { baseUrl: string } | null,
	sessionStatus: "unauthenticated",
	createProject: vi.fn(),
	listUserProviderConnections: vi.fn(),
	startGitHubInstallation: vi.fn(),
	getGitHubUser: vi.fn(),
	listGitHubInstallations: vi.fn(),
	syncGitHubInstallation: vi.fn(),
	listGitHubRepositories: vi.fn(),
	createGitHubProject: vi.fn(),
	createOrchestrator: vi.fn(),
	addProjectRepository: vi.fn(),
	deleteProject: vi.fn(),
	createGitHubRepository: vi.fn(),
	createStandaloneProject: vi.fn(),
	getCoderTemplateParameters: vi.fn(),
	listProjects: vi.fn(),
	getPublicFreeCloud: vi.fn(),
	signIn: vi.fn(),
}));

vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: () => {
		const providers = cloudMocks.providers ?? (cloudMocks.coderAvailable ? ["freestyle", "coder"] : ["freestyle"]);
		const defaultProvider = cloudMocks.coderDefault ? "coder" : providers[0] ?? "";
		return {
			providers,
			defaultProvider,
			hasCoder: providers.includes("coder"),
			offersProviderChoice: providers.length > 1,
			features: ["orchestrators"],
			ready: true,
			loaded: true,
			isLoading: false,
		};
	},
}));

const placementEvents = vi.hoisted(() => ({ shown: vi.fn(), chosen: vi.fn(), backedOut: vi.fn() }));
vi.mock("../lib/cloud-telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/cloud-telemetry")>()),
	reportProjectPlacementShown: placementEvents.shown,
	reportProjectPlacementChosen: placementEvents.chosen,
	reportProjectPlacementBackedOut: placementEvents.backedOut,
}));

vi.mock("../hooks/useOrgCoderConfig", () => ({
	useOrgCoderConfig: () => ({ data: cloudMocks.orgCoderConfig, isLoading: false }),
}));

vi.mock("../hooks/useCoderTemplates", () => ({
	useCoderTemplates: () => ({ templates: cloudMocks.coderTemplates, isLoading: false, isError: false }),
}));

vi.mock("../hooks/useCloudGate", () => ({
	useCloudGate: () => ({ cloudEnabled: cloudMocks.cloudEnabled, localEnabled: true, client: "", loading: cloudMocks.gateLoading }),
}));

vi.mock("../lib/cloud-session", () => ({
	useCloudSession: () => ({
		configured: true,
		session: null,
		status: cloudMocks.sessionStatus,
		signIn: cloudMocks.signIn,
		signOut: async () => undefined,
	}),
}));

vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: {
			createProject: cloudMocks.createProject,
			listUserProviderConnections: cloudMocks.listUserProviderConnections,
			startGitHubInstallation: cloudMocks.startGitHubInstallation,
			getGitHubUser: cloudMocks.getGitHubUser,
			listGitHubInstallations: cloudMocks.listGitHubInstallations,
			syncGitHubInstallation: cloudMocks.syncGitHubInstallation,
			listGitHubRepositories: cloudMocks.listGitHubRepositories,
			createGitHubProject: cloudMocks.createGitHubProject,
			createOrchestrator: cloudMocks.createOrchestrator,
			addProjectRepository: cloudMocks.addProjectRepository,
			deleteProject: cloudMocks.deleteProject,
			createGitHubRepository: cloudMocks.createGitHubRepository,
			createStandaloneProject: cloudMocks.createStandaloneProject,
			getCoderTemplateParameters: cloudMocks.getCoderTemplateParameters,
			evaluateCoderTemplateParameters: (orgId: string, templateId: string, _values: unknown, options: unknown) =>
				cloudMocks.getCoderTemplateParameters(orgId, templateId, options),
			listProjects: cloudMocks.listProjects,
			getPublicFreeCloud: cloudMocks.getPublicFreeCloud,
		},
		ready: cloudMocks.cloudEnabled && cloudMocks.sessionStatus === "authenticated",
		baseUrl: "https://cp.example.com",
	}),
}));

vi.mock("../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({
		org: { id: "org-1", slug: "acme", displayName: "Acme", role: "admin" },
		isLoading: false,
		error: undefined,
		ready: true,
	}),
}));

// The cloud form invalidates the workspace query via useQueryClient, so cloud
// tests render inside a provider. Local-only tests don't need one.
function CloudTestProviders({ children }: { children: ReactNode }) {
	const [queryClient] = useState(() => new QueryClient());
	return (
		<TooltipProvider>
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		</TooltipProvider>
	);
}

const PROJECT_AGENTS = vi.hoisted(() => ({ workerAgent: "codex", orchestratorAgent: "codex", reviewerAgent: "codex" }));
// The ranking itself is covered in agent-select-options.test.ts; here every
// project starts on a fixed agent set so the flow tests can assert it is sent.
vi.mock("../hooks/useAgentReadinessQuery", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useAgentReadinessQuery")>()),
	useProjectAgentDefaults: () => async () => PROJECT_AGENTS,
}));

const settingsMocks = vi.hoisted(() => ({ trackerIntakeEnabled: true, isLoading: false, orchestratorMode: "v1" }));
// Intake is on by default so the sheet opens and these tests keep exercising
// the sheet path; the no-intake tests below turn it off to see the skipped dialog.
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({
		settings: settingsMocks.isLoading ? undefined : { trackerIntakeEnabled: settingsMocks.trackerIntakeEnabled, orchestratorMode: settingsMocks.orchestratorMode },
		isLoading: settingsMocks.isLoading,
		error: undefined,
	}),
}));

// Probe stand-in: the real sheet needs a QueryClientProvider + agent catalog to
// render. These tests only care which path/kind CreateProjectFlow hands it and
// whether it's open, so a thin stub keeps the suite fast and focused.
// RequiredAgentField is left real (the cloud agent step below renders it
// directly against provider-connection state); only the heavy local sheet,
// which needs its own daemon-backed state, is stubbed.
vi.mock("./CreateProjectAgentSheet", async (importOriginal) => ({
	...(await importOriginal<typeof import("./CreateProjectAgentSheet")>()),
	CreateProjectAgentSheet: ({
		error,
		isCreating,
		isInitializing,
		kind,
		onSubmit,
		onKeepCheckout,
		open,
		path,
		shake,
	}: {
		error?: string | null;
		isCreating: boolean;
		isInitializing: boolean;
		kind: string;
		onSubmit: (selection: Record<string, never>) => Promise<void>;
		onKeepCheckout?: () => void;
		open: boolean;
		path: string | null;
		shake?: boolean;
	}) =>
		open && (isCreating || isInitializing) ? null : open ? (
			<div className={shake ? "modal-shake" : undefined} data-kind={kind} data-path={path ?? ""} data-testid="agent-sheet">
				{error ? <span>{error}</span> : null}
				{onKeepCheckout ? <button onClick={onKeepCheckout}>Keep checkout and close</button> : null}
				<button
					type="button"
					onClick={() => void onSubmit({})}
				>
					Submit setup
				</button>
			</div>
		) : null,
}));

// Probe stand-in: the real dialog needs its own form state and validation.
// These tests only care whether the clone flow is on screen and that the
// droppedPath guard leaves it alone, so a thin stub keeps the suite focused.
vi.mock("./CloneRepositoryDialog", () => ({
	default: ({ disabled, error, firstRun, open, onBack, onChange, onClose, onContinue, onOpenLocalFolder, onStartStandaloneAgent, onChatsImported, onUseExisting, progress, value }: {
		disabled?: boolean;
		error?: string | null;
		firstRun?: boolean;
		onBack?: () => void;
		onChange?: (value: { remoteUrl: string; destinationParent: string }) => void;
		onClose?: () => void;
		onContinue?: (selection: { remoteUrl: string; destinationParent: string; targetPath: string }) => void;
		onOpenLocalFolder?: () => void;
		onStartStandaloneAgent?: () => void;
		onChatsImported?: () => void;
		onUseExisting?: (path: string) => void;
		open: boolean;
		progress?: { phase: string } | null;
		value: { remoteUrl: string; destinationParent: string };
	}) =>
		open ? (
			<div data-testid="clone-dialog" data-destination={value.destinationParent} data-progress={progress?.phase ?? ""}>
				{error ? <span>{error}</span> : null}
				<input
					aria-label="Clone URL"
					value={value.remoteUrl}
					onChange={(event) => onChange?.({ ...value, remoteUrl: event.target.value })}
				/>
				<button type="button" onClick={onBack}>Back clone</button>
				<button type="button" onClick={onClose}>Close clone</button>
				{firstRun ? <button type="button" onClick={onOpenLocalFolder}>Open a local folder</button> : null}
				{firstRun ? <button type="button" onClick={onStartStandaloneAgent}>Start a standalone agent</button> : null}
				{onChatsImported ? <button type="button" onClick={onChatsImported}>Chats imported</button> : null}
				<button type="button" disabled={disabled} onClick={() => onUseExisting?.("/repo/existing")}>Use existing checkout</button>
				<button type="button" onClick={() => onContinue?.({ remoteUrl: "file:///source/empty-repository.git", destinationParent: "/repo", targetPath: "/repo/empty-repository" })}>
					Continue clone
				</button>
			</div>
		) : null,
}));

/** A clone/prepare/stream reply that sends these events, then ends. */
function cloneStream(...events: Record<string, unknown>[]) {
	const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	return { data: new Response(body).body, response: new Response(null, { status: 200 }) };
}

function okScan(path: string) {
	return {
		path,
		repos: [
			{
				branch: "main",
				hasRemote: true,
				name: "proj",
				path,
				relativePath: ".",
				remote: "git@github.com:example/proj.git",
				status: "ok" as const,
			},
		],
	};
}

const noop = {
	onCloneProject: async (_input: CloneProjectInput) => undefined,
	onCreateProject: async (_input: CreateProjectInput) => undefined,
	onInitializeProject: async (_path: string) => undefined,
};

function renderChooseFlow(overrides: Partial<ComponentProps<typeof CreateProjectFlow>> = {}) {
	return render(
		<CreateProjectFlow mode="choose" {...noop} {...overrides}>
			{({ choosePath }) => <button onClick={choosePath}>New project</button>}
		</CreateProjectFlow>,
	);
}

async function openSource(user: ReturnType<typeof userEvent.setup>, name: string) {
	await user.click(screen.getByRole("button", { name: "New project" }));
	await user.click(await screen.findByRole("button", { name }));
}

function projectValidation(
	path: string,
	overrides: Partial<{
		isValid: boolean;
		blockingErrors: string[];
		nextStep: "error" | "choose_import_kind" | "prepare_git" | "continue";
		root: Partial<{
			repoPath: string;
			isRepo: boolean;
			hasCommit: boolean;
			hasOrigin: boolean;
			isEmptyFolder: boolean;
			needsGitInit: boolean;
			requiredActions: string[];
			blockingErrors: string[];
		}>;
		childRepos: Array<{
			repoPath: string;
			isRepo: boolean;
			hasCommit: boolean;
			hasOrigin: boolean;
			isEmptyFolder: boolean;
			needsGitInit: boolean;
			requiredActions: string[];
			blockingErrors: string[];
		}>;
		warning: string;
	}> = {},
) {
	return {
		importKind: "project",
		isValid: overrides.isValid ?? true,
		blockingErrors: overrides.blockingErrors ?? [],
		root: {
			repoPath: overrides.root?.repoPath ?? path,
			isRepo: overrides.root?.isRepo ?? true,
			hasCommit: overrides.root?.hasCommit ?? true,
			hasOrigin: overrides.root?.hasOrigin ?? true,
			isEmptyFolder: overrides.root?.isEmptyFolder ?? false,
			needsGitInit: overrides.root?.needsGitInit ?? false,
			requiredActions: overrides.root?.requiredActions ?? [],
			blockingErrors: overrides.root?.blockingErrors ?? [],
		},
		childRepos: overrides.childRepos,
		nextStep: overrides.nextStep ?? "continue",
		warning: overrides.warning,
	};
}

function useTimedUser(fakeInterval = false) {
	vi.useFakeTimers({
		shouldAdvanceTime: true,
		toFake: fakeInterval
			? ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "Date", "performance"]
			: ["setTimeout", "clearTimeout", "Date", "performance"],
	});
	return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

afterEach(() => {
	if (!vi.isFakeTimers()) return;
	try {
		cleanup();
		vi.advanceTimersByTime(1_000);
		for (let i = 0; i < 10 && vi.getTimerCount() > 0; i++) {
			vi.runOnlyPendingTimers();
		}
	} finally {
		vi.useRealTimers();
	}
});

beforeEach(() => {
	settingsMocks.trackerIntakeEnabled = true;
	settingsMocks.isLoading = false;
	useSidebarOrderStore.setState({ projectOrder: [], pendingCreatedProjectIds: [], sessionOrders: {} });
	bridgeMocks.checkAncestorRepo.mockReset().mockResolvedValue(undefined);
	bridgeMocks.checkGitRepository.mockReset().mockResolvedValue(true);
	bridgeMocks.checkGitHubRepositoryAvailability.mockReset().mockResolvedValue({ available: true });
	bridgeMocks.chooseDirectory.mockReset();
	bridgeMocks.getGitHubLogin.mockReset().mockResolvedValue("");
	bridgeMocks.getCachedGitHubOwners.mockReset().mockResolvedValue([{ login: "username", avatarUrl: "https://avatars.example/username" }, { login: "acme", avatarUrl: "https://avatars.example/acme" }]);
	bridgeMocks.refreshGitHubOwners.mockReset().mockResolvedValue([{ login: "username", avatarUrl: "https://avatars.example/username" }, { login: "acme", avatarUrl: "https://avatars.example/acme" }]);
	bridgeMocks.getRepositoryBranch.mockReset().mockResolvedValue(undefined);
	bridgeMocks.scanImportFolder.mockReset().mockImplementation(async ({ path }: { path: string }) => okScan(path));
	bridgeMocks.connectProviderAuth.mockReset().mockRejectedValue(new Error("No browser auth flow for github in tests"));
	bridgeMocks.openExternal.mockReset().mockResolvedValue(undefined);
	apiMocks.POST.mockReset();
	hostMocks.aGet.mockReset(); hostMocks.aPost.mockReset();
	hostMocks.bGet.mockReset(); hostMocks.bPost.mockReset();
	apiMocks.apiErrorMessage.mockClear();
	placementEvents.shown.mockReset();
	placementEvents.chosen.mockReset();
	placementEvents.backedOut.mockReset();
	window.localStorage.removeItem("ao.cloudFree.public");
	// The deployment's public free-hour read: unreachable unless a test answers it.
	cloudMocks.getPublicFreeCloud.mockReset().mockRejectedValue(new TypeError("fetch failed"));
	cloudMocks.cloudEnabled = false;
	cloudMocks.gateLoading = false;
	cloudMocks.coderAvailable = false;
	cloudMocks.coderDefault = false;
	cloudMocks.providers = null;
	cloudMocks.coderTemplates = [];
	cloudMocks.orgCoderConfig = null;
	cloudMocks.sessionStatus = "unauthenticated";
	cloudMocks.createProject.mockReset();
	// The user's personal connections: a logged-in Claude Code harness, and no
	// GitHub credential (so the GitHub connect panel shows by default).
	cloudMocks.listUserProviderConnections.mockReset().mockResolvedValue({
		providerConnections: [
			{
				id: "conn-1",
				provider: "claude-code",
				label: "default",
				config: {},
				validationState: "valid",
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			},
		],
	});
	// Default: no GitHub App installation, so the connect button shows.
	cloudMocks.startGitHubInstallation.mockReset().mockResolvedValue({ installationUrl: "https://github.com/apps/ao/installations/new", expiresAt: "" });
	cloudMocks.getGitHubUser.mockReset().mockResolvedValue({ connected: false, installations: [] });
	cloudMocks.listGitHubInstallations.mockReset().mockResolvedValue({ installations: [] });
	cloudMocks.syncGitHubInstallation.mockReset().mockResolvedValue({ installation: {} });
	cloudMocks.listGitHubRepositories.mockReset().mockResolvedValue({ items: [], page: { hasMore: false } });
	settingsMocks.orchestratorMode = "v1";
	cloudMocks.createOrchestrator.mockReset();
	cloudMocks.createGitHubProject.mockReset().mockResolvedValue({ project: { id: "cp-app" } });
	cloudMocks.createGitHubRepository.mockReset();
	bridgeMocks.pushFolderToRepository.mockReset();
	cloudMocks.createStandaloneProject.mockReset().mockResolvedValue({ project: { id: "cp-standalone" } });
	cloudMocks.getCoderTemplateParameters.mockReset().mockResolvedValue({ parameters: [] });
	githubDaemonMocks.getGitHubStatus.mockReset().mockResolvedValue({ connected: false });
	githubDaemonMocks.listGitHubRepos.mockReset().mockResolvedValue({ repos: [] });
	cloudMocks.signIn.mockReset();
	window.localStorage.clear();
	useUiStore.setState({ globalToast: null, globalToasts: [], projectCreationPending: false, autoStartOrchestratorProjectIds: new Set() });
});

describe("first run project actions", () => {
	it("keeps the first run modal behind the native picker and after cancellation", async () => {
		const onFirstRunDismiss = vi.fn();
		let resolvePicker!: (path: string | null) => void;
		bridgeMocks.chooseDirectory.mockImplementation(() => new Promise<string | null>((resolve) => { resolvePicker = resolve; }));
		const props = { ...noop, mode: "choose" as const, firstRunClone: true, onFirstRunDismiss };
		const { rerender } = render(<CreateProjectFlow {...props} sourceSignal={null} />);
		rerender(<CreateProjectFlow {...props} sourceSignal={{ source: "clone", nonce: 1 }} />);
		expect(await screen.findByTestId("clone-dialog")).toBeInTheDocument();
		expect(apiMocks.POST).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Open a local folder" }));
		await waitFor(() => expect(bridgeMocks.chooseDirectory).toHaveBeenCalledOnce());
		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();
		expect(onFirstRunDismiss).not.toHaveBeenCalled();
		await act(async () => resolvePicker(null));
		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();
		expect(onFirstRunDismiss).not.toHaveBeenCalled();
	});

	it("closes the first run modal only after the selected local folder is validated", async () => {
		const onFirstRunDismiss = vi.fn();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		let resolveValidation!: (value: { data: ReturnType<typeof projectValidation> }) => void;
		apiMocks.POST.mockImplementationOnce(() => new Promise((resolve) => { resolveValidation = resolve; }));
		const props = { ...noop, mode: "choose" as const, firstRunClone: true, onFirstRunDismiss };
		const { rerender } = render(<CreateProjectFlow {...props} sourceSignal={null} />);
		rerender(<CreateProjectFlow {...props} sourceSignal={{ source: "clone", nonce: 1 }} />);
		fireEvent.click(await screen.findByRole("button", { name: "Open a local folder" }));
		await waitFor(() => expect(apiMocks.POST).toHaveBeenCalledOnce());
		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();
		expect(onFirstRunDismiss).not.toHaveBeenCalled();
		await act(async () => resolveValidation({ data: projectValidation("/repo/project") }));
		expect(await screen.findByTestId("agent-sheet")).toBeInTheDocument();
		expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument();
		expect(onFirstRunDismiss).toHaveBeenCalledExactlyOnceWith("local_folder");
	});

	it("reports standalone through its real callback", async () => {
		const onFirstRunDismiss = vi.fn();
		const onCreateStandaloneAgent = vi.fn();
		const props = { ...noop, mode: "choose" as const, firstRunClone: true, onFirstRunDismiss, onCreateStandaloneAgent };
		const { rerender } = render(<CreateProjectFlow {...props} sourceSignal={null} />);
		rerender(<CreateProjectFlow {...props} sourceSignal={{ source: "clone", nonce: 1 }} />);
		fireEvent.click(await screen.findByRole("button", { name: "Start a standalone agent" }));
		expect(onCreateStandaloneAgent).toHaveBeenCalledOnce();
		expect(onFirstRunDismiss).toHaveBeenCalledExactlyOnceWith("standalone");
		expect(apiMocks.POST).not.toHaveBeenCalled();
	});

	it("ends the first run prompt once earlier chats were imported, and reports it", async () => {
		const onFirstRunDismiss = vi.fn();
		const props = { ...noop, mode: "choose" as const, firstRunClone: true, onFirstRunDismiss };
		const { rerender } = render(<CreateProjectFlow {...props} sourceSignal={null} />);
		rerender(<CreateProjectFlow {...props} sourceSignal={{ source: "clone", nonce: 1 }} />);
		fireEvent.click(await screen.findByRole("button", { name: "Chats imported" }));
		expect(onFirstRunDismiss).toHaveBeenCalledExactlyOnceWith("import");
		await waitFor(() => expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument());
		expect(apiMocks.POST).not.toHaveBeenCalled();
	});

	it("reports dismissing the first run clone dialog", async () => {
		const onFirstRunDismiss = vi.fn();
		const props = { ...noop, mode: "choose" as const, firstRunClone: true, onFirstRunDismiss };
		const { rerender } = render(<CreateProjectFlow {...props} sourceSignal={null} />);
		rerender(<CreateProjectFlow {...props} sourceSignal={{ source: "clone", nonce: 1 }} />);
		fireEvent.click(await screen.findByRole("button", { name: "Close clone" }));
		await waitFor(() => expect(onFirstRunDismiss).toHaveBeenCalledExactlyOnceWith("dismissed"));
	});
});

describe("CreateProjectFlow remote host", () => {
	it("switches the shared picker back to this computer", async () => {
		const user = userEvent.setup();
		const onSelectHost = vi.fn();
		renderChooseFlow({
			initialOpen: true,
			hostId: "host-a",
			hostLabel: "Host A",
			remoteHosts: [{ hostId: "host-a", label: "Host A", url: "https://a.test", status: "connected" }],
			onSelectHost,
		});
		await user.click(screen.getByRole("combobox", { name: "Machine" }));
		await user.click(screen.getByRole("option", { name: "This computer" }));
		expect(onSelectHost).toHaveBeenCalledWith(undefined);
	});

	it("shows safe Git clone guidance from a failed host clone", async () => {
		const user = userEvent.setup();
		hostMocks.aPost.mockResolvedValueOnce(cloneStream({
			error: {
				code: "GIT_CLONE_FAILED",
				message: "fatal: Authentication failed for https://user:secret@github.com/acme/private.git",
			},
		}));
		renderChooseFlow({ hostId: "host-a", hostLabel: "Host A", connected: true });

		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));

		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toBe(
			"Could not clone this repository. Check the URL, your Git credentials, and your network connection.",
		));
		expect(useUiStore.getState().globalToast?.body).not.toContain("secret");
	});

	it("explains a clone that ran past its time limit", async () => {
		const user = userEvent.setup();
		hostMocks.aPost.mockResolvedValueOnce(cloneStream({
			error: { code: "GIT_CLONE_TIMED_OUT", message: "Cloning this repository took too long and was stopped." },
		}));
		renderChooseFlow({ hostId: "host-a", hostLabel: "Host A", connected: true });

		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));

		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toBe(
			"Cloning took too long and was stopped. Check your network connection and try again.",
		));
	});

	it("uses the shared source picker, host folder picker, and agent sheet without dismissing between steps", async () => {
		const user = userEvent.setup();
		const onDismiss = vi.fn();
		const onCreateProject = vi.fn().mockResolvedValue(undefined);
		hostMocks.aGet.mockResolvedValue({ data: { path: "/srv/todo-app", parent: "/srv", entries: [], truncated: false } });
		hostMocks.aPost.mockResolvedValue({ data: projectValidation("/srv/todo-app") });
		render(<QueryClientProvider client={new QueryClient()}><CreateProjectFlow
			mode="choose" initialOpen hostId="host-a" hostLabel="Host A" connected
			onCreateProject={onCreateProject} onInitializeProject={noop.onInitializeProject} onDismiss={onDismiss}
		/></QueryClientProvider>);
		await user.click(screen.getByRole("button", { name: "Open a local folder" }));
		expect(await screen.findByRole("dialog", { name: "Choose a folder on Host A" })).toBeInTheDocument();
		await user.click(await screen.findByRole("button", { name: "Use this folder" }));
		await waitFor(() => expect(hostMocks.aPost).toHaveBeenCalledWith("/api/v1/imports/validate", {
			body: { importKind: "project", path: "/srv/todo-app" },
		}));
		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/srv/todo-app");
		expect(onDismiss).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Submit setup" }));
		await waitFor(() => expect(onCreateProject).toHaveBeenCalledWith({
			path: "/srv/todo-app", asWorkspace: false, ...PROJECT_AGENTS,
		}));
		expect(apiMocks.POST).not.toHaveBeenCalled();
		expect(bridgeMocks.chooseDirectory).not.toHaveBeenCalled();
	});

	it("prepares a clone on the selected host and passes its token to project registration", async () => {
		const user = userEvent.setup();
		const onCreateProject = vi.fn().mockResolvedValue(undefined);
		hostMocks.bPost.mockImplementation(async (path: string) => path === "/api/v1/projects/clone/prepare"
			? { data: { path: "/repo/empty-repository", preparationId: "prepared-b" } }
			: { data: projectValidation("/repo/empty-repository") });
		render(<QueryClientProvider client={new QueryClient()}><CreateProjectFlow
			mode="choose" initialOpen hostId="host-b" hostLabel="Host B" connected
			onCreateProject={onCreateProject} onInitializeProject={noop.onInitializeProject}
		/></QueryClientProvider>);
		expect(screen.getByText("Pick up a project you already have on Host B")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Import a repo" }));
		await user.click(await screen.findByRole("button", { name: "Continue clone" }));
		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/empty-repository");
		await user.click(screen.getByRole("button", { name: "Submit setup" }));
		await waitFor(() => expect(onCreateProject).toHaveBeenCalledWith({
			path: "/repo/empty-repository", clonePreparationId: "prepared-b", ...PROJECT_AGENTS,
		}));
		expect(hostMocks.bPost).toHaveBeenCalledWith("/api/v1/projects/clone/prepare", {
			body: { remoteUrl: "file:///source/empty-repository.git", destinationParent: "/repo" },
			signal: expect.any(AbortSignal),
		});
		expect(apiMocks.POST).not.toHaveBeenCalled();
	});
});

describe("CreateProjectFlow droppedPath", () => {
	it("shows the standalone agent action when the host provides one", async () => {
		const onCreateStandaloneAgent = vi.fn();
		const user = userEvent.setup();
		renderChooseFlow({ onCreateStandaloneAgent });

		await user.click(screen.getByRole("button", { name: "New project" }));
		await user.click(await screen.findByRole("button", { name: "Start a standalone agent" }));

		expect(onCreateStandaloneAgent).toHaveBeenCalledOnce();
		await waitFor(() => expect(screen.queryByRole("button", { name: "Start a standalone agent" })).not.toBeInTheDocument());
	});

	it("does not open on mount", () => {
		render(<CreateProjectFlow mode="choose" {...noop} droppedPath={null} />);
		expect(screen.queryByRole("button", { name: "Open a workspace" })).not.toBeInTheDocument();
	});

	it("opens for a drop still pending at mount and reports it handled", async () => {
		const onDroppedPathHandled = vi.fn();
		render(
			<CreateProjectFlow
				mode="choose"
				{...noop}
				droppedPath={{ nonce: 3, path: "/dropped/while-hidden" }}
				onDroppedPathHandled={onDroppedPathHandled}
			/>,
		);

		expect(await screen.findByRole("button", { name: "Open a local folder" })).toBeInTheDocument();
		expect(onDroppedPathHandled).toHaveBeenCalledWith(3);
	});

	it("opens the mode picker without invoking the native folder chooser", async () => {
		const { rerender } = render(<CreateProjectFlow mode="choose" {...noop} droppedPath={null} />);

		rerender(<CreateProjectFlow mode="choose" {...noop} droppedPath={{ nonce: 1, path: "/dropped/proj" }} />);

		expect(await screen.findByRole("button", { name: "Open a local folder" })).toBeInTheDocument();
		expect(bridgeMocks.chooseDirectory).not.toHaveBeenCalled();
	});

	it("uses the dropped path for preflight and opens the agent sheet, skipping the native dialog", async () => {
		const user = userEvent.setup();
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/dropped/proj") });
		const { rerender } = render(<CreateProjectFlow mode="choose" {...noop} droppedPath={null} />);
		rerender(<CreateProjectFlow mode="choose" {...noop} droppedPath={{ nonce: 1, path: "/dropped/proj" }} />);

		await user.click(await screen.findByRole("button", { name: "Open a local folder" }));

		await waitFor(() =>
			expect(apiMocks.POST).toHaveBeenCalledWith("/api/v1/imports/validate", {
				body: { importKind: "project", path: "/dropped/proj" },
			}),
		);
		expect(bridgeMocks.chooseDirectory).not.toHaveBeenCalled();
		const sheet = await screen.findByTestId("agent-sheet");
		expect(sheet).toHaveAttribute("data-path", "/dropped/proj");
		expect(sheet).toHaveAttribute("data-kind", "single_repo");
	});

	it("does not let a stale dropped path leak into the next manual New Project click", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/manually/chosen");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/manually/chosen") });
		const { rerender } = render(
			<CreateProjectFlow mode="choose" {...noop} droppedPath={null} openSignal={0} />,
		);

		// Drop a folder, then dismiss the mode picker without picking a kind.
		rerender(<CreateProjectFlow mode="choose" {...noop} droppedPath={{ nonce: 1, path: "/dropped/proj" }} openSignal={0} />);
		await user.click(await screen.findByRole("button", { name: "Close new project dialog" }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Open a local folder" })).not.toBeInTheDocument());

		// A manual "New Project" (⌘N-style openSignal bump) must fall back to the
		// native dialog, not silently reuse the dismissed drop's path.
		rerender(<CreateProjectFlow mode="choose" {...noop} droppedPath={{ nonce: 1, path: "/dropped/proj" }} openSignal={1} />);
		await user.click(await screen.findByRole("button", { name: "Open a local folder" }));

		await waitFor(() => expect(bridgeMocks.chooseDirectory).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(apiMocks.POST).toHaveBeenCalledWith("/api/v1/imports/validate", {
				body: { importKind: "project", path: "/manually/chosen" },
			}),
		);
	});

	it("retains the selected folder and agent sheet after an unrelated create failure", async () => {
		const user = userEvent.setup();
		const onCreateProject = vi.fn().mockRejectedValueOnce(new Error("Orchestrator daemon is not ready.")).mockResolvedValueOnce(undefined);
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/dropped/project") });
		const { rerender } = render(
			<CreateProjectFlow mode="choose" {...noop} onCreateProject={onCreateProject} droppedPath={null} />,
		);
		rerender(<CreateProjectFlow mode="choose" {...noop} onCreateProject={onCreateProject} droppedPath={{ nonce: 1, path: "/dropped/project" }} />);
		await user.click(await screen.findByRole("button", { name: "Open a local folder" }));
		await user.click(await screen.findByRole("button", { name: "Submit setup" }));
		await waitFor(() => expect(onCreateProject).toHaveBeenCalledTimes(1));
		expect(screen.getByTestId("agent-sheet")).toHaveAttribute("data-path", "/dropped/project");
		await user.click(screen.getByRole("button", { name: "Submit setup" }));
		await waitFor(() => expect(onCreateProject).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument());
		expect(bridgeMocks.chooseDirectory).not.toHaveBeenCalled();
	});

	it("ignores a drop while the agent sheet is already open", async () => {
		const user = userEvent.setup();
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/dropped/first") });
		const { rerender } = render(<CreateProjectFlow mode="choose" {...noop} droppedPath={null} />);
		rerender(<CreateProjectFlow mode="choose" {...noop} droppedPath={{ nonce: 1, path: "/dropped/first" }} />);
		await user.click(await screen.findByRole("button", { name: "Open a local folder" }));
		const sheet = await screen.findByTestId("agent-sheet");
		expect(sheet).toHaveAttribute("data-path", "/dropped/first");

		// A second, different folder is dropped while the agent sheet is open.
		rerender(<CreateProjectFlow mode="choose" {...noop} droppedPath={{ nonce: 2, path: "/dropped/second" }} />);

		expect(screen.getByTestId("agent-sheet")).toHaveAttribute("data-path", "/dropped/first");
		expect(screen.queryByRole("button", { name: "Open a local folder" })).not.toBeInTheDocument();
	});

	it.each([null, "/chosen/projects"])("uses a sensible clone destination with saved folder %s", async (saved) => {
		window.localStorage.removeItem("ao.clone.lastDestinationParent");
		if (saved) window.localStorage.setItem("ao.clone.lastDestinationParent", saved);
		const user = userEvent.setup();
		const { rerender } = render(<CreateProjectFlow mode="choose" {...noop} openSignal={0} />);
		rerender(<CreateProjectFlow mode="choose" {...noop} openSignal={1} />);
		await user.click(await screen.findByRole("button", { name: "Import a repo" }));
			expect(await screen.findByTestId("clone-dialog")).toHaveAttribute("data-destination", saved ?? "~/ao/projects");
		window.localStorage.removeItem("ao.clone.lastDestinationParent");
	});

	it("ignores a drop while the clone-from-Git dialog is open", async () => {
		const user = userEvent.setup();
		const { rerender } = render(
			<CreateProjectFlow mode="choose" {...noop} droppedPath={null} openSignal={0} />,
		);

		// Open the mode picker manually and switch to the clone flow.
		rerender(<CreateProjectFlow mode="choose" {...noop} droppedPath={null} openSignal={1} />);
		await user.click(await screen.findByRole("button", { name: "Import a repo" }));
		expect(await screen.findByTestId("clone-dialog")).toBeInTheDocument();

		// A folder is dropped while the clone dialog is on screen.
		rerender(
			<CreateProjectFlow mode="choose" {...noop} droppedPath={{ nonce: 1, path: "/dropped/proj" }} openSignal={1} />,
		);

		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open a local folder" })).not.toBeInTheDocument();
		expect(bridgeMocks.chooseDirectory).not.toHaveBeenCalled();
	});

	it("routes an empty clone through Prepare project", async () => {
		const user = userEvent.setup();
		apiMocks.POST
			.mockResolvedValueOnce(cloneStream({ result: { path: "/repo/empty-repository", remoteUrl: "file:///source/empty-repository.git", preparationId: "prep-empty" } }))
			.mockResolvedValueOnce({
				data: projectValidation("/repo/empty-repository", {
					nextStep: "prepare_git",
					root: { requiredActions: ["git_commit", "set_remote"], hasCommit: false, hasOrigin: false },
				}),
			});

		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));

		expect(await screen.findByText("Prepare project")).toBeInTheDocument();
		expect(apiMocks.POST).toHaveBeenNthCalledWith(1, "/api/v1/projects/clone/prepare/stream", expect.objectContaining({ parseAs: "stream" }));
		expect(apiMocks.POST).toHaveBeenNthCalledWith(2, "/api/v1/imports/validate", {
			body: { importKind: "project", path: "/repo/empty-repository" },
		});
	});

	it("passes each streamed git step to the clone dialog while cloning", async () => {
		const user = userEvent.setup();
		const encoder = new TextEncoder();
		let send!: (event: Record<string, unknown>) => void;
		let end!: () => void;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				send = (event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
				end = () => controller.close();
			},
		});
		apiMocks.POST.mockImplementation(async (path: string) => path === "/api/v1/projects/clone/prepare/stream"
			? { data: stream, response: new Response(null, { status: 200 }) }
			: { data: projectValidation("/repo/empty-repository", { nextStep: "prepare_git" }) });

		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));
		send({ progress: { phase: "receiving_objects", attempt: 1 } });
		await waitFor(() => expect(screen.getByTestId("clone-dialog")).toHaveAttribute("data-progress", "receiving_objects"));
		send({ progress: { phase: "resolving_deltas", attempt: 1 } });
		await waitFor(() => expect(screen.getByTestId("clone-dialog")).toHaveAttribute("data-progress", "resolving_deltas"));
		send({ result: { path: "/repo/empty-repository", remoteUrl: "file:///source/empty-repository.git", preparationId: "prep-streamed" } });
		end();
		expect(await screen.findByText("Prepare project")).toBeInTheDocument();
		expect(apiMocks.POST.mock.calls.some(([path]) => path === "/api/v1/projects/clone/prepare")).toBe(false);
	});

	it("keeps the clone dialog visible until preparation is ready", async () => {
		const user = userEvent.setup();
		let resolveClone!: (value: unknown) => void;
		let resolveValidation!: (value: unknown) => void;
		apiMocks.POST.mockImplementation((path: string) => {
			if (path === "/api/v1/projects/clone/prepare/stream") {
				return new Promise((resolve) => {
					resolveClone = resolve;
				});
			}
			return new Promise((resolve) => {
				resolveValidation = resolve;
			});
		});

		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));
		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();

		resolveClone(cloneStream({ result: { path: "/repo/empty-repository", remoteUrl: "file:///source/empty-repository.git", preparationId: "prep-empty" } }));
		await waitFor(() => expect(apiMocks.POST).toHaveBeenCalledWith("/api/v1/imports/validate", expect.anything()));
		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();
		resolveValidation({ data: projectValidation("/repo/empty-repository", { nextStep: "prepare_git" }) });
		expect(await screen.findByText("Prepare project")).toBeInTheDocument();
		expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument();
	});

	it("keeps clone inputs and reuse controls when existing-checkout validation fails", async () => {
		const user = userEvent.setup();
		let resolveValidation!: (value: unknown) => void;
		apiMocks.POST.mockImplementationOnce(() => new Promise((resolve) => { resolveValidation = resolve; }))
			.mockResolvedValueOnce({ data: projectValidation("/repo/existing") });
		renderChooseFlow();
		await openSource(user, "Import a repo");
		await screen.findByTestId("clone-dialog");
		fireEvent.change(screen.getByLabelText("Clone URL"), { target: { value: "file:///source/existing.git" } });
		const destination = screen.getByTestId("clone-dialog").getAttribute("data-destination");
		fireEvent.click(screen.getByText("Use existing checkout"));
		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();
		expect(screen.getByText("Use existing checkout")).toBeDisabled();
		resolveValidation({ error: { message: "Validation unavailable" } });
		await waitFor(() => expect(screen.getByTestId("clone-dialog")).toHaveTextContent("Validation unavailable"));
		expect(screen.getByLabelText("Clone URL")).toHaveValue("file:///source/existing.git");
		expect(screen.getByTestId("clone-dialog")).toHaveAttribute("data-destination", destination);
		fireEvent.click(screen.getByText("Use existing checkout"));
		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/existing");
		expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument();
		expect(apiMocks.POST.mock.calls.every(([path]) => path === "/api/v1/imports/validate")).toBe(true);
	});

	it.each(["prepare_git", "error"] as const)("closes the clone dialog when reused-checkout validation requires %s", async (nextStep) => {
		const user = userEvent.setup();
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/existing", {
			nextStep,
			isValid: nextStep !== "error",
			blockingErrors: nextStep === "error" ? ["UNSUPPORTED_GIT_METADATA"] : [],
			root: nextStep === "error" ? { blockingErrors: ["UNSUPPORTED_GIT_METADATA"] } : { requiredActions: ["git_commit"], hasCommit: false },
		}) });
		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Use existing checkout"));
		expect(await screen.findByRole("dialog", { name: nextStep === "prepare_git" ? "Prepare project" : "Import project" })).toBeInTheDocument();
		expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument();
	});

	it("keeps a successful clone and retries validation without cloning again", async () => {
		const user = userEvent.setup();
		let validations = 0;
		apiMocks.POST.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/clone/prepare") return { data: { path: "/repo/empty-repository", remoteUrl: "file:///source/empty-repository.git", preparationId: "prep-incomplete" } };
			if (path === "/api/v1/imports/validate") return ++validations === 1 ? { error: { message: "rpc failed: request_id=secret" } } : { data: projectValidation("/repo/empty-repository") };
			return {};
		});
		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));
		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toContain("Retry to check this checkout again without cloning"));
		expect(useUiStore.getState().globalToast?.body).not.toContain("request_id");
		fireEvent.click(screen.getByText("Continue clone"));
		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/empty-repository");
		expect(apiMocks.POST.mock.calls.filter(([path]) => path === "/api/v1/projects/clone/prepare")).toHaveLength(1);
		expect(apiMocks.POST.mock.calls.some(([path]) => path === "/api/v1/projects/clone/cleanup")).toBe(false);
	});

	it("retries registration without cloning again and lets users keep a failed checkout", async () => {
		const user = userEvent.setup();
		const create = vi.fn().mockRejectedValue(new Error("Choose another project name."));
		apiMocks.POST.mockImplementation(async (path: string) => path === "/api/v1/projects/clone/prepare"
			? { data: { path: "/repo/empty-repository", remoteUrl: "file:///source/empty-repository.git", preparationId: "prep-kept" } }
			: { data: projectValidation("/repo/empty-repository") });
		renderChooseFlow({ onCreateProject: create });
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));
		fireEvent.click(await screen.findByText("Submit setup"));
		expect(await screen.findByText(/Project setup failed. Your checkout is safe/)).toHaveTextContent("Choose another project name.");
		fireEvent.click(screen.getByText("Submit setup"));
		await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
		fireEvent.click(await screen.findByText("Keep checkout and close"));
		await waitFor(() => expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument());
		expect(apiMocks.POST.mock.calls.filter(([path]) => path === "/api/v1/projects/clone/prepare")).toHaveLength(1);
		expect(apiMocks.POST).toHaveBeenCalledWith("/api/v1/projects/clone/cleanup", {
			body: { path: "/repo/empty-repository", preparationId: "prep-kept", keepCheckout: true },
		});
	});

	it("automatically retries a temporary registration failure", async () => {
		const user = useTimedUser();
		const create = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(undefined);
		apiMocks.POST.mockImplementation(async (path: string) => path === "/api/v1/projects/clone/prepare"
			? { data: { path: "/repo/empty-repository", remoteUrl: "file:///source/empty-repository.git", preparationId: "prep-retry" } }
			: { data: projectValidation("/repo/empty-repository") });
		renderChooseFlow({ onCreateProject: create });
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));
		fireEvent.click(await screen.findByText("Submit setup"));
		await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
		expect(apiMocks.POST.mock.calls.filter(([path]) => path === "/api/v1/projects/clone/prepare")).toHaveLength(1);
	});

	it("keeps a failed checkout cleanup retryable before leaving clone", async () => {
		const user = userEvent.setup();
		let cleanupAttempts = 0;
		apiMocks.POST.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/clone/prepare") {
				return { data: { path: "/repo/incomplete", remoteUrl: "file:///source/incomplete.git", preparationId: "prep-incomplete" } };
			}
			if (path === "/api/v1/imports/validate") return { error: { message: "validation unavailable" } };
			if (path === "/api/v1/projects/clone/cleanup") {
				cleanupAttempts += 1;
				return cleanupAttempts === 1 ? { error: { message: "permission denied" } } : {};
			}
			return {};
		});

		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));

		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toContain("Retry to check this checkout again without cloning"));
		fireEvent.click(screen.getByText("Back clone"));
		await waitFor(() => expect(cleanupAttempts).toBe(1));
		expect(screen.getByTestId("clone-dialog")).toBeInTheDocument();
		expect(useUiStore.getState().globalToast?.body).toBe(
			"permission denied",
		);

		fireEvent.click(screen.getByText("Back clone"));
		await waitFor(() => expect(cleanupAttempts).toBe(2));
		expect(await screen.findByRole("button", { name: "Import a repo" })).toBeInTheDocument();
		expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument();
	});

	it("starts clone details fresh each time it opens", async () => {
		const user = userEvent.setup();
		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.change(await screen.findByLabelText("Clone URL"), { target: { value: "https://example.com/old.git" } });
		fireEvent.click(screen.getByText("Back clone"));
		fireEvent.click(await screen.findByRole("button", { name: "Import a repo" }));

		expect(await screen.findByLabelText("Clone URL")).toHaveValue("");
	});

	it("steps the clone dialog aside while Settings is open and keeps its details", async () => {
		const user = userEvent.setup();
		onTestFinished(() => useUiStore.setState({ settingsModal: null }));
		renderChooseFlow();
		await openSource(user, "Import a repo");
		fireEvent.change(await screen.findByLabelText("Clone URL"), { target: { value: "https://example.com/kept.git" } });

		act(() => useUiStore.getState().openGlobalSettings("harness"));
		await waitFor(() => expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument());

		act(() => useUiStore.getState().closeSettings());
		expect(await screen.findByLabelText("Clone URL")).toHaveValue("https://example.com/kept.git");
	});

	it("goes from clone agent setup directly to page loading without a progress modal", async () => {
		const user = userEvent.setup();
		let finishCreate!: () => void;
		const onCreateProject = vi.fn(() => new Promise<void>((resolve) => {
			finishCreate = resolve;
		}));
		apiMocks.POST
			.mockResolvedValueOnce(cloneStream({ result: { path: "/repo/cloned", remoteUrl: "file:///source/cloned.git", preparationId: "prep-cloned" } }))
			.mockResolvedValueOnce({ data: projectValidation("/repo/cloned") });

		renderChooseFlow({ onCreateProject });
		await openSource(user, "Import a repo");
		fireEvent.click(await screen.findByText("Continue clone"));
		await user.click(await screen.findByRole("button", { name: "Submit setup" }));
		expect(onCreateProject).toHaveBeenCalledWith(expect.objectContaining({
			path: "/repo/cloned",
			clonePreparationId: "prep-cloned",
		}));
		expect(useUiStore.getState().projectCreationPending).toBe(true);
		expect(screen.queryByRole("dialog", { name: "Creating the project" })).not.toBeInTheDocument();

		expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(useUiStore.getState().projectCreationPending).toBe(true);
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();

		await act(async () => finishCreate());
		await waitFor(() => expect(useUiStore.getState().projectCreationPending).toBe(false));
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();
	});

});

describe("CreateProjectFlow project import validation", () => {
	it("opens a registered project before validation or agent selection", async () => {
		const user = userEvent.setup();
		const onOpenExistingProject = vi.fn();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/existing/");

		render(
			<CreateProjectFlow
				mode="choose"
				{...noop}
				existingProjectPaths={["/repo/existing"]}
				onOpenExistingProject={onOpenExistingProject}
			>
				{({ choosePath }) => <button onClick={choosePath}>New project</button>}
			</CreateProjectFlow>,
		);

		await openSource(user, "Open a local folder");

		await waitFor(() => expect(onOpenExistingProject).toHaveBeenCalledWith("/repo/existing"));
		expect(apiMocks.POST).not.toHaveBeenCalled();
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();
		expect(useUiStore.getState().globalToasts).toHaveLength(1);
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Project already added",
			body: "Opened the registered project for this folder.",
		});
	});

	it("offers to import a repository selected as a workspace as a project", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		let resolveValidation!: (value: { data: ReturnType<typeof projectValidation> }) => void;
		apiMocks.POST
			.mockResolvedValueOnce({
				data: projectValidation("/repo/project", {
					// Root repository classification is authoritative even if an older
					// daemon omits the explicit choose-import-kind transition.
					nextStep: "continue",
					warning: "This folder is already a Git project. Orchestrator will import it as a project instead of a workspace.",
				}),
			})
			.mockImplementationOnce(() => new Promise((resolve) => { resolveValidation = resolve; }));

		renderChooseFlow();

		await openSource(user, "Open a workspace");

		expect(await screen.findByText("This is a single repository, not a collection of repositories. Import it as a project instead.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Import as project" })).toBeInTheDocument();
		expect(screen.queryByText("proj")).not.toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Import as project" }));
		await waitFor(() => expect(apiMocks.POST).toHaveBeenCalledTimes(2));
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();
		expect(screen.queryByText("Choose a project folder")).not.toBeInTheDocument();
		await act(async () => resolveValidation({ data: projectValidation("/repo/project") }));

		const sheet = await screen.findByTestId("agent-sheet");
		expect(sheet).toHaveAttribute("data-path", "/repo/project");
		expect(sheet).toHaveAttribute("data-kind", "single_repo");
		expect(screen.queryByRole("dialog", { name: "Import workspace" })).not.toBeInTheDocument();
		expect(apiMocks.POST).toHaveBeenNthCalledWith(2, "/api/v1/imports/validate", {
			body: { importKind: "project", path: "/repo/project" },
		});
	});

	it("keeps workspace import available when the parent repository has no remote", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/workspace");
		bridgeMocks.scanImportFolder.mockResolvedValue({
			path: "/repo/workspace",
			repos: [{
				name: "app",
				path: "/repo/workspace/app",
				relativePath: "app",
				branch: "main",
				remote: "https://github.com/acme/app.git",
				hasRemote: true,
				isRepo: true,
				hasCommit: true,
				status: "ok",
				needsGitInit: false,
			}],
		});
		apiMocks.POST.mockResolvedValueOnce({
			data: {
				...projectValidation("/repo/workspace", {
					nextStep: "continue",
					root: { isRepo: true, hasCommit: true, hasOrigin: false, requiredActions: ["create_remote_repository"] },
					childRepos: [{
						repoPath: "/repo/workspace/app",
						isRepo: true,
						hasCommit: true,
						hasOrigin: true,
						isEmptyFolder: false,
						needsGitInit: false,
						requiredActions: [],
						blockingErrors: [],
					}],
				}),
				importKind: "workspace",
			},
		});

		renderChooseFlow();
		await openSource(user, "Open a workspace");

		expect(screen.queryByText("This is a single repository, not a collection of repositories. Import it as a project instead.")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Import as project" })).not.toBeInTheDocument();
		expect(await screen.findByText("app")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Continue" }));

		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-kind", "workspace");
		expect(screen.getByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/workspace");
	});

	it("links each repository branch to its remote's web scheme, host and port", async () => {
		const user = userEvent.setup();
		const repos = [
			{ name: "widgets", branch: "dev", remote: "http://git.example.lan:3500/acme/widgets.git" },
			{ name: "gadgets", branch: "feature", remote: "https://deploy:secret@git.example.com:8443/acme/gadgets.git" },
			{ name: "api", branch: "main", remote: "git@git.example.com:acme/api.git" },
		];
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/workspace");
		bridgeMocks.scanImportFolder.mockResolvedValue({
			path: "/repo/workspace",
			repos: repos.map((repo) => ({ ...repo, path: `/repo/workspace/${repo.name}`, relativePath: repo.name, hasRemote: true, isRepo: true, hasCommit: true, status: "ok", needsGitInit: false })),
		});
		apiMocks.POST.mockResolvedValueOnce({
			data: {
				...projectValidation("/repo/workspace", {
					nextStep: "prepare_git",
					root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true, requiredActions: [] },
					childRepos: repos.map((repo) => ({ repoPath: `/repo/workspace/${repo.name}`, isRepo: true, hasCommit: true, hasOrigin: true, isEmptyFolder: false, needsGitInit: false, requiredActions: [], blockingErrors: [] })),
				}),
				importKind: "workspace",
			},
		});

		renderChooseFlow();
		await openSource(user, "Open a workspace");

		expect(await screen.findByRole("link", { name: "dev" })).toHaveAttribute("href", "http://git.example.lan:3500/acme/widgets");
		expect(screen.getByRole("link", { name: "feature" })).toHaveAttribute("href", "https://git.example.com:8443/acme/gadgets");
		expect(screen.getByRole("link", { name: "main" })).toHaveAttribute("href", "https://git.example.com/acme/api");
	});

	it("blocks workspace import when a child repository has no remote", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/workspace");
		bridgeMocks.scanImportFolder.mockResolvedValue({
			path: "/repo/workspace",
			repos: [{
				name: "app",
				path: "/repo/workspace/app",
				relativePath: "app",
				branch: "main",
				remote: "",
				hasRemote: false,
				isRepo: true,
				hasCommit: true,
				status: "ok",
				needsGitInit: false,
			}],
		});
		apiMocks.POST.mockResolvedValueOnce({
				data: {
					...projectValidation("/repo/workspace", {
						nextStep: "prepare_git",
						root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true, requiredActions: [] },
						childRepos: [{
							repoPath: "/repo/workspace/app",
							isRepo: true,
							hasCommit: true,
							hasOrigin: false,
							isEmptyFolder: false,
							needsGitInit: false,
							requiredActions: ["set_remote"],
							blockingErrors: [],
						}],
					}),
					importKind: "workspace",
				},
			});

		renderChooseFlow();
		await openSource(user, "Open a workspace");
		expect(screen.getByText("Set an origin remote for the child repositories marked below before importing this workspace.")).toBeInTheDocument();
		expect(screen.getByText("app")).toBeInTheDocument();
		expect(screen.getByText("Setup required")).toBeInTheDocument();
		expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Origin remote URL" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
		expect(apiMocks.POST).toHaveBeenCalledTimes(1);
	});

	it("imports a workspace without child repositories that have no remote when another child is ready", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/workspace");
		bridgeMocks.scanImportFolder.mockResolvedValue({
			path: "/repo/workspace",
			repos: [
				{ name: "api", path: "/repo/workspace/api", relativePath: "api", branch: "main", remote: "git@github.com:acme/api.git", hasRemote: true, isRepo: true, hasCommit: true, status: "ok", needsGitInit: false },
				{ name: "warehouse", path: "/repo/workspace/warehouse", relativePath: "warehouse", branch: "main", remote: "", hasRemote: false, isRepo: true, hasCommit: true, status: "ok", needsGitInit: false },
			],
		});
		apiMocks.POST.mockResolvedValueOnce({
			data: {
				...projectValidation("/repo/workspace", {
					nextStep: "prepare_git",
					root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true, requiredActions: [] },
					childRepos: [
						{ repoPath: "/repo/workspace/api", isRepo: true, hasCommit: true, hasOrigin: true, isEmptyFolder: false, needsGitInit: false, requiredActions: [], blockingErrors: [] },
						{ repoPath: "/repo/workspace/warehouse", isRepo: true, hasCommit: true, hasOrigin: false, isEmptyFolder: false, needsGitInit: false, requiredActions: ["set_remote"], blockingErrors: [] },
					],
				}),
				importKind: "workspace",
			},
		});

		renderChooseFlow();
		await openSource(user, "Open a workspace");
		expect(screen.queryByText("Set an origin remote for the child repositories marked below before importing this workspace.")).not.toBeInTheDocument();
		expect(screen.getByText("The repository marked below has no commit or origin remote yet. Orchestrator will import this workspace without it, and agents will not work in it.")).toBeInTheDocument();
		expect(screen.getByText("No remote · Not included")).toBeInTheDocument();
		expect(screen.queryByText("Setup required")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Continue" }));

		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-kind", "workspace");
		expect(screen.getByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/workspace");
	});

	it("disables workspace import when no child Git repositories exist", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/workspace");
		bridgeMocks.scanImportFolder.mockResolvedValue({ path: "/repo/workspace", repos: [] });
		apiMocks.POST.mockResolvedValueOnce({
			data: {
				...projectValidation("/repo/workspace", {
					isValid: false,
					blockingErrors: ["WORKSPACE_CHILD_REPO_REQUIRED"],
					nextStep: "error",
					root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true, blockingErrors: ["WORKSPACE_CHILD_REPO_REQUIRED"] },
				}),
				importKind: "workspace",
			},
		});

		renderChooseFlow();
		await openSource(user, "Open a workspace");

		expect(screen.getByText("Importing a workspace requires at least one direct child Git repository that already has a commit and an origin remote. You can import this folder as a project instead.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Import as project" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
		expect(useUiStore.getState().globalToast).toBeNull();
		expect(screen.getByRole("dialog", { name: "Import workspace" })).not.toHaveClass("modal-shake");
	});

	it("keeps workspace import disabled when only non-Git child folders exist", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/workspace");
		bridgeMocks.scanImportFolder.mockResolvedValue({
			path: "/repo/workspace",
			repos: [{ name: "empty", path: "/repo/workspace/empty", relativePath: "empty", branch: "", remote: "", hasRemote: false, isRepo: false, hasCommit: false, status: "ok", needsGitInit: true }],
		});
		apiMocks.POST.mockResolvedValueOnce({
			data: {
				...projectValidation("/repo/workspace", {
					isValid: false,
					blockingErrors: ["WORKSPACE_CHILD_REPO_REQUIRED"],
					nextStep: "error",
					root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true, blockingErrors: ["WORKSPACE_CHILD_REPO_REQUIRED"] },
					childRepos: [],
				}),
				importKind: "workspace",
			},
		});

		renderChooseFlow();
		await openSource(user, "Open a workspace");

		expect(screen.getByText("Importing a workspace requires at least one direct child Git repository that already has a commit and an origin remote. You can import this folder as a project instead.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Import as project" })).toBeInTheDocument();
		expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
	});

	it("blocks invalid workspace validation with a toast and modal shake", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/workspace");
		bridgeMocks.scanImportFolder.mockResolvedValue({ path: "/repo/workspace", repos: [] });
		const validation = {
			data: {
				...projectValidation("/repo/workspace", {
					isValid: false,
					blockingErrors: ["UNSUPPORTED_GIT_METADATA"],
					nextStep: "error",
					root: { blockingErrors: ["UNSUPPORTED_GIT_METADATA"] },
				}),
				importKind: "workspace",
			},
		};
		let resolveValidation!: (value: typeof validation) => void;
		apiMocks.POST.mockImplementationOnce(() => new Promise((resolve) => { resolveValidation = resolve; }));

		renderChooseFlow();
		await openSource(user, "Open a workspace");
		await act(async () => resolveValidation(validation));

		expect(useUiStore.getState().globalToast?.body).toBe("Repair the Git metadata or choose a different folder.");
		await waitFor(() => expect(screen.getByRole("dialog", { name: "Import workspace" })).toHaveClass("modal-shake"));
		expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
		expect(screen.queryByText("Import failed · workspace not registered")).not.toBeInTheDocument();
	});

	it("uses one shared backdrop while switching between flow modals", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project", { nextStep: "prepare_git" }) });

		renderChooseFlow();

		await openSource(user, "Open a local folder");
		await screen.findByText("Prepare project");

		expect(document.querySelectorAll(".dialog-overlay")).toHaveLength(1);
	});

	it("shows validation failure before agent selection", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/bad-project");
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/bad-project", {
				isValid: false,
				blockingErrors: ["INVALID_PATH"],
				nextStep: "error",
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toBe("Choose a folder Orchestrator can read."));
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Back to import source" }));
		expect(screen.getByRole("button", { name: "Open a local folder" })).toBeInTheDocument();
	});

	it("requires plain roots with child repositories to be imported as workspaces", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/parent");
		bridgeMocks.scanImportFolder.mockResolvedValue({
			path: "/repo/parent",
			repos: [{ name: "web", path: "/repo/parent/web", relativePath: "web", branch: "main", remote: "https://example.com/web.git", hasRemote: true, isRepo: true, hasCommit: true, status: "ok", needsGitInit: false }],
		});
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/parent", {
				nextStep: "choose_import_kind",
				root: {
					isRepo: false,
					hasCommit: false,
					hasOrigin: false,
					needsGitInit: true,
					requiredActions: ["git_init", "git_commit", "create_remote_repository"],
				},
				childRepos: [
					{
						repoPath: "/repo/parent/web",
						isRepo: true,
						hasCommit: true,
						hasOrigin: true,
						isEmptyFolder: false,
						needsGitInit: false,
						requiredActions: [],
						blockingErrors: [],
					},
				],
			}),
		});
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/parent", {
				root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true, requiredActions: ["git_init", "git_commit", "create_remote_repository"] },
				childRepos: [{ repoPath: "/repo/parent/web", isRepo: true, hasCommit: true, hasOrigin: true, isEmptyFolder: false, needsGitInit: false, requiredActions: [], blockingErrors: [] }],
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		expect(await screen.findByText("This folder contains child Git repositories. Import it as a workspace instead.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Import as workspace" }));
		expect(await screen.findByRole("dialog", { name: "Import workspace" })).toBeInTheDocument();
		expect(apiMocks.POST).toHaveBeenNthCalledWith(2, "/api/v1/imports/validate", {
			body: { importKind: "workspace", path: "/repo/parent" },
		});
	});

	it("groups all required Git preparation behind one approval", async () => {
		const user = userEvent.setup();
		let resolveAvailability!: (value: { available: boolean }) => void;
		bridgeMocks.checkGitHubRepositoryAvailability.mockImplementation(() => new Promise((resolve) => { resolveAvailability = resolve; }));
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				nextStep: "prepare_git",
				root: {
					hasCommit: false,
					hasOrigin: false,
					requiredActions: ["git_commit", "create_remote_repository"],
				},
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		expect(await screen.findByText("Prepare project")).toBeInTheDocument();
		expect(screen.queryByText("Project setup")).not.toBeInTheDocument();
		expect(screen.getByText("project")).toBeInTheDocument();
		expect(screen.getByText("does not have a GitHub remote. Orchestrator will create a repository, add it as origin, and push the current branch.")).toBeInTheDocument();
		expect(screen.queryByRole("checkbox", { name: "Set up Git for this project" })).not.toBeInTheDocument();
		expect(screen.queryByText("Git initialization")).not.toBeInTheDocument();
		expect(screen.queryByText("Initial commit")).not.toBeInTheDocument();
		expect(screen.queryByText("Remote setup")).not.toBeInTheDocument();
		expect(screen.queryByText("Create the first commit so the project has a usable history.")).not.toBeInTheDocument();
		await waitFor(() => expect(screen.getByLabelText("Owner")).toHaveTextContent("username"));
		expect(screen.getByLabelText("Repository name")).toHaveValue("project");
		await waitFor(() => expect(bridgeMocks.checkGitHubRepositoryAvailability).toHaveBeenCalled());
		expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeDisabled();
		await act(async () => resolveAvailability({ available: true }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeEnabled());
		expect(screen.queryByText("Plain folder")).not.toBeInTheDocument();
		expect(screen.queryByText("No commit yet")).not.toBeInTheDocument();
		expect(screen.queryByText("No origin remote")).not.toBeInTheDocument();
	});

	it("shows a project-with-child-repos warning before agent selection", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				warning: "This folder contains child Git repositories and will be imported as one project.",
				childRepos: [{
					repoPath: "/repo/project/child",
					isRepo: true,
					hasCommit: true,
					hasOrigin: true,
					isEmptyFolder: false,
					needsGitInit: false,
					requiredActions: [],
					blockingErrors: [],
				}],
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		expect(await screen.findByText("This folder contains child Git repositories and will be imported as one project.")).toBeInTheDocument();
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/project");
		expect(apiMocks.POST).toHaveBeenCalledTimes(1);
	});

	it("prefills a default GitHub remote URL for the selected project", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project-no-git");
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project-no-git", {
				nextStep: "prepare_git",
				root: {
					hasOrigin: false,
					requiredActions: ["create_remote_repository"],
				},
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		await waitFor(() => expect(screen.getByLabelText("Owner")).toHaveTextContent("username"));
		expect(screen.getByLabelText("Repository name")).toHaveValue("project-no-git");
			expect(screen.queryByText(/Will create/)).not.toBeInTheDocument();
		expect(screen.queryByText("Repository name is available.")).not.toBeInTheDocument();
	});

	it("shows Other after selecting a custom GitHub owner", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project-no-git");
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project-no-git", {
				nextStep: "prepare_git",
				root: {
					hasOrigin: false,
					requiredActions: ["create_remote_repository"],
				},
			}),
		});

		renderChooseFlow();
		await openSource(user, "Open a local folder");

		await user.click(await screen.findByLabelText("Owner"));
		await user.click(await screen.findByRole("option", { name: "Use a different owner" }));

		expect(screen.getByText("Other")).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Owner" })).toHaveValue("username");
	});

	it("requires an available GitHub repository name", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		bridgeMocks.checkGitHubRepositoryAvailability.mockResolvedValue({ available: false, message: "Repository name is already in use for this owner." });
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				nextStep: "prepare_git",
				root: {
					hasOrigin: false,
					requiredActions: ["create_remote_repository"],
				},
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		expect(await screen.findByRole("alert")).toHaveTextContent("Repository name is already in use for this owner.");
			expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeDisabled();
	});

	it("shows a long repository name error in full below the field", async () => {
		const user = userEvent.setup();
		const message = "Could not check this repository name. Confirm GitHub CLI is signed in.";
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		bridgeMocks.checkGitHubRepositoryAvailability.mockResolvedValue({ available: false, message });
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				nextStep: "prepare_git",
				root: {
					hasOrigin: false,
					requiredActions: ["create_remote_repository"],
				},
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		const error = await screen.findByRole("alert");
		expect(error).toHaveTextContent(message);
		// Nothing forces it onto one clipped line.
		for (const clipping of ["truncate", "whitespace-nowrap", "absolute"]) expect(error).not.toHaveClass(clipping);
		expect(error.className).not.toMatch(/max-w-/);
		// It sits under the field it describes, which still names it.
		const input = screen.getByLabelText("Repository name");
		expect(input.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(input).toHaveAccessibleDescription(expect.stringContaining(message));
	});

	it("checks repository availability again when the repository name changes", async () => {
		const user = useTimedUser();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		bridgeMocks.checkGitHubRepositoryAvailability
			.mockResolvedValueOnce({ available: false, message: "Repository name is already in use for this owner." })
			.mockResolvedValueOnce({ available: true });
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				nextStep: "prepare_git",
				root: {
					hasOrigin: false,
					requiredActions: ["create_remote_repository"],
				},
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		const repoNameInput = await screen.findByLabelText("Repository name");
		await act(() => vi.advanceTimersByTimeAsync(250));
		expect(await screen.findByText("Repository name is already in use for this owner.")).toBeInTheDocument();
		await user.clear(repoNameInput);
		await user.type(repoNameInput, "project-new");
		await act(() => vi.advanceTimersByTimeAsync(250));

		await waitFor(() => expect(bridgeMocks.checkGitHubRepositoryAvailability).toHaveBeenLastCalledWith({ owner: "username", name: "project-new" }));
		expect(screen.getByText("project")).toBeInTheDocument();
		expect(screen.queryByText("Repository name is available.")).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeEnabled();
	});

	it.each([
		["/repo/AO Desktop App", "AO Desktop App", "AO-Desktop-App"],
		["C:\\repo\\AO Desktop App", "AO Desktop App", "AO-Desktop-App"],
		["/repo/notes, ideas, drafts", "notes, ideas, drafts", "notes-ideas-drafts"],
		["/repo/Q3 plan (v2)", "Q3 plan (v2)", "Q3-plan-v2"],
		["/repo/notes.git, v2.git", "notes.git, v2", "notes.git-v2"],
		["/repo/--release--", "--release--", "release"],
	])("normalizes a repository name from %s", async (repoPath, folderName, repoName) => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue(repoPath);
		apiMocks.POST
			.mockResolvedValueOnce({
				data: projectValidation(repoPath, {
					nextStep: "prepare_git",
					root: { hasOrigin: false, requiredActions: ["create_remote_repository"] },
				}),
			})
			.mockResolvedValueOnce({
				data: {
					events: [{ repoPath, action: "create_remote_repository", state: "success" }],
					validation: projectValidation(repoPath),
				},
			});

		renderChooseFlow();
		await openSource(user, "Open a local folder");

		expect(await screen.findByLabelText("Repository name")).toHaveValue(folderName);
		expect(screen.getByText(`Will create \`${repoName}\``)).toBeInTheDocument();
		await waitFor(() => expect(bridgeMocks.checkGitHubRepositoryAvailability).toHaveBeenCalledWith({
			owner: "username",
			name: repoName,
		}));
		await waitFor(() => expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeEnabled());
		await user.click(screen.getByRole("button", { name: "Create repository and continue" }));

		await waitFor(() => expect(apiMocks.POST).toHaveBeenLastCalledWith("/api/v1/imports/prepare-git", {
			body: {
				importKind: "project",
				path: repoPath,
				approvedActions: ["create_remote_repository"],
				remoteUrl: `https://github.com/username/${repoName}.git`,
				githubRepository: { owner: "username", name: repoName, private: true },
				stepwise: true,
			},
		}));
	});

	it.each(["/repo/日本語", "/repo/🚀", "/repo/,,,,"])("starts from a generic repository name when %s has no character GitHub keeps", async (repoPath) => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue(repoPath);
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation(repoPath, {
				nextStep: "prepare_git",
				root: { hasOrigin: false, requiredActions: ["create_remote_repository"] },
			}),
		});

		renderChooseFlow();
		await openSource(user, "Open a local folder");

		expect(await screen.findByLabelText("Repository name")).toHaveValue("repository");
		await waitFor(() => expect(bridgeMocks.checkGitHubRepositoryAvailability).toHaveBeenCalledWith({ owner: "username", name: "repository" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeEnabled());
	});

	it("says why a typed repository name with no valid character cannot be created", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				nextStep: "prepare_git",
				root: { hasOrigin: false, requiredActions: ["create_remote_repository"] },
			}),
		});

		renderChooseFlow();
		await openSource(user, "Open a local folder");
		const repoNameInput = await screen.findByLabelText("Repository name");
		await user.clear(repoNameInput);
		await user.type(repoNameInput, "日本, 🚀");

		expect(await screen.findByRole("alert")).toHaveTextContent("Add at least one of the letters A–Z or a–z, or a digit 0–9.");
		expect(repoNameInput).toHaveAccessibleDescription(/letters A–Z or a–z, or a digit 0–9/);
		expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeDisabled();
	});

	it("prepares the project and then opens agent selection", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST
			.mockResolvedValueOnce({
				data: projectValidation("/repo/project", {
					nextStep: "prepare_git",
					root: {
						isRepo: false,
						hasCommit: false,
						hasOrigin: false,
						needsGitInit: true,
						requiredActions: ["git_init", "git_commit", "create_remote_repository"],
					},
				}),
			})
			.mockResolvedValueOnce({
				data: {
					events: [
						{ repoPath: "/repo/project", action: "git_init", state: "pending" },
						{ repoPath: "/repo/project", action: "git_init", state: "running" },
						{ repoPath: "/repo/project", action: "git_init", state: "success" },
					],
					validation: projectValidation("/repo/project", {
						nextStep: "prepare_git",
						root: { isRepo: true, hasCommit: false, hasOrigin: false, requiredActions: ["git_commit", "create_remote_repository"] },
					}),
				},
			})
			.mockResolvedValueOnce({
				data: {
					events: [
						{ repoPath: "/repo/project", action: "git_commit", state: "pending" },
						{ repoPath: "/repo/project", action: "git_commit", state: "running" },
						{ repoPath: "/repo/project", action: "git_commit", state: "success" },
					],
					validation: projectValidation("/repo/project", {
						nextStep: "prepare_git",
						root: { isRepo: true, hasCommit: true, hasOrigin: false, requiredActions: ["create_remote_repository"] },
					}),
				},
			})
			.mockResolvedValueOnce({
				data: {
					events: [
						{ repoPath: "/repo/project", action: "create_remote_repository", state: "pending" },
						{ repoPath: "/repo/project", action: "create_remote_repository", state: "running" },
						{ repoPath: "/repo/project", action: "create_remote_repository", state: "success" },
					],
					validation: projectValidation("/repo/project"),
				},
			});

		renderChooseFlow();

		await openSource(user, "Open a local folder");
		const ownerInput = await screen.findByLabelText("Owner");
		await user.click(ownerInput);
		await user.click(await screen.findByRole("option", { name: "acme" }));
		const privateRepository = screen.getByRole("switch", { name: "Private repository" });
		expect(privateRepository).toBeChecked();
		expect(screen.getByText("Private repository")).toBeInTheDocument();
		expect(screen.getByText("Only you and people you invite can see this repo")).toBeInTheDocument();
		await user.click(privateRepository);
		expect(privateRepository).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Public repository" })).toBe(privateRepository);
		expect(screen.getByText("Public repository")).toBeInTheDocument();
		expect(screen.getByText("Anyone on the internet can see this repo")).toBeInTheDocument();
			await waitFor(() => expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeEnabled());
			await user.click(screen.getByRole("button", { name: "Create repository and continue" }));

		await waitFor(() =>
			expect(apiMocks.POST).toHaveBeenLastCalledWith("/api/v1/imports/prepare-git", {
				body: {
					importKind: "project",
					path: "/repo/project",
					approvedActions: ["git_init", "git_commit", "create_remote_repository"],
					remoteUrl: "https://github.com/acme/project.git",
					githubRepository: { owner: "acme", name: "project", private: false },
					stepwise: true,
				},
			}),
		);
		expect(apiMocks.POST).toHaveBeenCalledTimes(4);
		const sheet = await screen.findByTestId("agent-sheet");
		expect(sheet).toHaveAttribute("data-path", "/repo/project");
		expect(screen.queryByText("Prepare project")).not.toBeInTheDocument();
	});

	it("updates visibility toggle label, helper text, and accessible name dynamically when toggled", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				nextStep: "prepare_git",
				root: { hasOrigin: false, requiredActions: ["create_remote_repository"] },
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");
		const ownerInput = await screen.findByLabelText("Owner");
		await user.click(ownerInput);
		await user.click(await screen.findByRole("option", { name: "acme" }));

		// Default state is ON (Private repository)
		const toggle = screen.getByRole("switch", { name: "Private repository" });
		expect(toggle).toBeChecked();
		expect(screen.getByText("Private repository")).toBeInTheDocument();
		expect(screen.getByText("Only you and people you invite can see this repo")).toBeInTheDocument();

		// Toggle to OFF (Public repository)
		await user.click(toggle);
		expect(toggle).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Public repository" })).toBe(toggle);
		expect(screen.getByText("Public repository")).toBeInTheDocument();
		expect(screen.getByText("Anyone on the internet can see this repo")).toBeInTheDocument();

		// Toggle back to ON (Private repository)
		await user.click(toggle);
		expect(toggle).toBeChecked();
		expect(screen.getByRole("switch", { name: "Private repository" })).toBe(toggle);
		expect(screen.getByText("Private repository")).toBeInTheDocument();
		expect(screen.getByText("Only you and people you invite can see this repo")).toBeInTheDocument();
	});

	it("blocks an unavailable GitHub repository before Git preparation", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		bridgeMocks.checkGitHubRepositoryAvailability.mockResolvedValue({ available: false, message: "Repository name is already in use for this owner." });
		apiMocks.POST.mockResolvedValueOnce({
			data: projectValidation("/repo/project", {
				nextStep: "prepare_git",
				root: { hasOrigin: false, requiredActions: ["create_remote_repository"] },
			}),
		});

		renderChooseFlow();

		await openSource(user, "Open a local folder");

		await waitFor(() => expect(bridgeMocks.checkGitHubRepositoryAvailability).toHaveBeenCalledWith({ owner: "username", name: "project" }));
		expect(apiMocks.POST).toHaveBeenCalledTimes(1);
		expect(screen.getByText("Repository name is already in use for this owner.")).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeDisabled();
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();
	});

	it("toasts and shakes the agent sheet when project creation fails", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project") });
		const onCreateProject = vi.fn().mockRejectedValue(new Error("rpc failed: request_id=secret INTERNAL_FAILURE"));

		render(
			<CreateProjectFlow mode="choose" {...noop} onCreateProject={onCreateProject}>
				{({ choosePath }) => <button onClick={choosePath}>New project</button>}
			</CreateProjectFlow>,
		);

		await openSource(user, "Open a local folder");
		await user.click(await screen.findByRole("button", { name: "Submit setup" }));

		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toBe("Orchestrator could not create this project. Try again."));
		const sheet = screen.getByTestId("agent-sheet");
		expect(sheet).toHaveTextContent("Orchestrator could not create this project. Try again.");
		expect(sheet).not.toHaveTextContent("request_id");
		await waitFor(() => expect(sheet).toHaveClass("modal-shake"));
	});

	it("submits single_repo imports without a blocking branch lookup", async () => {
		const user = userEvent.setup();
		const onCreateProject = vi.fn(async () => undefined);
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project") });

		renderChooseFlow({ onCreateProject });
		await openSource(user, "Open a local folder");
		await user.click(await screen.findByRole("button", { name: "Submit setup" }));

		await waitFor(() =>
			expect(onCreateProject).toHaveBeenCalledWith({
				path: "/repo/project",
				asWorkspace: false,
				...PROJECT_AGENTS,
			}),
		);
		// The daemon resolves the base branch itself; the import must not
		// block on a branch lookup before submitting.
		expect(bridgeMocks.getRepositoryBranch).not.toHaveBeenCalled();
	});

	it("creates a local project straight away, without opening the sheet, when there is nothing to ask", async () => {
		settingsMocks.trackerIntakeEnabled = false;
		const user = userEvent.setup();
		const onCreateProject = vi.fn(async () => undefined);
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project") });

		renderChooseFlow({ onCreateProject });
		await openSource(user, "Open a local folder");

		await waitFor(() => expect(onCreateProject).toHaveBeenCalledWith({ path: "/repo/project", asWorkspace: false, ...PROJECT_AGENTS }));
		expect(onCreateProject).toHaveBeenCalledTimes(1);
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();
	});

	it("keeps the sheet up while settings load, then creates once they show nothing to ask", async () => {
		settingsMocks.trackerIntakeEnabled = false;
		settingsMocks.isLoading = true;
		const user = userEvent.setup();
		const onCreateProject = vi.fn(async () => undefined);
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project") });

		const view = renderChooseFlow({ onCreateProject });
		await openSource(user, "Open a local folder");

		// The wait is a visible sheet the user can back out of, not a bare backdrop.
		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/project");
		expect(onCreateProject).not.toHaveBeenCalled();

		settingsMocks.isLoading = false;
		view.rerender(
			<CreateProjectFlow mode="choose" {...noop} onCreateProject={onCreateProject}>
				{({ choosePath }) => <button onClick={choosePath}>New project</button>}
			</CreateProjectFlow>,
		);

		await waitFor(() => expect(onCreateProject).toHaveBeenCalledWith({ path: "/repo/project", asWorkspace: false, ...PROJECT_AGENTS }));
		expect(onCreateProject).toHaveBeenCalledTimes(1);
	});

	it("shows the sheet with the error after an automatic create fails, without retrying on its own", async () => {
		settingsMocks.trackerIntakeEnabled = false;
		const user = userEvent.setup();
		const onCreateProject = vi.fn().mockRejectedValue(new Error("disk full"));
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project") });

		renderChooseFlow({ onCreateProject });
		await openSource(user, "Open a local folder");

		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/project");
		expect(onCreateProject).toHaveBeenCalledTimes(1);
	});

	it("preserves the checked-out root branch when importing a workspace", async () => {
		const user = userEvent.setup();
		const onCreateProject = vi.fn(async () => undefined);
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		bridgeMocks.getRepositoryBranch.mockResolvedValue("main");
		bridgeMocks.scanImportFolder.mockResolvedValue({
			path: "/repo/project",
			repos: [{ ...okScan("/repo/project/app").repos[0], name: "app", relativePath: "app" }],
		});
		apiMocks.POST.mockResolvedValueOnce({
			data: {
				...projectValidation("/repo/project", {
					root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true },
					childRepos: [{
						repoPath: "/repo/project/app", isRepo: true, hasCommit: true, hasOrigin: true,
						isEmptyFolder: false, needsGitInit: false, requiredActions: [], blockingErrors: [],
					}],
				}),
				importKind: "workspace",
			},
		});

		renderChooseFlow({ onCreateProject });
		await openSource(user, "Open a workspace");
		await user.click(await screen.findByRole("button", { name: "Continue" }));
		await user.click(await screen.findByRole("button", { name: "Submit setup" }));

		await waitFor(() =>
			expect(onCreateProject).toHaveBeenCalledWith({
				path: "/repo/project",
				asWorkspace: true,
				defaultBranch: "main",
				...PROJECT_AGENTS,
			}),
		);
		expect(bridgeMocks.getRepositoryBranch).toHaveBeenCalledWith("/repo/project");
	});

	it("shows queued and running setup progress after continue is clicked", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		let resolveInit!: (value: unknown) => void;
		let resolveCommit!: (value: unknown) => void;
		let resolveRemote!: (value: unknown) => void;
		apiMocks.POST
			.mockResolvedValueOnce({
				data: projectValidation("/repo/project", {
					nextStep: "prepare_git",
					root: {
						isRepo: false,
						hasCommit: false,
						hasOrigin: false,
						needsGitInit: true,
						requiredActions: ["git_init", "git_commit", "create_remote_repository"],
					},
				}),
			})
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveInit = resolve;
				}),
			)
			.mockReturnValueOnce(new Promise((resolve) => {
				resolveCommit = resolve;
			}))
			.mockReturnValueOnce(new Promise((resolve) => {
				resolveRemote = resolve;
			}));

		render(
			<CreateProjectFlow mode="choose" {...noop}>
				{({ choosePath }) => <button onClick={choosePath}>New project</button>}
			</CreateProjectFlow>,
		);

		await openSource(user, "Open a local folder");
		const ownerInput = await screen.findByLabelText("Owner");
		await user.click(ownerInput);
		await user.click(await screen.findByRole("option", { name: "acme" }));
			await waitFor(() => expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeEnabled());
			await user.click(screen.getByRole("button", { name: "Create repository and continue" }));

		expect(await screen.findByText("Running project setup. Orchestrator is preparing this repository now.")).toBeInTheDocument();
		expect(screen.getAllByText("In progress")).toHaveLength(1);
		expect(screen.getAllByText("Queued")).toHaveLength(2);
		expect(apiMocks.POST).toHaveBeenCalledTimes(2);

		resolveInit({
			data: {
				events: [
					{ repoPath: "/repo/project", action: "git_init", state: "success" },
				],
				validation: projectValidation("/repo/project", {
					nextStep: "prepare_git",
					root: { isRepo: true, hasCommit: false, hasOrigin: false, requiredActions: ["git_commit", "create_remote_repository"] },
				}),
			},
		});
		await waitFor(() => expect(apiMocks.POST).toHaveBeenCalledTimes(3));
		expect(screen.getAllByText("Done")).toHaveLength(1);
		expect(screen.getAllByText("In progress")).toHaveLength(1);
		expect(screen.getAllByText("Queued")).toHaveLength(1);

		resolveCommit({
			data: {
				events: [{ repoPath: "/repo/project", action: "git_commit", state: "success" }],
				validation: projectValidation("/repo/project", {
					nextStep: "prepare_git",
					root: { isRepo: true, hasCommit: true, hasOrigin: false, requiredActions: ["create_remote_repository"] },
				}),
			},
		});
		await waitFor(() => expect(apiMocks.POST).toHaveBeenCalledTimes(4));
		expect(screen.getAllByText("Done")).toHaveLength(2);
		expect(screen.getAllByText("In progress")).toHaveLength(1);

		resolveRemote({
			data: {
				events: [{ repoPath: "/repo/project", action: "create_remote_repository", state: "success" }],
				validation: projectValidation("/repo/project"),
			},
		});

		expect((await screen.findByTestId("agent-sheet"))).toHaveAttribute("data-path", "/repo/project");
	});

	it("shows a failed preparation step and allows retry", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST
			.mockResolvedValueOnce({
				data: projectValidation("/repo/project", {
					nextStep: "prepare_git",
					root: {
						isRepo: false,
						hasCommit: false,
						hasOrigin: false,
						requiredActions: ["git_init", "git_commit", "create_remote_repository"],
					},
				}),
			})
			.mockResolvedValueOnce({
				data: {
					events: [{ repoPath: "/repo/project", action: "git_init", state: "success" }],
					validation: projectValidation("/repo/project", {
						nextStep: "prepare_git",
						root: { isRepo: true, hasCommit: false, hasOrigin: false, requiredActions: ["git_commit", "create_remote_repository"] },
					}),
				},
			})
			.mockResolvedValueOnce({
				data: {
					events: [
						{ repoPath: "/repo/project", action: "git_commit", state: "running" },
						{ repoPath: "/repo/project", action: "git_commit", state: "error", error: "commit hook failed" },
					],
					validation: projectValidation("/repo/project", {
						nextStep: "prepare_git",
						root: {
							hasOrigin: false,
							requiredActions: ["git_commit", "create_remote_repository"],
						},
					}),
				},
			})
			.mockResolvedValueOnce({
				data: {
					events: [{ repoPath: "/repo/project", action: "git_commit", state: "success" }],
					validation: projectValidation("/repo/project", {
						nextStep: "prepare_git",
						root: { isRepo: true, hasCommit: true, hasOrigin: false, requiredActions: ["create_remote_repository"] },
					}),
				},
			})
			.mockResolvedValueOnce({
				data: {
					events: [{ repoPath: "/repo/project", action: "create_remote_repository", state: "success" }],
					validation: projectValidation("/repo/project"),
				},
			});

		renderChooseFlow();
		await openSource(user, "Open a local folder");
		const ownerInput = await screen.findByLabelText("Owner");
		await user.click(ownerInput);
		await user.click(await screen.findByRole("option", { name: "acme" }));
			await waitFor(() => expect(screen.getByRole("button", { name: "Create repository and continue" })).toBeEnabled());
			await user.click(screen.getByRole("button", { name: "Create repository and continue" }));

		await waitFor(() => expect(useUiStore.getState().globalToast?.body).toBe("Orchestrator could not create the first commit in this folder."));
		expect(screen.getAllByText("Orchestrator could not create the first commit in this folder.").length).toBeGreaterThan(0);
		expect(screen.getByText("commit hook failed")).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("dialog", { name: "Prepare project" })).toHaveClass("modal-shake"));
		expect(screen.getAllByText("Done")).toHaveLength(1);
		expect(screen.getAllByText("Needs attention")).toHaveLength(1);
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
		expect(screen.queryByTestId("agent-sheet")).not.toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Retry" }));
		expect((await screen.findByTestId("agent-sheet"))).toHaveAttribute("data-path", "/repo/project");
		expect(apiMocks.POST).toHaveBeenCalledTimes(5);
		expect(apiMocks.POST.mock.calls[3]?.[1]).toMatchObject({
			body: { approvedActions: ["git_commit", "create_remote_repository"], stepwise: true },
		});
	});
});

	describe("CreateProjectFlow cloud offering", () => {
	it("hides the Cloud project source when the cloud gate is off", () => {
		cloudMocks.sessionStatus = "authenticated";
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		expect(screen.queryByRole("button", { name: "Cloud" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open a local folder" })).toBeInTheDocument();
	});

	it("shows the Cloud project source and sign-in prompt when the user is signed out", async () => {
		cloudMocks.cloudEnabled = true;
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByText(/sign in to Orchestrator Cloud to give each agent its own hosted sandbox/i)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Sign in to Orchestrator Cloud" }));
		expect(cloudMocks.signIn).toHaveBeenCalledOnce();
	});

	it("opens the Cloud sign-in flow directly from a home-page signal", async () => {
		cloudMocks.cloudEnabled = true;
		const view = render(<CreateProjectFlow mode="choose" sourceSignal={null} {...noop} />, { wrapper: CloudTestProviders });

		view.rerender(<CreateProjectFlow mode="choose" sourceSignal={{ source: "cloud", nonce: 1 }} {...noop} />);

		expect(await screen.findByText(/sign in to Orchestrator Cloud to give each agent its own hosted sandbox/i)).toBeInTheDocument();
	});

	it("asks Local or Cloud before showing any project sources", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		expect(screen.getByText("Where should agents work on this code?")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "On this computer" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Cloud" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open a local folder" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Import a repo" })).not.toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "On this computer" }));

		expect(screen.getByRole("button", { name: "Open a local folder" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Import a repo" })).toBeInTheDocument();
		// The outgoing step stays mounted while it fades out.
		await waitFor(() => expect(screen.queryByRole("button", { name: "Cloud" })).not.toBeInTheDocument());

		await user.click(screen.getByRole("button", { name: "Back" }));

		expect(screen.getByRole("button", { name: "Cloud" })).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole("button", { name: "Open a local folder" })).not.toBeInTheDocument());
	});

	it("shows the Orchestrator Cloud copy and its price badge on the experiment's new side", async () => {
		resetTileCopyBucketForTest(0);
		cloudMocks.cloudEnabled = true;
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		const tile = screen.getByTestId("placement-cloud");
		expect(tile).toHaveAttribute("data-cloud-tile-variant", "benefit");
		// Signed out, with the public free-hour read unreachable: the plan cloud starts on; never Pro.
		expect(tile).toHaveAccessibleName("Orchestrator Cloud, Starter");
		expect(tile).toHaveTextContent("Run agents in sandboxes");
		expect(within(tile).getByTestId("cloud-offer-badge")).toHaveTextContent("Starter");
		await waitFor(() => expect(placementEvents.shown).toHaveBeenCalledWith({ variant: "benefit", badge: "starter", signedIn: false }));

		await user.click(tile);
		expect(placementEvents.chosen).toHaveBeenCalledWith({ variant: "benefit", badge: "starter", signedIn: false }, "cloud");
		expect(placementEvents.backedOut).not.toHaveBeenCalled();
	});

	it("names the free hour on the badge when the deployment offers it, read signed out", async () => {
		resetTileCopyBucketForTest(0);
		cloudMocks.getPublicFreeCloud.mockResolvedValue({ enabled: true, minutesTotal: 60 });
		cloudMocks.cloudEnabled = true;
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await waitFor(() => expect(screen.getByTestId("placement-cloud")).toHaveAccessibleName("Orchestrator Cloud, 1 hour free"));
		expect(placementEvents.shown).toHaveBeenCalledTimes(1);
		expect(placementEvents.shown).toHaveBeenCalledWith({ variant: "benefit", badge: "free", signedIn: false });
	});

	it("keeps the earlier copy on the control side and counts leaving the step without a choice", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const user = userEvent.setup();
		const view = render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		const tile = screen.getByTestId("placement-cloud");
		expect(tile).toHaveAttribute("data-cloud-tile-variant", "control");
		expect(tile).toHaveAccessibleName("Cloud");
		expect(within(tile).queryByTestId("cloud-offer-badge")).not.toBeInTheDocument();
		await waitFor(() => expect(placementEvents.shown).toHaveBeenCalledWith({ variant: "control", badge: "none", signedIn: true }));

		// Choosing this computer is a choice, not backing out; Back shows the step again.
		await user.click(screen.getByRole("button", { name: "On this computer" }));
		expect(placementEvents.chosen).toHaveBeenCalledWith({ variant: "control", badge: "none", signedIn: true }, "local");
		await user.click(screen.getByRole("button", { name: "Back" }));
		await waitFor(() => expect(placementEvents.shown).toHaveBeenCalledTimes(2));

		view.unmount();
		expect(placementEvents.backedOut).toHaveBeenCalledTimes(1);
		expect(placementEvents.backedOut).toHaveBeenCalledWith({ variant: "control", badge: "none", signedIn: true });
	});

	it("waits for the cloud gate instead of flashing the local sources", () => {
		cloudMocks.gateLoading = true;
		cloudMocks.sessionStatus = "authenticated";
		const view = render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		expect(screen.queryByRole("button", { name: "Import a repo" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "On this computer" })).not.toBeInTheDocument();

		cloudMocks.gateLoading = false;
		cloudMocks.cloudEnabled = true;
		view.rerender(<CreateProjectFlow embedded mode="choose" {...noop} />);

		expect(screen.getByRole("button", { name: "On this computer" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Import a repo" })).not.toBeInTheDocument();
	});

	it("moves keyboard focus into the next step and back", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		screen.getByRole("button", { name: "On this computer" }).focus();
		await user.keyboard("{Enter}");
		await waitFor(() => expect(screen.getByRole("button", { name: "Import a repo" })).toHaveFocus());

		screen.getByRole("button", { name: "Back" }).focus();
		await user.keyboard("{Enter}");
		await waitFor(() => expect(screen.getByRole("button", { name: "On this computer" })).toHaveFocus());
	});

	it("names the local tile for remote machines when any are connected", () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		render(
			<CreateProjectFlow
				embedded
				mode="choose"
				remoteHosts={[{ hostId: "box-a", label: "Box A", url: "http://box-a:3011", status: "connected" }]}
				onSelectHost={vi.fn()}
				{...noop}
			/>,
			{ wrapper: CloudTestProviders },
		);

		expect(screen.getByRole("button", { name: "On your machines" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "On this computer" })).not.toBeInTheDocument();
	});

	it("starts with connecting a repository, with no project name or manual setup", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));

		expect(screen.getByRole("heading", { name: "Create cloud project" })).toBeInTheDocument();
		expect(await screen.findByRole("button", { name: /^Connect repository/ })).toBeInTheDocument();
		expect(screen.queryByLabelText("Project name")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Manually setup" })).not.toBeInTheDocument();
		expect(screen.queryByLabelText("GitHub PAT")).not.toBeInTheDocument();
		expect(githubDaemonMocks.listGitHubRepos).not.toHaveBeenCalled();
	});

	it("switches the cloud card between a project and a workspace", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByRole("tab", { name: "Project" })).toHaveAttribute("aria-selected", "true");
		await user.click(screen.getByRole("tab", { name: "Workspace" }));

		expect(screen.getByRole("heading", { name: "Create cloud workspace" })).toBeInTheDocument();
		expect(screen.getByLabelText("Workspace name")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Add a local folder" })).toBeDisabled();
		await user.click(screen.getByRole("tab", { name: "Project" }));
		expect(screen.getByRole("heading", { name: "Create cloud project" })).toBeInTheDocument();
	});

	it("keeps the cloud dialog open while a workspace folder uploads", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{ id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization", status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "" }],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "555", name: "api", fullName: "acme/api", htmlUrl: "https://github.com/acme/api", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "" }],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubRepository.mockResolvedValue({
			repository: { githubRepositoryId: "77", name: "notes", fullName: "acme/notes", htmlUrl: "https://github.com/acme/notes", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "" },
			created: true,
			pushPath: "/api/cloud/v1/orgs/org-1/github/git/acme/notes.git",
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "ws-1", config: { layout: "workspace" } } });
		bridgeMocks.chooseDirectory.mockResolvedValue("/Users/me/notes");
		bridgeMocks.scanImportFolder.mockResolvedValue({ path: "/Users/me/notes", repos: [] });
		let finishPush: (value: unknown) => void = () => undefined;
		bridgeMocks.pushFolderToRepository.mockReset().mockImplementation(() => new Promise((resolve) => { finishPush = resolve; }));
		const user = userEvent.setup();
		const openProject = vi.fn();
		const view = render(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow mode="choose" sourceSignal={null} {...noop} />
			</ShellProvider>,
			{ wrapper: CloudTestProviders },
		);
		view.rerender(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow mode="choose" sourceSignal={{ source: "cloud", nonce: 1 }} {...noop} />
			</ShellProvider>,
		);

		await user.click(await screen.findByRole("tab", { name: "Workspace" }));
		await user.type(screen.getByLabelText("Workspace name"), "Notes");
		await user.click(await screen.findByRole("button", { name: "Add a local folder" }));
		await user.click(await screen.findByRole("button", { name: "Create" }));
		await waitFor(() => expect(bridgeMocks.pushFolderToRepository).toHaveBeenCalledOnce());

		// The upload cannot be cancelled, so Escape leaves the dialog where it is.
		await user.keyboard("{Escape}");
		expect(screen.getByRole("heading", { name: "Create cloud workspace" })).toBeInTheDocument();

		finishPush({ status: "pushed", branch: "main", commit: "abc", source: "import" });
		await waitFor(() => expect(openProject).toHaveBeenCalledWith("ws-1"));
		expect(cloudMocks.createGitHubProject).toHaveBeenCalledOnce();
	});

	it("creates a project from a connected GitHub App repository", async () => {
		useSidebarOrderStore.getState().setProjectOrder(["existing-b", "existing-a", "cp-app-1"]);
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [
				{
					id: "inst-1",
					githubInstallationId: "100",
					accountLogin: "acme",
					accountType: "Organization",
					status: "active",
					repositorySelection: "all",
					syncStatus: "ready",
					createdAt: "",
					updatedAt: "",
				},
			],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [
				{
					githubRepositoryId: "555",
					name: "private-repo",
					fullName: "acme/private-repo",
					htmlUrl: "https://github.com/acme/private-repo",
					defaultBranch: "main",
					visibility: "private",
					isPrivate: true,
					isArchived: false,
					access: "write",
					grantedAt: "",
				},
			],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-app-1" } });
		const user = userEvent.setup();
		const openProject = vi.fn();
		render(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow embedded mode="choose" {...noop} />
			</ShellProvider>,
			{ wrapper: CloudTestProviders },
		);

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/private-repo/ }));
		// The picker already shows the repository; no second summary with its URL and branch.
		expect(screen.queryByText(/github\.com\/acme\/private-repo/)).not.toBeInTheDocument();
		// Only harnesses connected for cloud are offered, with a way to connect more.
		await user.click(await screen.findByLabelText("Worker agent"));
		expect(screen.getByRole("option", { name: /Claude Code/ })).toBeInTheDocument();
		expect(screen.queryByRole("option", { name: /Codex/ })).not.toBeInTheDocument();
		expect(screen.getByRole("option", { name: "Manage agent connections…" })).toBeInTheDocument();
		expect(screen.queryByRole("option", { name: "Manage agents…" })).not.toBeInTheDocument();
		await user.keyboard("{Escape}");
		await user.click(await screen.findByRole("button", { name: "Create" }));

		// The App path authorizes by repository id and never sends a repo URL or a
		// desktop-held token.
		await waitFor(() =>
			expect(cloudMocks.createGitHubProject).toHaveBeenCalledWith("org-1", {
				githubRepositoryId: "555",
				displayName: "private-repo",
				config: {
					worker: { agent: "claude-code" },
					orchestrator: { agent: "claude-code" },
				},
			}),
		);
		// Like a local project, the new cloud project opens onto its board.
		await waitFor(() => expect(openProject).toHaveBeenCalledWith("cp-app-1"));
		expect(useSidebarOrderStore.getState().projectOrder).toEqual(["cp-app-1", "existing-b", "existing-a"]);
	});

	it("opens the existing project when the repository already has one, with no conflict error", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [
				{
					id: "inst-1",
					githubInstallationId: "100",
					accountLogin: "acme",
					accountType: "Organization",
					status: "active",
					repositorySelection: "all",
					syncStatus: "ready",
					createdAt: "",
					updatedAt: "",
				},
			],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [
				{
					githubRepositoryId: "555",
					name: "private-repo",
					fullName: "acme/private-repo",
					htmlUrl: "https://github.com/acme/private-repo",
					defaultBranch: "main",
					visibility: "private",
					isPrivate: true,
					isArchived: false,
					access: "write",
					grantedAt: "",
				},
			],
			page: { hasMore: false },
		});
		// The control plane rejects a second project for a repository that already
		// has one, with the typed `project_repository_exists` conflict.
		cloudMocks.createGitHubProject.mockRejectedValue(
			new CloudCpError("a project already exists for this repository in this organization", {
				status: 409,
				code: "project_repository_exists",
			}),
		);
		// The project that already exists is discoverable by its GitHub repo id.
		cloudMocks.listProjects.mockResolvedValue({
			items: [
				{
					id: "cp-existing",
					orgId: "org-1",
					displayName: "private-repo",
					repositoryUrl: "https://github.com/acme/private-repo",
					defaultBranch: "main",
					githubRepositoryId: "555",
					config: {},
					createdAt: "",
					updatedAt: "",
				},
			],
			page: { hasMore: false },
		});
		const user = userEvent.setup();
		const openProject = vi.fn();
		render(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow embedded mode="choose" {...noop} />
			</ShellProvider>,
			{ wrapper: CloudTestProviders },
		);

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/private-repo/ }));
		await user.click(await screen.findByRole("button", { name: "Create" }));

		// Rather than surface the conflict as an error, the flow opens the project
		// that already backs this repository, and says that is what happened.
		await waitFor(() =>
			expect(cloudMocks.listProjects).toHaveBeenCalledWith("org-1", expect.objectContaining({ limit: 100 })),
		);
		await waitFor(() => expect(openProject).toHaveBeenCalledWith("cp-existing"));
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Project already added",
			body: "This repository already has a cloud project, so it was opened instead.",
		});
		expect(screen.queryByText(/already exists/i)).not.toBeInTheDocument();
		expect(screen.queryByText(/conflicts with an existing record/i)).not.toBeInTheDocument();
	});

	it("makes the person's own orchestrator on a used repository in Orchestrator V2", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [
				{
					id: "inst-1",
					githubInstallationId: "100",
					accountLogin: "acme",
					accountType: "Organization",
					status: "active",
					repositorySelection: "all",
					syncStatus: "ready",
					createdAt: "",
					updatedAt: "",
				},
			],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [
				{
					githubRepositoryId: "555",
					name: "r".repeat(70),
					fullName: "acme/private-repo",
					htmlUrl: "https://github.com/acme/private-repo",
					defaultBranch: "main",
					visibility: "private",
					isPrivate: true,
					isArchived: false,
					access: "write",
					grantedAt: "",
				},
			],
			page: { hasMore: false },
		});
		// The control plane rejects a second project for a repository that already
		// has one, with the typed `project_repository_exists` conflict.
		cloudMocks.createGitHubProject.mockRejectedValue(
			new CloudCpError("a project already exists for this repository in this organization", {
				status: 409,
				code: "project_repository_exists",
			}),
		);
		settingsMocks.orchestratorMode = "v2";
		cloudMocks.createOrchestrator
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockRejectedValueOnce(new CloudCpError("taken", { status: 409, code: "orchestrator_name_taken" }))
			.mockResolvedValueOnce({ project: { id: "cp-own", config: {} } });
		cloudMocks.addProjectRepository.mockResolvedValue({ project: { id: "cp-own", config: {} }, repositories: [] });
		const user = userEvent.setup();
		const openProject = vi.fn();
		render(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow embedded mode="choose" {...noop} />
			</ShellProvider>,
			{ wrapper: CloudTestProviders },
		);

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/private-repo/ }));
		await user.click(await screen.findByRole("button", { name: "Create" }));
		await screen.findByText("Failed to fetch");
		await user.click(screen.getByRole("button", { name: "Create" }));

		await waitFor(() => expect(openProject).toHaveBeenCalledWith("cp-own"));
		expect(cloudMocks.createOrchestrator.mock.calls.map(([, body]) => body.name)).toEqual(["r".repeat(64), "r".repeat(64), `${"r".repeat(62)} 2`]);
		const [lost, resent, numbered] = cloudMocks.createOrchestrator.mock.calls;
		expect(resent).toEqual(lost);
		expect(numbered?.[2].idempotencyKey).not.toBe(lost?.[2].idempotencyKey);
		expect(cloudMocks.createOrchestrator.mock.lastCall?.[1].config).not.toHaveProperty("repos");
		expect(cloudMocks.addProjectRepository).toHaveBeenCalledWith("org-1", "cp-own", "555");
		expect(openProject).toHaveBeenCalledOnce();
	});

	it("says where the existing cloud project is when the conflicting project cannot be found", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "private-repo", fullName: "acme/private-repo",
				htmlUrl: "https://github.com/acme/private-repo", defaultBranch: "main", visibility: "private",
				isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockRejectedValue(
			new CloudCpError("a project already exists for this repository in this organization", {
				status: 409,
				code: "project_repository_exists",
			}),
		);
		cloudMocks.listProjects.mockResolvedValue({ items: [], page: { hasMore: false } });
		const user = userEvent.setup();
		const openProject = vi.fn();
		render(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow embedded mode="choose" {...noop} />
			</ShellProvider>,
			{ wrapper: CloudTestProviders },
		);

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/private-repo/ }));
		await user.click(await screen.findByRole("button", { name: "Create" }));

		expect(await screen.findByText("This repository already has a cloud project. Open it from the sidebar.")).toBeInTheDocument();
		expect(openProject).not.toHaveBeenCalled();
	});

	it("resolves the conflicting project by exact repo path, not a substring of a sibling", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [
				{
					id: "inst-1",
					githubInstallationId: "100",
					accountLogin: "acme",
					accountType: "Organization",
					status: "active",
					repositorySelection: "all",
					syncStatus: "ready",
					createdAt: "",
					updatedAt: "",
				},
			],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [
				{
					githubRepositoryId: "555",
					name: "private-repo",
					fullName: "acme/private-repo",
					htmlUrl: "https://github.com/acme/private-repo",
					defaultBranch: "main",
					visibility: "private",
					isPrivate: true,
					isArchived: false,
					access: "write",
					grantedAt: "",
				},
			],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockRejectedValue(
			new CloudCpError("a project already exists for this repository in this organization", {
				status: 409,
				code: "project_repository_exists",
			}),
		);
		// Legacy projects (no stored githubRepositoryId) must be matched by their
		// exact owner/name path. A sibling whose name is a superstring is listed
		// first to prove the match is not a loose substring.
		cloudMocks.listProjects.mockResolvedValue({
			items: [
				{
					id: "cp-sibling",
					orgId: "org-1",
					displayName: "private-repo-two",
					repositoryUrl: "https://github.com/acme/private-repo-two",
					defaultBranch: "main",
					config: {},
					createdAt: "",
					updatedAt: "",
				},
				{
					id: "cp-existing",
					orgId: "org-1",
					displayName: "private-repo",
					repositoryUrl: "https://github.com/acme/private-repo.git",
					defaultBranch: "main",
					config: {},
					createdAt: "",
					updatedAt: "",
				},
			],
			page: { hasMore: false },
		});
		const user = userEvent.setup();
		const openProject = vi.fn();
		render(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow embedded mode="choose" {...noop} />
			</ShellProvider>,
			{ wrapper: CloudTestProviders },
		);

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/private-repo/ }));
		await user.click(await screen.findByRole("button", { name: "Create" }));

		await waitFor(() => expect(openProject).toHaveBeenCalledWith("cp-existing"));
		expect(openProject).not.toHaveBeenCalledWith("cp-sibling");
	});

	it("offers GitHub reconnection after repositories are connected", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({ installations: [{
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
		}] });
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});
		cloudMocks.startGitHubInstallation.mockResolvedValue({ installationUrl: "https://github.com/apps/ao/installations/new", expiresAt: "" });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		const reconnect = await screen.findByRole("button", { name: "Reconnect GitHub" });
		await user.click(reconnect);
		await waitFor(() => expect(cloudMocks.startGitHubInstallation).toHaveBeenCalledWith("org-1", expect.anything()));
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://github.com/apps/ao/installations/new"));
	});

	it("asks to authorize GitHub again, beside the other repositories, when a connection's authorization ended", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const personal = {
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "User",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
		};
		const team = {
			id: "inst-2", githubInstallationId: "200", accountLogin: "OrchestratorInc", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			userAuthorizationRequired: true,
		};
		// The personal connection's updatedAt moves on every read (a background re-sync); only the team flag ends the flow.
		let reads = 0;
		let readsAfterBrowser = -1;
		cloudMocks.listGitHubInstallations.mockImplementation(async () => {
			reads += 1;
			if (readsAfterBrowser >= 0) readsAfterBrowser += 1;
			// A read that fails while waiting says nothing about the browser flow.
			if (readsAfterBrowser === 1) throw new Error("control plane unavailable");
			const authorized = readsAfterBrowser >= 3;
			return {
				installations: [
					{ ...personal, updatedAt: String(reads) },
					authorized ? { ...team, userAuthorizationRequired: undefined, updatedAt: String(reads) } : team,
				],
			};
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});
		cloudMocks.startGitHubInstallation.mockResolvedValue({ installationUrl: "https://github.com/login/oauth/authorize?client_id=ao", expiresAt: "" });
		bridgeMocks.openExternal.mockImplementation(async () => {
			readsAfterBrowser = 0;
		});
		const user = useTimedUser();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		const authorize = await screen.findByRole("button", { name: "Authorize GitHub" });
		expect(screen.queryByRole("button", { name: "Reconnect GitHub" })).not.toBeInTheDocument();
		expect(screen.getByText("Your GitHub authorization for OrchestratorInc ended. Authorize GitHub again to see its repositories.")).toBeInTheDocument();
		expect(screen.getByRole("combobox", { name: "Select a repository" })).toBeInTheDocument();

		await user.click(authorize);
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://github.com/login/oauth/authorize?client_id=ao"));
		expect(await screen.findByText("Authorize GitHub in the browser, then return here.")).toBeInTheDocument();
		await act(() => vi.advanceTimersByTimeAsync(0));
		for (let i = 0; i < 3; i++) {
			await act(() => vi.advanceTimersByTimeAsync(2_500));
		}
		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledWith("org-1", "inst-2", expect.anything()));
		expect(cloudMocks.syncGitHubInstallation).not.toHaveBeenCalledWith("org-1", "inst-1", expect.anything());
		expect(await screen.findByRole("button", { name: "Reconnect GitHub" })).toBeInTheDocument();
	});

	it("turns the connect card into Authorize GitHub when the only connection waits on the authorization", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({ installations: [{
			id: "inst-2", githubInstallationId: "200", accountLogin: "OrchestratorInc", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			userAuthorizationRequired: true,
		}] });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		const card = await screen.findByRole("button", { name: /^Authorize GitHub/ });
		expect(card).toHaveTextContent("Your GitHub authorization for OrchestratorInc ended. Authorize GitHub again to see its repositories.");
		expect(screen.queryByRole("button", { name: /^Connect repository/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Reconnect GitHub" })).not.toBeInTheDocument();
	});

	it("keeps Authorize GitHub reachable when the connection waiting on it is not ready, and says what to do once", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({ installations: [{
			id: "inst-2", githubInstallationId: "200", accountLogin: "OrchestratorInc", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "retry", createdAt: "", updatedAt: "",
			userAuthorizationRequired: true,
		}] });
		cloudMocks.startGitHubInstallation.mockResolvedValue({ installationUrl: "https://github.com/login/oauth/authorize?client_id=ao", expiresAt: "" });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		const card = await screen.findByRole("button", { name: /^Authorize GitHub/ });
		expect(card).toBeEnabled();
		await user.click(card);
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://github.com/login/oauth/authorize?client_id=ao"));
		await waitFor(() => expect(screen.getAllByText("Authorize GitHub in the browser, then return here.")).toHaveLength(1));
		expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
	});

	it("follows a connection that lost its authorization after the picker read it", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const personal = {
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "User",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
		};
		const team = { ...personal, id: "inst-2", githubInstallationId: "200", accountLogin: "OrchestratorInc", accountType: "Organization" };
		// Team loses its authorization after the picker's read; personal's moving updatedAt must not end the flow.
		let reads = 0;
		let readsAfterStart = -1;
		cloudMocks.startGitHubInstallation.mockImplementation(async () => {
			readsAfterStart = 0;
			return { installationUrl: "https://github.com/login/oauth/authorize?client_id=ao", expiresAt: "" };
		});
		cloudMocks.listGitHubInstallations.mockImplementation(async () => {
			reads += 1;
			if (readsAfterStart >= 0) readsAfterStart += 1;
			const flagged = readsAfterStart >= 1 && readsAfterStart < 4;
			const authorizedAgain = readsAfterStart >= 4;
			return {
				installations: [
					{ ...personal, updatedAt: String(reads) },
					flagged ? { ...team, userAuthorizationRequired: true } : { ...team, updatedAt: authorizedAgain ? String(reads) : "" },
				],
			};
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});
		const user = useTimedUser();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		await user.click(await screen.findByRole("button", { name: "Reconnect GitHub" }));
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://github.com/login/oauth/authorize?client_id=ao"));
		await act(() => vi.advanceTimersByTimeAsync(0));
		for (let i = 0; i < 3; i++) {
			await act(() => vi.advanceTimersByTimeAsync(2_500));
		}
		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledWith("org-1", "inst-2", expect.anything()));
		expect(cloudMocks.syncGitHubInstallation).not.toHaveBeenCalledWith("org-1", "inst-1", expect.anything());
	});

	it("retries a failed read after starting, then ends on the connection that was authorized", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const personal = {
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "User",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
		};
		const team = { ...personal, id: "inst-2", githubInstallationId: "200", accountLogin: "OrchestratorInc", accountType: "Organization" };
		// First read after start fails; team is authorized before the first poll; personal's updatedAt keeps moving.
		let reads = 0;
		let readsAfterStart = -1;
		let readsBeforeBrowser = -1;
		bridgeMocks.openExternal.mockImplementation(async () => {
			readsBeforeBrowser = readsAfterStart;
		});
		cloudMocks.startGitHubInstallation.mockImplementation(async () => {
			readsAfterStart = 0;
			return { installationUrl: "https://github.com/login/oauth/authorize?client_id=ao", expiresAt: "" };
		});
		cloudMocks.listGitHubInstallations.mockImplementation(async () => {
			reads += 1;
			if (readsAfterStart >= 0) readsAfterStart += 1;
			if (readsAfterStart === 1) throw new CloudCpError("service unavailable", { status: 503 });
			const flagged = readsAfterStart === 2;
			const authorizedAgain = readsAfterStart >= 3;
			return {
				installations: [
					{ ...personal, updatedAt: String(reads) },
					flagged ? { ...team, userAuthorizationRequired: true } : { ...team, updatedAt: authorizedAgain ? String(reads) : "" },
				],
			};
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});
		const user = useTimedUser();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		await user.click(await screen.findByRole("button", { name: "Reconnect GitHub" }));
		await waitFor(() => expect(cloudMocks.startGitHubInstallation).toHaveBeenCalled());
		await act(() => vi.advanceTimersByTimeAsync(0));
		// When the connect read itself gets the 503 (not a background refetch), it waits
		// 1s before retrying.
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://github.com/login/oauth/authorize?client_id=ao"));
		await act(() => vi.advanceTimersByTimeAsync(0));
		await act(() => vi.advanceTimersByTimeAsync(2_500));
		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledWith("org-1", "inst-2", expect.anything()));
		expect(readsBeforeBrowser).toBe(2);
		expect(cloudMocks.syncGitHubInstallation).not.toHaveBeenCalledWith("org-1", "inst-1", expect.anything());
		expect(screen.queryByText("AO Cloud ran into a problem. Retry in a moment.")).not.toBeInTheDocument();
	});

	it("stops without opening the browser when the read after starting keeps failing", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const team = {
			id: "inst-2", githubInstallationId: "200", accountLogin: "OrchestratorInc", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
		};
		let started = false;
		cloudMocks.startGitHubInstallation.mockImplementation(async () => {
			started = true;
			return { installationUrl: "https://github.com/login/oauth/authorize?client_id=ao", expiresAt: "" };
		});
		cloudMocks.listGitHubInstallations.mockImplementation(async () => {
			if (started) throw new CloudCpError("service unavailable", { status: 503 });
			return { installations: [team] };
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});
		const user = useTimedUser();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(screen.getByRole("button", { name: "Connect more repositories" }));
		await waitFor(() => expect(cloudMocks.startGitHubInstallation).toHaveBeenCalled());
		await act(() => vi.advanceTimersByTimeAsync(0));
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		expect(await screen.findByText("AO Cloud ran into a problem. Retry in a moment.")).toBeInTheDocument();
		expect(bridgeMocks.openExternal).not.toHaveBeenCalled();
		expect(cloudMocks.syncGitHubInstallation).not.toHaveBeenCalled();
	});

	it("shows repositories from every GitHub App page in the picker", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		const repository = (name: string) => ({
			githubRepositoryId: name, name, fullName: `acme/${name}`, htmlUrl: `https://github.com/acme/${name}`,
			defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
		});
		cloudMocks.listGitHubRepositories.mockImplementation(async (_orgId: string, query?: { cursor?: string }) =>
			query?.cursor === "second"
				? { items: [repository("two")], page: { hasMore: false } }
				: { items: [repository("one")], page: { hasMore: true, nextCursor: "second" } },
		);
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		expect(screen.getByRole("listbox", { name: "Select a repository" })).toHaveClass("max-h-72");
		expect(await screen.findByRole("option", { name: "acme/one" })).toBeInTheDocument();
		expect(await screen.findByRole("option", { name: "acme/two" })).toBeInTheDocument();
	});

	it("allows wheel scrolling in the repository picker inside the project modal", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: Array.from({ length: 40 }, (_, index) => ({
				githubRepositoryId: String(index), name: `repo-${index}`, fullName: `acme/repo-${index}`,
				htmlUrl: `https://github.com/acme/repo-${index}`, defaultBranch: "main",
				visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			})),
			page: { hasMore: false },
		});
		const user = userEvent.setup();
		render(
			<CreateProjectFlow mode="choose" {...noop}>
				{({ choosePath }) => <button onClick={choosePath}>New project</button>}
			</CreateProjectFlow>,
			{ wrapper: CloudTestProviders },
		);
		await user.click(screen.getByRole("button", { name: "New project" }));
		await user.click(await screen.findByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		const list = screen.getByRole("listbox", { name: "Select a repository" });
		const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
		list.dispatchEvent(wheel);
		expect(wheel.defaultPrevented).toBe(false);
	});

	it("starts the GitHub App installation in the browser and never handles a secret", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({ installations: [] });
		cloudMocks.startGitHubInstallation.mockResolvedValue({
			installationUrl: "https://github.com/apps/ao/installations/new",
			expiresAt: "",
		});
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		const connect = await screen.findByRole("button", { name: /^Connect repository/ });
		await user.click(connect);

		// The control plane builds the install URL; the desktop only opens it. No
		// GitHub client secret or desktop OAuth exchange is ever involved.
		await waitFor(() => expect(cloudMocks.startGitHubInstallation).toHaveBeenCalledWith("org-1", expect.anything()));
		await waitFor(() =>
			expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://github.com/apps/ao/installations/new"),
		);
		expect(bridgeMocks.connectProviderAuth).not.toHaveBeenCalled();
	});

	it("syncs the installation after connect, before reading repositories", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const pendingInstallation = {
			id: "inst-1",
			githubInstallationId: "100",
			accountLogin: "acme",
			accountType: "Organization",
			status: "active",
			repositorySelection: "all",
			syncStatus: "pending",
			createdAt: "",
			updatedAt: "",
		};
		// The mount read shows no installation (so the connect button renders);
		// the first poll after the browser flow sees the newly active one, still
		// at sync_status=pending with no repository grants — exactly the state
		// that used to render the empty "Configure repositories" picker.
		cloudMocks.listGitHubInstallations
			.mockResolvedValueOnce({ installations: [] })
			.mockResolvedValueOnce({ installations: [] })
			.mockResolvedValueOnce({ installations: [pendingInstallation] })
			.mockResolvedValue({ installations: [{ ...pendingInstallation, syncStatus: "ready" }] });
		let resolveSync!: (value: { installation: typeof pendingInstallation }) => void;
		cloudMocks.syncGitHubInstallation.mockReturnValue(new Promise((resolve) => { resolveSync = resolve; }));
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app", cloneUrl: "https://github.com/acme/app.git", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});
		const user = useTimedUser();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		const connect = await screen.findByRole("button", { name: /^Connect repository/ });
		await user.click(connect);
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalled());
		await act(() => vi.advanceTimersByTimeAsync(0));
		// The first poll happens after the 2.5s sleep.
		await act(() => vi.advanceTimersByTimeAsync(2_500));

		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledWith("org-1", "inst-1", expect.anything()));
		expect(cloudMocks.listGitHubRepositories).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Configure repositories" })).not.toBeInTheDocument();

		await act(async () => resolveSync({ installation: { ...pendingInstallation, syncStatus: "ready" } }));
		expect(await screen.findByRole("combobox", { name: "Select a repository" })).toBeInTheDocument();
		await user.click(screen.getByRole("combobox", { name: "Select a repository" }));
		expect(screen.getByRole("option", { name: /acme\/app/ })).toBeInTheDocument();
	});

	it("does not expose an empty repository picker while a mounted installation is still syncing", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const installation = {
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "pending", createdAt: "", updatedAt: "",
		};
		cloudMocks.listGitHubInstallations
			.mockResolvedValueOnce({ installations: [installation] })
			.mockResolvedValue({ installations: [{ ...installation, syncStatus: "ready" }] });
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app", cloneUrl: "https://github.com/acme/app.git", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});

		const user = useTimedUser(true);
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		expect((await screen.findAllByText("Loading repositories...")).length).toBeGreaterThan(0);
		expect(cloudMocks.listGitHubRepositories).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Configure repositories" })).not.toBeInTheDocument();
		await act(() => vi.advanceTimersByTimeAsync(2_500));
		await waitFor(() => expect(cloudMocks.listGitHubRepositories).toHaveBeenCalled());
		await user.click(screen.getByRole("combobox", { name: "Select a repository" }));
		expect(await screen.findByRole("option", { name: /acme\/app/ })).toBeInTheDocument();
	});

	it("offers repository sync retry for a failed installation loaded on mount", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "retry", lastError: "temporary failure", createdAt: "", updatedAt: "",
			}],
		});

		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		expect(await screen.findByText("Failed to load repositories.")).toBeInTheDocument();
		expect(cloudMocks.listGitHubRepositories).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Configure repositories" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledWith("org-1", "inst-1"));
		expect(cloudMocks.startGitHubInstallation).not.toHaveBeenCalled();
	});

	it("keeps ready repositories usable while retrying a different failed installation", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const base = {
			githubInstallationId: "100", accountLogin: "acme", accountType: "Organization", status: "active",
			repositorySelection: "all", createdAt: "", updatedAt: "",
		};
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [
				{ ...base, id: "inst-pending", syncStatus: "pending" },
				{ ...base, id: "inst-ready", syncStatus: "ready" },
				{ ...base, id: "inst-failed", syncStatus: "retry", lastError: "temporary failure" },
			],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app", cloneUrl: "https://github.com/acme/app.git", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});

		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		await waitFor(() => expect(cloudMocks.listGitHubRepositories).toHaveBeenCalled());
		await user.click(screen.getByRole("combobox", { name: "Select a repository" }));
		expect(await screen.findByRole("option", { name: /acme\/app/ })).toBeInTheDocument();
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledWith("org-1", "inst-failed"));
		expect(cloudMocks.syncGitHubInstallation).not.toHaveBeenCalledWith("org-1", "inst-pending");
	});

	it("does not show Configure repositories while another installation is still syncing", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const base = {
			githubInstallationId: "100", accountLogin: "acme", accountType: "Organization", status: "active",
			repositorySelection: "all", createdAt: "", updatedAt: "",
		};
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [
				{ ...base, id: "inst-ready", syncStatus: "ready" },
				{ ...base, id: "inst-pending", syncStatus: "pending" },
			],
		});

		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));

		expect((await screen.findAllByText("Loading repositories...")).length).toBeGreaterThan(0);
		expect(screen.queryByRole("button", { name: "Configure repositories" })).not.toBeInTheDocument();
	});

	it("keeps the durable installation and offers sync retry when the immediate sync fails", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const installation = {
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "retry", createdAt: "", updatedAt: "",
		};
		cloudMocks.listGitHubInstallations
			.mockResolvedValueOnce({ installations: [] })
			.mockResolvedValueOnce({ installations: [] })
			.mockResolvedValue({ installations: [installation] });
		cloudMocks.syncGitHubInstallation.mockRejectedValueOnce(new Error("GitHub repository sync failed"));

		const user = useTimedUser();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("button", { name: /^Connect repository/ }));
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalled());
		await act(() => vi.advanceTimersByTimeAsync(0));
		await act(() => vi.advanceTimersByTimeAsync(2_500));

		expect(await screen.findByRole("alert")).toHaveTextContent("GitHub repository sync failed");
		expect(screen.queryByRole("button", { name: /^Connect repository/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Configure repositories" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledTimes(2));
		expect(cloudMocks.startGitHubInstallation).toHaveBeenCalledTimes(1);
	});

	it("connects more repositories from the repository dropdown", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "selected", syncStatus: "ready", createdAt: "", updatedAt: "before",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.startGitHubInstallation.mockResolvedValue({ installationUrl: "https://github.com/apps/ao/installations/new", expiresAt: "" });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		// No separate "Add repository" link that reads like adding one to the project.
		expect(screen.queryByRole("button", { name: "Add repository" })).not.toBeInTheDocument();
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(screen.getByRole("button", { name: "Connect more repositories" }));

		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://github.com/apps/ao/installations/new"));
	});

	it("shows a newly connected repository right after Connect more repositories", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const installation = (updatedAt: string) => ({
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
			status: "active", repositorySelection: "selected", syncStatus: "ready", createdAt: "", updatedAt,
		});
		const repository = (name: string) => ({
			githubRepositoryId: name, name, fullName: `acme/${name}`, htmlUrl: `https://github.com/acme/${name}`,
			defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
		});
		// GitHub returns from the browser: the installation record changes but is
		// still "ready", and the new grant is only listed once synced.
		let returnedFromGitHub = false;
		let synced = false;
		cloudMocks.listGitHubInstallations.mockImplementation(async () => ({ installations: [installation(returnedFromGitHub ? "after" : "before")] }));
		cloudMocks.startGitHubInstallation.mockImplementation(async () => {
			returnedFromGitHub = true;
			return { installationUrl: "https://github.com/apps/ao/installations/new", expiresAt: "" };
		});
		cloudMocks.syncGitHubInstallation.mockImplementation(async () => {
			synced = true;
			return { installation: installation("after") };
		});
		cloudMocks.listGitHubRepositories.mockImplementation(async () => ({
			items: synced ? [repository("app"), repository("new-repo")] : [repository("app")],
			page: { hasMore: false },
		}));
		const user = useTimedUser();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(screen.getByRole("button", { name: "Connect more repositories" }));
		await waitFor(() => expect(bridgeMocks.openExternal).toHaveBeenCalled());
		await act(() => vi.advanceTimersByTimeAsync(0));
		await act(() => vi.advanceTimersByTimeAsync(2_500));

		await waitFor(() => expect(cloudMocks.syncGitHubInstallation).toHaveBeenCalledWith("org-1", "inst-1", expect.anything()));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		expect(await screen.findByRole("option", { name: "acme/new-repo" })).toBeInTheDocument();
	});

	it("offers Connect repository when GitHub is connected but shares no repositories", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "selected", syncStatus: "ready", createdAt: "", updatedAt: "before",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({ items: [], page: { hasMore: false } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(await screen.findByRole("button", { name: /^Connect repository/ })).toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: "Select a repository" })).not.toBeInTheDocument();
	});

	it("offers coder templates only when new sessions will run on coder", async () => {
		// The deployment offers coder, but its default (and the user's choice) is another provider.
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = false;
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-1" } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/app/ }));

		expect(await screen.findByLabelText("Worker agent")).toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: "Template" })).not.toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Workspace name prefix" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		expect(cloudMocks.createGitHubProject.mock.calls[0][1].config).not.toHaveProperty("coder");
	});

	describe("offering gates", () => {
		async function openCloudRepo() {
			cloudMocks.cloudEnabled = true;
			cloudMocks.sessionStatus = "authenticated";
			cloudMocks.listGitHubInstallations.mockResolvedValue({
				installations: [{
					id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
					status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
				}],
			});
			cloudMocks.listGitHubRepositories.mockResolvedValue({
				items: [{
					githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
					defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
				}],
				page: { hasMore: false },
			});
			cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-1" } });
			const user = userEvent.setup();
			render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
			await user.click(screen.getByRole("button", { name: "Cloud" }));
			await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
			await user.click(await screen.findByRole("option", { name: /acme\/app/ }));
			await screen.findByLabelText("Worker agent");
			return user;
		}

		it("a B2C org sees no sandbox choice, template picker or workspace prefix", async () => {
			cloudMocks.providers = ["freestyle"];
			cloudMocks.orgCoderConfig = { baseUrl: "https://coder.acme.test" };
			cloudMocks.coderTemplates = [{ id: "tpl-1", name: "dev-kit", displayName: "Dev kit" }];
			const user = await openCloudRepo();
			expect(screen.queryByRole("combobox", { name: "Sandbox" })).not.toBeInTheDocument();
			expect(screen.queryByRole("combobox", { name: "Template" })).not.toBeInTheDocument();
			expect(screen.queryByRole("textbox", { name: "Workspace name prefix" })).not.toBeInTheDocument();
			expect(screen.queryByText(/Coder/)).not.toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Create" }));
			await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
			const config = cloudMocks.createGitHubProject.mock.calls[0][1].config;
			expect(config).not.toHaveProperty("coder");
			expect(config).not.toHaveProperty("sandboxProvider");
			// A Freestyle project opens on its orchestrator, already starting.
			await waitFor(() => expect(useUiStore.getState().autoStartOrchestratorProjectIds.has("cp-1")).toBe(true));
		});

		it("a B2B org gets the template picker without a sandbox choice", async () => {
			cloudMocks.providers = ["coder"];
			cloudMocks.coderTemplates = [{ id: "tpl-1", name: "dev-kit", displayName: "Dev kit" }];
			await openCloudRepo();
			expect(screen.getByRole("combobox", { name: "Template" })).toBeInTheDocument();
			expect(screen.queryByRole("combobox", { name: "Sandbox" })).not.toBeInTheDocument();
		});

		it("an org on both gets no sandbox choice and creates on its Settings default", async () => {
			cloudMocks.providers = ["freestyle", "coder"];
			cloudMocks.coderTemplates = [{ id: "tpl-1", name: "dev-kit", displayName: "Dev kit" }];
			const user = await openCloudRepo();
			expect(screen.queryByRole("combobox", { name: "Sandbox" })).not.toBeInTheDocument();
			expect(screen.queryByRole("combobox", { name: "Template" })).not.toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Create" }));
			await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
			const config = cloudMocks.createGitHubProject.mock.calls[0][1].config;
			expect(config.sandboxProvider).toBe("freestyle");
			expect(config).not.toHaveProperty("coder");
		});

		it("an org on both whose Settings default is Coder gets the template picker and creates on Coder", async () => {
			cloudMocks.providers = ["freestyle", "coder"];
			cloudMocks.coderDefault = true;
			cloudMocks.coderTemplates = [{ id: "tpl-1", name: "dev-kit", displayName: "Dev kit" }];
			const user = await openCloudRepo();
			expect(screen.queryByRole("combobox", { name: "Sandbox" })).not.toBeInTheDocument();
			await user.click(await screen.findByRole("combobox", { name: "Template" }));
			await user.click(await screen.findByRole("option", { name: "Dev kit" }));
			await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
			await user.click(screen.getByRole("button", { name: "Create" }));
			await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
			const config = cloudMocks.createGitHubProject.mock.calls[0][1].config;
			expect(config.sandboxProvider).toBe("coder");
			expect(config.coder.templateId).toBe("tpl-1");
			// A Coder project opens on its board; nothing starts on its own.
			expect(useUiStore.getState().autoStartOrchestratorProjectIds.has("cp-1")).toBe(false);
		});
	});

	it("requires choosing a coder template before the project can be created", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = true;
		cloudMocks.coderTemplates = [
			{ id: "tpl-devkit", name: "dev-kit", displayName: "Team dev-kit", description: "", parameters: [] },
		];
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-1" } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/app/ }));

		// A ready harness fills the agent fields, but create stays blocked until a
		// template is chosen (there is no implicit organization default).
		await screen.findByLabelText("Worker agent");
		expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();

		await user.click(screen.getByRole("combobox", { name: "Template" }));
		await user.click(await screen.findByRole("option", { name: "Team dev-kit" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		expect(cloudMocks.createGitHubProject.mock.calls[0][1].config.coder.templateId).toBe("tpl-devkit");
	});

	it("sends an optional Coder workspace name prefix and blocks create while it is invalid", async () => {
		cloudMocks.orgCoderConfig = { baseUrl: "https://coder.acme.example.com" };
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = true;
		cloudMocks.coderTemplates = [
			{ id: "tpl-devkit", name: "dev-kit", displayName: "Team dev-kit", description: "", parameters: [] },
		];
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-1" } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/app/ }));
		await user.click(await screen.findByRole("combobox", { name: "Template" }));
		await user.click(await screen.findByRole("option", { name: "Team dev-kit" }));
		await screen.findByLabelText("Worker agent");

		const prefix = screen.getByRole("textbox", { name: "Workspace name prefix" });
		expect(prefix).toHaveAttribute("placeholder", "app");
		expect(screen.getByText("Coder workspaces are named <prefix>-o-<id> / <prefix>-w-<word>-<id>. Leave empty to use the project name.")).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());

		for (const invalid of ["Team", "team-", "te--am", "1team"]) {
			await user.clear(prefix);
			await user.type(prefix, invalid);
			expect(screen.getByRole("alert")).toHaveTextContent("Use up to 20 lowercase letters, numbers, or hyphens");
			expect(prefix).toHaveAttribute("aria-invalid", "true");
			expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
		}

		await user.clear(prefix);
		await user.type(prefix, "acme-dev");
		await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		expect(cloudMocks.createGitHubProject.mock.calls[0][1].config.coder).toEqual({
			templateId: "tpl-devkit",
			workspaceNamePrefix: "acme-dev",
		});
	});

	it("hides the Coder workspace name prefix for an org without its own Coder", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = true;
		cloudMocks.coderTemplates = [
			{ id: "tpl-ao", name: "dev-kit", displayName: "AO dev-kit", description: "", parameters: [] },
		];
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-1" } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/app/ }));
		await user.click(await screen.findByRole("combobox", { name: "Template" }));
		await user.click(await screen.findByRole("option", { name: "AO dev-kit" }));
		await screen.findByLabelText("Worker agent");

		expect(screen.queryByRole("textbox", { name: "Workspace name prefix" })).not.toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		expect(cloudMocks.createGitHubProject.mock.calls[0][1].config.coder).toEqual({ templateId: "tpl-ao" });
	});

	it("lists the chosen template's options and sends only the values changed from default", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = true;
		cloudMocks.coderTemplates = [
			{ id: "tpl-devkit", name: "dev-kit", displayName: "Team dev-kit", description: "", parameters: [] },
		];
		cloudMocks.getCoderTemplateParameters.mockResolvedValue({
			parameters: [
				{ name: "region", displayName: "Region", type: "string", mutable: false, required: false, defaultValue: "eu" },
				{ name: "docker", displayName: "Docker", type: "bool", mutable: true, required: false, defaultValue: "true" },
				{ name: "disk_gb", displayName: "Disk (GB)", type: "number", mutable: true, required: true, defaultValue: "50" },
			],
		});
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-1" } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/app/ }));
		await screen.findByLabelText("Worker agent");
		// No section before a template is chosen.
		expect(screen.queryByText("Template options")).not.toBeInTheDocument();

		await user.click(screen.getByRole("combobox", { name: "Template" }));
		await user.click(await screen.findByRole("option", { name: "Team dev-kit" }));
		expect(await screen.findByText("Template options")).toBeInTheDocument();
		expect(cloudMocks.getCoderTemplateParameters).toHaveBeenCalledWith("org-1", "tpl-devkit", expect.anything());

		// Defaults prefill; only the edited field is sent.
		expect(screen.getByRole("textbox", { name: "Region" })).toHaveValue("eu");
		const disk = screen.getByRole("spinbutton", { name: /Disk \(GB\)/ });
		expect(disk).toHaveValue(50);
		await user.clear(disk);
		await user.type(disk, "120");

		await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		expect(cloudMocks.createGitHubProject.mock.calls[0][1].config.coder).toEqual({
			templateId: "tpl-devkit",
			parameters: { disk_gb: "120" },
		});
	});

	it("omits the Coder workspace name prefix when left empty", async () => {
		cloudMocks.orgCoderConfig = { baseUrl: "https://coder.acme.example.com" };
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = true;
		cloudMocks.coderTemplates = [
			{ id: "tpl-devkit", name: "dev-kit", displayName: "Team dev-kit", description: "", parameters: [] },
		];
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-1" } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/app/ }));
		await user.click(await screen.findByRole("combobox", { name: "Template" }));
		await user.click(await screen.findByRole("option", { name: "Team dev-kit" }));
		await screen.findByLabelText("Worker agent");
		expect(screen.getByRole("textbox", { name: "Workspace name prefix" })).toHaveValue("");
		await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		expect(cloudMocks.createGitHubProject.mock.calls[0][1].config.coder).toEqual({ templateId: "tpl-devkit" });
	});

	it("adds additional repositories, on any sandbox, as config.repos", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({ installations: [{
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
		}] });
		const repository = (id: string, name: string) => ({
			githubRepositoryId: id, name, fullName: `acme/${name}`, htmlUrl: `https://github.com/acme/${name}`,
			defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [repository("1", "alice"), repository("2", "11x"), repository("3", "voice-calling-ai")],
			page: { hasMore: false },
		});
		cloudMocks.createGitHubProject.mockResolvedValue({ project: { id: "cp-multi" } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/alice/ }));
		expect(screen.getByText("Additional repositories")).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Add a repository" }));
		// The main repository is not offered again.
		expect(screen.queryByRole("option", { name: /acme\/alice/ })).not.toBeInTheDocument();
		await user.click(await screen.findByRole("option", { name: /acme\/11x/ }));
		await user.click(screen.getByRole("button", { name: "Add a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/voice-calling-ai/ }));
		// Each additional repository shows the folder it checks out into beside the main one.
		expect(screen.getByText("../11x")).toBeInTheDocument();
		expect(screen.getByText("../voice-calling-ai")).toBeInTheDocument();

		await user.click(await screen.findByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		expect(cloudMocks.createGitHubProject.mock.calls[0][1]).toEqual({
			githubRepositoryId: "1",
			displayName: "alice",
			config: {
				worker: { agent: "claude-code" },
				orchestrator: { agent: "claude-code" },
				repos: [{ url: "https://github.com/acme/11x" }, { url: "https://github.com/acme/voice-calling-ai" }],
			},
		});
	});

	it("swaps an additional repository with the main one", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listGitHubInstallations.mockResolvedValue({ installations: [{
			id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
		}] });
		const repository = (id: string, name: string) => ({
			githubRepositoryId: id, name, fullName: `acme/${name}`, htmlUrl: `https://github.com/acme/${name}`,
			defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({ items: [repository("1", "alice"), repository("2", "11x")], page: { hasMore: false } });
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/alice/ }));
		await user.click(screen.getByRole("button", { name: "Add a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/11x/ }));
		await user.click(screen.getByRole("button", { name: "Make main" }));
		await user.click(await screen.findByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createGitHubProject).toHaveBeenCalled());
		const body = cloudMocks.createGitHubProject.mock.calls[0][1];
		expect(body.githubRepositoryId).toBe("2");
		expect(body.config.repos).toEqual([{ url: "https://github.com/acme/alice" }]);
	});

	it("creates a project without a repository, with no GitHub connection needed", async () => {
		useSidebarOrderStore.getState().setProjectOrder(["existing-b", "existing-a"]);
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = true;
		cloudMocks.providers = ["coder"];
		cloudMocks.coderTemplates = [{ id: "tpl-1", name: "dev-kit", displayName: "Dev kit" }];
		cloudMocks.createStandaloneProject.mockResolvedValue({ project: { id: "cp-standalone" } });
		const user = userEvent.setup();
		const openProject = vi.fn();
		render(
			<ShellProvider value={{ openProject } as unknown as ShellContextValue}>
				<CreateProjectFlow embedded mode="choose" {...noop} />
			</ShellProvider>,
			{ wrapper: CloudTestProviders },
		);
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("button", { name: "Start without a repo" }));
		expect(screen.queryByRole("button", { name: /^Connect repository/ })).not.toBeInTheDocument();
		await user.type(screen.getByLabelText("Project name"), "Platform template");
		await user.click(await screen.findByRole("combobox", { name: "Template" }));
		await user.click(await screen.findByRole("option", { name: "Dev kit" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
		await user.click(screen.getByRole("button", { name: "Create" }));
		await waitFor(() => expect(cloudMocks.createStandaloneProject).toHaveBeenCalled());
		const [orgId, body] = cloudMocks.createStandaloneProject.mock.calls[0];
		expect(orgId).toBe("org-1");
		expect(body.displayName).toBe("Platform template");
		expect(body.config).toMatchObject({ worker: { agent: "claude-code" }, coder: { templateId: "tpl-1" } });
		expect(body.config).not.toHaveProperty("repos");
		expect(cloudMocks.createGitHubProject).not.toHaveBeenCalled();
		await waitFor(() => expect(openProject).toHaveBeenCalledWith("cp-standalone"));
		expect(useSidebarOrderStore.getState().projectOrder).toEqual(["cp-standalone", "existing-b", "existing-a"]);
	});

	it("does not offer additional coder session repositories in the Coder dev-kit rows", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.coderAvailable = true;
		cloudMocks.coderDefault = true;
		const existing = {
			id: "inst-existing", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
			status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "before",
		};
		cloudMocks.listGitHubInstallations.mockResolvedValue({ installations: [existing] });
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{ githubRepositoryId: "repo-1", name: "app", fullName: "acme/app", htmlUrl: "https://github.com/acme/app", cloneUrl: "https://github.com/acme/app.git", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, isDisabled: false }],
			page: { hasMore: false },
		});

		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/app/ }));
		// The template still applies, but additional session repositories are hidden for now.
		expect(await screen.findByRole("combobox", { name: "Template" })).toBeInTheDocument();
		// The old Coder-only extra-repository carousel stays hidden; additional
		// repositories are a project setting on every sandbox now.
		expect(screen.queryByRole("button", { name: "Add another repository" })).not.toBeInTheDocument();
		expect(cloudMocks.startGitHubInstallation).not.toHaveBeenCalled();
	});

	it("points to Agents settings when no cloud harness is logged in", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		cloudMocks.listUserProviderConnections.mockResolvedValue({ providerConnections: [] });
		cloudMocks.listGitHubInstallations.mockResolvedValue({
			installations: [{
				id: "inst-1", githubInstallationId: "100", accountLogin: "acme", accountType: "Organization",
				status: "active", repositorySelection: "all", syncStatus: "ready", createdAt: "", updatedAt: "",
			}],
		});
		cloudMocks.listGitHubRepositories.mockResolvedValue({
			items: [{
				githubRepositoryId: "555", name: "web-app", fullName: "acme/web-app", htmlUrl: "https://github.com/acme/web-app",
				defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "",
			}],
			page: { hasMore: false },
		});
		const originalOpenGlobalSettings = useUiStore.getState().openGlobalSettings;
		const openGlobalSettings = vi.fn();
		useUiStore.setState({ openGlobalSettings });
		onTestFinished(() => useUiStore.setState({ openGlobalSettings: originalOpenGlobalSettings }));
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(await screen.findByRole("combobox", { name: "Select a repository" }));
		await user.click(await screen.findByRole("option", { name: /acme\/web-app/ }));

		expect(await screen.findByText(/No harness is logged in for cloud yet/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Go to Agents settings" }));
		expect(openGlobalSettings).toHaveBeenCalledWith("harness", { harnessView: "cloud", preserveProject: true });
	});

	it("returns from GitHub setup to the Local or Cloud choice", async () => {
		cloudMocks.cloudEnabled = true;
		cloudMocks.sessionStatus = "authenticated";
		const user = userEvent.setup();
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });

		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(screen.getByRole("button", { name: "Back" }));

		expect(screen.getByRole("button", { name: "On this computer" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Cloud" })).toBeInTheDocument();
	});

});
