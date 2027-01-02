import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import type { FirstRunPromptAction } from "../lib/experiments";
import { apiErrorException } from "../lib/api-error-exception";
import { AppLink } from "./AppLink";
import { useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import {
	CheckCircle2,
	CircleDashed,
	ChevronRight,
	Cloud,
	Folder,
	FolderClosed,
	Folders,
	GitBranch,
	GitFork,
	Globe,
	Laptop,
	LoaderCircle,
	Lock,
	MessageSquarePlus,
	XCircle,
} from "@/components/app-icons";
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { components } from "../../api/schema";
import type { ImportFolderScan } from "../../preload";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { SearchablePicker } from "./SearchablePicker";
import { CloudAdditionalReposEditor } from "./CloudAdditionalReposEditor";
import {
	CloudAgentSetupStep,
	CloudCoderSetupFields,
	CloudCreateKindTabs,
	CloudGitHubConnectCard,
	CloudGitHubConnectionStatus,
	type CloudCreateKind,
	useCloudCoderSetup,
	useCloudGitHubAppConnection,
	useFinishCloudProjectCreate,
	useReportBusy,
} from "./CloudProjectSetup";
import { CloudWorkspaceCard } from "./CloudWorkspaceCard";
import { additionalReposProblem, canonicalGitHubUrl, sameRepository } from "../lib/cloud-project-repos";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useProjectAgentDefaults } from "../hooks/useAgentReadinessQuery";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { useSettings } from "../hooks/useSettings";
import type { ProjectAgentDefaults } from "../lib/agent-select-options";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { type CloneProgress, usePreparedClone } from "../hooks/usePreparedClone";
import { clientForSessionHost } from "../lib/host-clients";
import { cloudProjectsQueryKey } from "../hooks/useWorkspaceQuery";
import { apiClient, apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { aoBridge } from "../lib/bridge";
import { ipcErrorMessage } from "../lib/ipc-error-message";
import { CloudCpError, type CloudCpCreateOrchestratorRequest, type CloudCpProject } from "../lib/cloud-cp";
import { CODER_PROVIDER, ORCHESTRATORS_FEATURE } from "../lib/cloud-offering";
import { createOrchestratorOnUsedRepository } from "../lib/used-repository";
import { nextBotColor } from "../lib/bot-palette";
import { useCloudSession } from "../lib/cloud-session";
import { cloudOfferBadgeLabel, useCloudOffer } from "../lib/cloud-free";
import { reportProjectPlacementBackedOut, reportProjectPlacementChosen, reportProjectPlacementShown } from "../lib/cloud-telemetry";
import { placementCloudCopy, useCloudTileCopyVariant } from "../lib/cloud-tile-experiment";
import { useUiStore } from "../stores/ui-store";
import { useShellMaybe } from "../lib/shell-context";
import {
	onboardingFieldHintClass,
	onboardingFooterActionsClass,
	onboardingFormLabelClass,
	onboardingPanelBodyClass,
	onboardingPanelClass,
	onboardingPanelDescriptionClass,
	onboardingPanelTitleClass,
} from "../lib/onboarding-ui";
import { cn } from "../lib/utils";
import type { ProjectKind } from "../types/workspace";
import { CreateProjectAgentSheet, type CreateProjectSetup } from "./CreateProjectAgentSheet";
import { RemoteDirectoryPicker } from "./RemoteDirectoryPicker";
import { GitHubSetupPanel, WithGitHubState } from "./FirstRunSteps";
import { GitHubIcon } from "./GitHubIcon";
import CloneRepositoryDialog, { type CloneRepositoryDetails, type CloneRepositorySelection } from "./CloneRepositoryDialog";
import { PathRow } from "./PathRow";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Pressable } from "./ui/pressable";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";
import { EASE_OUT, MOTION_S } from "@/lib/motion";
import { gitPreparationErrorText } from "@/lib/git-preparation-error";

export type CreateProjectInput = {
	path: string;
	asWorkspace?: boolean;
	defaultBranch?: string;
	clonePreparationId?: string;
} & ProjectAgentDefaults & CreateProjectSetup;
export type CloneProjectInput = Pick<CloneRepositorySelection, "remoteUrl" | "destinationParent"> &
	ProjectAgentDefaults & CreateProjectSetup;

const LAST_CLONE_DESTINATION_KEY = "ao.clone.lastDestinationParent";
const LAST_IMPORT_REMOTE_URL_KEY = "ao.import.lastRemoteUrl";
const GIT_PREPARATION_ACTIONS = ["git_init", "git_commit", "create_remote_repository", "set_remote"] as const;
const GIT_ACTION_LABELS: Record<string, string> = {
	git_init: "Git initialization", git_commit: "Initial commit", create_remote_repository: "Create remote repository", set_remote: "Remote setup",
};
type ImportValidationResult = components["schemas"]["ImportValidationResult"];
type GitPreparationEvent = components["schemas"]["GitPreparationEvent"];
type ProjectImportStep = "blocked" | "prepare_git";
type CreateProjectView = "source" | "clone" | "folder" | ProjectImportStep | null;
type CreateProjectViewAction =
	| { type: "open"; view: Exclude<CreateProjectView, null> }
	| { type: "close"; view: Exclude<CreateProjectView, null> }
	| { type: "closeProjectImport" };
type DisplayImportRepo = ImportFolderScan["repos"][number] & {
	requiredActions: string[];
	blockingErrors: string[];
	isRepo?: boolean;
	hasCommit?: boolean;
	hasOrigin?: boolean;
};
type ProjectGitHubRepository = { owner: string; name: string; private: boolean };
type GitHubOwner = { login: string; avatarUrl: string };
type GitHubRepositoryAvailability = { state: "idle" | "checking" | "available" | "unavailable"; message?: string };

type CreateProjectFlowMode = ProjectKind | "choose";
type ProjectSource = "clone" | "local" | "workspace";

/** Where the new project should live: on this machine or in AO Cloud. */
type ProjectOffering = "local" | "cloud";
type RemoteBrowseRequest = { kind: ProjectKind; preserveCurrentDialog: boolean } | { kind: "clone_destination" };

function initialCloneDetails(hostId?: string): CloneRepositoryDetails {
	return {
		remoteUrl: "",
		destinationParent: hostId ? "" :
			typeof window === "undefined" ? "~/ao/projects" : (window.localStorage.getItem(LAST_CLONE_DESTINATION_KEY) || "~/ao/projects"),
	};
}

function createProjectViewReducer(state: CreateProjectView, action: CreateProjectViewAction): CreateProjectView {
	if (action.type === "open") return action.view;
	if (action.type === "closeProjectImport") return state === "blocked" || state === "prepare_git" ? null : state;
	return state === action.view ? null : state;
}

