import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { useState, type ComponentProps, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreateProjectFlow, type CloneProjectInput, type CreateProjectInput } from "./CreateProjectFlow";
import { useUiStore } from "../stores/ui-store";
import { useSidebarOrderStore } from "../stores/sidebar-order-store";
import { TooltipProvider } from "./ui/tooltip";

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
	saveGitHubPAT: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../lib/github-daemon", () => ({
	getGitHubStatus: githubDaemonMocks.getGitHubStatus,
	listGitHubRepos: githubDaemonMocks.listGitHubRepos,
	saveGitHubPAT: githubDaemonMocks.saveGitHubPAT,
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
			ready: true,
			loaded: true,
			isLoading: false,
		};
	},
}));

const placementEvents = vi.hoisted(() => ({ shown: vi.fn(), chosen: vi.fn(), backedOut: vi.fn() }));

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

const settingsMocks = vi.hoisted(() => ({ trackerIntakeEnabled: true, isLoading: false }));
// Intake is on by default so the sheet opens and these tests keep exercising
// the sheet path; the no-intake tests below turn it off to see the skipped dialog.
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({
		settings: settingsMocks.isLoading ? undefined : { trackerIntakeEnabled: settingsMocks.trackerIntakeEnabled },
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
	cloudMocks.createGitHubProject.mockReset().mockResolvedValue({ project: { id: "cp-app" } });
	cloudMocks.createGitHubRepository.mockReset();
	bridgeMocks.pushFolderToRepository.mockReset();
	cloudMocks.createStandaloneProject.mockReset().mockResolvedValue({ project: { id: "cp-standalone" } });
	cloudMocks.getCoderTemplateParameters.mockReset().mockResolvedValue({ parameters: [] });
	githubDaemonMocks.getGitHubStatus.mockReset().mockResolvedValue({ connected: false });
	githubDaemonMocks.listGitHubRepos.mockReset().mockResolvedValue({ repos: [] });
	githubDaemonMocks.saveGitHubPAT.mockReset().mockResolvedValue(undefined);
	cloudMocks.signIn.mockReset();
	window.localStorage.clear();
	useUiStore.setState({ globalToast: null, globalToasts: [], projectCreationPending: false, autoStartOrchestratorProjectIds: new Set() });
});