// Shared create-project flow. The daemon owner determines the folder picker,
// Git preparation, and agent catalog; the screens stay the same.
export function CreateProjectFlow({
	children,
	connected = true,
	droppedPath,
	onDroppedPathHandled,
	embedded = false,
	existingProjectNames = [],
	existingProjectPaths = [],
	idleLabel,
	hostId,
	hostLabel,
	remoteHosts = [],
	initialOpen = false,
	mode = "single_repo",
	onCreateProject,
	onInitializeProject,
	onCreateStandaloneAgent,
	firstRunClone = false,
	onFirstRunDismiss,
	onFirstRunProgress,
	onActiveChange,
	onDismiss,
	onOpenExistingProject,
	onSelectHost,
	openSignal,
	sourceSignal,
}: {
	children?: (state: { choosePath: () => void; disabled: boolean; error: string | null; label: string }) => ReactNode;
	connected?: boolean;
	existingProjectNames?: readonly string[];
	existingProjectPaths?: readonly string[];
	// A folder was dropped on the app window (ShellLayout owns the global
	// listener). Mirrors openSignal but carries a path: skips straight to the
	// mode picker with the native OS dialog step skipped.
	droppedPath?: { path: string; nonce: number } | null;
	/** Called once per drop this flow takes, so its owner can clear the request. */
	onDroppedPathHandled?: (nonce: number) => void;
	// When true, render the Workspace/Project chooser inline (start page) instead
	// of behind a trigger + dialog. Folder validation + agent sheet stay modal.
	embedded?: boolean;
	idleLabel?: string;
	hostId?: string;
	hostLabel?: string;
	remoteHosts?: readonly RemoteHost[];
	initialOpen?: boolean;
	mode?: CreateProjectFlowMode;
	onCloneProject?: (input: CloneProjectInput) => Promise<void>;
	onCreateProject: (input: CreateProjectInput) => Promise<void>;
	onInitializeProject: (path: string) => Promise<void>;
	onCreateStandaloneAgent?: () => void;
	firstRunClone?: boolean;
	onFirstRunDismiss?: (action: Exclude<FirstRunPromptAction, "clone">) => void;
	onFirstRunProgress?: () => void;
	onActiveChange?: (active: boolean) => void;
	onDismiss?: () => void;
	onOpenExistingProject?: (path: string) => void | Promise<void>;
	onSelectHost?: (hostId?: string) => void;
	// Monotonic counter: each new value opens the flow programmatically (the ⌘N
	// "no project in scope" fallback). Lets the shortcut reuse the sidebar's own
	// create-project flow instead of a separate delegating component.
	openSignal?: number;
	// Home-page action cards: each new nonce jumps straight to its source.
	sourceSignal?: { source: ProjectSource | "cloud"; nonce: number; remoteUrl?: string } | null;
}) {
	const { t } = useTranslation();
	const resolvedIdleLabel = idleLabel ?? t("createProject.newProject");
	const [error, setError] = useState<string | null>(null);
	const [activeView, dispatchView] = useReducer(createProjectViewReducer, initialOpen ? "source" : null);
	const modePickerOpen = activeView === "source";
	const cloneDialogOpen = activeView === "clone";
	const [cloneDetails, setCloneDetails] = useState<CloneRepositoryDetails>(() => initialCloneDetails(hostId));
	const [cloneSelection, setCloneSelection] = useState<CloneRepositorySelection | null>(null);
	const [cloneActivity, setCloneActivity] = useState<"cloning" | "validating" | null>(null);
	const [cloneProgress, setCloneProgress] = useState<CloneProgress | null>(null);
	const [cloneRegistrationFailed, setCloneRegistrationFailed] = useState(false);
	const preparedClone = usePreparedClone(hostId);
	const [remoteBrowse, setRemoteBrowse] = useState<RemoteBrowseRequest | null>(null);
	const folderPickerOpen = activeView === "folder";
	const [childTransitioning, setChildTransitioning] = useState(false);
	const [selectedKind, setSelectedKind] = useState<ProjectKind>(mode === "workspace" ? "workspace" : "single_repo");
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [validationScan, setValidationScan] = useState<ImportFolderScan | null>(null);
	const [projectValidation, setProjectValidation] = useState<ImportValidationResult | null>(null);
	const projectImportStep = activeView === "blocked" || activeView === "prepare_git" ? activeView : null;
	const [projectPrepEvents, setProjectPrepEvents] = useState<GitPreparationEvent[]>([]);
	const [projectApprovedActions, setProjectApprovedActions] = useState<string[]>([]);
	const [projectRemoteUrl, setProjectRemoteUrl] = useState("");
	const [projectGitHubRepo, setProjectGitHubRepo] = useState<ProjectGitHubRepository | null>(null);
	const [projectImportShake, setProjectImportShake] = useState(false);
	const [isChoosingPath, setIsChoosingPath] = useState(false);
	const [isCreating, setIsCreating] = useState(false);
	// A cloud card is creating (a workspace may be uploading folders for
	// minutes); its dialog stays open until it ends.
	const [cloudCreating, setCloudCreating] = useState(false);
	const [isInitializing, setIsInitializing] = useState(false);
	const [isPreparingGit, setIsPreparingGit] = useState(false);
	const [repositorySetup, setRepositorySetup] = useState<"NOT_A_GIT_REPO" | "PROJECT_UNBORN" | null>(null);
	const [repositorySetupWarning, setRepositorySetupWarning] = useState<string | null>(null);
	// A path that arrived via droppedPath, staged until the user confirms
	// Workspace vs Project. Consumed exactly once by openFolderStep.
	const [pendingDropPath, setPendingDropPath] = useState<string | null>(null);

	// Cloud is exposed as another project source. Creating one still requires
	// authentication, but discovery stays alongside clone/folder/workspace.
	const { cloudEnabled, loading: cloudGateLoading } = useCloudGate();
	const { status: cloudSessionStatus, signIn: cloudSignIn } = useCloudSession();
	const cloudAvailable = cloudEnabled && cloudSessionStatus === "authenticated";
	const [offering, setOffering] = useState<ProjectOffering>("local");
	// Whether the user already answered "Local or Cloud?" by picking Local.
	// Lives here so backing out of a local sub-step returns to the local list.
	const [localChosen, setLocalChosen] = useState(false);

	const hasModePicker = mode === "choose";
	const projectImportOpen = projectImportStep !== null && projectValidation !== null;
	const folderDialogOpen = folderPickerOpen && validationScan !== null;
	const isBusy = isChoosingPath || isCreating || isInitializing || isPreparingGit || preparedClone.isCleaning;
	const flowActive = activeView !== null || selectedPath !== null || childTransitioning || isBusy || cloudCreating || remoteBrowse !== null || repositorySetup !== null;
	useEffect(() => {
		onActiveChange?.(flowActive);
	}, [flowActive, onActiveChange]);
	// Refresh agent checks while the flow is open so the project starts on the
	// best agent this machine (or host) has right now, not a stale snapshot.
	const loadAgentDefaults = useProjectAgentDefaults(
		(embedded || activeView !== null || selectedPath !== null) && connected,
		hostId,
	);
	const { settings: flowSettings, isLoading: settingsLoading } = useSettings(hostId);
	const intakeVisible = !!flowSettings?.trackerIntakeEnabled;
	// The sheet only asks for tracker intake, shows a repository setup notice, or
	// reports a failed create. With none of those there is nothing to decide, so
	// the project is created as soon as its folder is chosen. While settings
	// still load the sheet stays up, so the wait is visible and can be cancelled.
	const sheetNeeded = intakeVisible || repositorySetup !== null || error !== null;
	const sheetOpen = selectedPath !== null && (sheetNeeded || settingsLoading);
	const autoCreatedPath = useRef<string | null>(null);
	const setModePickerOpen = (open: boolean) => dispatchView(open ? { type: "open", view: "source" } : { type: "close", view: "source" });
	const setCloneDialogOpen = (open: boolean) => dispatchView(open ? { type: "open", view: "clone" } : { type: "close", view: "clone" });
	const setFolderPickerOpen = (open: boolean) => dispatchView(open ? { type: "open", view: "folder" } : { type: "close", view: "folder" });
	const setProjectImportStep = (step: ProjectImportStep | null) => dispatchView(step ? { type: "open", view: step } : { type: "closeProjectImport" });

	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// Settings opens as a page in the center pane; this flow stays mounted under it,
	// so its modals and backdrop step aside instead of covering the page.
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const resetProjectImportState = () => {
		setCloneRegistrationFailed(false);
		setProjectValidation(null);
		setProjectImportStep(null);
		setProjectPrepEvents([]);
		setProjectApprovedActions([]);
		setProjectRemoteUrl("");
		setProjectGitHubRepo(null);
		setProjectImportShake(false);
	};

	const reportProjectError = (message: string) => {
		setError(message);
		showGlobalToast(t("createProject.setupFailedToastTitle", { defaultValue: "Project setup failed" }), message, "error");
		setProjectImportShake(false);
		window.requestAnimationFrame(() => setProjectImportShake(true));
		window.setTimeout(() => setProjectImportShake(false), 320);
	};

	const abandonPreparedClone = async (): Promise<boolean> => {
		try {
			await preparedClone.cleanup();
			return true;
		} catch (err) {
			reportProjectError(apiErrorMessage(err, t("createProject.couldNotAdd")));
			return false;
		}
	};

	const transitionToChild = (open: () => void) => {
		setChildTransitioning(true);
		window.setTimeout(() => {
			open();
			setChildTransitioning(false);
		}, 80);
	};
	const transitionFromFolder = (open: () => void) => {
		setFolderPickerOpen(false);
		if (cloneDialogOpen) {
			setCloneDialogOpen(false);
			if (firstRunClone) onFirstRunDismiss?.("local_folder");
		}
		transitionToChild(open);
	};

	const selectSource = async (source: ProjectSource, remoteUrl = "") => {
		if (preparedClone.current() && !(await abandonPreparedClone())) return;
		const presetPath = pendingDropPath;
		setPendingDropPath(null);
		setError(null);
		setValidationScan(null);
		resetProjectImportState();
		if (source === "clone") {
			setCloneDetails({ ...initialCloneDetails(hostId), remoteUrl });
			setCloneSelection(null);
			if (firstRunClone) setCloneDialogOpen(true);
			else transitionToChild(() => setCloneDialogOpen(true));
			return;
		}
		setCloneSelection(null);
		preparedClone.complete();
		// Keep the selector mounted behind the native picker. Closing it first
		// exposes a blank compositor frame on Windows before Explorer takes focus.
		void chooseDirectory(source === "workspace" ? "workspace" : "single_repo", presetPath ?? undefined);
	};

	const chooseDirectory = async (kind: ProjectKind, presetPath?: string, preserveCurrentDialog = false) => {
		if (hostId && !presetPath) {
			setRemoteBrowse({ kind, preserveCurrentDialog });
			return;
		}
		if (!preserveCurrentDialog) {
			setError(null);
			setValidationScan(null);
			resetProjectImportState();
			setRepositorySetup(null);
			setRepositorySetupWarning(null);
			setSelectedKind(kind);
		}
		setIsChoosingPath(true);
		try {
			if (hostId && !connected) throw new Error(t("remote.connectBeforeStart"));
			const path =
				presetPath ??
				(await aoBridge.app.chooseDirectory(
					kind === "workspace" ? t("createProject.chooseWorkspace") : t("createProject.chooseRepo"),
				));
			if (path && kind === "single_repo") {
				const registeredPath = existingProjectPaths.find((candidate) => sameProjectPath(candidate, path));
				if (registeredPath && onOpenExistingProject) {
					setModePickerOpen(false);
					setFolderPickerOpen(false);
					showGlobalToast("Project already added", "Opened the registered project for this folder.");
					await onOpenExistingProject(registeredPath);
					if (cloneDialogOpen) {
						setCloneDialogOpen(false);
						if (firstRunClone) onFirstRunDismiss?.("local_folder");
					}
					return;
				}
				const validation = await validateImportFolder(path, "project", hostId);
				const applyProjectValidation = () => {
					setError(null);
					setValidationScan(null);
					resetProjectImportState();
					setRepositorySetup(null);
					setRepositorySetupWarning(null);
					setSelectedKind(kind);
					setProjectValidation(validation);
					setProjectPrepEvents([]);
					setProjectApprovedActions(validation.root.requiredActions);
					const needsRemoteSetup = importNeedsRemoteSetup(validation.root.requiredActions);
					const githubRepo = needsRemoteSetup ? defaultProjectGitHubRepository(validation.root.repoPath) : null;
					setProjectGitHubRepo(githubRepo);
					setProjectRemoteUrl(needsRemoteSetup && githubRepo ? githubRepositoryRemoteUrl(githubRepo) : "");
				};
				if (!preserveCurrentDialog) applyProjectValidation();
				const openProjectStep = (step: ProjectImportStep) => {
					if (preserveCurrentDialog) transitionFromFolder(() => {
						applyProjectValidation();
						setProjectImportStep(step);
					});
					else setProjectImportStep(step);
				};
				if (!validation.isValid || validation.nextStep === "error") {
					reportProjectError(importValidationMessage(validation));
					openProjectStep("blocked");
					return;
				}
				if (validation.nextStep === "choose_import_kind") {
					openProjectStep("blocked");
					return;
				}
				if (validation.nextStep === "prepare_git") {
					openProjectStep("prepare_git");
					return;
				}
				if (validation.warning) {
					openProjectStep("blocked");
					return;
				}
				if (preserveCurrentDialog) {
					setModePickerOpen(false);
					transitionFromFolder(() => {
						applyProjectValidation();
						setSelectedPath(path);
					});
					return;
				}
			}
			if (path && kind === "workspace") {
				try {
					const [validation, scan, ancestorWarning] = await Promise.all([
						validateImportFolder(path, "workspace", hostId),
						hostId ? Promise.resolve(null) : aoBridge.app.scanImportFolder({ path, mode: "workspace" }),
						hostId ? Promise.resolve(undefined) : aoBridge.app.checkAncestorRepo(path).catch(() => undefined),
					]);
					const resolvedScan: ImportFolderScan = scan ?? { path: validation.root.repoPath, repos: [] };
					setValidationScan(resolvedScan);
					setRepositorySetupWarning(ancestorWarning ?? resolvedScan.setupWarning ?? null);
					if (ancestorWarning ?? resolvedScan.setupWarning) setRepositorySetup("NOT_A_GIT_REPO");
					setProjectValidation(validation);
					setProjectPrepEvents([]);
					setProjectApprovedActions(validation.root.requiredActions);
					setProjectRemoteUrl("");
					setProjectGitHubRepo(null);
					if ((!validation.isValid || validation.nextStep === "error") && !validation.blockingErrors.includes("WORKSPACE_CHILD_REPO_REQUIRED")) {
						reportProjectError(importValidationMessage(validation));
					}
					setFolderPickerOpen(true);
					return;
				} catch (err) {
					setValidationScan({ path, repos: [] });
					setError(ipcErrorMessage(err, t("createProject.couldNotAdd")));
					setFolderPickerOpen(true);
					return;
				}
			}
			if (path) {
				setModePickerOpen(false);
				if (preserveCurrentDialog) transitionFromFolder(() => setSelectedPath(path));
				else {
					setSelectedPath(path);
					setFolderPickerOpen(false);
				}
			}
		} catch (err) {
			reportProjectError(ipcErrorMessage(err, t("createProject.couldNotAdd")));
		} finally {
			setIsChoosingPath(false);
		}
	};

	const startFlow = (presetPath?: string, initialOffering: ProjectOffering = "local") => {
		setPendingDropPath(presetPath ?? null);
		setOffering(initialOffering);
		setLocalChosen(false);
		resetProjectImportState();
		setCloneDetails(initialCloneDetails(hostId));
		if (hasModePicker) {
			setError(null);
			setCloneSelection(null);
			setModePickerOpen(true);
			return;
		}
		void chooseDirectory(mode, presetPath);
	};

	// Cloud create finished: the list refetch is already invalidated by the
	// form; just close the picker and fall back to the default Local choice.
	// Like a local project, a new cloud project opens straight onto its board.
	const shell = useShellMaybe();
	const onCloudProjectCreated = (projectId: string) => {
		setModePickerOpen(false);
		setOffering("local");
		setLocalChosen(false);
		shell?.openProject?.(projectId);
	};

	// Seed with the current value so we never open on mount; open when it changes.
	const lastOpenSignal = useRef(openSignal);
	useEffect(() => {
		if (openSignal === undefined || openSignal === lastOpenSignal.current) return;
		lastOpenSignal.current = openSignal;
		startFlow();
	}, [openSignal]);

	// A folder was dropped on the app window. Ignored while the flow already has
	// UI on screen so an in-progress manual selection is never silently discarded.
	// A drop still pending at mount arrived while no flow was mounted (Settings
	// replaces the sidebar body), so it opens now. The owner clears each request
	// as it is taken, which keeps a later mount from replaying it.
	const lastDropNonce = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!droppedPath || droppedPath.nonce === lastDropNonce.current) return;
		lastDropNonce.current = droppedPath.nonce;
		onDroppedPathHandled?.(droppedPath.nonce);
		if (isBusy || modePickerOpen || cloneDialogOpen || folderPickerOpen || selectedPath !== null) return;
		startFlow(droppedPath.path);
	}, [droppedPath]);

	const lastSourceNonce = useRef(sourceSignal?.nonce);
	useEffect(() => {
		if (!sourceSignal || sourceSignal.nonce === lastSourceNonce.current) return;
		const occupied = isBusy || modePickerOpen || cloneDialogOpen || folderPickerOpen || selectedPath !== null;
		if (occupied && sourceSignal.remoteUrl) return;
		lastSourceNonce.current = sourceSignal.nonce;
		if (occupied) return;
		if (sourceSignal.source === "cloud") {
			if (cloudEnabled) startFlow(undefined, "cloud");
			return;
		}
		void selectSource(sourceSignal.source, sourceSignal.remoteUrl);
	}, [sourceSignal, isBusy, modePickerOpen, cloneDialogOpen, folderPickerOpen, selectedPath]);

	const createProject = async (setup: CreateProjectSetup) => {
		if (!selectedPath || isCreating || isInitializing) return;
		setError(null);
		setIsCreating(true);
		useUiStore.getState().setProjectCreationPending(true);
		try {
			const selection = { ...(await loadAgentDefaults()), ...setup };
			if (cloneSelection) {
				const prepared = preparedClone.current();
				if (!prepared) throw new Error(t("createProject.couldNotAdd"));
				for (let attempt = 0; ; attempt++) {
					try {
						await onCreateProject({ path: selectedPath, clonePreparationId: prepared.preparationId, ...selection });
						break;
					} catch (err: unknown) {
						if (attempt === 2 || !(err instanceof TypeError || apiErrorCode(err) === "SERVICE_UNAVAILABLE")) throw err;
						await new Promise((resolve) => window.setTimeout(resolve, (attempt + 1) * 1000));
					}
				}
				setSelectedPath(null);
				setCloneSelection(null);
				preparedClone.complete();
				return;
			}
			if (selectedKind === "single_repo" && repositorySetup) {
				setIsCreating(false);
				setIsInitializing(true);
				await onInitializeProject(selectedPath);
				setRepositorySetup(null);
				setRepositorySetupWarning(null);
				setIsInitializing(false);
				setIsCreating(true);
			}
		// Workspace imports can adopt an existing local Git root. Preserve its
		// checked-out branch as the workspace default (child defaults stay
		// separate); the daemon resolves it at spawn time. Single-repo imports
		// skip this lookup entirely — the daemon resolves their base branch
		// itself, saving a blocking IPC round-trip on the critical path.
		const defaultBranch =
			selectedKind === "workspace" && !hostId ? await aoBridge.app.getRepositoryBranch(selectedPath) : undefined;
		await onCreateProject({
			path: selectedPath,
			asWorkspace: selectedKind === "workspace",
			...(defaultBranch ? { defaultBranch } : {}),
			...selection,
		});
			setSelectedPath(null);
		} catch (err) {
			const code = err instanceof Error && "code" in err ? (err.code as string | undefined) : undefined;
			const message = cloneSelection
				? t("createProject.cloneRegistrationFailed", {
					path: selectedPath,
					message: safeProjectCreationError(apiErrorMessage(err), t("createProject.createFailedBody", { defaultValue: "Orchestrator could not create this project. Try again." })),
				})
				: apiErrorMessage(err, t("createProject.couldNotAdd"));
			if (!cloneSelection && selectedKind === "single_repo" && isRepositorySetupRecoveryCode(code)) {
				setRepositorySetup(code);
			}
			if (cloneSelection) {
				setCloneRegistrationFailed(true);
				reportProjectError(message);
			}
			else if (selectedKind === "single_repo") reportProjectError(safeProjectCreationError(
				message,
				t("createProject.createFailedBody", { defaultValue: "Orchestrator could not create this project. Try again." }),
				code,
			));
			else reportProjectError(message);
			if (hasModePicker && !cloneSelection && selectedKind !== "single_repo") {
				if (shouldScanCreateFailure(message) && !hostId) {
					try {
						const scan = await aoBridge.app.scanImportFolder({
							path: selectedPath,
							mode: selectedKind === "workspace" ? "workspace" : "project",
						});
						setValidationScan(scan);
					} catch {
						setValidationScan({ path: selectedPath, repos: [] });
					}
					setFolderPickerOpen(true);
				} else {
					setValidationScan(null);
					setFolderPickerOpen(false);
					setModePickerOpen(true);
				}
				setSelectedPath(null);
			}
		} finally {
			useUiStore.getState().setProjectCreationPending(false);
			setIsCreating(false);
			setIsInitializing(false);
		}
	};

	useEffect(() => {
		if (selectedPath === null) {
			autoCreatedPath.current = null;
			return;
		}
		if (sheetNeeded || settingsLoading || isCreating || isInitializing) return;
		if (autoCreatedPath.current === selectedPath) return;
		autoCreatedPath.current = selectedPath;
		void createProject({});
	}, [selectedPath, sheetNeeded, settingsLoading, isCreating, isInitializing]);

	const prepareClone = async (next: CloneRepositorySelection) => {
		if (hostId && !connected) {
			reportProjectError(t("remote.connectBeforeStart"));
			return;
		}
		const previous = preparedClone.current();
		if (previous && !preparedClone.matches(next) && !(await abandonPreparedClone())) return;
		setError(null);
		setCloneRegistrationFailed(false);
		setIsPreparingGit(true);
		setCloneActivity(preparedClone.current() ? "validating" : "cloning");
		setCloneProgress(null);
		let clonedPath: string | null = null;
		try {
			const data = preparedClone.current() ?? await preparedClone.prepare(next.remoteUrl, next.destinationParent, setCloneProgress);
			clonedPath = data.path;
			setCloneActivity("validating");
			const validation = await validateImportFolder(data.path, "project", hostId);
			setCloneDialogOpen(false);
			if (firstRunClone) onFirstRunProgress?.();
			setCloneSelection(next);
			setSelectedKind("single_repo");
			setModePickerOpen(false);
			setProjectValidation(validation);
			setProjectPrepEvents([]);
			setProjectApprovedActions(validation.root.requiredActions);
			setProjectRemoteUrl(validation.root.requiredActions.includes("set_remote") ? next.remoteUrl : "");
			if (!validation.isValid || validation.nextStep === "error") {
				reportProjectError(importValidationMessage(validation));
				setProjectImportStep("blocked");
				return;
			}
			if (validation.nextStep === "prepare_git") {
				setProjectImportStep("prepare_git");
				return;
			}
			setSelectedPath(data.path);
		} catch (err) {
			if (err instanceof DOMException && err.name === "AbortError") {
				setError(t("createProject.cloneCancelled"));
			} else {
				reportProjectError(clonedPath
					? t("createProject.cloneValidationKept", { path: clonedPath })
					: apiErrorCode(err) === "GIT_CLONE_TIMED_OUT"
						? t("createProject.cloneTimedOut")
						: safeProjectCreationError(apiErrorMessage(err), t("createProject.cloneFailedGuidance", { defaultValue: "Could not clone this repository. Check the URL, your Git credentials, and your network connection." })));
			}
			setCloneDialogOpen(true);
		} finally {
			setCloneActivity(null);
			setCloneProgress(null);
			setIsPreparingGit(false);
		}
	};

	const reopenSourcePicker = async () => {
		if (!(await abandonPreparedClone())) return;
		setCloneSelection(null);
		resetProjectImportState();
		if (hasModePicker) {
			setModePickerOpen(true);
			return;
		}
		setError(null);
	};

	const leaveCloneDialog = async (back: boolean) => {
		if (!(await abandonPreparedClone())) return;
		setError(null);
		setCloneDialogOpen(false);
		setCloneSelection(null);
		setCloneDetails(initialCloneDetails(hostId));
		if (firstRunClone) onFirstRunDismiss?.("dismissed");
		else if (back) setModePickerOpen(true);
		else onDismiss?.();
	};

	const tryProjectAsWorkspace = () => {
		if (!projectValidation) return;
		setPendingDropPath(null);
		void chooseDirectory("workspace", projectValidation.root.repoPath);
	};

	const prepareProjectGit = async () => {
		if (!projectValidation) return;
		if (hostId && !connected) {
			reportProjectError(t("remote.connectBeforeStart"));
			return;
		}
		setError(null);
		const needsRemoteSetup = importNeedsRemoteSetup(projectValidation.root.requiredActions);
		const githubRepository = needsRemoteSetup && projectGitHubRepo
			? { ...projectGitHubRepo, name: normalizeGitHubRepositoryName(projectGitHubRepo.name) }
			: null;
		const remoteUrl = githubRepository ? githubRepositoryRemoteUrl(githubRepository) : projectRemoteUrl.trim();
		if (remoteUrl !== "" && !isValidProjectRemote(remoteUrl)) {
			reportProjectError(t("createProject.cloneInvalidUrl"));
			return;
		}
		if (!hostId && projectApprovedActions.includes("set_remote") && remoteUrl !== "") {
			setIsPreparingGit(true);
			try {
				if (!(await aoBridge.app.checkGitRepository(remoteUrl))) {
					reportProjectError(t("createProject.cloneRepositoryUnavailable", {
						defaultValue: "This isn't a repository or you don't have access",
					}));
					return;
				}
			} catch {
				reportProjectError(t("createProject.cloneRepositoryUnavailable", {
					defaultValue: "This isn't a repository or you don't have access",
				}));
				return;
			} finally {
				setIsPreparingGit(false);
			}
		}
		setProjectPrepEvents((current) => mergePreparationEvents(current, projectRequestedActionEvents(
			projectValidation.root.repoPath,
			projectValidation.root.requiredActions,
		)));
		setIsPreparingGit(true);
		try {
			let currentValidation = projectValidation;
			while (currentValidation.nextStep === "prepare_git") {
				const activeAction = orderedProjectActions(currentValidation.root.requiredActions)[0];
				if (!activeAction) throw new Error(t("createProject.couldNotAdd"));
				setProjectPrepEvents((current) => mergePreparationEvents(current, [{
					repoPath: currentValidation.root.repoPath,
					action: activeAction as GitPreparationEvent["action"],
					state: "running",
				}]));
				const { data, error: apiError } = await (hostId ? clientForSessionHost(hostId) : apiClient).POST("/api/v1/imports/prepare-git", {
					body: {
						importKind: "project",
						path: currentValidation.root.repoPath,
							approvedActions: projectApprovedActions,
							remoteUrl: remoteUrl || undefined,
							githubRepository: githubRepository ?? undefined,
							stepwise: true,
						},
				});
				if (apiError || !data) throw apiErrorException(apiError, t("createProject.couldNotAdd"));
				setProjectPrepEvents((current) => mergePreparationEvents(current, data.events));
				setProjectValidation(data.validation);
				setProjectApprovedActions(data.validation.root.requiredActions);
				const failed = data.events.find((event) => event.state === "error");
				if (failed) {
					reportProjectError(gitPreparationErrorText(failed).message);
					return;
				}
				if (!data.validation.isValid || data.validation.nextStep === "error") {
					reportProjectError(importValidationMessage(data.validation));
					setProjectImportStep("blocked");
					return;
				}
				if (data.validation.nextStep !== "prepare_git" && data.validation.nextStep !== "continue") {
					throw new Error(t("createProject.couldNotAdd"));
				}
				if (data.validation.nextStep === "prepare_git" && orderedProjectActions(data.validation.root.requiredActions)[0] === activeAction) {
					throw new Error(t("createProject.couldNotAdd"));
				}
				currentValidation = data.validation;
			}
			if (remoteUrl !== "" && !hostId) persistSuggestedProjectRemoteUrl(remoteUrl);
			setModePickerOpen(false);
			setProjectImportStep(null);
			setSelectedPath(currentValidation.root.repoPath);
		} catch (err) {
			reportProjectError(err instanceof Error ? err.message : t("createProject.couldNotAdd"));
		} finally {
			setIsPreparingGit(false);
		}
	};

	const label = isInitializing
		? hasModePicker
			? t("createProject.initializing")
			: t("createProject.settingUp")
		: isPreparingGit
			? t("createProject.settingUp")
		: isCreating
			? t("createProject.creating")
			: resolvedIdleLabel;

	return (
		<>
			{!embedded &&
				children?.({
					// Zero-arg wrapper: callers wire this directly to onClick, whose
					// SyntheticEvent would otherwise be forwarded as startFlow's
					// presetPath and get treated as a dropped path.
					choosePath: () => startFlow(),
					disabled: isBusy,
					error,
					label,
				})}
			{!isCreating && !isInitializing ? <CreateProjectFlowBackdrop open={!settingsOpen && (modePickerOpen || cloneDialogOpen || folderDialogOpen || selectedPath !== null || childTransitioning || projectImportOpen || remoteBrowse !== null)} /> : null}
			{hasModePicker && embedded && !modePickerOpen && !cloneDialogOpen && selectedPath === null && (
				<div className="flex w-full flex-col items-center gap-3">
					{!hostId && cloudEnabled && offering === "cloud" ? (
						cloudAvailable ? (
							<CloudCreateCard onAuthRequired={cloudSignIn} onBack={() => setOffering("local")} onCreated={onCloudProjectCreated} />
						) : (
							<CloudSignInPanel disabled={isBusy} onBack={() => setOffering("local")} onSignIn={cloudSignIn} />
						)
					) : (
						<ImportSourcePicker cloudEnabled={cloudEnabled} cloudGateLoading={cloudGateLoading} localChosen={localChosen} onLocalChosenChange={setLocalChosen} disabled={isBusy || !connected} onCloudSelect={() => setOffering("cloud")} onSelect={(source: ProjectSource) => void selectSource(source)} onCreateStandaloneAgent={onCreateStandaloneAgent} hostId={hostId} hostLabel={hostLabel} remoteHosts={remoteHosts} onSelectHost={onSelectHost} />
					)}
					{error && !folderPickerOpen && selectedPath === null && (
						<p className="text-caption leading-body text-error" role="status">
							{error}
						</p>
					)}
				</div>
			)}
			{hasModePicker && (
				<>
					<CreateProjectSourceDialog
						childOpen={childTransitioning || cloneDialogOpen || folderDialogOpen || projectImportOpen || selectedPath !== null || remoteBrowse !== null}
						cloudAvailable={cloudAvailable}
						cloudEnabled={cloudEnabled}
						cloudGateLoading={cloudGateLoading}
						closeDisabled={isBusy}
						disabled={isBusy || !connected}
						hostLabel={hostLabel}
						hostId={hostId}
						remoteHosts={remoteHosts}
						offering={offering}
						localChosen={localChosen}
						onLocalChosenChange={setLocalChosen}
						onCloudCreated={onCloudProjectCreated}
						onCloudBusyChange={setCloudCreating}
						onCloudSelect={() => setOffering("cloud")}
						onCloudBack={() => setOffering("local")}
						onSignIn={cloudSignIn}
						onCreateStandaloneAgent={onCreateStandaloneAgent}
						open={modePickerOpen && !settingsOpen}
						onOpenChange={(open) => {
							// Escape or an outside click while a cloud create runs: the
							// upload cannot be cancelled, so the dialog stays.
							if (isBusy || cloudCreating) return;
							setModePickerOpen(open);
							// Dismissed without picking a kind — don't let a stale dropped
							// path hijack the next manual "New Project" click, and reopen
							// on the default Local choice.
							if (!open) {
								setPendingDropPath(null);
								setOffering("local");
								setLocalChosen(false);
								onDismiss?.();
							}
						}}
						onSelect={(source: ProjectSource) => void selectSource(source)}
						onSelectHost={(nextHostId) => {
							onSelectHost?.(nextHostId);
						}}
					/>
					{cloneDialogOpen ? (
						<CloneRepositoryDialog
							firstRun={firstRunClone}
							onOpenLocalFolder={() => {
								void chooseDirectory("single_repo", undefined, true);
							}}
							onStartStandaloneAgent={() => {
								onFirstRunDismiss?.("standalone");
								setCloneDialogOpen(false);
								onCreateStandaloneAgent?.();
							}}
							onChatsImported={firstRunClone ? () => {
								onFirstRunDismiss?.("import");
								setCloneDialogOpen(false);
							} : undefined}
							remote={Boolean(hostId)}
							onChooseRemoteDestination={() => setRemoteBrowse({ kind: "clone_destination" })}
							disabled={isBusy}
							cloning={cloneActivity === "cloning"}
							error={error}
							existingProjectNames={existingProjectNames}
							existingProjectPaths={existingProjectPaths}
							onBack={() => {
								void leaveCloneDialog(true);
							}}
							onChange={(next) => {
								setCloneDetails(next);
								setError(null);
							}}
							onClose={() => {
								void leaveCloneDialog(false);
							}}
							onCheckDestination={preparedClone.checkDestination}
							onUseExisting={(path) => {
								setError(null);
								setCloneSelection(null);
								void chooseDirectory("single_repo", path, true);
							}}
							onCancel={preparedClone.cancel}
							activity={cloneActivity}
							progress={cloneProgress}
							onContinue={(next) => void prepareClone(next)}
							onError={reportProjectError}
							open={cloneDialogOpen && !settingsOpen}
							shake={projectImportShake}
							value={cloneDetails}
						/>
					) : null}
					<CreateProjectFolderDialog
						disabled={isBusy}
						error={error}
						kind={selectedKind}
						open={folderDialogOpen && !settingsOpen}
						scan={validationScan}
						validation={projectValidation}
						isPreparingGit={isPreparingGit}
						shake={projectImportShake}
						onContinueAsProject={() => {
							if (projectValidation) void chooseDirectory("single_repo", projectValidation.root.repoPath, true);
						}}
						onContinue={() => {
							if (!validationScan) return;
							if (selectedKind === "workspace") {
								setFolderPickerOpen(false);
								setModePickerOpen(false);
								setSelectedPath(validationScan.path);
								return;
							}
							setFolderPickerOpen(false);
							setSelectedPath(validationScan.path);
							setModePickerOpen(false);
						}}
						onBack={() => {
							setError(null);
							setValidationScan(null);
							if (hasModePicker) setModePickerOpen(true);
							else setFolderPickerOpen(false);
						}}
						onChooseFolder={() => void chooseDirectory(selectedKind)}
						onOpenChange={(open) => {
							if (!isBusy) {
								setFolderPickerOpen(open);
								if (!open) {
									setError(null);
									setValidationScan(null);
									onDismiss?.();
								}
							}
						}}
					/>
				</>
			)}
			<ProjectImportDialog
				remote={Boolean(hostId)}
				disabled={isBusy}
				approvedActions={projectApprovedActions}
				onBack={() => void reopenSourcePicker()}
				onChangeApprovedActions={setProjectApprovedActions}
				onChangeFolder={() => void chooseDirectory("single_repo")}
				onChangeGitHubRepository={setProjectGitHubRepo}
				onChangeRemote={setProjectRemoteUrl}
				onContinue={() => void prepareProjectGit()}
				onContinueProject={() => {
					if (projectValidation?.root.requiredActions.length) {
						setProjectImportStep("prepare_git");
					} else if (projectValidation) {
						setModePickerOpen(false);
						setProjectImportStep(null);
						setSelectedPath(projectValidation.root.repoPath);
					}
				}}
				shake={projectImportShake}
				onOpenChange={(open) => {
					if (isBusy) return;
					if (!open) {
						void (async () => {
							if (!(await abandonPreparedClone())) return;
							setCloneSelection(null);
							resetProjectImportState();
							setError(null);
							onDismiss?.();
						})();
					}
				}}
				onTryWorkspace={tryProjectAsWorkspace}
				open={projectImportOpen && !settingsOpen}
				githubRepository={projectGitHubRepo}
				remoteUrl={projectRemoteUrl}
				step={projectImportStep}
				isPreparingGit={isPreparingGit}
				events={projectPrepEvents}
				validation={projectValidation}
			/>
			<CreateProjectAgentSheet
				preparedClonePath={cloneSelection ? selectedPath ?? undefined : undefined}
				onKeepCheckout={cloneRegistrationFailed ? async () => {
					if (!(await abandonPreparedClone())) return;
					setSelectedPath(null);
					setCloneSelection(null);
					setCloneRegistrationFailed(false);
					setError(null);
					onDismiss?.();
				} : undefined}
				connected={connected}
				error={error}
				intakeVisible={intakeVisible}
				settingsLoading={settingsLoading}
				isCreating={isCreating}
				isInitializing={isInitializing}
				kind={selectedKind}
				shake={projectImportShake}
				onOpenChange={(open) => {
					if (!open) {
						void (async () => {
							if (!(await abandonPreparedClone())) return;
							setSelectedPath(null);
							setCloneSelection(null);
							resetProjectImportState();
							if (!folderPickerOpen) setError(null);
							onDismiss?.();
						})();
					}
				}}
					onBack={
					cloneSelection
						? () => {
								void (async () => {
									if (!(await abandonPreparedClone())) return;
									setCloneSelection(null);
									setSelectedPath(null);
									setCloneDetails(initialCloneDetails(hostId));
									setCloneDialogOpen(true);
								})();
							}
						: undefined
				}
				onSubmit={createProject}
				open={sheetOpen}
				path={selectedPath}
				repositorySetupNeeded={repositorySetup !== null}
				repositorySetupWarning={repositorySetupWarning}
			/>
			{hostId && hostLabel && remoteBrowse ? <RemoteDirectoryPicker
				key={`${hostId}:${remoteBrowse.kind}`}
				hostId={hostId}
				hostLabel={hostLabel}
				connected={connected}
				initialPath={remoteBrowse.kind === "clone_destination" ? cloneDetails.destinationParent : ""}
				onClose={() => setRemoteBrowse(null)}
				onChoose={(path) => {
					setRemoteBrowse(null);
					if (remoteBrowse.kind === "clone_destination") setCloneDetails((current) => ({ ...current, destinationParent: path }));
					else void chooseDirectory(remoteBrowse.kind, path, remoteBrowse.preserveCurrentDialog);
				}}
			/> : null}

			{error && !hasModePicker && (
				<span className="sr-only" role="status">
					{error}
				</span>
			)}
		</>
	);
}