describe("project import without network access", () => {
	it("ignores old clone requests and accepts a local folder afterwards", async () => {
		const onCloneProject = vi.fn();
		const props = { ...noop, mode: "choose" as const, onCloneProject };
		const { rerender } = render(<CreateProjectFlow {...props} sourceSignal={null} />);
		rerender(<CreateProjectFlow {...props} sourceSignal={{ source: "clone", nonce: 1, remoteUrl: "https://blocked.invalid/example.git" }} />);
		expect(screen.queryByTestId("clone-dialog")).not.toBeInTheDocument();
		expect(onCloneProject).not.toHaveBeenCalled();
		expect(apiMocks.POST).not.toHaveBeenCalled();
		expect(bridgeMocks.chooseDirectory).not.toHaveBeenCalled();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project", { root: { hasOrigin: false } }) });
		rerender(<CreateProjectFlow {...props} sourceSignal={{ source: "local", nonce: 2 }} />);
		expect(await screen.findByTestId("agent-sheet")).toHaveAttribute("data-path", "/repo/project");
		expect(bridgeMocks.checkGitHubRepositoryAvailability).not.toHaveBeenCalled();
		expect(bridgeMocks.getGitHubLogin).not.toHaveBeenCalled();
		expect(bridgeMocks.openExternal).not.toHaveBeenCalled();
	});

	it("leaves the local picker available when the user cancels", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue(null);
		renderChooseFlow();
		await openSource(user, "Open a local folder");
		await waitFor(() => expect(bridgeMocks.chooseDirectory).toHaveBeenCalledOnce());
		expect(screen.getByRole("button", { name: "Open a workspace" })).toBeEnabled();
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

	it("excludes clone and remote account actions in the source picker", async () => {
		const user = userEvent.setup();
		renderChooseFlow();
		await user.click(screen.getByRole("button", { name: "New project" }));
		expect(await screen.findByRole("button", { name: "Open a local folder" })).toBeEnabled();
		expect(screen.getByRole("button", { name: "Open a workspace" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: /Import a repo|GitHub|Cloud/ })).not.toBeInTheDocument();
		expect(bridgeMocks.connectProviderAuth).not.toHaveBeenCalled();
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
					requiredActions: ["git_init", "git_commit"],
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
				root: { isRepo: false, hasCommit: false, hasOrigin: false, needsGitInit: true, requiredActions: ["git_init", "git_commit"] },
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

	it("presents local Git preparation without creating a remote", async () => {
		const user = userEvent.setup();
		bridgeMocks.chooseDirectory.mockResolvedValue("/repo/project");
		apiMocks.POST.mockResolvedValueOnce({ data: projectValidation("/repo/project", {
			nextStep: "prepare_git",
			root: { hasCommit: false, hasOrigin: false, requiredActions: ["git_commit"] },
		}) });
		renderChooseFlow();
		await openSource(user, "Open a local folder");
		expect(await screen.findByRole("dialog", { name: "Prepare project" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
		expect(screen.queryByLabelText("Owner")).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Repository name")).not.toBeInTheDocument();
		expect(bridgeMocks.checkGitHubRepositoryAvailability).not.toHaveBeenCalled();
		expect(apiMocks.POST).toHaveBeenCalledTimes(1);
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
		apiMocks.POST
			.mockResolvedValueOnce({
				data: projectValidation("/repo/project", {
					nextStep: "prepare_git",
					root: {
						isRepo: false,
						hasCommit: false,
						hasOrigin: false,
						needsGitInit: true,
						requiredActions: ["git_init", "git_commit"],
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
			}));

		render(
			<CreateProjectFlow mode="choose" {...noop}>
				{({ choosePath }) => <button onClick={choosePath}>New project</button>}
			</CreateProjectFlow>,
		);

		await openSource(user, "Open a local folder");
		await user.click(screen.getByRole("button", { name: "Continue" }));

		expect(await screen.findByText("Running project setup. Orchestrator is preparing this repository now.")).toBeInTheDocument();
		expect(screen.getAllByText("In progress")).toHaveLength(1);
		expect(screen.getAllByText("Queued")).toHaveLength(1);
		expect(apiMocks.POST).toHaveBeenCalledTimes(2);

		resolveInit({
			data: {
				events: [
					{ repoPath: "/repo/project", action: "git_init", state: "success" },
				],
				validation: projectValidation("/repo/project", {
					nextStep: "prepare_git",
					root: { isRepo: true, hasCommit: false, hasOrigin: false, requiredActions: ["git_commit"] },
				}),
			},
		});
		await waitFor(() => expect(apiMocks.POST).toHaveBeenCalledTimes(3));
		expect(screen.getAllByText("Done")).toHaveLength(1);
		expect(screen.getAllByText("In progress")).toHaveLength(1);
		expect(screen.queryByText("Queued")).not.toBeInTheDocument();

		resolveCommit({
			data: {
				events: [{ repoPath: "/repo/project", action: "git_commit", state: "success" }],
				validation: projectValidation("/repo/project", { root: { hasOrigin: false } }),
			},
		});
		expect(apiMocks.POST.mock.calls[2]?.[1]).toMatchObject({ body: { approvedActions: ["git_init", "git_commit"], stepwise: true } });
		expect(bridgeMocks.checkGitHubRepositoryAvailability).not.toHaveBeenCalled();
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
						requiredActions: ["git_init", "git_commit"],
					},
				}),
			})
			.mockResolvedValueOnce({
				data: {
					events: [{ repoPath: "/repo/project", action: "git_init", state: "success" }],
					validation: projectValidation("/repo/project", {
						nextStep: "prepare_git",
						root: { isRepo: true, hasCommit: false, hasOrigin: false, requiredActions: ["git_commit"] },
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
							requiredActions: ["git_commit"],
						},
					}),
				},
			})
			.mockResolvedValueOnce({
				data: {
					events: [{ repoPath: "/repo/project", action: "git_commit", state: "success" }],
					validation: projectValidation("/repo/project", { root: { hasOrigin: false } }),
				},
			});
		renderChooseFlow();
		await openSource(user, "Open a local folder");
		await user.click(screen.getByRole("button", { name: "Continue" }));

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
		expect(apiMocks.POST).toHaveBeenCalledTimes(4);
		expect(apiMocks.POST.mock.calls[3]?.[1]).toMatchObject({
			body: { approvedActions: ["git_commit"], stepwise: true },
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

	it("keeps cloud projects inaccessible even with saved account state", () => {
		cloudMocks.sessionStatus = "authenticated";
		render(<CreateProjectFlow embedded mode="choose" {...noop} />, { wrapper: CloudTestProviders });
		expect(screen.getByRole("button", { name: "Open a workspace" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: /Cloud|Connect a repository|Import a repo/ })).not.toBeInTheDocument();
		expect(cloudMocks.startGitHubInstallation).not.toHaveBeenCalled();
		expect(cloudMocks.createProject).not.toHaveBeenCalled();
		expect(cloudMocks.signIn).not.toHaveBeenCalled();
	});
});