function isRepositorySetupRecoveryCode(code: string | undefined): code is "NOT_A_GIT_REPO" | "PROJECT_UNBORN" {
	return code === "NOT_A_GIT_REPO" || code === "PROJECT_UNBORN";
}

function sameProjectPath(left: string, right: string): boolean {
	const normalize = (path: string) => path.trim().replace(/[\\/]+$/, "").replaceAll("\\", "/");
	return normalize(left) === normalize(right);
}

function safeProjectCreationError(message: string, fallback: string, code?: string): string {
	const cleaned = message
		.replace(/^Setup failed:\s*/i, "")
		.replace(/\s*\([A-Z][A-Z0-9_]+\)\s*$/, "")
		.trim();
	if (
		code !== undefined ||
		cleaned === "" ||
		/\b(?:request[_ -]?id|rpc|stack|stderr|stdout|exit status|internal server error|panic)\b/i.test(cleaned) ||
		/\bfatal:/i.test(cleaned) ||
		/\b[A-Z][A-Z0-9_]{3,}\b/.test(cleaned)
	) {
		return fallback;
	}
	return cleaned;
}

async function validateImportFolder(path: string, importKind: "project" | "workspace", hostId?: string): Promise<ImportValidationResult> {
	const { data, error } = await (hostId ? clientForSessionHost(hostId) : apiClient).POST("/api/v1/imports/validate", { body: { importKind, path } });
	if (error || !data) throw apiErrorException(error, "Could not validate this folder.");
	return data;
}

function importValidationMessage(result: ImportValidationResult): string {
	if (result.blockingErrors.length === 0) return "This folder cannot be imported yet.";
	return result.blockingErrors.map(importBlockingErrorLabel).join(" ");
}

function importBlockingErrorLabel(code: string): string {
	switch (code) {
		case "INVALID_PATH":
			return "Choose a folder Orchestrator can read.";
		case "PATH_NOT_FOUND":
			return "This folder no longer exists. It may have been moved, renamed or deleted. Choose it again.";
		case "PATH_NOT_DIRECTORY":
			return "Choose a folder, not a file.";
		case "BARE_REPOSITORY":
			return "Choose a normal working checkout instead of a bare Git repository.";
		case "UNSUPPORTED_GIT_METADATA":
			return "Repair the Git metadata or choose a different folder.";
		case "CHILD_REPO_SCAN_FAILED":
			return "Orchestrator could not inspect the repositories under this folder.";
		case "IMPORT_PATH_UNSAFE":
			return "Choose a specific project folder outside Orchestrator's own state directories.";
		case "DETACHED_HEAD":
			return "This repository is checked out in detached HEAD state. Check out a named branch before importing it.";
		case "WORKSPACE_CHILD_REPO_REQUIRED":
			return "This workspace needs at least one direct child Git repository.";
		default:
			return "Choose a different folder or repair the repository before continuing.";
	}
}

function gitActionLabel(action: string): string {
	return GIT_ACTION_LABELS[action] ?? "Git setup";
}

function orderedProjectActions(actions: string[]): string[] {
	const rank = (action: string) => {
		const index = GIT_PREPARATION_ACTIONS.indexOf(action as (typeof GIT_PREPARATION_ACTIONS)[number]);
		return index < 0 ? GIT_PREPARATION_ACTIONS.length : index;
	};
	return [...actions].sort((left, right) => rank(left) - rank(right));
}

function importNeedsRemoteSetup(actions: string[]): boolean {
	return actions.includes("create_remote_repository") || actions.includes("set_remote");
}

function defaultProjectGitHubRepository(repoPath: string): ProjectGitHubRepository {
	return {
		owner: "",
		// A folder name with no character GitHub keeps (日本語, 🚀) would leave
		// nothing to create, so start from a generic name the user can edit.
		name: normalizeGitHubRepositoryName(projectNameFromPath(repoPath)) ? projectNameFromPath(repoPath) : "repository",
		private: true,
	};
}

function projectNameFromPath(repoPath: string): string {
	return repoPath.split(/[\\/]/).filter(Boolean).pop()?.replace(/\.git$/i, "").trim() ?? "";
}

function githubRepositoryRemoteUrl(repository: ProjectGitHubRepository): string {
	const owner = repository.owner.trim();
	const name = normalizeGitHubRepositoryName(repository.name);
	if (!owner || !name) return "";
	return `https://github.com/${owner}/${name}.git`;
}

/**
 * The name GitHub would give a repository asked for as value: each run of
 * characters it does not allow (spaces, commas, ...) becomes one "-", with no
 * "-" or "." at either end. Sending the name already normalized keeps the
 * origin URL the same as the repository gh creates.
 */
function normalizeGitHubRepositoryName(value: string): string {
	let name = value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 100);
	// GitHub refuses a name ending in ".git"; strip it and any "-"/"." left before it.
	for (let previous = ""; previous !== name; ) {
		previous = name;
		name = name.replace(/\.git$/i, "").replace(/[-.]+$/, "");
	}
	return name;
}

function projectRequestedActionEvents(repoPath: string, actions: string[]): GitPreparationEvent[] {
	const ordered = orderedProjectActions(actions);
	return ordered.map((action, index) => ({
		repoPath,
		action: action as GitPreparationEvent["action"],
		state: index === 0 ? "running" : "pending",
	}));
}

function mergePreparationEvents(current: GitPreparationEvent[], incoming: GitPreparationEvent[]): GitPreparationEvent[] {
	const latest = new Map<string, GitPreparationEvent>();
	for (const event of [...current, ...incoming]) latest.set(`${event.repoPath}:${event.action}`, event);
	return [...latest.values()];
}

function isValidProjectRemote(value: string): boolean {
	if (!value || /\s/.test(value) || value.startsWith("-")) return false;
	if (/^[^/@:\s]+@[^/\s]+:.+\/.+$/.test(value)) return true;
	try {
		const parsed = new URL(value);
		return ["file:", "git:", "http:", "https:", "ssh:"].includes(parsed.protocol) &&
			parsed.pathname.split("/").filter(Boolean).length >= 1;
	} catch {
		return false;
	}
}

function persistSuggestedProjectRemoteUrl(remoteUrl: string) {
	if (typeof window === "undefined") return;
	window.localStorage.setItem(LAST_IMPORT_REMOTE_URL_KEY, remoteUrl.trim());
}

function shouldScanCreateFailure(message: string): boolean {
	if (/daemon|server|conflict|already exists|not ready|start|orchestrator|permission denied/i.test(message))
		return false;
	if (/\b(?:PATH|ID)_ALREADY_REGISTERED\b/i.test(message) || /already registered/i.test(message)) return false;
	return /workspace|repo|repository|git|path|folder|worktree|bare|branch|commit|remote/i.test(message);
}

function CreateProjectFlowBackdrop({ open }: { open: boolean }) {
	return createPortal(
		<AnimatePresence>
			{open && (
				<motion.div
					aria-hidden="true"
					className="dialog-overlay z-[calc(var(--z-overlay)-1)]"
					// Arriving from another modal (lib/modal-handoff.ts), it shows at
					// full strength so the dim never dips.
					initial={document.documentElement.dataset.modalHandoff ? false : { opacity: 0 }}
					animate={{ opacity: 1, transition: { duration: MOTION_S.quick } }}
					exit={{ opacity: 0, transition: { duration: MOTION_S.quick } }}
				/>
			)}
		</AnimatePresence>,
		document.body,
	);
}

function CreateProjectSourceDialog({
	childOpen,
	closeDisabled,
	cloudAvailable,
	cloudEnabled,
	cloudGateLoading,
	disabled,
	hostLabel,
	hostId,
	remoteHosts,
	offering,
	localChosen,
	onLocalChosenChange,
	onCloudCreated,
	onCloudBusyChange,
	onCloudSelect,
	onCloudBack,
	onSignIn,
	onOpenChange,
	onCreateStandaloneAgent,
	onSelect,
	onSelectHost,
	open,
}: {
	childOpen: boolean;
	closeDisabled: boolean;
	cloudAvailable: boolean;
	cloudEnabled: boolean;
	cloudGateLoading: boolean;
	disabled: boolean;
	hostLabel?: string;
	hostId?: string;
	remoteHosts: readonly RemoteHost[];
	offering: ProjectOffering;
	localChosen: boolean;
	onLocalChosenChange: (chosen: boolean) => void;
	onCloudCreated: (projectId: string) => void;
	/** Whether the cloud card is creating; the dialog ignores close requests meanwhile. */
	onCloudBusyChange?: (busy: boolean) => void;
	onSignIn: () => void;
	onCloudSelect: () => void;
	onCloudBack: () => void;
	onOpenChange: (open: boolean) => void;
	onCreateStandaloneAgent?: () => void;
	onSelect: (source: ProjectSource) => void;
	onSelectHost?: (hostId?: string) => void;
	open: boolean;
}) {
	const { t } = useTranslation();
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent overlay={false} showCloseButton={false}
				hidden={childOpen}
				className={cn("w-[min(560px,calc(100vw-24px))] max-w-none gap-0 overflow-hidden p-0", childOpen && "pointer-events-none opacity-0 animate-modal-out")}
			>
				<DialogTitle className="sr-only">{hostLabel ? t("remote.addProjectOn", { label: hostLabel, defaultValue: "New project on {{label}}" }) : t("createProject.addCodeTitle")}</DialogTitle>
				<DialogDescription className="sr-only">{t("createProject.addCodeDescription")}</DialogDescription>
				<div className="flex w-full flex-col items-center gap-3">
					{!hostId && cloudEnabled && offering === "cloud" ? (
						cloudAvailable ? (
							<CloudCreateCard dialog onAuthRequired={onSignIn} onBack={onCloudBack} onClose={() => onOpenChange(false)} onCreated={onCloudCreated} onBusyChange={onCloudBusyChange} />
						) : (
							<CloudSignInPanel dialog disabled={disabled} onBack={onCloudBack} closeDisabled={closeDisabled} onClose={() => onOpenChange(false)} onSignIn={onSignIn} />
						)
					) : (
						<ImportSourcePicker cloudEnabled={cloudEnabled} cloudGateLoading={cloudGateLoading} localChosen={localChosen} onLocalChosenChange={onLocalChosenChange} closeDisabled={closeDisabled} disabled={disabled} hostId={hostId} hostLabel={hostLabel} remoteHosts={remoteHosts} onSelectHost={onSelectHost} onCloudSelect={onCloudSelect} onClose={() => onOpenChange(false)} onSelect={onSelect} onCreateStandaloneAgent={onCreateStandaloneAgent} dialog />
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * Shown when the user picks Cloud but is not signed in yet. Keeps the Cloud
 * option discoverable and actionable from the create-project flow instead of
 * silently hiding it: a single button starts the WorkOS sign-in.
 */
function CloudSignInPanel({
	closeDisabled = false,
	dialog = false,
	disabled,
	onBack,
	onClose,
	onSignIn,
}: {
	closeDisabled?: boolean;
	dialog?: boolean;
	disabled: boolean;
	onBack: () => void;
	/** In the dialog, the ✕: this step has no Cancel, and Back only returns to the source picker. */
	onClose?: () => void;
	onSignIn: () => void;
}) {
	const { t } = useTranslation();
	return (
		<div className={cn(onboardingPanelClass(dialog), "flex flex-col items-center gap-4 px-4 py-6 text-center")}>
			<Button type="button" variant="secondary" size="icon" className="absolute left-3 top-3" aria-label={t("createProject.backToSource")} onClick={onBack}>
				<ChevronRight className="size-icon-md rotate-180" aria-hidden="true" />
			</Button>
			{dialog && onClose ? (
				<CloseButton className="absolute right-3 top-3" aria-label={t("createProject.closeDialog")} disabled={closeDisabled} onClick={onClose} />
			) : null}
			<Cloud className="size-icon-display text-foreground" aria-hidden="true" />
			<p className="text-control leading-5 text-muted-foreground">{t("createProject.cloudSignInPrompt")}</p>
			<Button disabled={disabled} onClick={onSignIn} type="button" variant="primary">
				{t("shell.signInToAOCloud")}
			</Button>
		</div>
	);
}

// Cloud project creation goes straight to the control plane
// (client.createGitHubProject) instead of the daemon POST the local flow uses;
// the repository is cloned in a cloud sandbox, so no folder picker.

/**
 * The cloud side of project creation: a project (one main repository, more
 * beside it, or none) or a workspace (repositories and local folders side by
 * side, like a local workspace).
 */
function CloudCreateCard(props: {
	dialog?: boolean;
	onAuthRequired: () => void;
	onBack: () => void;
	onClose?: () => void;
	onCreated: (projectId: string) => void;
	onBusyChange?: (busy: boolean) => void;
}) {
	const [kind, setKind] = useState<CloudCreateKind>("project");
	return kind === "workspace"
		? <CloudWorkspaceCard {...props} onKindChange={setKind} />
		: <CloudProjectCard {...props} onKindChange={setKind} />;
}

function CloudProjectCard({
	dialog = false,
	onAuthRequired,
	onBack,
	onClose,
	onCreated,
	onKindChange,
	onBusyChange,
}: {
	dialog?: boolean;
	onAuthRequired: () => void;
	onBack: () => void;
	onClose?: () => void;
	onCreated: (projectId: string) => void;
	/** Switches the card to a cloud workspace. */
	onKindChange?: (kind: CloudCreateKind) => void;
	onBusyChange?: (busy: boolean) => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const { org } = useCloudOrg();
	const queryClient = useQueryClient();
	const orchestratorV2 = useOrchestratorMode() === "v2";
	// The org's offering decides where the project's sessions run: the org's
	// default provider, chosen in Settings. With more than one provider the
	// project records it (config.sandboxProvider), so changing the default later
	// moves no existing project. The coder template picker, size and workspace
	// prefix appear only when that provider is coder.
	const offering = useCloudOffering();
	const offersSandboxChoice = offering.offersProviderChoice;
	const effectiveSandboxProvider = offering.defaultProvider;
	const usesCoder = effectiveSandboxProvider === CODER_PROVIDER;
	// A project is either made from repositories (one main repository plus any
	// additional ones every session clones beside it) or standalone: no
	// repository at all, so its sessions start in an empty folder (the cloud
	// counterpart of a local standalone agent).
	const [projectSource, setProjectSource] = useState<"repositories" | "standalone">("repositories");
	const standalone = projectSource === "standalone";
	const chooseProjectSource = (source: "repositories" | "standalone") => {
		setProjectSource(source);
		setSubmitError(null);
	};
	const [standaloneName, setStandaloneName] = useState("");
	const standaloneNameTrimmed = standaloneName.trim();
	const standaloneNameInvalid = standalone && (standaloneNameTrimmed === "" || [...standaloneNameTrimmed].length > 120);
	const [extraRepoUrls, setExtraRepoUrls] = useState<string[]>([]);
	const coderSetup = useCloudCoderSetup(org?.id, usesCoder, offering.hasCoder);
	const coderTemplateMissing = coderSetup.templateMissing;
	const coderWorkspaceNamePrefixInvalid = coderSetup.workspaceNamePrefixInvalid;

	const [submitError, setSubmitError] = useState<string | null>(null);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [isCreating, setIsCreating] = useState(false);
	useReportBusy(isCreating, onBusyChange);
	const finishCreate = useFinishCloudProjectCreate();
	// Repositories come from the GitHub App installation and are selected by
	// their numeric id (create goes through POST /github/projects). The project
	// takes the repository's name; there is no separate name to configure.
	const [selectedRepoId, setSelectedRepoId] = useState("");
	const github = useCloudGitHubAppConnection(onAuthRequired);
	const { appConnected, appRepositoriesReady, noRepositoriesShared, busy: githubOAuthBusy } = github;
	const showGitHubConnectCard = !appConnected || noRepositoriesShared || github.authorizationBlocksPicker;
	const githubAppRepos = github.repositories;
	const connectGitHub = github.connect;
	const selectedRepo = githubAppRepos.data?.find((repo) => repo.githubRepositoryId === selectedRepoId);
	const mainRepoUrl = selectedRepo ? canonicalGitHubUrl(selectedRepo.fullName) : undefined;
	const extraReposInvalid = !standalone && additionalReposProblem(mainRepoUrl, extraRepoUrls) !== undefined;
	const selectMainRepo = (nextId: string) => {
		setSelectedRepoId(nextId);
		setSubmitError(null);
		// The new main repository is no longer an additional one.
		const next = githubAppRepos.data?.find((repo) => repo.githubRepositoryId === nextId);
		if (next) setExtraRepoUrls((current) => current.filter((url) => !sameRepository(url, canonicalGitHubUrl(next.fullName))));
	};
	// "Make main" swaps an additional repository with the main one.
	const makeMainRepo = (url: string) => {
		const next = githubAppRepos.data?.find((repo) => sameRepository(canonicalGitHubUrl(repo.fullName), url));
		if (!next) return;
		setExtraRepoUrls((current) => current.map((item) => (sameRepository(item, url) ? mainRepoUrl ?? "" : item)).filter((item) => item !== ""));
		setSelectedRepoId(next.githubRepositoryId);
		setSubmitError(null);
	};

	// If the selected repository disappears from the installation (access revoked,
	// archived, or removed from the App's repo list), drop the stale selection so
	// we never submit a githubRepositoryId the installation no longer grants.
	useEffect(() => {
		if (!appConnected || selectedRepoId === "" || githubAppRepos.data === undefined) return;
		if (!githubAppRepos.data.some((repo) => repo.githubRepositoryId === selectedRepoId)) setSelectedRepoId("");
	}, [appConnected, selectedRepoId, githubAppRepos.data]);

	// Sent again after a lost answer, the same key returns the orchestrator already made.
	const ownAttempt = useRef<{ request: string; key: string; color: string }>(undefined);
	const createOwnOrchestrator = (orgId: string, repo: { name: string; githubRepositoryId: string }, config: CloudCpCreateOrchestratorRequest["config"]) => {
		const extraIds = extraRepoUrls.filter((url) => url !== "").map((url) => {
			const id = githubAppRepos.data?.find((item) => sameRepository(canonicalGitHubUrl(item.fullName), url))?.githubRepositoryId;
			if (!id) throw new AoError("CLOUD_REPO_NOT_GRANTED", t("createProject.couldNotAdd"));
			return id;
		});
		const request = JSON.stringify([orgId, repo.githubRepositoryId, config]);
		if (ownAttempt.current?.request !== request) ownAttempt.current = { request, key: crypto.randomUUID(), color: nextBotColor([]) };
		const { key, color } = ownAttempt.current;
		return createOrchestratorOnUsedRepository<CloudCpProject>({
			name: repo.name,
			repositoryIds: [repo.githubRepositoryId, ...extraIds],
			create: async (name) => (await client.createOrchestrator(orgId, { name, color, config }, { idempotencyKey: `${key}:${name}` })).project,
			addRepository: async (projectId, id) => (await client.addProjectRepository(orgId, projectId, id)).project,
			remove: async (projectId) => {
				await client.deleteProject(orgId, projectId).catch((error: unknown) => {
					if (!(error instanceof CloudCpError && error.status === 404)) throw error;
				});
				ownAttempt.current = undefined;
			},
		});
	};

	const createProject = async (selection: { workerAgent: string; orchestratorAgent: string }) => {
		if (isCreating || org === undefined || (!standalone && selectedRepo === undefined)) return;
		setSubmitError(null);
		setIsCreating(true);
		let ownConfig: CloudCpCreateOrchestratorRequest["config"];
		try {
			const coder = coderSetup.coderConfig();
			if (coderTemplateMissing) {
				setSubmitError(t("createProject.coderTemplateRequired", { defaultValue: "Select a Coder template before creating this project." }));
				setIsCreating(false);
				return;
			}
			// The fields show their own errors; create stays blocked until they are valid.
			if (coderWorkspaceNamePrefixInvalid || extraReposInvalid || standaloneNameInvalid) {
				setIsCreating(false);
				return;
			}
			const additionalRepos = standalone ? [] : extraRepoUrls.filter((url) => url !== "");
			ownConfig = {
				worker: { agent: selection.workerAgent },
				orchestrator: { agent: selection.orchestratorAgent },
				...(coder ? { coder } : {}),
				...(offersSandboxChoice && effectiveSandboxProvider ? { sandboxProvider: effectiveSandboxProvider } : {}),
			};
			const config = {
				...ownConfig,
				// Every session clones these beside the main repository.
				...(additionalRepos.length > 0 ? { repos: additionalRepos.map((url) => ({ url })) } : {}),
			};
			// The App path authorizes by repository id and derives the default
			// branch server-side. Coder config nests under `config.coder`, which
			// the control plane reads for the dev-kit template. A standalone
			// project has no repository to authorize.
			const { project } = standalone || selectedRepo === undefined
				? await client.createStandaloneProject(org.id, { displayName: standaloneNameTrimmed, config })
				: await client.createGitHubProject(org.id, {
					githubRepositoryId: selectedRepo.githubRepositoryId,
					displayName: selectedRepo.name,
					config,
				});
			await finishCreate(project, offering);
			onCreated(project.id);
		} catch (err) {
			// In V2 a used repository becomes the person's own orchestrator.
			// Otherwise a repository backs at most one active project per workspace; the
			// control plane rejects a duplicate with `project_repository_exists`.
			// The project they asked for already exists, so open it and say so:
			// opening it silently reads as if a new project was created. If it
			// cannot be located, say where to find it instead.
			if (
				err instanceof CloudCpError &&
				err.code === "project_repository_exists" &&
				!standalone &&
				org !== undefined &&
				selectedRepo !== undefined
			) {
				if (orchestratorV2 && offering.features.includes(ORCHESTRATORS_FEATURE)) {
					try {
						const project = await createOwnOrchestrator(org.id, selectedRepo, ownConfig);
						await finishCreate(project, offering);
						ownAttempt.current = undefined;
						onCreated(project.id);
					} catch (cause) {
						setSubmitError(cause instanceof Error ? cause.message : t("createProject.couldNotAdd"));
						setIsCreating(false);
					}
					return;
				}
				const repoId = selectedRepo.githubRepositoryId;
				const repoFullName = selectedRepo.fullName.toLowerCase();
				try {
					let cursor: string | undefined;
					let existingId: string | undefined;
					for (let page = 0; page < 20 && existingId === undefined; page += 1) {
						const { items, page: info } = await client.listProjects(org.id, { limit: 100, cursor });
						const match =
							items.find((candidate) => candidate.githubRepositoryId === repoId) ??
							// Fallback for legacy projects stored without a repository id: match
							// the full `owner/name` path segment (not a loose substring, which
							// would let `acme/repo` match a sibling `acme/repo-two`).
							items.find((candidate) =>
								candidate.repositoryUrl.toLowerCase().replace(/\.git$/, "").endsWith(`/${repoFullName}`),
							);
						existingId = match?.id;
						if (!info.hasMore || info.nextCursor === undefined || info.nextCursor === cursor) break;
						cursor = info.nextCursor;
					}
					await queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
					if (existingId !== undefined) {
						showGlobalToast(t("createProject.cloudProjectExistsTitle"), t("createProject.cloudProjectExistsBody"));
						onCreated(existingId);
						return;
					}
				} catch {
					// Lookup failed: fall through to the message below.
				}
				setSubmitError(t("createProject.cloudProjectExistsNotFound"));
				setIsCreating(false);
				return;
			}
			setSubmitError(err instanceof Error ? err.message : t("createProject.couldNotAdd"));
			setIsCreating(false);
		}
	};

	return (
		<div className={onboardingPanelClass(dialog)}>
			{dialog ? (
				<>
					<DialogTitle className={cn(onboardingPanelTitleClass, onClose && "pr-12")}>{t("createProject.cloudCreate")}</DialogTitle>
					<DialogDescription className="sr-only">{t("createProject.cloudDescription")}</DialogDescription>
				</>
			) : (
				<h2 className={onboardingPanelTitleClass}>{t("createProject.cloudCreate")}</h2>
			)}
			{dialog && onClose ? (
				<CloseButton
					className="absolute right-3 top-3 z-10"
					aria-label={t("createProject.closeDialog")}
					disabled={isCreating}
					onClick={onClose}
				/>
			) : null}

			<div className={cn(onboardingPanelBodyClass, "pt-4")}>
				{onKindChange ? <CloudCreateKindTabs value="project" onChange={onKindChange} disabled={isCreating} /> : null}
				{standalone ? (
					<div className="flex flex-col gap-2 text-sm">
						<Label htmlFor="cloudStandaloneName" className={onboardingFormLabelClass}>
							{t("createProject.projectName", { defaultValue: "Project name" })}
						</Label>
						<Input
							id="cloudStandaloneName"
							value={standaloneName}
							onChange={(event) => {
								setStandaloneName(event.target.value);
								setSubmitError(null);
							}}
							maxLength={120}
							disabled={isCreating}
							autoComplete="off"
							aria-describedby="cloudStandaloneNameHint"
						/>
						<p id="cloudStandaloneNameHint" className={onboardingFieldHintClass}>
							{t("createProject.cloudStandaloneHint", {
								defaultValue: "Sessions start in an empty folder",
							})}
						</p>
						<Button
							type="button"
							variant="link"
							className="self-start text-label font-medium text-muted-foreground decoration-dotted decoration-muted-foreground/60 underline-offset-4 hover:decoration-foreground"
							disabled={isCreating}
							onClick={() => chooseProjectSource("repositories")}
						>
							{t("createProject.cloudUseRepositories", { defaultValue: "Use a repo instead" })}
						</Button>
					</div>
				) : (
				<div className="space-y-2">
					<Label className={onboardingFormLabelClass}>
						{t("createProject.cloudMainRepository", { defaultValue: "Main repository" })}
					</Label>

					{showGitHubConnectCard ? (
						<CloudGitHubConnectCard connection={github} disabled={isCreating} />
					) : (
						<SearchablePicker
							ariaLabel={t("createProject.selectRepository", { defaultValue: "Select a repository" })}
							fixedScroll
							placeholder={!appRepositoriesReady || githubAppRepos.isLoading
								? t("createProject.githubReposLoading", { defaultValue: "Loading repositories..." })
								: t("createProject.selectRepository", { defaultValue: "Select a repository" })}
							searchPlaceholder={t("createProject.searchRepositories", { defaultValue: "Search repositories" })}
							disabled={isCreating || !appRepositoriesReady || githubAppRepos.isLoading}
							value={selectedRepoId}
							options={(githubAppRepos.data ?? []).map((repo) => ({ value: repo.githubRepositoryId, label: repo.fullName, private: repo.isPrivate }))}
							onChange={selectMainRepo}
							action={{
								label: github.authorizationRequired
									? t("createProject.authorizeGitHub", { defaultValue: "Authorize GitHub" })
									: t("createProject.connectMoreRepositories", { defaultValue: "Connect more repositories" }),
								disabled: isCreating || githubOAuthBusy,
								onSelect: () => void connectGitHub(),
							}}
						/>
					)}
					<div className="flex items-center justify-between gap-3">
						<Button
							type="button"
							variant="link"
							className="text-label font-medium text-muted-foreground decoration-dotted decoration-muted-foreground/60 underline-offset-4 hover:decoration-foreground"
							disabled={isCreating}
							onClick={() => chooseProjectSource("standalone")}
						>
							{t("createProject.cloudStartWithoutRepository", { defaultValue: "Start without a repo" })}
						</Button>
						{appConnected && (githubAppRepos.data?.length ?? 0) > 0 ? (
							<Button
								type="button"
								variant="link"
								className="text-label font-medium text-muted-foreground decoration-dotted decoration-muted-foreground/60 underline-offset-4 hover:decoration-foreground"
								disabled={isCreating || githubOAuthBusy}
								onClick={() => void connectGitHub()}
							>
								{github.authorizationRequired
									? t("createProject.authorizeGitHub", { defaultValue: "Authorize GitHub" })
									: t("createProject.reconnectGitHub", { defaultValue: "Reconnect GitHub" })}
							</Button>
						) : null}
					</div>

					<CloudGitHubConnectionStatus connection={github} cardShown={showGitHubConnectCard} />

					{/* More repositories every session clones beside the main one. */}
					{selectedRepo !== undefined ? (
						<div className="space-y-2 pt-2">
							<Label className={onboardingFormLabelClass}>
								{t("createProject.cloudAdditionalRepositories", { defaultValue: "Additional repositories" })}
							</Label>
							<p className={onboardingFieldHintClass}>
								{t("createProject.cloudAdditionalRepositoriesHint", {
									defaultValue: "Each session clones these beside the main repository, on the same branch, so one task can change them together. The agent starts in the main repository.",
								})}
							</p>
							<CloudAdditionalReposEditor
								available={githubAppRepos.data ?? []}
								mainUrl={mainRepoUrl}
								value={extraRepoUrls}
								onChange={(next) => {
									setExtraRepoUrls(next);
									setSubmitError(null);
								}}
								onMakeMain={makeMainRepo}
								disabled={isCreating}
								loading={githubAppRepos.isLoading}
							/>
						</div>
					) : null}
				</div>
				)}

				{/* Coder template and size are inherited by every session. */}
				{usesCoder && (standalone || selectedRepo !== undefined) ? (
					<CloudCoderSetupFields
						setup={coderSetup}
						disabled={isCreating}
						projectName={standalone ? standaloneNameTrimmed : selectedRepo?.name ?? ""}
						repositoryUrls={standalone || !mainRepoUrl ? [] : [mainRepoUrl, ...extraRepoUrls]}
					/>
				) : null}

				{/* Agents, once a repository is chosen (a standalone project needs none). */}
				{(standalone || selectedRepo !== undefined) && org !== undefined ? (
					<CloudAgentSetupStep
						onBack={onBack}
						onCreate={(selection) => void createProject(selection)}
						isCreating={isCreating}
						createError={submitError}
						templateMissing={coderTemplateMissing}
						createBlocked={coderWorkspaceNamePrefixInvalid || extraReposInvalid || standaloneNameInvalid}
					/>
				) : null}

				{/* The agent step carries its own Back; show one here until it appears. */}
				{!standalone && selectedRepo === undefined ? (
					<div className={onboardingFooterActionsClass}>
						<Button type="button" variant="secondary" onClick={onBack} disabled={isCreating}>
							{t("createProject.back", { defaultValue: "Back" })}
						</Button>
					</div>
				) : null}
			</div>
		</div>
	);
}

type PlacementTile = (key: string, icon: ReactNode, label: string, hint: string, onClick?: () => void, badge?: string, data?: Record<`data-${string}`, string>) => ReactNode;

/**
 * The placement step's two tiles: On this computer, and the cloud tile, whose
 * copy is an experiment (cloud-tile-experiment.ts). Mounted for one showing of
 * the step: it reports the step shown once its price badge is known, the
 * choice, or backing out when the flow closes on it without one. Each event
 * carries the copy variant and the badge it showed.
 */
function PlacementTiles({ tile, hasRemoteHosts, onLocal, onCloud }: { tile: PlacementTile; hasRemoteHosts: boolean; onLocal: () => void; onCloud?: () => void }) {
	const { t } = useTranslation();
	const variant = useCloudTileCopyVariant();
	const offer = useCloudOffer();
	const copy = placementCloudCopy(variant, offer.badge);
	const context = { variant, badge: copy.badge?.kind ?? "none", signedIn: offer.signedIn } as const;
	const contextRef = useRef(context);
	contextRef.current = context;
	const showing = useRef<"pending" | "shown" | "chosen">("pending");
	useEffect(() => {
		if (showing.current !== "pending" || !offer.ready) return;
		showing.current = "shown";
		reportProjectPlacementShown(contextRef.current);
	}, [offer.ready]);
	useEffect(() => () => {
		if (showing.current === "shown") reportProjectPlacementBackedOut(contextRef.current);
	}, []);
	const choose = (placement: "local" | "cloud") => {
		if (showing.current === "shown") reportProjectPlacementChosen(contextRef.current, placement);
		showing.current = "chosen";
		if (placement === "local") onLocal();
		else onCloud?.();
	};
	return (
		<>
			{tile(
				"local",
				<Laptop className="size-icon-display" aria-hidden="true" />,
				// With remote machines connected, the machine picker lives behind this tile.
				hasRemoteHosts ? t("createProject.placementMachines") : t("createProject.placementLocal"),
				hasRemoteHosts ? t("createProject.placementMachinesDesc") : t("createProject.placementLocalDesc"),
				() => choose("local"),
			)}
			{tile(
				"cloud",
				<Cloud className="size-icon-display" aria-hidden="true" />,
				t(copy.title),
				t(copy.hint),
				() => choose("cloud"),
				copy.badge ? cloudOfferBadgeLabel(copy.badge, t) : undefined,
				{ "data-cloud-tile-variant": variant, "data-testid": "placement-cloud" },
			)}
		</>
	);
}

/** Shared source chooser for first-run and subsequent project creation. */
function ImportSourcePicker({
	cloudEnabled = false,
	cloudGateLoading = false,
	closeDisabled,
	dialog = false,
	disabled,
	hostLabel,
	hostId,
	localChosen,
	remoteHosts = [],
	onCloudSelect,
	onClose,
	onCreateStandaloneAgent,
	onLocalChosenChange,
	onSelect,
	onSelectHost,
}: {
	cloudEnabled?: boolean;
	cloudGateLoading?: boolean;
	localChosen: boolean;
	onLocalChosenChange: (chosen: boolean) => void;
	closeDisabled?: boolean;
	dialog?: boolean;
	disabled: boolean;
	hostLabel?: string;
	hostId?: string;
	remoteHosts?: readonly RemoteHost[];
	onCloudSelect?: () => void;
	onClose?: () => void;
	onCreateStandaloneAgent?: () => void;
	onSelect: (source: ProjectSource) => void;
	onSelectHost?: (hostId?: string) => void;
}) {
	const { t } = useTranslation();
	// With Cloud available, ask "Local or Cloud?" first so cloud and local
	// sources never share one list. Cloud never runs on a remote machine, so a
	// preselected host skips the question.
	const cloudOffered = cloudEnabled && Boolean(onCloudSelect);
	const askPlacement = cloudOffered && !hostId && !localChosen;
	const reduceMotion = useReducedMotion();
	// Until the cloud gate is known, render no step: showing the local list and
	// then swapping in the Local/Cloud tiles reads as a glitch. A daemon that is
	// still booting retries for a while, so stop waiting after a beat.
	const [gateWaitOver, setGateWaitOver] = useState(false);
	useEffect(() => {
		if (!cloudGateLoading) return;
		const timer = window.setTimeout(() => setGateWaitOver(true), 500);
		return () => window.clearTimeout(timer);
	}, [cloudGateLoading]);
	const gateKnown = !cloudGateLoading || gateWaitOver;
	// Switching steps only resizes the panel: it springs to the new content's
	// height while the two steps cross-fade in place (popLayout overlaps them).
	const bodyRef = useRef<HTMLDivElement>(null);
	const [bodyHeight, setBodyHeight] = useState<number | "auto">("auto");
	useLayoutEffect(() => {
		const body = bodyRef.current;
		if (!body || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => setBodyHeight(body.offsetHeight));
		observer.observe(body);
		return () => observer.disconnect();
	}, []);
	// The outgoing step overlaps the incoming one while it fades, so it stops
	// taking clicks at once: a quick double-click must not hit the next step.
	const fade = {
		initial: { opacity: 0 },
		animate: { opacity: 1 },
		exit: { opacity: 0, pointerEvents: "none" as const },
		transition: { duration: reduceMotion ? 0 : MOTION_S.fast, ease: EASE_OUT },
	};
	// The focused tile unmounts when the step changes; hand focus to the new
	// step's first control so keyboard users are not dropped to the top.
	const step = !gateKnown ? "none" : askPlacement ? "placement" : "sources";
	const previousStep = useRef(step);
	useEffect(() => {
		const previous = previousStep.current;
		previousStep.current = step;
		if (previous === "none" || previous === step) return;
		bodyRef.current?.querySelector<HTMLElement>(`[data-step="${step}"] button:not(:disabled)`)?.focus({ preventScroll: true });
	}, [step]);
	const showBack = cloudOffered && !askPlacement;
	const hasRemoteHosts = remoteHosts.length > 0 && Boolean(onSelectHost);
	// Each return to the placement step is a new showing for its events, even
	// when the step's fading-out tiles are brought back instead of remounted.
	const placementShowing = useRef({ step, count: 0 });
	if (placementShowing.current.step !== step) {
		placementShowing.current = { step, count: placementShowing.current.count + (step === "placement" ? 1 : 0) };
	}
	const backToPlacement = () => {
		if (hostId) onSelectHost?.(undefined);
		onLocalChosenChange(false);
	};
	const createStandaloneAgent = () => {
		onClose?.();
		onCreateStandaloneAgent?.();
	};
	// Both steps use the same tile so they read as one family. A badge (the
	// Cloud tile's price) sits after the label and is read with it.
	const tile = (key: string, icon: ReactNode, label: string, hint: string, onClick?: () => void, badge?: string, data?: Record<`data-${string}`, string>) => (
		<Pressable
			key={key}
			className="group flex flex-col items-start gap-5 rounded-lg bg-interactive-hover p-4 hover:bg-interactive-active disabled:pointer-events-none disabled:opacity-50"
			aria-label={badge ? `${label}, ${badge}` : label}
			disabled={disabled}
			onClick={onClick}
			{...data}
		>
			<span className="flex shrink-0 text-muted-foreground group-hover:text-foreground">{icon}</span>
			<span className="min-w-0">
				<span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-body font-medium text-foreground">
					{label}
					{badge ? <Badge variant="outline" className="h-4 px-1.5 text-caption font-medium" data-testid="cloud-offer-badge">{badge}</Badge> : null}
				</span>
				<span className="mt-1 block text-pretty text-label leading-5 text-muted-foreground">{hint}</span>
			</span>
		</Pressable>
	);
	const localSources: Array<{ source: ProjectSource; icon: ReactNode; label: string; description: string }> = [
		{
			source: "clone",
			icon: <GitFork className="size-icon-display" aria-hidden="true" />,
			label: t("createProject.cloneFromGit"),
			description: t("createProject.cloneFromGitDesc"),
		},
		{
			source: "local",
			icon: <FolderClosed className="size-icon-display" aria-hidden="true" />,
			label: t("createProject.openLocal"),
			description: hostLabel ? t("remote.openExistingProjectDesc", { label: hostLabel }) : t("createProject.openLocalDesc"),
		},
		{
			source: "workspace",
			icon: <Folders className="size-icon-display" aria-hidden="true" />,
			label: t("createProject.addWorkspace"),
			description: t("createProject.workspaceDesc"),
		},
	];
	const title = hostLabel ? t("remote.addProjectOn", { label: hostLabel, defaultValue: "New project on {{label}}" }) : t("createProject.addCodeTitle");
	// A non-breaking space keeps the subtitle's line while the step is unknown.
	const description = !gateKnown
		? "\u00a0"
		: askPlacement
		? t("createProject.placementQuestion")
		: hostLabel
			? t("remote.projectPathHint", { label: hostLabel, defaultValue: "How do you want to start on {{label}}?" })
			: t("createProject.addCodeDescription");
	return (
		<div className={onboardingPanelClass(dialog)}>
			{showBack ? (
				<Button type="button" variant="ghost" size="icon" className="absolute left-2.5 top-2.5" aria-label={t("createProject.backToPlacement")} disabled={disabled} onClick={backToPlacement}>
					<ChevronRight className="size-icon-md rotate-180" aria-hidden="true" />
				</Button>
			) : null}
			{dialog ? (
				<DialogTitle className={cn(onboardingPanelTitleClass, showBack && "pl-12")}>{title}</DialogTitle>
			) : (
				<h2 className={cn(onboardingPanelTitleClass, showBack && "pl-12")}>{title}</h2>
			)}
			{dialog ? (
				<DialogDescription className={cn(onboardingPanelDescriptionClass, showBack && "pl-12")}>{description}</DialogDescription>
			) : (
				<p className={cn(onboardingPanelDescriptionClass, showBack && "pl-12")}>{description}</p>
			)}
			<motion.div
				className="relative overflow-hidden"
				initial={false}
				animate={{ height: bodyHeight }}
				transition={reduceMotion ? { duration: 0 } : { type: "spring", duration: MOTION_S.slow, bounce: 0 }}
			>
			<div ref={bodyRef} className="flow-root">
			<AnimatePresence mode="popLayout" initial={false}>
			{!gateKnown ? null : askPlacement ? (
				<motion.div key="placement" data-step="placement" {...fade} className="grid grid-cols-2 gap-3 px-4 pb-4">
					<PlacementTiles
						key={placementShowing.current.count}
						tile={tile}
						hasRemoteHosts={hasRemoteHosts}
						onLocal={() => onLocalChosenChange(true)}
						onCloud={onCloudSelect}
					/>
				</motion.div>
			) : (
				<motion.div key="sources" data-step="sources" {...fade}>
					{hasRemoteHosts && onSelectHost && <div className="mx-4 mb-4 flex items-center justify-between gap-3">
						<Label htmlFor="create-project-machine">{t("createProject.machine")}</Label>
						<Select value={hostId ?? "__local__"} onValueChange={(value) => onSelectHost(value === "__local__" ? undefined : value)}>
							<SelectTrigger id="create-project-machine" className="max-w-[65%]"><SelectValue /></SelectTrigger>
							<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
								<SelectItem value="__local__">{t("settings.harness.thisComputer")}</SelectItem>
								{remoteHosts.map((host) => <SelectItem key={host.hostId} value={host.hostId} disabled={host.status !== "connected"}>{host.label}</SelectItem>)}
							</SelectContent>
						</Select>
					</div>}
					<div className="grid grid-cols-2 gap-3 px-4 pb-4">
						{localSources.map(({ source, icon, label, description }) => tile(source, icon, label, description, () => onSelect(source)))}
						{onCreateStandaloneAgent
							? tile("standalone", <MessageSquarePlus className="size-icon-display" aria-hidden="true" />, t("home.newStandaloneAgent"), t("createProject.standaloneDesc"), createStandaloneAgent)
							: null}
					</div>
				</motion.div>
			)}
			</AnimatePresence>
			</div>
			</motion.div>
			{dialog && onClose ? (
				<CloseButton
					className="absolute right-3 top-3"
					aria-label={t("createProject.closeDialog")}
					disabled={closeDisabled ?? disabled}
					onClick={onClose}
				/>
			) : null}
		</div>
	);
}

function ProjectImportDialog({
	approvedActions,
	disabled,
	events,
	githubRepository,
	remote = false,
	onBack,
	onChangeApprovedActions,
	onChangeFolder,
	onChangeGitHubRepository,
	onChangeRemote,
	onContinue,
	onContinueProject,
	onOpenChange,
	onTryWorkspace,
	open,
	remoteUrl,
	shake,
	step,
	isPreparingGit,
	validation,
}: {
	approvedActions: string[];
	disabled: boolean;
	events: GitPreparationEvent[];
	githubRepository: ProjectGitHubRepository | null;
	remote?: boolean;
	onBack: () => void;
	onChangeApprovedActions: (actions: string[]) => void;
	onChangeFolder: () => void;
	onChangeGitHubRepository: (repository: ProjectGitHubRepository) => void;
	onChangeRemote: (value: string) => void;
	onContinue: () => void;
	onContinueProject: () => void;
	onOpenChange: (open: boolean) => void;
	onTryWorkspace: () => void;
	open: boolean;
	remoteUrl: string;
	shake: boolean;
	step: ProjectImportStep | null;
	isPreparingGit: boolean;
	validation: ImportValidationResult | null;
}) {
	const { t } = useTranslation();
	const requiredActions = validation?.root.requiredActions ?? [];
	const needsRemote = importNeedsRemoteSetup(requiredActions);
	const githubOwner = githubRepository?.owner.trim() ?? "";
	const githubNameInput = githubRepository?.name ?? "";
	const githubName = normalizeGitHubRepositoryName(githubNameInput);
	const githubNameWasNormalized = githubName !== "" && githubName !== githubNameInput.trim();
	// Typed, but nothing GitHub accepts is left of it (only symbols, emoji or non-Latin letters).
	const githubNameHasNoValidCharacters = githubName === "" && githubNameInput.trim() !== "";
	const isPrivate = githubRepository?.private ?? true;
	const visibilityLabel = isPrivate
		? t("createProject.privateRepository", { defaultValue: "Private repository" })
		: t("createProject.publicRepository", { defaultValue: "Public repository" });
	const visibilityHelper = isPrivate
		? t("createProject.privateRepositoryHelper", {
				defaultValue: "Only you and people you invite can see this repo",
		  })
		: t("createProject.publicRepositoryHelper", {
				defaultValue: "Anyone on the internet can see this repo",
		  });
	const [githubOwners, setGitHubOwners] = useState<GitHubOwner[]>([]);
	const [customGitHubOwner, setCustomGitHubOwner] = useState(remote);
	const selectedGitHubOwner = githubOwners.find((owner) => owner.login === githubOwner);
	const [availability, setAvailability] = useState<GitHubRepositoryAvailability>({ state: "idle" });
	// Bumped when GitHub setup finishes, so owner and name checks that ran while signed out run again.
	const [githubReadyNonce, setGitHubReadyNonce] = useState(0);
	const githubNameDescription = [
		availability.state === "unavailable" ? "githubRepoNameError" : null,
		githubNameWasNormalized ? "githubRepoNameNormalization" : null,
		githubNameHasNoValidCharacters ? "githubRepoNameNoValidCharacters" : null,
	].filter(Boolean).join(" ") || undefined;
	useEffect(() => {
		if (!open || !needsRemote || remote) return;
		let cancelled = false;
		const applyOwners = (owners: GitHubOwner[]) => {
			if (!cancelled) {
				setGitHubOwners(owners);
				const owner = owners[0]?.login ?? "";
				if (owner && githubRepository?.owner === "" && !customGitHubOwner) {
					const next = { ...githubRepository, owner };
					onChangeGitHubRepository(next);
					onChangeRemote(githubRepositoryRemoteUrl(next));
				}
			}
		};
		void aoBridge.app.getCachedGitHubOwners().then(applyOwners).catch(() => undefined);
		void aoBridge.app.refreshGitHubOwners().then(applyOwners).catch(() => undefined);
		return () => { cancelled = true; };
	}, [customGitHubOwner, githubReadyNonce, githubRepository, needsRemote, onChangeGitHubRepository, onChangeRemote, open, remote]);
	useEffect(() => {
		if (remote) {
			setAvailability({ state: "idle" });
			return;
		}
		if (!open || !needsRemote || !githubOwner || !githubName) {
			setAvailability({ state: "idle" });
			return;
		}
		setAvailability({ state: "checking" });
		let cancelled = false;
		const timer = window.setTimeout(() => {
			void aoBridge.app.checkGitHubRepositoryAvailability({ owner: githubOwner, name: githubName })
				.then((result) => {
					if (cancelled) return;
					setAvailability(result.available ? { state: "available" } : { state: "unavailable", message: result.message });
				})
				.catch(() => {
					if (!cancelled) setAvailability({ state: "unavailable", message: t("createProject.githubRepoUnavailable") });
				});
		}, 250);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [githubName, githubOwner, githubReadyNonce, needsRemote, open, remote, t]);
	if (!validation || !step) return null;
	const hasChildRepos = (validation.childRepos?.length ?? 0) > 0;
	const mustImportAsWorkspace = step === "blocked" && validation.nextStep === "choose_import_kind" && hasChildRepos;
	const hasFailedStep = events.some((event) => event.state === "error");
	const latestEvents = mergePreparationEvents([], events);
	const missingApprovals = validation.root.requiredActions.filter((action) => !approvedActions.includes(action));
	const continueDisabled = disabled || missingApprovals.length > 0 || (needsRemote && (!githubOwner || !githubName || (!remote && availability.state !== "available")));
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent overlay={false} showCloseButton={false}
				className={cn("flex max-h-[min(640px,calc(100svh-24px))] w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden p-0 gap-0 max-w-none", shake && "modal-shake")}
				onInteractOutside={(event) => event.preventDefault()}
				onPointerDownOutside={(event) => event.preventDefault()}
			>
				<div className="relative flex shrink-0 items-center gap-3 px-4 pt-3">
					<Button type="button" variant="secondary" size="icon" aria-label={t("createProject.backToSource")} disabled={disabled} onClick={onBack}>
						<ChevronRight className="size-icon-md rotate-180" aria-hidden="true" />
					</Button>
					<div className="min-w-0 flex-1 pr-8">
						<DialogTitle className="text-dialog-title font-semibold text-[var(--color-text-import-title)]">
							{step === "prepare_git"
								? t("createProject.prepareProjectTitle")
								: t("createProject.importProject")}
						</DialogTitle>
						<DialogDescription className="sr-only">
							{step === "blocked"
								? t("createProject.projectImportBlocked")
								: t("createProject.projectImportApproval")}
						</DialogDescription>
					</div>
					<DialogClose asChild>
						<CloseButton aria-label={t("createProject.closeProjectImport")} disabled={disabled} />
					</DialogClose>
				</div>
				<div className="min-h-0 space-y-4 overflow-y-auto px-4 pb-1 pt-4">
					<div className="space-y-2">
						<Label htmlFor="projectImportFolder" className="text-control font-semibold text-[var(--color-text-import-title)]">
							{t("createProject.projectFolder")}
						</Label>
						<PathRow
							action={t("createProject.change")}
							ariaLabel={t("createProject.change")}
							disabled={disabled}
							id="projectImportFolder"
							icon={<Folder className="size-icon-md shrink-0 text-[var(--color-text-import-muted)]" aria-hidden="true" />}
							onClick={onChangeFolder}
						>
							{displayImportPath(validation.root.repoPath)}
						</PathRow>
					</div>
					{mustImportAsWorkspace ? (
						<p className="text-body leading-6 text-[var(--color-text-import-muted)]">
							{t("createProject.projectMustBeWorkspace", { defaultValue: "This folder contains child Git repositories. Import it as a workspace instead." })}
						</p>
					) : null}
					{validation.warning ? (
						<div className="border-l-2 border-caution/60 pl-3 text-label leading-5 text-muted-foreground">
							{validation.warning}
						</div>
					) : null}
					{step === "prepare_git" ? (
						<section className="space-y-2">
							{needsRemote ? (
								<p className="text-body leading-5 text-[var(--color-text-import-muted)]">
									<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.9em] text-foreground">{projectNameFromPath(validation.root.repoPath)}</code>{" "}
									{t("createProject.noGitHubRemote")}
								</p>
							) : null}
							{isPreparingGit ? (
								<span className="text-caption text-muted-foreground" role="status">
									{t("createProject.projectSetupRunning")}
								</span>
							) : null}
							{needsRemote ? (
								<WithGitHubState>
								{(gh) => (remote || !gh.needsSetup) ? (
								<div className="space-y-3 pt-1">
										<div className="space-y-1.5">
											<Label htmlFor="githubRepoOwner" className="text-label font-medium text-[var(--color-text-import-title)]">{t("createProject.githubOwner")}</Label>
											<Select
												value={customGitHubOwner ? "__custom__" : githubRepository?.owner ?? ""}
												disabled={disabled}
												onValueChange={(owner) => {
													if (owner === "__custom__") {
														setCustomGitHubOwner(true);
														return;
													}
													setCustomGitHubOwner(false);
													const next = { owner, name: githubRepository?.name ?? "", private: githubRepository?.private ?? true };
													onChangeGitHubRepository(next);
													onChangeRemote(githubRepositoryRemoteUrl(next));
												}}
											>
												<SelectTrigger id="githubRepoOwner" size="sm" className="h-8 w-full font-mono text-label" aria-label={t("createProject.githubOwner")}>
													<SelectValue placeholder={t("createProject.githubOwner")}>
														{customGitHubOwner ? (
															<span className="flex items-center gap-2">
														<GitHubIcon className="size-icon-md" />
																{t("createProject.otherGitHubOwner")}
															</span>
														) : selectedGitHubOwner ? (
															<span className="flex items-center gap-2">
																<img className="size-4 rounded-full" src={selectedGitHubOwner.avatarUrl} alt="" />
																{selectedGitHubOwner.login}
															</span>
														) : null}
													</SelectValue>
												</SelectTrigger>
												<SelectContent position="popper" side="bottom" align="start" sideOffset={4}>
													{githubOwners.map((owner) => (
														<SelectItem key={owner.login} value={owner.login}>
															<span className="flex items-center gap-2">
																<img className="size-4 rounded-full" src={owner.avatarUrl} alt="" />
																{owner.login}
															</span>
														</SelectItem>
													))}
													<SelectItem value="__custom__">
														<span className="flex items-center gap-2">
														<GitHubIcon className="size-icon-md" />
																{t("createProject.useDifferentGitHubOwner")}
														</span>
													</SelectItem>
												</SelectContent>
											</Select>
											{customGitHubOwner ? (
												<Input
													id="githubRepoCustomOwner"
													aria-label={t("createProject.githubOwner")}
													className="h-8 bg-[var(--color-bg-import-card)] font-mono text-label"
													disabled={disabled}
													placeholder={t("createProject.githubOwner")}
													value={githubRepository?.owner ?? ""}
													onChange={(event) => {
														const next = { owner: event.target.value, name: githubRepository?.name ?? "", private: githubRepository?.private ?? true };
														onChangeGitHubRepository(next);
														onChangeRemote(githubRepositoryRemoteUrl(next));
													}}
												/>
											) : null}
										</div>
										<div className="space-y-1.5">
											<Label htmlFor="githubRepoName" className="text-label font-medium text-[var(--color-text-import-title)]">{t("createProject.githubRepositoryName")}</Label>
											<div className="relative">
												<Input
													id="githubRepoName"
													aria-label={t("createProject.githubRepositoryName")}
													aria-describedby={githubNameDescription}
													aria-invalid={availability.state === "unavailable" ? true : undefined}
													className="h-8 bg-[var(--color-bg-import-card)] pr-8 font-mono text-label"
													disabled={disabled}
													value={githubRepository?.name ?? ""}
													onChange={(event) => {
														const next = { owner: githubRepository?.owner ?? "", name: event.target.value, private: githubRepository?.private ?? true };
														onChangeGitHubRepository(next);
														onChangeRemote(githubRepositoryRemoteUrl(next));
													}}
												/>
												<AnimatePresence initial={false}>
													{availability.state === "checking" ? (
														<motion.span
															initial={{ opacity: 0, filter: "blur(2px)" }}
															animate={{ opacity: 1, filter: "blur(0px)" }}
															exit={{ opacity: 0, filter: "blur(2px)" }}
															transition={{ duration: MOTION_S.normal, ease: EASE_OUT }}
															className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2"
															aria-label={t("createProject.githubRepoChecking")}
															role="status"
														>
															<LoaderCircle className="size-icon-sm animate-spin text-muted-foreground" aria-hidden="true" />
														</motion.span>
													) : null}
												</AnimatePresence>
											</div>
											{/* Below the field and free to wrap, so a two-clause message is never clipped. */}
											<AnimatePresence initial={false}>
												{availability.state === "unavailable" ? (
													<motion.p
														id="githubRepoNameError"
														initial={{ opacity: 0, filter: "blur(2px)" }}
														animate={{ opacity: 1, filter: "blur(0px)" }}
														exit={{ opacity: 0, filter: "blur(2px)" }}
														transition={{ duration: MOTION_S.normal, ease: EASE_OUT }}
														className="text-label leading-5 text-destructive"
														role="alert"
													>
														{availability.message ?? t("createProject.githubRepoUnavailable")}
													</motion.p>
												) : null}
											</AnimatePresence>
											{githubNameHasNoValidCharacters ? (
												<p id="githubRepoNameNoValidCharacters" className="text-label leading-5 text-destructive" role="alert">
													{t("createProject.githubRepoNameNoValidCharacters")}
												</p>
											) : null}
											{githubNameWasNormalized ? (
												<p id="githubRepoNameNormalization" className="text-caption leading-4 text-muted-foreground">
													{t("createProject.githubRepoWillCreate", { repo: githubName })}
												</p>
											) : null}
										</div>
										<div className="flex items-center justify-between gap-3 py-1">
											<Label htmlFor="githubRepoPrivate" className="flex items-center gap-2.5 min-w-0">
												{isPrivate ? (
													<Lock className="size-icon-md shrink-0 text-[var(--color-text-import-muted)]" aria-hidden="true" />
												) : (
													<Globe className="size-icon-md shrink-0 text-[var(--color-text-import-muted)]" aria-hidden="true" />
												)}
												<div className="min-w-0 space-y-0.5">
													<span className="block text-label font-medium leading-4 text-[var(--color-text-import-title)]">
														{visibilityLabel}
													</span>
													<span id="githubRepoVisibilityHelp" className="block text-caption leading-4 text-[var(--color-text-import-muted)]">
														{visibilityHelper}
													</span>
												</div>
											</Label>
											<Switch
												id="githubRepoPrivate"
												aria-label={visibilityLabel}
												aria-describedby="githubRepoVisibilityHelp"
												checked={isPrivate}
												disabled={disabled}
												onCheckedChange={(privateRepository) =>
													onChangeGitHubRepository({
														owner: githubRepository?.owner ?? "",
														name: githubRepository?.name ?? "",
														private: privateRepository,
													})
												}
											/>
										</div>
								</div>
								) : <GitHubSetupPanel onReady={() => setGitHubReadyNonce((nonce) => nonce + 1)} />}
								</WithGitHubState>
							) : (
									<div className="space-y-2 rounded-md border border-border/70 bg-background/40 p-3">
										<GitSetupFields
											actions={validation.root.requiredActions}
											approved={missingApprovals.length === 0}
											disabled={disabled}
											onApprovalChange={(approved) => onChangeApprovedActions(approved ? [...validation.root.requiredActions] : [])}
											onRemoteChange={onChangeRemote}
											remoteUrl={remoteUrl}
											showActionSummary={false}
										/>
									</div>
								)}
								{latestEvents.length > 0 ? (
									<div className="space-y-1.5 rounded-md border border-border/70 bg-background/30 p-3" aria-live="polite">
										{latestEvents.map((event) => {
											const failure = event.state === "error" ? gitPreparationErrorText(event) : null;
											return (
											<div key={`${event.repoPath}:${event.action}`} className="space-y-1">
											<div className="flex items-center gap-2 text-label">
												{event.state === "success" ? <CheckCircle2 className="size-icon-sm text-success" aria-hidden="true" /> : event.state === "error" ? <XCircle className="size-icon-sm text-destructive" aria-hidden="true" /> : <CircleDashed className={cn("size-icon-sm", event.state === "running" ? "animate-spin text-primary" : "text-muted-foreground")} aria-hidden="true" />}
												<span className="min-w-0 flex-1 truncate">{displayImportPath(event.repoPath)} · {gitActionLabel(event.action)}</span>
												<span className="text-muted-foreground">{event.state === "success" ? t("createProject.projectSetupComplete", { defaultValue: "Done" }) : event.state === "error" ? t("createProject.projectSetupError", { defaultValue: "Needs attention" }) : event.state === "running" ? t("createProject.projectSetupInProgress", { defaultValue: "In progress" }) : t("createProject.projectSetupQueued", { defaultValue: "Queued" })}</span>
											</div>
											{failure ? (
												<div className="space-y-1 pl-5.5" role="alert">
													<p className="text-pretty text-label leading-5 text-destructive">{failure.message}</p>
													{failure.detail && failure.detail !== failure.message ? (
														<p className="whitespace-pre-wrap break-words font-mono text-caption leading-4 text-muted-foreground [overflow-wrap:anywhere]">{failure.detail}</p>
													) : null}
												</div>
											) : null}
											</div>
											);
										})}
									</div>
								) : null}
								{missingApprovals.length > 0 ? (
									<p className="text-caption leading-4 text-muted-foreground">
										{t("createProject.projectSetupContinue")}
									</p>
								) : null}
						</section>
					) : null}
				</div>
				<div className="flex shrink-0 items-center justify-end gap-2 px-4 pb-4 pt-3">
					{mustImportAsWorkspace ? (
						<Button type="button" variant="primary" disabled={disabled} onClick={onTryWorkspace}>{t("createProject.importAsWorkspace")}</Button>
					) : step === "blocked" ? (
						<>
							<Button type="button" variant="secondary" disabled={disabled} onClick={onBack}>
								{t("createProject.back")}
							</Button>
							{hasChildRepos || Boolean(validation.warning) ? <Button type="button" variant="primary" disabled={disabled} onClick={onContinueProject}>{t("createProject.cloneContinue")}</Button> : null}
						</>
					) : null}
					{step === "prepare_git" ? (
						<>
							<Button type="button" variant="secondary" disabled={disabled} onClick={onBack}>
								{t("createProject.back")}
							</Button>
							<Button type="button" variant="primary" disabled={continueDisabled} onClick={onContinue}>
								{hasFailedStep
									? t("createProject.retry")
									: needsRemote
										? t("createProject.createRepositoryAndContinue")
										: t("createProject.cloneContinue")}
							</Button>
						</>
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function CreateProjectFolderDialog({
	disabled,
	error,
	kind,
	onBack,
	onChooseFolder,
	onContinue,
	onContinueAsProject,
	onOpenChange,
	open,
	scan,
	validation,
	isPreparingGit,
	shake,
}: {
	disabled: boolean;
	error: string | null;
	kind: ProjectKind;
	onBack: () => void;
	onChooseFolder: () => void;
	onContinue: () => void;
	onContinueAsProject: () => void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	scan: ImportFolderScan | null;
	validation: ImportValidationResult | null;
	isPreparingGit: boolean;
	shake: boolean;
}) {
	const { t } = useTranslation();
	const isWorkspace = kind === "workspace";
	const displayRepos = isWorkspace ? mergeWorkspaceImportRepos(scan, validation) : normalizeImportRepos(scan?.repos ?? []);
	const workspaceHasNoChildGitRepos = isWorkspace && validation?.blockingErrors.includes("WORKSPACE_CHILD_REPO_REQUIRED");
	const workspaceRootIsProject = isWorkspace && validation?.root.isRepo === true && validation.root.hasOrigin === true;
	const workspaceValidationBlocked = isWorkspace && validation !== null && (!validation.isValid || validation.nextStep === "error") && !workspaceHasNoChildGitRepos;
	const workspaceExcludedRepos = isWorkspace ? displayRepos.filter((repo) => repo.isRepo && repo.requiredActions.length > 0) : [];
	// The daemon registers children without a commit or origin as not set up and
	// leaves them out of sessions, so only block when no child repo is ready.
	const workspaceHasReadyRepo = displayRepos.some((repo) => repo.isRepo && repo.requiredActions.length === 0 && repo.status !== "error" && repo.blockingErrors.length === 0);
	const workspaceReposNeedSetup = workspaceExcludedRepos.length > 0 && !workspaceHasReadyRepo;
	const workspaceReposExcluded = workspaceExcludedRepos.length > 0 && workspaceHasReadyRepo;
	const workspaceSetupReady = !isWorkspace || (!workspaceHasNoChildGitRepos && !workspaceReposNeedSetup);
	const failedRepos =
		displayRepos.filter(
			(repo) =>
				(repo.status === "error" || !repo.hasRemote) &&
				repo.requiredActions.length === 0 &&
				!repo.needsGitInit &&
				repo.reason !== "Repository must have at least one commit.",
		) ?? [];
	const hasScan = scan !== null;
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent overlay={false} showCloseButton={false} className={cn("flex max-h-[min(640px,calc(100svh-24px))] w-[min(640px,calc(100vw-24px))] flex-col overflow-hidden p-0 gap-0 max-w-none", shake && "modal-shake")}>
				<div className="relative flex shrink-0 items-start gap-3 px-4 pt-3">
					<Button
						type="button"
						variant="secondary"
						size="icon"
						aria-label={t("createProject.backToType")}
						disabled={disabled}
						onClick={onBack}
					>
						<ChevronRight className="size-icon-md rotate-180" aria-hidden="true" />
					</Button>
					<div className="min-w-0 flex-1">
						<DialogTitle className="text-dialog-title font-semibold text-[var(--color-text-import-title)]">
							{isWorkspace ? t("createProject.importWorkspace") : t("createProject.importProject")}
						</DialogTitle>
						<DialogDescription className="sr-only">
							{isWorkspace ? t("createProject.importWorkspaceDesc") : t("createProject.importProjectDesc")}
						</DialogDescription>
					</div>
					{/* This step's footer offers Back, not Cancel, so the ✕ is its way out. */}
					{workspaceHasNoChildGitRepos ? (
						<DialogClose asChild>
							<CloseButton aria-label={t("common.close")} disabled={disabled} />
						</DialogClose>
					) : null}
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto px-4 pb-1 pt-3">
					{hasScan ? (
						<div className="space-y-3">
							{!workspaceHasNoChildGitRepos ? <PathRow
								action={t("createProject.change")}
								disabled={disabled}
								icon={<Folder className="size-icon-md shrink-0 text-[var(--color-text-import-muted)]" aria-hidden="true" />}
								onClick={onChooseFolder}
							>
								{displayImportPath(scan.path)}
							</PathRow> : null}

							{error && !isWorkspace && (
								<div className="rounded-lg border border-destructive/40 bg-destructive/10">
									<div className="border-b border-destructive/30 px-3 py-2 font-mono text-caption font-semibold uppercase tracking-[0.12em] text-destructive">
										<span className="mr-2 inline-block size-2 rounded-full bg-destructive" aria-hidden="true" />
										{isWorkspace ? t("createProject.importFailedWorkspace") : t("createProject.importFailedProject")}
									</div>
					<div className="px-3 py-2 text-label leading-5 text-destructive">{error}</div>
					<div className="border-t border-destructive/30 px-3 py-2 text-label text-[var(--color-text-import-muted)]">
						{t("createProject.footerReview")}
					</div>
									{failedRepos.length > 0 && (
										<div className="border-t border-destructive/30">
								{failedRepos.map((repo) => (
									<ImportRepoRow key={repo.path} repo={repo} failed />
								))}
								<div className="border-t border-destructive/30 px-3 py-2 text-label text-[var(--color-text-import-muted)]">
									{t("createProject.footerResolve", { count: failedRepos.length })}
								</div>
							</div>
									)}
								</div>
							)}
							{workspaceHasNoChildGitRepos && !error ? <p className="text-body leading-6 text-[var(--color-text-import-muted)]">{t("createProject.workspaceRequiresInitializedChildRepo")}</p> : null}
							{workspaceRootIsProject && !error ? <p className="text-body leading-6 text-[var(--color-text-import-muted)]">{t("createProject.workspaceRootIsProject")}</p> : null}
							{workspaceReposNeedSetup && !error ? <p className="text-control leading-5 text-destructive">{t("createProject.workspaceRemoteSetupRequired")}</p> : null}
							{workspaceReposExcluded && !error ? <p className="text-control leading-5 text-[var(--color-text-import-muted)]">{t("createProject.workspaceReposExcluded", { count: workspaceExcludedRepos.length })}</p> : null}

						{workspaceRootIsProject || workspaceHasNoChildGitRepos ? null : isWorkspace ? <WorkspaceImportRepoList excludeUnready={workspaceReposExcluded} repos={displayRepos} /> : displayRepos.length > 0 ? <div className="divide-y divide-border/50 overflow-hidden rounded-sm bg-[var(--color-bg-import-card)]">
							{displayRepos.map((repo) => <ImportRepoRow key={repo.path} repo={repo} />)}
						</div> : null}

							{displayRepos.length === 0 && !workspaceHasNoChildGitRepos && !workspaceRootIsProject && (
								<div className="rounded-md border border-[var(--color-border-import-modal)] bg-[var(--color-bg-import-card)] p-3 text-label text-[var(--color-text-import-muted)]">
									{t("createProject.noRepos")}
								</div>
							)}
						</div>
					) : null}
				</div>
				<div className="flex shrink-0 justify-end gap-2 px-4 pb-4 pt-3">
					<div className="flex flex-wrap items-center justify-end gap-3">
						<Button type="button" variant="secondary" disabled={disabled} onClick={workspaceHasNoChildGitRepos ? onBack : () => onOpenChange(false)}>
							{workspaceHasNoChildGitRepos ? t("createProject.back") : t("createProject.cancel")}
						</Button>
						{hasScan && workspaceRootIsProject && !error ? (
							<Button type="button" variant="primary" disabled={disabled} onClick={onContinueAsProject}>
								{t("createProject.importAsProject")}
							</Button>
						) : hasScan && workspaceHasNoChildGitRepos && !error ? (
							<Button type="button" variant="secondary" disabled={disabled} onClick={onContinueAsProject}>
								{t("createProject.importAsProject")}
							</Button>
						) : hasScan && !workspaceValidationBlocked && failedRepos.length === 0 && (!error || isWorkspace) ? (
							<Button loading={isPreparingGit} loadingLabel={t("createProject.settingUp")} type="button" variant="primary" disabled={disabled || !workspaceSetupReady} onClick={onContinue}>
								{t("createProject.cloneContinue")}
							</Button>
						) : null}
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}

function ImportRepoRow({ excluded = false, failed = false, onSetup, repo, setupExpanded = false }: { excluded?: boolean; failed?: boolean; onSetup?: () => void; repo: DisplayImportRepo; setupExpanded?: boolean }) {
	const { t } = useTranslation();
	const repositoryAvatar = repo.hasRemote ? repositoryAvatarFromGitUrl(repo.remote) : null;
	const needsSetup = repo.requiredActions.length > 0;
	const isPlainFolder = repo.needsGitInit && !repo.isRepo && !needsSetup;
	const repositoryUrl = !failed && !needsSetup && !isPlainFolder ? repositoryWebUrl(repo.remote) : null;
	return (
		<div className={cn("flex shrink-0 items-center gap-2.5 py-1.5 pl-3", isPlainFolder ? "pr-1.5" : "pr-3")}>
			<div className="flex size-4 shrink-0 items-center justify-center">
				{failed ? <XCircle className="size-icon-md text-destructive" aria-hidden="true" /> : isPlainFolder ? <Folder className="size-icon-md text-[var(--color-text-import-muted)]" aria-hidden="true" /> : repositoryAvatar ? <ImportRepositoryAvatar owner={repositoryAvatar.owner} url={repositoryAvatar.url} /> : <Folder className="size-icon-md text-[var(--color-text-import-muted)]" aria-hidden="true" />}
			</div>
			<div className="min-w-0 flex-1 truncate text-control font-semibold text-[var(--color-text-import-title)]">{repo.name}</div>
			<div className="flex max-w-[220px] shrink-0 items-center gap-1 truncate text-right text-caption text-[var(--color-text-import-muted)]">
				{needsSetup ? onSetup ? <Pressable aria-expanded={setupExpanded} className="rounded-sm border border-warning/40 bg-warning/15 px-2 py-0.5 text-warning hover:bg-warning/25" onClick={onSetup}>{setupExpanded ? "Hide setup" : `${workspaceSetupLabel(repo)} · Set up`}</Pressable> : <span className="rounded-sm border border-warning/40 bg-warning/15 px-2 py-0.5 text-warning">{excluded ? t("createProject.repoNotIncluded", { reason: workspaceSetupLabel(repo) }) : t("createProject.setupRequired")}</span> : repositoryUrl ? <><GitBranch className="size-icon-sm shrink-0" aria-hidden="true" /><AppLink className="truncate underline decoration-border underline-offset-2 hover:text-foreground" href={repositoryUrl} rel="noreferrer" target="_blank">{repo.branch}</AppLink></> : <><span className={cn("truncate", isPlainFolder && "rounded-sm bg-warning/15 px-2 py-0.5 text-warning")}>{isPlainFolder ? "Needs git init" : failed ? (repo.reason ?? t("createProject.repoCannotImport")) : repo.branch}</span></>}
			</div>
		</div>
	);
}

function workspaceSetupLabel(repo: DisplayImportRepo): string {
	const actions = new Set(repo.requiredActions);
	if (actions.size === 1 && actions.has("set_remote")) return "No remote";
	if (actions.size === 1 && actions.has("git_commit")) return "No commits";
	if (actions.has("git_init")) return "Not a Git repo";
	return "Git setup needed";
}

function normalizeImportRepos(repos: ImportFolderScan["repos"]): DisplayImportRepo[] {
	return repos.map((repo) => ({ ...repo, requiredActions: [], blockingErrors: [] }));
}

function WorkspaceImportRepoList({ excludeUnready, repos }: { excludeUnready: boolean; repos: DisplayImportRepo[] }) {
	const orderedRepos = [...repos].sort((left, right) => (Number(right.requiredActions.length > 0) - Number(left.requiredActions.length > 0)) || left.name.localeCompare(right.name));
	return <div className="divide-y divide-border/50 overflow-hidden rounded-sm bg-[var(--color-bg-import-card)]">
		{orderedRepos.map((repo) => <ImportRepoRow excluded={excludeUnready && repo.requiredActions.length > 0} key={repo.path} repo={repo} />)}
	</div>;
}

function GitSetupFields({ actions, approved, disabled, onApprovalChange, onRemoteChange, remoteAriaLabel = "Origin remote URL", remotePlaceholder = "https://github.com/owner/repository.git", remoteUrl, showActionSummary = true }: {
	actions: string[];
	approved: boolean;
	disabled: boolean;
	onApprovalChange: (approved: boolean) => void;
	onRemoteChange: (remoteUrl: string) => void;
	remoteAriaLabel?: string;
	remotePlaceholder?: string;
	remoteUrl: string;
	showActionSummary?: boolean;
}) {
	const { t } = useTranslation();
	return <div className="space-y-2">
		<label className="flex items-start gap-2 text-label text-[var(--color-text-import-title)]">
			<Checkbox checked={approved} className="mt-0.5" disabled={disabled} onCheckedChange={(checked) => onApprovalChange(checked === true)} />
			<span className="min-w-0 flex-1"><span className="block font-medium">{t("createProject.setupGitProject")}</span>{showActionSummary ? <span className="block text-caption leading-4 text-[var(--color-text-import-muted)]">{actions.map(gitActionLabel).join(", ")}</span> : null}</span>
		</label>
		{actions.includes("set_remote") ? <Input aria-label={remoteAriaLabel} className="h-8 bg-[var(--color-bg-import-card)] font-mono text-label" disabled={disabled} placeholder={remotePlaceholder} value={remoteUrl} onChange={(event) => onRemoteChange(event.target.value)} /> : null}
	</div>;
}

function mergeWorkspaceImportRepos(scan: ImportFolderScan | null, validation: ImportValidationResult | null): DisplayImportRepo[] {
	const metadata = new Map((scan?.repos ?? []).map((repo) => [repo.path, repo]));
	const statuses = new Map((validation?.childRepos ?? []).map((repo) => [repo.repoPath, repo]));
	const paths = new Set([...metadata.keys(), ...statuses.keys()]);
	return [...paths].map((path) => {
		const repo = metadata.get(path);
		const status = statuses.get(path);
		return {
			name: repo?.name ?? path.split(/[\\/]/).pop() ?? path,
			path,
			relativePath: repo?.relativePath ?? ".",
			branch: repo?.branch ?? "",
			remote: repo?.remote ?? "",
			hasRemote: status?.hasOrigin ?? repo?.hasRemote ?? false,
			status: repo?.status ?? (status?.blockingErrors.length ? "error" : "ok"),
			reason: repo?.reason ?? status?.blockingErrors[0],
			needsGitInit: status?.needsGitInit ?? repo?.needsGitInit,
			requiredActions: repo?.isRepo !== undefined ? scanRequiredActions(repo) : status?.requiredActions ?? [],
			blockingErrors: status?.blockingErrors ?? [],
			isRepo: status?.isRepo ?? repo?.isRepo ?? false,
			hasCommit: status?.hasCommit ?? repo?.hasCommit ?? false,
			hasOrigin: status?.hasOrigin ?? repo?.hasRemote,
		};
	}).filter((repo) => repo.isRepo).sort((left, right) => left.name.localeCompare(right.name));
}

function scanRequiredActions(repo: ImportFolderScan["repos"][number] | undefined): string[] {
	if (!repo || repo.status === "error") return [];
	if (!repo.isRepo) return [...GIT_PREPARATION_ACTIONS];
	return [...(!repo.hasCommit ? ["git_commit"] : []), ...(!repo.hasRemote ? ["set_remote"] : [])];
}

function repositoryAvatarFromGitUrl(remote: string): { owner: string; url: string } | null {
	const webUrl = repositoryWebUrl(remote);
	if (!webUrl) return null;
	try {
		const parsed = new URL(webUrl);
		const [owner] = parsed.pathname.split("/").filter(Boolean);
		if (!owner) return null;
		if (parsed.hostname === "github.com") return { owner, url: `https://github.com/${owner}.png?size=64` };
		if (parsed.hostname === "gitlab.com") return { owner, url: `https://gitlab.com/${owner}/-/avatar` };
		return null;
	} catch {
		return null;
	}
}

function repositoryWebUrl(remote: string): string | null {
	const value = remote.trim();
	const scp = value.match(/^[^/@:\s]+@([^/:\s]+):(.+)$/);
	if (scp?.[1] && scp[2]) return `https://${scp[1]}/${scp[2].replace(/^\/+|\/+$/g, "").replace(/\.git$/, "")}`;
	try {
		const parsed = new URL(value);
		const path = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
		const origin = parsed.protocol === "http:" || parsed.protocol === "https:" ? `${parsed.protocol}//${parsed.host}` : `https://${parsed.hostname}`;
		return parsed.hostname && path ? `${origin}/${path}` : null;
	} catch {
		return null;
	}
}

function ImportRepositoryAvatar({ owner, url }: { owner: string; url: string }) {
	const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
	return <span className="relative block size-4" aria-hidden="true"><img alt="" className={cn("absolute inset-0 size-4 rounded-full object-cover", state === "loaded" ? "opacity-100" : "opacity-0")} onError={() => setState("failed")} onLoad={() => setState("loaded")} referrerPolicy="no-referrer" src={url} />{state === "loading" ? <span className="absolute inset-0 size-4 animate-pulse rounded-full bg-muted-foreground/40" /> : null}{state === "failed" ? <span className="absolute inset-0 size-4 rounded-full bg-muted text-center text-glyph-xs font-semibold leading-4 text-muted-foreground">{owner.slice(0, 2).toUpperCase()}</span> : null}</span>;
}

function displayImportPath(value: string) {
	return value.replace(/^\/Users\/[^/]+/, "~");
}
