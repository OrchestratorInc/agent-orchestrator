import { apiErrorException } from "../lib/api-error-exception";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
	TaskComposerView,
	type TaskComposerAgentControl,
	type TaskComposerEffortControl,
	type TaskComposerModelControl,
	type TaskComposerModelCatalog,
} from "@aoagents/product-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { RequiredAgentField } from "./CreateProjectAgentSheet";
import type { ApprovalMode, ChatModel, TurnSettings } from "../types/conversation";
import { AGENT_OPTIONS, agentLabel, type AgentId } from "../lib/agent-options";
import { installJobsQueryOptions, isActiveInstallJob, isFailedInstallJob, useUpdateAgentForChat, versionLabel, type InstallJob } from "../hooks/useHarnessUpdates";
import { chatSwitchTargets } from "../lib/agent-switch-targets";
import { clipCodeUnits } from "../lib/clip-code-units";
import type { components } from "../../api/schema";
import { apiClient, apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { clientForHost } from "../lib/host-clients";
import { agentAccountProviderFor, type AgentAccountProvider } from "../hooks/useAgentAccounts";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { useResetStaleProjectTuning } from "../hooks/useResetStaleProjectTuning";
import { captureRendererEvent } from "../lib/telemetry";
import { CloudCpError, type CloudCpSession } from "../lib/cloud-cp";
import { seedCloudOpening } from "../lib/cloud-opening";
import { publishCreatedSession } from "../lib/created-session";
import { refreshLocalConversationOnce, seedDelegatedConversation } from "../hooks/useConversation";
import { spawnAttachmentPaths, withSpawnAttachmentReferences } from "./chat/messageAttachments";
import {
	type AgentReadiness,
	agentReadinessQueryKeyForHost,
	cacheAgentReadiness,
	ensureAgentReadiness,
	useAgentReadinessQuery,
} from "../hooks/useAgentReadinessQuery";
import { type FileAttachmentPayload, useFileAttachments } from "../hooks/useFileAttachments";
import { useChatPermissionModesQuery } from "../hooks/useChatPermissionModes";
import { useSettings } from "../hooks/useSettings";
import { useOfferedModels } from "../hooks/useOfferedModels";
import { useCloudCp } from "../hooks/useCloudCp";
import { invalidateCloudModelCatalogs, unavailableCloudModels, useCloudModelCatalog } from "../hooks/useCloudModelCatalog";
import { CUSTOM_MODEL_SESSIONS_FEATURE, customConnectionCatalog, endpointReadyHarnesses, usableHarnessConnection, useCloudCustomModels } from "../hooks/useCloudCustomModels";
import { cloudModelCatalogGap, cloudModelVerdict, listsLocalModelsForCloud, namesCloudModel } from "../lib/cloud-model-catalog";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useCloudOrchestratorModel } from "../hooks/useCloudOrchestratorModel";
import { useProviderConnections } from "../hooks/useProviderConnections";
import { CLOUD_AGENT_PROVIDERS, cloudAgentInfos, cloudAgentOffered, connectedCredentialType, credentialModelScope } from "../lib/cloud-agents";
import { CloudTaskFilesNeedChatError, CloudTaskFilesUndeliveredError, createCloudChatAgentWithFiles, createCloudChatSessionWithFiles, createCloudSession } from "../lib/cloud-session-create";
import { uploadCloudAttachment } from "../lib/cloud-attachments";
import { readBlobAsBase64, toWireAttachments } from "../lib/attachment-uploads";
import { MAX_CLOUD_CP_BINARY_BYTES } from "../../shared/cloud-binary";
import { reportCloudSessionCreateRequested } from "../lib/cloud-telemetry";
import { COMPUTE_REFUSAL_CODES, computeRefusalFixedInSettings, computeRefusalText } from "../lib/compute";
import { rememberStandaloneAgent } from "../lib/cloud-standalone-agents";
import { cloudDefaultModel, cloudModelLabel, isConcreteModelID, isModelSelectable, modelChoiceLabel, splitClaudeModels, withoutLocalAvailability } from "../lib/agent-model-choices";
import { collapseModelVariants, findModelVariant, listsModelVariants, pickModelVariant } from "../lib/model-variants";
import { autoCompactKind, ToggleRow } from "./chat/AgentSwitchPicker";
import { fallbackEffort } from "../lib/effort";
import {
	buildRankedAgentOptions,
	listedAgentId,
	composerAgentChoices,
	DEFAULT_AGENT_PRIORITY_RANK,
	isLaunchableAgent,
	isReadyAgent,
	unknownAgentReadiness,
} from "../lib/agent-select-options";
import { awaitsFirstCheck, rememberKnownAgents, withKnownAgents } from "../lib/known-agents";
import { cloudSessionsQueryKey, seedCreatedFreestyleSession, seedCreatedStandaloneAgent, useCachedProjectListed, useCloudProjectsQuery } from "../hooks/useWorkspaceQuery";
import {
	agentModelCatalogRevision,
	agentModelLoginRevision,
	agentModelEffortsQueryOptions,
	agentModelsQueryKey,
	agentModelsQueryOptions,
	invalidateAgentModelCatalogs,
	isRefreshingCatalog,
	modelCatalogAuthIssue,
	refreshAgentModels,
	revalidateAgentModels,
} from "../hooks/useAgentModelsQuery";
import { useModelCatalogAuthRecovery } from "../hooks/useModelCatalogAuthRecovery";
import { sessionNameFromBrief } from "../lib/report-problem";
import { useUiStore } from "../stores/ui-store";
import { CloudAgentLoginNotice, ModelCatalogNotice } from "./ModelCatalogNotice";
import { CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID, toAgentProvider } from "../types/workspace";
import { CODER_PROVIDER, NAME_FROM_PROMPT_FEATURE, cloudBillingQueryKey, projectSandboxProvider } from "../lib/cloud-offering";
import { FREE_CLOUD_USED_CODE, freeCloudTrialOffer } from "../lib/cloud-free";
import { reportFreeCloudCardShown } from "../lib/cloud-telemetry";
import { openCloudUpgrade } from "../lib/cloud-upgrade";
import type { CloudCpBillingSummary } from "../lib/cloud-cp/types";
import { pickStandaloneAgent, settingsDefaultModel } from "../lib/settings-defaults";
import { startFreeCloudTrialCheckout } from "./FreeCloud";
import { type EffortAvailability } from "./settings/EffortPicker";
import { COMPOSER_MENU_WIDTH, TaskEffortPicker, TaskModelPicker } from "./TaskModelControls";
import { useModelTuning } from "./settings/ModelTuningControls";
import {
	readTaskComposerPreferences,
	rememberTaskComposerPreference,
	type TaskComposerAgentPreference,
} from "../lib/task-composer-preferences";

type Project = components["schemas"]["Project"];
type DelegateAgent = components["schemas"]["DelegateTaskRequest"]["agent"];
type AgentModelOption = components["schemas"]["AgentModelInfo"];

const NO_MODELS: AgentModelOption[] = [];

type CreateTaskInput = {
	clientRequestId?: string;
	projectId: string;
	brief: string;
	branch?: string;
	agent?: DelegateAgent;
	model?: string;
	/** A Cloud task's custom model endpoint (modelConnectionId): model is one of its models. */
	modelConnectionId?: string;
	modelLoginRevision?: string;
	effort?: string;
	mode?: "chat" | "tui";
	approvalMode?: ApprovalMode;
	accountId?: string;
	attachments?: FileAttachmentPayload[];
	taskPreparation?: string;
	/** A local Chat task's starting Fast mode and auto-compaction. */
	fastMode?: boolean;
	autoCompactWindow?: TurnSettings["autoCompactWindow"];
	/** The sidebar folder the worker is filed in as it starts: a folder id, or a new folder's name. */
	folder?: string;
};

/** How long a started agent update may go unseen before it reads as interrupted. */
const UPDATE_JOB_LOST_MS = 30_000;

const CHAT_PREFLIGHT_CODES = new Set([
	"SESSION_MODE_UNSUPPORTED",
	"CHAT_DRIVER_UNAVAILABLE",
	"CHAT_DRIVER_INCOMPATIBLE",
	"CHAT_AGENT_UPDATE_REQUIRED",
	"CHAT_AUTH_REQUIRED",
]);

// Harnesses without a terminal interface; mirrors the backend's ChatOnly.
const CHAT_ONLY_AGENTS = new Set(["unreal-agent", "docker-agent"]);

function isChatOnlyAgent(agent: string | null | undefined): boolean {
	return Boolean(agent && CHAT_ONLY_AGENTS.has(agent));
}

const READINESS_RECONCILE_CODES = new Set(["AGENT_BINARY_NOT_FOUND", "AGENT_AUTH_REQUIRED", "CHAT_AUTH_REQUIRED"]);

function cancelTaskPreparation(token: string, hostId?: string): void {
	if (!token) return;
	try {
		void (hostId ? clientForHost(hostId) : apiClient).DELETE("/api/v1/task-preparations/{token}", {
			params: { path: { token } },
		}).catch(() => { /* The host reclaims abandoned preparations after their TTL. */ });
	} catch {
		// A disconnected host will reclaim this preparation on its own TTL.
	}
}

// Long enough that clicking through agents does not start each one.
const EARLY_AGENT_DELAY_MS = 400;

/** The agent choices a send and an early start both give the host. */
function agentSelectionBody(input: Pick<CreateTaskInput, "agent" | "model" | "modelLoginRevision" | "effort" | "mode" | "approvalMode" | "accountId" | "fastMode" | "autoCompactWindow">) {
	return {
		agent: input.agent,
		...(input.model ? { model: input.model } : {}),
		...(input.modelLoginRevision ? { modelLoginRevision: input.modelLoginRevision } : {}),
		...(input.effort !== undefined ? { effort: input.effort } : {}),
		...(input.mode ? { mode: input.mode } : {}),
		...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
		...(input.accountId ? { accountId: input.accountId } : {}),
		...(input.fastMode ? { fastMode: true } : {}),
		...(input.autoCompactWindow ? { autoCompactWindow: input.autoCompactWindow } : {}),
	};
}

// The last early-agent request per host and preparation: each waits for the one
// before it, so a stop on leaving never reaches the host before a start.
const earlyAgentRequests = new Map<string, Promise<unknown>>();

/** Starts selection's agent in a prepared worktree before its send, or stops it. */
function setEarlyAgent(token: string, selection: ReturnType<typeof agentSelectionBody> | undefined, hostId?: string): void {
	const params = { path: { token } };
	const key = `${hostId ?? ""}\u0000${token}`;
	const send = () => {
		try {
			const client = hostId ? clientForHost(hostId) : apiClient;
			return selection
				? client.PUT("/api/v1/task-preparations/{token}/agent", { params, body: selection })
				: client.DELETE("/api/v1/task-preparations/{token}/agent", { params });
		} catch {
			// A disconnected host stops the agent when the preparation expires.
			return undefined;
		}
	};
	const request = (earlyAgentRequests.get(key) ?? Promise.resolve())
		.then(send)
		.catch(() => { /* The send starts the agent itself. */ });
	earlyAgentRequests.set(key, request);
	void request.finally(() => {
		if (earlyAgentRequests.get(key) === request) earlyAgentRequests.delete(key);
	});
}

// A host deletes a preparation five minutes after it was made or last used
// (the daemon's defaultTaskPreparationTTL; reading or staging its files counts
// as use). A kept one is offered again for a minute less, so a send does not
// race its expiry; a send that does only falls back to making its own worktree.
const KEPT_PREPARATION_REUSE_MS = 4 * 60_000;

// aliveAt: when the host last restarted this preparation's expiry, as far as
// the page knows: its request, or the page's last successful read of its files.
type KeptPreparation = { token: string; aliveAt: number };

// The preparation a page left behind, per host and project, so the next visit
// to that project starts from a worktree that already exists.
const keptPreparations = new Map<string, KeptPreparation>();

function keptPreparationKey(projectId: string, hostId?: string): string {
	return `${hostId ?? ""}\u0000${projectId}`;
}

function keepPreparation(key: string, preparation: KeptPreparation, hostId?: string): void {
	const previous = keptPreparations.get(key);
	if (previous && previous.token !== preparation.token) {
		// A late answer to an older request must not replace a newer kept one,
		// which has longer left before the host deletes it.
		if (previous.aliveAt > preparation.aliveAt) {
			cancelTaskPreparation(preparation.token, hostId);
			return;
		}
		cancelTaskPreparation(previous.token, hostId);
	}
	keptPreparations.set(key, preparation);
}

/** Hands a page the kept preparation for its project, unless it is too old to offer. */
function takeKeptPreparation(key: string, hostId?: string): KeptPreparation | undefined {
	const kept = keptPreparations.get(key);
	if (!kept) return undefined;
	keptPreparations.delete(key);
	if (Date.now() - kept.aliveAt < KEPT_PREPARATION_REUSE_MS) return kept;
	cancelTaskPreparation(kept.token, hostId);
	return undefined;
}

/** Test seam: forget every kept preparation. */
export function resetKeptTaskPreparationsForTests(): void {
	keptPreparations.clear();
}

class TaskCreateError extends Error {
	readonly telemetryCode: string = "TASK_CREATE_ERROR";
	constructor(
		message: string,
		readonly code?: string,
		readonly details?: components["schemas"]["APIError"]["details"],
		/** The control plane's HTTP status for a Cloud create: a 5xx says nothing about whether it went through. */
		readonly status?: number,
	) {
		super(message);
		this.name = "TaskCreateError";
	}
}

type FallbackAction = "tui" | "bypass-permissions";

function hasErrorDetail(details: components["schemas"]["APIError"]["details"] | undefined, key: string, value: string) {
	const values = details?.[key];
	return Array.isArray(values) && values.includes(value);
}

export type TaskComposerProps = {
	projectId?: string;
	hostId?: string;
	onCreated: (sessionId: string) => void;
	onDirtyChange?: (dirty: boolean) => void;
	onSubmittingChange?: (submitting: boolean) => void;
	autoFocusTitle?: boolean;
	createLabel?: string;
};

export type TaskLaunchOptions = {
	interfaceMode?: "chat" | "tui";
	approvalMode?: ApprovalMode;
	/** Idempotency key; a retry with the same key cannot create a second session. */
	clientRequestId?: string;
	/** Send exactly this request instead of the current picks, e.g. a retry of a send whose response was lost. */
	replay?: LaunchReplay;
	/** Files to upload with the task, in place of the ones this hook holds. */
	attachments?: FileAttachmentPayload[];
	/** The sidebar folder to file the task in: a folder id, or a new folder's name. */
	folder?: string;
};

/** The agent, model and permission parts of a create request, saved so a retry can repeat them exactly. */
export type LaunchReplay = {
	agent?: string;
	model?: string;
	effort?: string;
	approvalMode?: ApprovalMode;
	mode?: "chat" | "tui";
	accountId?: string;
	fastMode?: boolean;
	autoCompactWindow?: TurnSettings["autoCompactWindow"];
	/** The Cloud endpoint the send ran on; absent when it ran on none. */
	modelConnectionId?: string;
	modelLoginRevision?: string;
	folder?: string;
};

/**
 * The New Task launch logic: which project, agent, model, and effort a task runs
 * with, and the create call for local, remote, cloud, and standalone targets.
 * The new chat page and TaskComposer render it.
 */
/** The decoded size of standard base64, as an inline attachment carries its bytes. */
function base64Bytes(data: string): number {
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	return Math.floor((data.length * 3) / 4) - padding;
}

declare module "@tanstack/history" {
	interface HistoryState {
		usageRequest?: number;
	}
}

// One slow agent (Hermes, OpenCode 2) must not hide for minutes that no agent is ready.
const FIRST_CHECKS_QUIET_MS = 10_000;

export function useTaskLaunch({ projectId, hostId }: {
	projectId?: string;
	hostId?: string;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const router = useRouter({ warn: false });
	const remoteConnections = useConnectedHosts();
	const hostConnected = !hostId || remoteConnections.includes(hostId);
	const [model, setModel] = useState("");
	const [mode, setMode] = useState("");
	const [effort, setEffort] = useState<string | undefined>(undefined);
	const [agent, setAgent] = useState("");
	const [agentTouched, setAgentTouched] = useState(false);
	const [briefTyped, setBriefTyped] = useState(false);
	const [heldAgent, setHeldAgent] = useState({ agent: "", projectId, scope: "" });
	const [modelTouched, setModelTouched] = useState(false);
	const [effortTouched, setEffortTouched] = useState(false);
	// Only a permission the user picks is sent; otherwise the project's own applies.
	const [approvalMode, setApprovalMode] = useState<ApprovalMode>();
	// A Chat task's starting Fast mode and auto-compaction; an agent change resets them.
	const [fastMode, setFastMode] = useState(false);
	const [autoCompactWindow, setAutoCompactWindow] = useState<TurnSettings["autoCompactWindow"]>();
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const [status, setStatus] = useState<string | undefined>();
	const [errorAction, setErrorAction] = useState<"install-agent" | "update-agent" | "choose-branch" | "free-cloud-used" | "open-compute" | "top-up" | undefined>();
	const [agentUpdate, setAgentUpdate] = useState<{ agent: AgentId; starting: boolean }>();
	// A late update result must not overwrite a newer launch, agent or project.
	const composerGeneration = useRef(0);
	const [watchedUpdate, setWatchedUpdate] = useState<{ agent: AgentId; generation: number; startedAt: number }>();
	const watchedUpdateSeenAt = useRef(0);
	const takeOverComposer = () => {
		composerGeneration.current += 1;
		setWatchedUpdate(undefined);
	};
	// A composer the user left neither reports a pending update nor opens Settings for it.
	useEffect(() => () => {
		composerGeneration.current += 1;
	}, []);
	const [branchOverride, setBranchOverride] = useState("");
	const [accountPicks, setAccountPicks] = useState<Partial<Record<AgentAccountProvider, string>>>({});
	const prevHostIdRef = useRef(hostId);
	useEffect(() => {
		if (prevHostIdRef.current === hostId) return;
		prevHostIdRef.current = hostId;
		setAccountPicks((current) => (Object.keys(current).length === 0 ? current : {}));
	}, [hostId]);
	const [branchDraft, setBranchDraft] = useState("");
	const prevBranchScopeRef = useRef(`${hostId ?? ""}:${projectId ?? ""}`);
	useEffect(() => {
		const nextScope = `${hostId ?? ""}:${projectId ?? ""}`;
		if (prevBranchScopeRef.current === nextScope) return;
		prevBranchScopeRef.current = nextScope;
		takeOverComposer();
		setBranchOverride("");
		setBranchDraft("");
		setErrorAction(undefined);
		setStatus(undefined);
	}, [projectId, hostId]);
	const [fallbackAction, setFallbackAction] = useState<FallbackAction>();
	const taskPreparationRef = useRef("");
	// When the host last restarted the held preparation's expiry, so a kept one
	// is not reused past it: its request, then each use the page reports.
	const taskPreparationAliveAtRef = useRef(0);
	/** Reports that the host just restarted this preparation's expiry (its files were read). */
	const notePreparationUsed = useCallback((token: string, at: number) => {
		if (!token || token !== taskPreparationRef.current) return;
		taskPreparationAliveAtRef.current = Math.max(taskPreparationAliveAtRef.current, at);
	}, []);
	// The preparation a send in flight will claim. Leaving the page or project does not
	// cancel it; the send does, once answered.
	const launchingPreparationRef = useRef("");
	// The prepared worktree's session id. It becomes the task's session id on send,
	// so files uploaded into it before then are already where the agent reads them.
	const [preparedSessionId, setPreparedSessionId] = useState("");
	const requestRef = useRef<{ payload: string; id: string } | undefined>(undefined);
	const {
		attachments,
		error: attachmentError,
		addFiles,
		remove: removeAttachment,
		clear: clearAttachments,
		getAttachments,
		toSettledPayload,
		hasPendingWork,
	} = useFileAttachments();
	// Cloud vs local is decided here and nowhere else: a cloud project routes task
	// creation to the control plane (which provisions a sandbox), while a local
	// project keeps the existing daemon flow untouched.
	const { client: cloudClient, baseUrl: cloudBaseUrl, userId: cloudUserId } = useCloudCp();
	const { org: cloudOrg } = useCloudOrg();
	// The org's billing as the app reads it, watched (not fetched) so the free
	// hour's trial button follows a refetch.
	const cloudBillingCache = useQuery<CloudCpBillingSummary>({
		queryKey: [...cloudBillingQueryKey, cloudOrg?.id ?? ""],
		enabled: false,
	});
	// One Checkout at a time from the trial button.
	const trialCheckoutPending = useRef(false);
	const cloudOffering = useCloudOffering();
	const cloudProjects = useCloudProjectsQuery();
	const cloudProject = (cloudProjects.data ?? []).find((project) => project.id === projectId);
	// A Cloud standalone agent starts as a Cloud task with no project's
	// settings: the control plane gives it a project of its own.
	const isCloudStandalone = !hostId && projectId === CLOUD_STANDALONE_WORKSPACE_ID;
	const isCloudProject = !hostId && (Boolean(cloudProject) || isCloudStandalone);
	// Coder projects keep their own New Task dialog and start-up untouched.
	const isCoderCloudProject = isCloudProject && !isCloudStandalone && projectSandboxProvider(cloudProject?.config, cloudOffering) === CODER_PROVIDER;
	const isStandalone = projectId === STANDALONE_WORKSPACE_ID;
	// The org's own compute (its default cloud sandbox) is fixed in Settings >
	// Compute, by owners and admins; a role the renderer does not know may try.
	const computeAdmin = cloudOffering.org?.role === undefined || cloudOffering.canManageBilling;
	const preferenceContext =hostId ? `${hostId}:${projectId ?? ""}` : projectId ?? "";
	const persistedPreferences = useMemo(
		() => readTaskComposerPreferences(preferenceContext),
		[preferenceContext],
	);
	const [agentDrafts, setAgentDrafts] = useState<Record<string, TaskComposerAgentPreference>>(() => ({
		...persistedPreferences?.agents,
	}));
	const createCloudTask = useCallback(
		async (input: CreateTaskInput): Promise<string> => {
			try {
				const files = input.attachments ?? [];
				// Files ride the first message of a Chat session, in a project
				// (createCloudChatSessionWithFiles) or of its own (createCloudChatAgentWithFiles),
				// on a control plane that takes them.
				// Both are final refusals (a code), so the page hands the task back to change.
				if (files.length > 0 && cloudOffering.maxAttachmentBytes === undefined) {
					throw new TaskCreateError(t("newTask.cloudAttachmentsUnsupported", { defaultValue: "File attachments are not supported for cloud tasks yet." }), "CLOUD_ATTACHMENTS_UNSUPPORTED");
				}
				if (files.length > 0 && input.mode !== "chat") {
					// No switch on the page picks the interface: an agent Cloud runs
					// only in the terminal starts there, any other as the default
					// session interface in Settings says.
					throw new TaskCreateError(input.agent && !cloudOffering.chatHarnesses.includes(input.agent)
						? t("newTask.cloudAttachmentsNeedChatAgent", { agent: agentLabel(input.agent), defaultValue: "Files can start a Cloud task only in Chat, which {{agent}} doesn't run in on Cloud. Choose another agent, or remove the files." })
						: t("newTask.cloudAttachmentsNeedChatDefault", { defaultValue: "Files can start a Cloud task only in Chat. Set the default session interface to Chat in Settings > General, or remove the files." }),
					"CLOUD_ATTACHMENTS_NEED_CHAT");
				}
				// AO Cloud says how large one upload may be, and the main process carries
				// no more than MAX_CLOUD_CP_BINARY_BYTES in one request; both read the
				// bytes whole. Every file is held to that limit, including one already
				// read inline; a file kept on disk is read now if it fits.
				const cloudMaxBytes = Math.min(cloudOffering.maxAttachmentBytes ?? 0, MAX_CLOUD_CP_BINARY_BYTES);
				const cloudFiles = await Promise.all(files.map(async (file) => {
					const size = file.file?.size ?? base64Bytes(file.data);
					if (!(file.data || file.file) || size > cloudMaxBytes) {
						throw new TaskCreateError(t("newTask.cloudAttachmentTooLarge", {
							size: Math.floor(cloudMaxBytes / (1024 * 1024)),
							defaultValue: "Orchestrator Cloud takes files up to {{size}} MB each. Remove the larger ones to start this task.",
						}), "CLOUD_ATTACHMENT_TOO_LARGE");
					}
					return file.data || !file.file ? file : { ...file, data: await readBlobAsBase64(file.file) };
				}));
				if (!cloudOrg?.id) throw new Error(t("newTask.unableToStart"));
				// The agent is always the one the picker shows; with none there is nothing to start.
				if (!input.agent) throw new Error(t("newTask.noReadyAgent"));
				const sentAt = new Date().toISOString();
				// No provider: the control plane runs the session on the project's
				// stored provider (config.sandboxProvider), else the org's default.
				// The task starts in the interface the composer resolved (its choice,
				// else the default session interface); an older control plane that
				// predates the field starts it in the terminal (createCloudSession).
				const body = {
					harness: input.agent,
					displayName: clipCodeUnits(input.brief.trim(), 100).trimEnd() || input.agent,
					prompt: input.brief,
					...(input.model ? { model: input.model } : {}),
					...(input.modelConnectionId ? { modelConnectionId: input.modelConnectionId } : {}),
					...(input.effort ? { reasoningEffort: input.effort } : {}),
					...(input.mode ? { interfaceMode: input.mode } : {}),
					// Only a permission the user picked, as for a local task; without
					// one the worker derives it from the session's mode.
					...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
				};
				const createOptions = input.clientRequestId ? { idempotencyKey: input.clientRequestId } : undefined;
				// The name above is cut from the brief; a control plane that offers it
				// titles the session from the brief instead, as a local task is named.
				// A standalone agent's create does not take the field.
				const naming = cloudOffering.features.includes(NAME_FROM_PROMPT_FEATURE) && input.brief.trim()
					? { nameFromPrompt: true }
					: {};
				const filing = input.folder ? { folder: input.folder } : {};
				const orgId = cloudOrg.id;
				let session;
				if (isCloudStandalone) {
					// The agent and its project come back together; its project joins
					// the list now so the Scratchpad shows the agent at once.
					reportCloudSessionCreateRequested({ kind: "worker", projectId: "" });
					const created = files.length > 0
						? await createCloudChatAgentWithFiles(cloudClient, orgId, { ...body, interfaceMode: "chat" }, files,
							(sessionId, file, signal) => uploadCloudAttachment(cloudBaseUrl, orgId, sessionId, { name: file.name || "attachment", data: file.data }, { signal }),
							{ idempotencyKey: input.clientRequestId })
						: await cloudClient.createStandaloneAgent(orgId, body, createOptions);
					seedCreatedStandaloneAgent(queryClient, cloudBaseUrl, orgId, created.project);
					rememberStandaloneAgent(created.session.id, created.project.id);
					session = created.session;
				} else if (files.length > 0) {
					({ session } = await createCloudChatSessionWithFiles(cloudClient, orgId,
						{ projectId: input.projectId, kind: "worker", ...body, ...naming, ...filing, interfaceMode: "chat" }, cloudFiles,
						(sessionId, file, signal) => uploadCloudAttachment(cloudBaseUrl, orgId, sessionId, { name: file.name || "attachment", data: file.data }, { signal }),
						{ idempotencyKey: input.clientRequestId }));
				} else {
					({ session } = await createCloudSession(cloudClient, orgId, { projectId: input.projectId, kind: "worker", ...body, ...naming, ...filing }, createOptions));
				}
				// The session's Chat composer shows, and its turns keep, what the task
				// was started with, as a local task's chat does.
				rememberCloudChatSettings(cloudOrg.id, session.id, session.harness, input);
				// The session view shows the brief from its first frame, with its start
				// under it, while the sandbox comes up.
				seedCloudOpening(queryClient, cloudOrg.id, session.id, {
					clientMessageId: input.clientRequestId ?? session.id,
					text: input.brief,
					createdAt: sentAt,
					...(session.interfaceMode ? { interfaceMode: session.interfaceMode } : {}),
				});
				// The control plane provisions the sandbox asynchronously; surface the
				// new session on the board immediately.
				seedCreatedFreestyleSession(queryClient, cloudBaseUrl, cloudOrg.id, session);
				void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
				void captureRendererEvent("ao.tasks.created", { project_id: input.projectId });
				return session.id;
			} catch (err) {
				void captureRendererEvent("ao.tasks.create_failed", { project_id: input.projectId });
				// Cloud refused a model the account's list lacks: the list the picker
				// showed is older than Cloud's, so it is read again (the message says why).
				if (err instanceof CloudCpError && err.code === "MODEL_UNAVAILABLE" && cloudOrg?.id && input.agent) {
					void invalidateCloudModelCatalogs(queryClient, { baseUrl: cloudBaseUrl, userId: cloudUserId, orgId: cloudOrg.id, agent: input.agent });
				}
				// The code drives the same fallbacks a local create error does ("Create as Terminal").
				// The details word some refusals (what CREDITS_REQUIRED's credits were for).
				if (err instanceof CloudCpError) throw new TaskCreateError(err.message, err.code, err.details, err.status);
				// A task with files that left nothing behind is refused as final, to send again.
				if (err instanceof CloudTaskFilesNeedChatError) throw new TaskCreateError(t("newTask.cloudAttachmentsStartedInTerminal", { defaultValue: err.message }), err.code);
				if (err instanceof CloudTaskFilesUndeliveredError) throw new TaskCreateError(err.message, err.code);
				throw err instanceof Error ? err : new Error(t("newTask.unableToStart"));
			}
		},
		[cloudBaseUrl, cloudClient, cloudOffering.chatHarnesses, cloudOffering.maxAttachmentBytes, cloudOrg, cloudUserId, isCloudStandalone, queryClient, t],
	);

	const seedCreatedChatConversation = useCallback(
		(sessionId: string, session: components["schemas"]["ControllersSessionView"] | undefined, input: CreateTaskInput) => {
			if (session?.mode !== "chat") return;
			const paths = input.attachments?.length ? spawnAttachmentPaths(input.attachments.map((attachment) => attachment.mimeType)) : [];
			const seededText = paths.length > 0 ? withSpawnAttachmentReferences(input.brief, paths) : input.brief;
			seedDelegatedConversation(queryClient, sessionId, {
				hostId,
				harness: session.harness || input.agent || "",
				text: seededText,
				clientMessageId: input.clientRequestId,
				createdAt: new Date().toISOString(),
				settings: {
					model: input.model || undefined,
					reasoningEffort: input.effort || undefined,
					approvalMode: input.approvalMode || undefined,
					fastMode: input.fastMode || undefined,
					autoCompactWindow: input.autoCompactWindow || undefined,
				},
			});
			if (!hostId) refreshLocalConversationOnce(queryClient, sessionId);
		},
		[hostId, queryClient],
	);

	const createDaemonTask = useCallback(
		async (input: CreateTaskInput): Promise<string> => {
			try {
				// A file too large to inline is streamed from disk to the daemon first.
				const wireAttachments = input.attachments?.length ? await toWireAttachments(input.attachments, hostId) : undefined;
				const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/orchestrators/delegate", {
					headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
					body: {
						clientRequestId: input.clientRequestId,
						projectId: input.projectId,
						brief: input.brief,
						...(input.branch ? { branch: input.branch } : {}),
						...agentSelectionBody(input),
						...(wireAttachments ? { attachments: wireAttachments } : {}),
						...(input.taskPreparation ? { taskPreparation: input.taskPreparation } : {}),
						...(input.folder ? { folder: input.folder } : {}),
					},
				});
				if (error) {
					throw new TaskCreateError(
						apiErrorMessage(error, t("newTask.unableToStart")),
						apiErrorCode(error),
						error.details,
					);
				}
				if (!data?.workerId) throw new Error(t("newTask.noSession"));
				void captureRendererEvent("ao.tasks.created", { project_id: input.projectId });
				seedCreatedChatConversation(data.workerId, data.session, input);
				await publishCreatedSession(queryClient, data.workerId, hostId, data.session);
				return data.workerId;
			} catch (err) {
				void captureRendererEvent("ao.tasks.create_failed", { project_id: input.projectId });
				if (
					err instanceof TaskCreateError &&
					err.code &&
					READINESS_RECONCILE_CODES.has(err.code) &&
					input.agent
				) {
					try {
						cacheAgentReadiness(queryClient, await ensureAgentReadiness([input.agent], "launch", hostId), hostId);
					} catch {
						// Preserve the launch error when opportunistic reconciliation fails.
					}
				}
				throw err instanceof Error ? err : new Error(t("newTask.unableToStart"));
			}
		},
		[hostId, queryClient, seedCreatedChatConversation, t],
	);

	const createStandaloneTask = useCallback(
		async (input: CreateTaskInput): Promise<string> => {
			try {
			const displayName = sessionNameFromBrief(input.brief) || input.agent || "Standalone agent";
			// A file too large to inline is streamed from disk to the daemon first.
			const wireAttachments = input.attachments?.length ? await toWireAttachments(input.attachments, hostId) : undefined;
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/sessions", {
				headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
				body: {
					clientRequestId: input.clientRequestId,
					kind: "worker",
					harness: input.agent as components["schemas"]["SpawnSessionRequest"]["harness"],
					prompt: input.brief,
					displayName,
					model: input.model,
					...(input.modelLoginRevision ? { modelLoginRevision: input.modelLoginRevision } : {}),
					...(input.effort ? { effort: input.effort } : {}),
					...(input.mode ? { mode: input.mode } : {}),
					...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
					...(input.accountId ? { accountId: input.accountId } : {}),
					...(wireAttachments ? { attachments: wireAttachments } : {}),
					...(input.fastMode ? { fastMode: true } : {}),
					...(input.autoCompactWindow ? { autoCompactWindow: input.autoCompactWindow } : {}),
					...(input.folder ? { folder: input.folder } : {}),
				},
			});
			if (error) {
				throw new TaskCreateError(apiErrorMessage(error, t("newTask.unableToStart")), apiErrorCode(error), error.details);
			}
			if (!data?.session.id) throw new Error(t("newTask.noSession"));
			void captureRendererEvent("ao.tasks.created", { scope: "standalone" });
			seedCreatedChatConversation(data.session.id, data.session, input);
			await publishCreatedSession(queryClient, data.session.id, hostId, data.session);
			return data.session.id;
			} catch (err) {
				void captureRendererEvent("ao.tasks.create_failed", { scope: "standalone" });
				throw err instanceof Error ? err : new Error(t("newTask.unableToStart"));
			}
		},
		[hostId, queryClient, seedCreatedChatConversation, t],
	);

	const createTask = useCallback(
		(input: CreateTaskInput): Promise<string> =>
			isStandalone ? createStandaloneTask(input) : isCloudProject ? createCloudTask(input) : createDaemonTask(input),
		[isStandalone, isCloudProject, createStandaloneTask, createCloudTask, createDaemonTask],
	);

	const projectQuery = useQuery({
		// A cloud project lives in the control plane, not the local daemon, so this
		// local lookup would 404 (PROJECT_NOT_FOUND); skip it for cloud projects.
		queryKey: hostId ? ["project", hostId, projectId] : ["project", projectId],
		enabled: Boolean(projectId) && !isCloudProject && !isStandalone,
		queryFn: async () => {
			const { data, error: apiError } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/projects/{id}", {
				params: { path: { id: projectId ?? "" } },
			});
			if (apiError) throw apiErrorException(apiError);
			if (data?.status !== "ok") throw new Error(t("newTask.configUnavailable"));
			return data.project as Project;
		},
	});
	// A project the host's loaded project list already has is prepared at once,
	// without waiting for the project read above: that read can wait on GitHub
	// for the repo's canonical name, and the preparation's git work is the long
	// part. Any other project still waits for the read.
	const projectListed = useCachedProjectListed(projectId, hostId);
	const prepareProjectId = isCloudProject || isStandalone
		? undefined
		: projectListed ? projectId : projectQuery.data?.id;
	useEffect(() => {
		const id = prepareProjectId;
		if (!id) return;
		let client;
		try {
			client = hostId ? clientForHost(hostId) : apiClient;
		} catch {
			return;
		}
		let disposed = false;
		const key = keptPreparationKey(id, hostId);
		const hold = (token: string, aliveAt: number) => {
			taskPreparationRef.current = token;
			taskPreparationAliveAtRef.current = aliveAt;
			setPreparedSessionId(token);
		};
		const kept = takeKeptPreparation(key, hostId);
		if (kept) {
			hold(kept.token, kept.aliveAt);
		} else {
			taskPreparationRef.current = "";
			setPreparedSessionId("");
			const requestedAt = Date.now();
			void client.POST("/api/v1/projects/{id}/tasks/prepare", {
				params: { path: { id } },
			}).then(
				({ data }) => {
					const token = data?.taskPreparation ?? "";
					if (!token) return;
					// A page that has gone keeps it for the next visit to this project.
					if (disposed) {
						keepPreparation(key, { token, aliveAt: requestedAt }, hostId);
						return;
					}
					hold(token, requestedAt);
				},
				() => undefined,
			);
		}
		return () => {
			disposed = true;
			const token = taskPreparationRef.current;
			taskPreparationRef.current = "";
			setPreparedSessionId("");
			// A send in flight claims its preparation; any other is kept for the
			// next visit to this project rather than thrown away.
			if (token && token !== launchingPreparationRef.current) {
				setEarlyAgent(token, undefined, hostId);
				keepPreparation(key, { token, aliveAt: taskPreparationAliveAtRef.current }, hostId);
			}
		};
	}, [hostId, prepareProjectId]);
	const agentsQuery = useAgentReadinessQuery(true, hostId, { followFirstChecks: true });
	const { settings, error: settingsError } = useSettings(hostId);
	// The composer preselects the agent and model a spawn would actually use
	// instead of parking the controls on a "default" label the user has to
	// remember. Both resolved values remain directly editable.
	// A cloud project is unknown to the local daemon, so the local projectQuery
	// above is disabled for it; its config lives in the control-plane projects
	// list (already fetched as cloudProjects). Reading the worker defaults from
	// the disabled local query is what made a cloud worker ignore
	// config.worker.agent and fall back to claude-code.
	const projectConfig = (isCloudProject ? cloudProject?.config : projectQuery.data?.config) as
		| {
				worker?: { agent?: string; agentConfig?: { model?: string; mode?: string; effort?: string; permissions?: string } };
				agentConfig?: { model?: string; mode?: string; effort?: string; permissions?: string };
		  }
		| undefined;
	const agentCatalog = useMemo(
		() => agentsQuery.data && !hostId ? { ...agentsQuery.data, agents: withKnownAgents(agentsQuery.data.agents) } : agentsQuery.data,
		[agentsQuery.data, hostId],
	);
	useEffect(() => {
		if (agentsQuery.data && !hostId) rememberKnownAgents(agentsQuery.data.agents);
	}, [agentsQuery.data, hostId]);
	const agentsUnchecked = agentsQuery.data?.agents.some(awaitsFirstCheck) ?? false;
	const [firstChecksOverdue, setFirstChecksOverdue] = useState(false);
	useEffect(() => {
		if (!agentsUnchecked) return;
		const timer = setTimeout(() => setFirstChecksOverdue(true), FIRST_CHECKS_QUIET_MS);
		return () => {
			clearTimeout(timer);
			setFirstChecksOverdue(false);
		};
	}, [agentsUnchecked]);
	const listedAgent = (id = "") => isCloudProject ? id : listedAgentId(id, agentCatalog?.agents);
	const projectWorkerAgent = listedAgent(projectConfig?.worker?.agent);
	const globalDefaultAgent = listedAgent(projectQuery.data?.agent);
	const configuredProjectAgent = projectWorkerAgent || globalDefaultAgent;
	// Cloud projects support the control-plane agents listed in CLOUD_AGENT_PROVIDERS
	// (the single source), with readiness derived from the user's provider connections.
	const cloudConnectionsQuery = useProviderConnections();
	// With custom model sessions, a harness with a usable endpoint of its own
	// is ready without its own login, and its tasks run on the endpoint.
	const endpointSessions = isCloudProject && cloudOffering.features.includes(CUSTOM_MODEL_SESSIONS_FEATURE);
	const customModels = useCloudCustomModels(cloudOrg?.id, endpointSessions);
	const customModelsRef = useRef(customModels);
	customModelsRef.current = customModels;
	const customConnections = endpointSessions ? customModels.data?.connections : undefined;
	const endpointHarnesses = useMemo(() => endpointReadyHarnesses(customConnections), [customConnections]);
	// Until the endpoints are known a task could start on Cloud's own route
	// instead of the saved endpoint, so a send waits for them. A failed read
	// finds none, and the task needs the harness's own login as without them.
	const endpointDiscoveryPending = endpointSessions && customModels.isLoading;
	// Each such harness's models, which the agent switch lists in place of Cloud's.
	const endpointCatalogs = useMemo(() => Object.fromEntries([...endpointHarnesses].flatMap((agentId) => {
		const connection = usableHarnessConnection(customConnections, agentId);
		return connection ? [[agentId, customConnectionCatalog(connection)] as const] : [];
	})), [customConnections, endpointHarnesses]);
	const cloudAgents = useMemo(() => cloudAgentInfos(cloudConnectionsQuery.data, endpointHarnesses, cloudOffering.chatHarnesses), [cloudConnectionsQuery.data, endpointHarnesses, cloudOffering.chatHarnesses]);
	const readyFallbackAgent = agentCatalog && (isStandalone || projectQuery.data) ? buildRankedAgentOptions({
		agents: agentCatalog.agents,
		priorityRank: DEFAULT_AGENT_PRIORITY_RANK,
		fallbackAgents: [],
	}).find(isReadyAgent)?.id ?? "" : "";
	// A Cloud project without an agent of its own starts with the first agent this
	// account has connected, shown in the picker, never one picked out of sight.
	const readyCloudAgent = isCloudProject && cloudConnectionsQuery.isSuccess ? buildRankedAgentOptions({
		agents: cloudAgents,
		priorityRank: DEFAULT_AGENT_PRIORITY_RANK,
		fallbackAgents: [],
	}).find(isReadyAgent)?.id ?? "" : "";
	const configuredDefaultAgent = isStandalone ? readyFallbackAgent
		: configuredProjectAgent || (isCloudProject ? readyCloudAgent : readyFallbackAgent);
	const rememberedAgent = listedAgent(persistedPreferences?.lastAgent);
	const availableAgents = isCloudProject ? cloudAgents : agentCatalog?.agents;
	// A task without a project starts on the Settings default agent when it can
	// run, else the last agent picked here; a project's own agent is unaffected.
	const settingsAgent = isStandalone && !isCloudProject ? listedAgent(settings?.standaloneDefault?.agent) : "";
	const launchableLocalDefault = !hostId ? availableAgents?.find((candidate) =>
		candidate.id === settingsAgent && candidate.installation.state === "installed" && isLaunchableAgent(candidate),
	)?.id : undefined;
	const agentCanRun = (id: string) => id === launchableLocalDefault || Boolean(
		availableAgents?.some((candidate) => candidate.id === id && (hostId ? isLaunchableAgent(candidate) : isReadyAgent(candidate))),
	);
	const defaultWorkerAgent = pickStandaloneAgent({ settingsAgent, lastAgent: rememberedAgent, available: agentCanRun, fallback: configuredDefaultAgent });
	// Checks that finish once a brief is typed or a model or effort is picked must not move
	// the task to another agent. Another project or a changed default is the user's own choice, so it still applies.
	const agentHoldScope = [projectId, settings?.standaloneDefault?.agent, projectConfig?.worker?.agent, projectQuery.data?.agent].join("\n");
	const holdsAgent = !isCloudProject && heldAgent.agent !== "" && heldAgent.scope === agentHoldScope &&
		!agentCatalog?.agents.some((candidate) => candidate.id === heldAgent.agent && !isLaunchableAgent(candidate));
	const selectedAgent = agentTouched ? agent : holdsAgent ? heldAgent.agent : defaultWorkerAgent;
	if ((briefTyped || modelTouched || effortTouched) && !isCloudProject && !holdsAgent && selectedAgent !== "" &&
		(heldAgent.agent !== selectedAgent || heldAgent.scope !== agentHoldScope)) {
		setHeldAgent({ agent: selectedAgent, projectId, scope: agentHoldScope });
		// The picks name the held agent's models, which the agent replacing it may not run.
		if (!agentTouched && heldAgent.agent !== "" && heldAgent.agent !== selectedAgent && heldAgent.projectId === projectId) {
			setModel("");
			setMode("");
			setEffort(undefined);
			setModelTouched(false);
			setEffortTouched(false);
			setFastMode(false);
			setAutoCompactWindow(undefined);
		}
	}
	const noteBriefTyped = useCallback(() => setBriefTyped(true), []);
	const accountProvider = agentAccountProviderFor(selectedAgent);
	const accountId = accountProvider && !isCloudProject ? accountPicks[accountProvider] : undefined;
	// The connection a cloud task with this agent runs on; its catalog follows it.
	const selectedCloudConnection = isCloudProject
		? cloudConnectionsQuery.data?.find(
				(connection) => connection.provider === selectedAgent && connection.label === "default" && connection.validationState === "valid",
			)
		: undefined;
	// Model catalogs are device-wide, so every local project reads the one catalog
	// per agent. opencode in a cloud project is the exception: its catalog depends
	// on the connected provider, so scope the query by that credential type
	// (credentialModelScope) to show the models the cloud VM will actually run.
	const modelScope = useMemo(() => {
		if (isCloudProject && selectedAgent === "opencode") {
			const credentialType = connectedCredentialType(cloudConnectionsQuery.data, "opencode");
			if (credentialType !== "") return credentialModelScope(credentialType);
		}
		return "";
	}, [isCloudProject, selectedAgent, cloudConnectionsQuery.data]);
	const defaultWorkerModel =
		projectConfig?.worker?.agentConfig?.model ?? projectConfig?.agentConfig?.model ?? "";
	const defaultWorkerMode = projectConfig?.worker?.agentConfig?.mode ?? projectConfig?.agentConfig?.mode ?? "";
	const defaultWorkerEffort =
		projectConfig?.worker?.agentConfig?.effort ?? projectConfig?.agentConfig?.effort ?? "";
	const projectModelForSelectedAgent = selectedAgent === configuredProjectAgent
		? defaultWorkerModel
		: "";
	const projectModeForSelectedAgent = selectedAgent === configuredProjectAgent
		? defaultWorkerMode
		: "";
	const rememberedConfigForSelectedAgent = agentDrafts[selectedAgent];
	const rememberedModel = rememberedConfigForSelectedAgent?.model ?? "";
	const rememberedMode = rememberedConfigForSelectedAgent?.mode ?? "";
	// A cloud task runs the control plane's catalog for its agent: the models a
	// Cloud worker on the same CLI version and credential reported, or the ones
	// its pinned CLI release supports. Neither depends on this computer's login.
	const cloudCatalogAgent = isCloudProject && (CLOUD_AGENT_PROVIDERS as readonly string[]).includes(selectedAgent);
	// A harness with its own endpoint runs the endpoint's models, which take
	// the place of Cloud's list for it, as in Settings.
	const endpointConnection = usableHarnessConnection(customConnections, selectedAgent);
	const endpointId = endpointConnection?.id ?? "";
	const endpointCatalog = useMemo(() => endpointConnection ? customConnectionCatalog(endpointConnection) : undefined, [endpointConnection]);
	const harnessCatalogState = useCloudModelCatalog({ orgId: cloudOrg?.id, agent: selectedAgent, enabled: cloudCatalogAgent && !endpointConnection });
	const cloudCatalogState = endpointCatalog
		? { ...harnessCatalogState, catalog: endpointCatalog, gap: undefined, loading: false }
		: harnessCatalogState;
	const cloudModelCatalogQuery = cloudCatalogState.query;
	const cloudCatalog = cloudCatalogState.catalog;
	// Until the catalog arrives no listed model vouches for the effort, so a task
	// does not start yet with a level its model refuses.
	const cloudCatalogLoading = cloudCatalogState.loading;
	const cloudCatalogGap = cloudCatalogState.gap;
	// A model the account's own Cloud list verifiably lacks fails every turn, so
	// nothing picks it for a cloud task on its own: not a remembered pick, not the
	// project's model, not a suggestion carried in from elsewhere.
	const cloudModelUnavailable = (id: string) => isCloudProject && cloudModelVerdict(cloudCatalog, id) === "unavailable";
	// A task started beside a Cloud project's running orchestrator, with the
	// orchestrator's agent and no worker model of the project's, starts on the
	// model the orchestrator runs now, as long as the account can run it.
	const cloudOrchestrator = useCloudOrchestratorModel({
		baseUrl: cloudBaseUrl,
		orgId: cloudOrg?.id,
		projectId,
		// A standalone agent has no orchestrator to start beside.
		enabled: isCloudProject && !isCloudStandalone,
	});
	const orchestratorModelForSelectedAgent = isCloudProject && cloudOrchestrator && cloudOrchestrator.harness === selectedAgent &&
		isConcreteModelID(cloudOrchestrator.model) && !cloudModelUnavailable(cloudOrchestrator.model)
		? cloudOrchestrator.model
		: "";
	const localCatalogForCloud = listsLocalModelsForCloud(cloudCatalogGap, selectedAgent, modelScope);
	const localCatalogInUse = !isCloudProject || localCatalogForCloud;
	// Shares the picker's query key, so this is the same fetch, not a second one.
	const localModelCatalogQuery = useQuery({
		...agentModelsQueryOptions(selectedAgent, modelScope, hostId),
		enabled: selectedAgent !== "" && localCatalogInUse,
	});
	// A read that is off still holds this computer's saved catalog, which a cloud task does not run.
	const localCatalog = localCatalogInUse ? localModelCatalogQuery.data : undefined;
	const localClaude = !isCloudProject && selectedAgent === "claude-code";
	const claudeLogin = localClaude ? agentModelLoginRevision(queryClient, selectedAgent, hostId) : 0;
	const claudePending = localClaude && (localCatalog?.refreshState === "queued" || localModelCatalogQuery.isPending ||
		(localModelCatalogQuery.isFetching && localModelCatalogQuery.dataUpdatedAt === 0));
	const claudeFailed = localClaude && (localCatalog?.warningCode === "auth_required" ||
		(!localCatalog?.models.length && (localCatalog?.refreshState === "error" || (claudeLogin > 0 && localModelCatalogQuery.isError))));
	const withholdClaude = claudePending || claudeFailed;
	const claudeScope = localClaude && localCatalog && !withholdClaude
		? localCatalog.modelAccountScope || localCatalog.modelLoginRevision || localCatalog.inputFingerprint || String(claudeLogin) : undefined;
	// A model chosen for one Cloud server, account or organization may not exist on
	// another, so a change of any of them starts over; values that arrive while the
	// composer loads are not a change. A new credential for an agent drops only
	// that agent's choices. Leaving Cloud for a local project or Scratchpad is not
	// a change: their choices stay, and the next Cloud project is compared with
	// the last one.
	const previousCloudIdentity = useRef<readonly string[] | undefined>(undefined);
	const credentialScopes = useRef<Record<string, string>>({});
	useEffect(() => {
		const identity = [projectId ?? "", cloudBaseUrl, cloudUserId, cloudOrg?.id ?? ""];
		const previous = previousCloudIdentity.current;
		const identityChanged = isCloudProject && previous !== undefined &&
			previous.some((value, index) => (index === 0 || value !== "") && value !== identity[index]);
		if (isCloudProject) previousCloudIdentity.current = identity;
		if (identityChanged) {
			setAgentDrafts({});
			credentialScopes.current = {};
		}
		let credentialChanged = false;
		if (claudeScope !== undefined || (isCloudProject && selectedAgent && cloudConnectionsQuery.data !== undefined)) {
			const key = localClaude ? JSON.stringify([hostId, selectedAgent]) : selectedAgent;
			const scope = claudeScope ?? JSON.stringify([selectedCloudConnection?.id, selectedCloudConnection?.updatedAt]);
			const previousScope = credentialScopes.current[key];
			credentialChanged = previousScope !== undefined && previousScope !== scope;
			credentialScopes.current[key] = scope;
			if (credentialChanged) {
				setAgentDrafts((current) => {
					if (!Object.prototype.hasOwnProperty.call(current, selectedAgent)) return current;
					const next = { ...current };
					delete next[selectedAgent];
					return next;
				});
			}
		}
		if (!identityChanged && !credentialChanged) return;
		setModel("");
		setMode("");
		setEffort(undefined);
		setModelTouched(false);
		setEffortTouched(false);
		setFastMode(false);
		setAutoCompactWindow(undefined);
	}, [claudeScope, localClaude, hostId, cloudBaseUrl, cloudConnectionsQuery.data, cloudOrg?.id, cloudUserId, isCloudProject, projectId, selectedAgent, selectedCloudConnection?.id, selectedCloudConnection?.updatedAt]);
	// Local picks name this computer's models, which a Cloud worker may not run,
	// and Cloud picks name the account's, which this computer may not. Moving
	// between a local and a Cloud project parks the picks of the project left,
	// with the picks it remembers for each agent. A pick comes back only to the
	// project it was made in, and only for the agent it was made with: another
	// project, or the same one with another agent now, starts from its own
	// defaults (its project's model and effort, and the agent picks it
	// remembers), as it does without a move. Within one kind picks carry from
	// project to project as they always did.
	const pickOrigin = useRef({ cloud: isCloudProject, context: preferenceContext, agent: selectedAgent });
	const parkedPicks = useRef<Record<string, ParkedComposerPicks>>({});
	const parkedDrafts = useRef<Record<string, Record<string, TaskComposerAgentPreference>>>({});
	useEffect(() => {
		const origin = pickOrigin.current;
		if (origin.context === preferenceContext) return;
		if (origin.cloud === isCloudProject) {
			pickOrigin.current = { ...origin, context: preferenceContext };
			return;
		}
		parkedPicks.current[origin.context] = { agent: origin.agent, model, mode, effort: effort ?? "", modelTouched, effortTouched };
		parkedDrafts.current[origin.context] = { ...agentDrafts };
		pickOrigin.current = { cloud: isCloudProject, context: preferenceContext, agent: selectedAgent };
		const entered = parkedPicks.current[preferenceContext];
		const ownAgent = entered !== undefined && entered.agent === selectedAgent;
		const keepModel = ownAgent && entered.modelTouched;
		const keepEffort = ownAgent && entered.effortTouched;
		setAgentDrafts({ ...(parkedDrafts.current[preferenceContext] ?? readTaskComposerPreferences(preferenceContext)?.agents) });
		setModel(keepModel ? entered.model : "");
		setMode(keepModel ? entered.mode : "");
		setModelTouched(keepModel);
		setEffort(keepEffort ? entered.effort : undefined);
		setEffortTouched(keepEffort);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- runs on a move only, with the picks as they were
	}, [isCloudProject, preferenceContext]);
	// A pick (model, effort, agent) is made in the project shown, with the agent shown.
	useEffect(() => {
		pickOrigin.current = { cloud: isCloudProject, context: preferenceContext, agent: selectedAgent };
		// eslint-disable-next-line react-hooks/exhaustive-deps -- records where each pick was made
	}, [model, mode, effort, agent, selectedAgent]);
	const revalidationQuery = useQuery({
		queryKey: [
			"agent-model-revalidation",
			hostId ?? "",
			selectedAgent,
			modelScope,
			localCatalog?.validatedAt ?? "",
		],
		queryFn: () => revalidateAgentModels(selectedAgent, modelScope, hostId),
		enabled: selectedAgent !== "" && !claudePending && localCatalog?.refreshRecommended === true,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	useEffect(() => {
		if (revalidationQuery.data) {
			queryClient.setQueryData(
				agentModelsQueryKey(selectedAgent, modelScope, hostId),
				revalidationQuery.data,
			);
		}
	}, [hostId, modelScope, queryClient, revalidationQuery.data, selectedAgent]);
	const revalidationWarning = revalidationQuery.isError
		? revalidationQuery.error instanceof Error
			? revalidationQuery.error.message
			: t("settings.models.validateFailed")
		: undefined;
	const modelWarningText =
		revalidationWarning ??
		localCatalog?.warning ??
		(localCatalogInUse && localModelCatalogQuery.isError
			? localModelCatalogQuery.error instanceof Error
				? localModelCatalogQuery.error.message
				: t("settings.models.loadFailed")
			: undefined);
	// A login problem behind the catalog warning gets a plain-language notice
	// with the fix in place. A cloud task never runs on this computer's login,
	// so its composer never asks for it.
	const modelAuthIssue = !isCloudProject && revalidationWarning === undefined ? modelCatalogAuthIssue(localCatalog) : undefined;
	useModelCatalogAuthRecovery(isCloudProject ? "" : selectedAgent, hostId, modelAuthIssue);
	// Settings → Harness → Models picks the models a picker offers, for Cloud
	// tasks too: a switched-off model is left out of the Cloud catalog as well.
	const { models: localOfferedModels } = useOfferedModels(selectedAgent, localCatalog?.models, {
		hostId,
		keep: [model, mode, projectModelForSelectedAgent, projectModeForSelectedAgent],
	});
	// Named as the Cloud chat names them, from the catalog alone: Claude's "haiku" is
	// the model its description names, which the worker's CLI runs.
	const listedCloudModels = useMemo((): AgentModelOption[] | undefined => cloudCatalog && [
		...cloudCatalog.models.map((item) => ({
			id: item.id,
			label: cloudModelLabel(selectedAgent, item),
			isDefault: false,
			efforts: item.efforts,
			defaultEffort: item.defaultEffort,
		})),
		...unavailableCloudModels(selectedAgent, cloudCatalog),
	], [cloudCatalog, selectedAgent]);
	const { models: offeredCloudModels } = useOfferedModels(selectedAgent, listedCloudModels, {
		keep: [model, mode, ...[orchestratorModelForSelectedAgent, projectModelForSelectedAgent, rememberedModel].filter((id) => !cloudModelUnavailable(id))],
		skip: !isCloudProject,
	});
	// The daemon marks models this computer's agent CLI is too old for. A cloud task
	// runs on the worker's own CLI, so those marks say nothing about it.
	const offeredModels = useMemo(
		() => (isCloudProject ? withoutLocalAvailability(localOfferedModels) : localOfferedModels),
		[isCloudProject, localOfferedModels],
	);
	// A model the project pins that the account's list lacks (Codex lists only the
	// models an account offers) stays selectable, with a note, rather than reading
	// as a bare id with no row behind it. The agent still decides at launch (#5679).
	const unlistedProjectModel = !isCloudProject && !withholdClaude && localCatalog && isConcreteModelID(projectModelForSelectedAgent) &&
		!offeredModels.some((item) => item.id === projectModelForSelectedAgent)
		? projectModelForSelectedAgent
		: "";
	const pinnedNote = t("settings.models.pinnedNotListed", { agent: agentLabel(selectedAgent) });
	const localModels = useMemo(() => {
		if (unlistedProjectModel === "") return offeredModels;
		const pinned: AgentModelOption & { note: string } = { id: unlistedProjectModel, label: unlistedProjectModel, isDefault: false, note: pinnedNote };
		return [...offeredModels, pinned];
	}, [offeredModels, pinnedNote, unlistedProjectModel]);
	const localModelCatalog: TaskComposerModelCatalog | undefined = localCatalog
		? {
				allowCustom: localCatalog.allowCustom,
				customEndpoint: localCatalog.customEndpoint,
				customModelEntry: localCatalog.customModelEntry,
				models: localModels,
				refreshError: localCatalog.refreshError,
				refreshState: localCatalog.refreshState,
				retryAt: localCatalog.retryAt,
				selectionMode: localCatalog.selectionMode,
				source: localCatalog.source,
			}
		: undefined;
	// No catalog default is a cloud task's: Default sends no model, so the
	// project's or the agent's own applies. A configured or remembered model the
	// catalog does not list stays selectable, with a warning that it may not run.
	const keptCloudModels = [orchestratorModelForSelectedAgent, projectModelForSelectedAgent, rememberedModel]
		.filter((id) => isConcreteModelID(id) && !cloudModelUnavailable(id)).join("\n");
	const cloudModels = useMemo((): AgentModelOption[] => {
		if (cloudCatalog) {
			const listed = offeredCloudModels;
			// An endpoint runs only the models it lists, so nothing else is kept beside them.
			const kept = keptCloudModels === "" || endpointCatalog ? [] : keptCloudModels.split("\n");
			const unlisted = kept.filter((id, index) => kept.indexOf(id) === index && !listed.some((item) => item.id === id));
			return [...listed, ...unlisted.map((id) => ({ id, label: id, isDefault: false }))];
		}
		return localCatalogForCloud ? offeredModels.map((item) => ({ ...item, isDefault: false })) : NO_MODELS;
	}, [cloudCatalog, endpointCatalog, keptCloudModels, localCatalogForCloud, offeredCloudModels, offeredModels]);
	const modelCatalog: TaskComposerModelCatalog | undefined = isCloudProject
		? {
				...(localCatalogForCloud ? localModelCatalog : undefined),
				allowCustom: true,
				customModelEntry: "direct",
				selectionMode: "catalog",
				models: cloudModels,
			}
		: localModelCatalog;
	const namesModel = (id: string) => isCloudProject ? namesCloudModel(selectedAgent, id) : isConcreteModelID(id);
	// An unmarked first row is not evidence of what the provider will run.
	const catalogModels = (isCloudProject ? cloudModels : offeredModels).filter((item) => namesModel(item.id));
	// Automatic choices never land on a model the picker shows as unavailable.
	const selectableModels = catalogModels.filter(isModelSelectable);
	const catalogDefaultOption =
		isCloudProject ? "" : selectableModels.find((item) => item.isDefault)?.id ?? "";
	const catalogUsesModes = modelCatalog?.selectionMode === "mode";
	// The model this user ran most recently. Cloud reports no last use per
	// model; the newest Cloud session of this agent that named one stands in.
	const cloudSessions = queryClient.getQueryData<CloudCpSession[]>([...cloudSessionsQueryKey, cloudBaseUrl, cloudOrg?.id ?? ""]);
	// Only a model the control plane's catalog lists is picked for a Cloud task:
	// this computer's models, listed for an older control plane, are suggestions.
	const cloudPicksAllowed = !isCloudProject || cloudCatalog !== undefined;
	const lastUsedOption = isCloudProject
		? cloudPicksAllowed ? lastCloudSessionModel(cloudSessions, selectedAgent, selectableModels) : ""
		: selectableModels
			.filter((item) => item.lastUsedAt)
			.sort((a, b) => Date.parse(b.lastUsedAt ?? "") - Date.parse(a.lastUsedAt ?? ""))[0]?.id ?? "";
	// The model Cloud starts a session on when nobody named one. It is left for Cloud to apply.
	const cloudNewSessionDefault = isCloudProject ? cloudCatalog?.newSessionDefault : undefined;
	const cloudStartOption = cloudNewSessionDefault && !catalogUsesModes
		? selectableModels.find((item) => item.id === cloudNewSessionDefault.model)?.id ?? "" : "";
	// With nothing remembered, run, or configured, Claude Code opens on the newest Opus.
	// A Cloud task opens on the model Cloud's catalog marks as its default, as its Chat
	// does, rather than on whichever Opus row sorts first.
	const claudeFallbackOption =
		cloudPicksAllowed && selectedAgent === "claude-code" && !catalogUsesModes
			? ((cloudCatalog ? cloudDefaultModel(cloudCatalog.models, selectableModels) : undefined)
				?? splitClaudeModels(selectableModels).current.find((item) => /opus/i.test(modelChoiceLabel(item))))?.id ?? ""
			: "";
	// A harness on its own endpoint opens on the endpoint's default model, else its first.
	const endpointDefaultOption = endpointCatalog?.models.find((item) => item.default && selectableModels.some((option) => option.id === item.id))?.id ?? "";
	const localOpenCode = !isCloudProject && (selectedAgent === "opencode" || selectedAgent === "opencode-v2");
	const rememberedModelIsValid =
		namesModel(rememberedModel) &&
		!cloudModelUnavailable(rememberedModel) &&
		!catalogModels.some((item) => item.id === rememberedModel && !isModelSelectable(item)) &&
		Boolean(
			modelCatalog &&
				(modelCatalog.allowCustom || catalogModels.some((item) => item.id === rememberedModel)),
		);
	const projectModelIsValid = isConcreteModelID(projectModelForSelectedAgent) && !cloudModelUnavailable(projectModelForSelectedAgent);
	// Settings → Agents: the standalone default or the agent's default model. It
	// applies only where the project names no model for this agent, and comes
	// before the last pick. One the picker lists as unavailable, or does not list
	// at all, falls through to the last pick and the agent's own default.
	const settingsDefault = isCloudProject ? { model: "", effort: "" } : settingsDefaultModel(settings, selectedAgent, isStandalone);
	const projectNamesModel = projectModelIsValid || (isConcreteModelID(projectModeForSelectedAgent) && !isCloudProject);
	// Judged on the agent's own catalog before picker filtering: the catalog must
	// list it, selectable and still offered (not switched off). Custom entry is a
	// pick made here, never an automatic default, so an unlisted saved model falls
	// back to the agent's default as Settings says.
	const settingsCatalogEntry = localCatalog?.models?.find((item) => item.id === settingsDefault.model);
	const settingsChoiceListed = isConcreteModelID(settingsDefault.model) && settingsCatalogEntry !== undefined &&
		isModelSelectable(settingsCatalogEntry) && catalogModels.some((item) => item.id === settingsDefault.model);
	// A mode catalog (Amp) saves its mode as the default model.
	const settingsModelIsValid = !projectNamesModel && !catalogUsesModes && settingsChoiceListed;
	const settingsModeIsValid = !projectNamesModel && catalogUsesModes && settingsChoiceListed;
	// The orchestrator's model, unless the picker shows it as one that cannot be picked.
	const orchestratorModelIsValid = orchestratorModelForSelectedAgent !== "" &&
		!catalogModels.some((item) => item.id === orchestratorModelForSelectedAgent && !isModelSelectable(item));
	const rememberedModeIsValid =
		isConcreteModelID(rememberedMode) && catalogModels.some((item) => item.id === rememberedMode);
	// A model is always selected: the provider's default, else the first one listed.
	// A cloud task starts on the project's or the agent's default unless one is chosen.
	const catalogPick = isCloudProject ? "" : catalogDefaultOption || selectableModels[0]?.id || "";
	// The user's pick for this project and agent, else the project's worker
	// model, else the model its Cloud orchestrator runs now.
	const defaultModelForSelectedAgent =
		(settingsModelIsValid ? settingsDefault.model : "") ||
		// Keep a missing OpenCode pick visible for correction instead of
		// substituting the first model while the catalog changes.
		(rememberedModelIsValid || (localOpenCode && isConcreteModelID(rememberedModel)) ? rememberedModel : "") ||
		(projectModelIsValid ? projectModelForSelectedAgent : "") ||
		(orchestratorModelIsValid ? orchestratorModelForSelectedAgent : "") ||
		cloudStartOption ||
		(!catalogUsesModes && namesModel(lastUsedOption) ? lastUsedOption : "") ||
		(catalogUsesModes ? "" : catalogDefaultOption) ||
		endpointDefaultOption ||
		claudeFallbackOption ||
		(catalogUsesModes ? "" : catalogPick);
	const defaultModeForSelectedAgent =
		(settingsModeIsValid ? settingsDefault.model : "") ||
		(rememberedModeIsValid ? rememberedMode : "") ||
		(isConcreteModelID(projectModeForSelectedAgent) && !isCloudProject ? projectModeForSelectedAgent : "") ||
		(catalogUsesModes && isConcreteModelID(lastUsedOption) ? lastUsedOption : "") ||
		(catalogUsesModes ? catalogPick : "");
	const selectedModel = withholdClaude ? "" : model || (modelTouched ? (catalogUsesModes ? "" : catalogPick) : defaultModelForSelectedAgent);
	const selectedMode = withholdClaude ? "" : mode || (modelTouched ? (catalogUsesModes ? catalogPick : "") : defaultModeForSelectedAgent);
	const selectedModelOrMode = (selectedModel || selectedMode).trim();
	const projectModelOrMode = projectModelForSelectedAgent || projectModeForSelectedAgent;
	// An untouched Settings default is left for the daemon to apply, so one the
	// agent refuses at launch falls back to its own default instead of failing.
	const settingsModelShown = !modelTouched &&
		((settingsModelIsValid && selectedModel === settingsDefault.model) || (settingsModeIsValid && selectedMode === settingsDefault.model));
	// The daemon gives every agent the project's base model, mode and effort, and
	// the worker role's when the role names no agent or this one (its
	// effectiveAgentConfig). Where it would, the shown Settings choice is sent.
	const workerRoleApplies = !projectWorkerAgent || projectWorkerAgent === selectedAgent;
	const daemonProjectValue = (key: "model" | "mode" | "effort") =>
		isStandalone || isCloudProject ? "" : (workerRoleApplies ? projectConfig?.worker?.agentConfig?.[key] : "") || projectConfig?.agentConfig?.[key] || "";
	const daemonSeesProjectModel = daemonProjectValue("model") !== "" || daemonProjectValue("mode") !== "";
	const daemonSeesProjectEffort = daemonProjectValue("effort") !== "";
	const modelFromSettings = settingsModelShown && !daemonSeesProjectModel;
	const cloudStartShown = cloudStartOption !== "" && !modelTouched && selectedModel === cloudStartOption &&
		!rememberedModelIsValid && !projectModelIsValid && !orchestratorModelIsValid;
	const listedClaude = localClaude && localCatalog?.models.some((item) => item.id === selectedModelOrMode);
	const modelLoginRevision = listedClaude ? localCatalog?.modelLoginRevision : undefined;
	// A picked catalog row that vanishes during rediscovery is never a custom entry.
	const [claudePick, setClaudePick] = useState<{ hostId?: string; id: string }>();
	const removedClaudePick = localClaude && modelTouched && !listedClaude && selectedModelOrMode !== "" &&
		claudePick?.id === selectedModelOrMode && claudePick.hostId === hostId;
	const requestedModel = modelFromSettings || cloudStartShown ? undefined : isCloudProject
		// A cloud task sends the model shown; Default sends none.
		? (namesModel(selectedModelOrMode) ? selectedModelOrMode : undefined)
		: isStandalone
		// Standalone sessions have no project config to inherit. If the UI shows a
		// concrete catalog default, send it explicitly; otherwise the native agent
		// may launch with a different harness-owned default than the one displayed.
		? (isConcreteModelID(selectedModelOrMode) ? selectedModelOrMode : undefined)
		: selectedModelOrMode && selectedModelOrMode !== projectModelOrMode && (
				selectedModelOrMode !== catalogDefaultOption || isConcreteModelID(projectModelOrMode) ||
				(!catalogUsesModes && !projectModelOrMode)
			) ? selectedModelOrMode : undefined;
	// A local task starts its Chat with these: Fast mode where the model has it, and
	// the agent's own compaction where AO can set it. A Cloud task has neither.
	const startModel = catalogModels.find((item) => item.id === selectedModelOrMode) ?? catalogModels.find((item) => item.isDefault);
	const requestedFast = !isCloudProject && fastMode && Boolean(startModel?.supportsFast) ? true : undefined;
	const compactKind = isCloudProject ? undefined : autoCompactKind(selectedAgent, selectedModelOrMode || startModel?.id);
	const requestedAutoCompact = compactKind && (compactKind === "window" ? autoCompactWindow !== "off" : autoCompactWindow === "off")
		? autoCompactWindow
		: undefined;
	// An effort the user chose for this project and agent. A Cloud project's
	// saved before choices were marked may never have been chosen (a launch
	// saved the level shown), so it applies only where nothing else names one.
	// A local project's saved effort is the user's, as it always was.
	const rememberedEffortIsExplicit = Boolean(
		rememberedConfigForSelectedAgent &&
			(rememberedConfigForSelectedAgent.effortChosen || !isCloudProject) &&
			Object.prototype.hasOwnProperty.call(rememberedConfigForSelectedAgent, "effort"),
	);
	const unmarkedRememberedEffort = isCloudProject && !rememberedConfigForSelectedAgent?.effortChosen
		? rememberedConfigForSelectedAgent?.effort ?? ""
		: "";
	const projectEffortForSelectedAgent = selectedAgent === configuredProjectAgent ? defaultWorkerEffort : "";
	// The orchestrator's effort comes with its model, only where Cloud's catalog
	// lists that level for it: a turn with a level its model lacks is refused.
	const orchestratorEffort = orchestratorModelIsValid && selectedModel === orchestratorModelForSelectedAgent &&
		cloudOrchestrator?.reasoningEffort &&
		cloudCatalog?.models.find((item) => item.id === orchestratorModelForSelectedAgent)?.efforts?.includes(cloudOrchestrator.reasoningEffort)
		? cloudOrchestrator.reasoningEffort
		: "";
	// The effort that goes with the model shown: the project's with the
	// project's model, the orchestrator's with the orchestrator's.
	const effortWithSelectedModel = projectModelIsValid && selectedModel === projectModelForSelectedAgent
		? projectEffortForSelectedAgent || orchestratorEffort
		: orchestratorEffort || projectEffortForSelectedAgent;
	// The Settings default's effort goes with its model, or with the model shown
	// when Settings names an effort alone. A project's own effort or model wins.
	const settingsEffortApplies = settingsDefault.effort !== "" && !projectNamesModel && !projectEffortForSelectedAgent &&
		(settingsDefault.model ? settingsModelShown : !modelTouched);
	const defaultEffortForSelectedAgent = settingsEffortApplies
		? settingsDefault.effort
		: rememberedEffortIsExplicit
		? (rememberedConfigForSelectedAgent?.effort ?? "")
		: effortWithSelectedModel || unmarkedRememberedEffort;
	// The effort shown comes from Settings or what this project remembers, so a launch sends it as a choice.
	const effortFromPreference = settingsEffortApplies || rememberedEffortIsExplicit || (!effortWithSelectedModel && unmarkedRememberedEffort !== "");
	// A model Cloud's catalog lists takes only the levels it reports: Claude
	// refuses a turn whose effort its model does not offer (Haiku offers none).
	// Any other model that reports no levels, such as one the catalog does not
	// list, may still take the chosen effort, so that effort is kept.
	const cloudEffortsUnknown = isCloudProject &&
		!cloudCatalog?.models.some((item) => item.id === selectedModel) &&
		catalogModels.find((item) => item.id === selectedModel)?.efforts === undefined;
	// A cloud project's Chat-capable harnesses come from the control plane, as a
	// local project's come from the daemon.
	const chatHarnesses = isCloudProject ? cloudOffering.chatHarnesses : settings?.chatHarnesses;
	const requiresTuiFallback =
		selectedAgent !== "" &&
		settings?.defaultSessionMode === "chat" &&
		!(chatHarnesses ?? []).includes(selectedAgent);
	const usesChatPermissions = !isCloudProject && !requiresTuiFallback && settings?.defaultSessionMode === "chat";
	const effortNeedsChatLaunch = localOpenCode || (!isCloudProject && selectedAgent === "grok");
	const launchWillBeChat = isChatOnlyAgent(selectedAgent) ||
		(!requiresTuiFallback && settings?.defaultSessionMode === "chat");
	const effortBlockedForLaunch = effortNeedsChatLaunch && !launchWillBeChat;
	const selectedCatalogModel = catalogModels.find((item) => item.id === selectedModel);
	// A saved snapshot is for display only. Wait for the daemon before
	// asking the CLI about a model which may already have disappeared.
	const catalogFailed = localOpenCode && (localModelCatalogQuery.isError || localCatalog?.refreshState === "error" || modelAuthIssue === "required");
	const checkingCatalog = localOpenCode && !catalogFailed && (localModelCatalogQuery.dataUpdatedAt === 0 || isRefreshingCatalog(localCatalog));
	const effortProbeModel = localOpenCode && !checkingCatalog && !catalogFailed && !effortBlockedForLaunch && modelScope === "" &&
		selectedCatalogModel !== undefined && !selectedCatalogModel.isDefault &&
		selectedCatalogModel.efforts === undefined
		? selectedModel
		: "";
	const revision = localOpenCode ? agentModelCatalogRevision(queryClient, selectedAgent, localCatalog, hostId) : "";
	const probe = agentModelEffortsQueryOptions(selectedAgent, modelScope, effortProbeModel, revision, hostId);
	const modelEffortsQuery = useQuery(probe);
	const effortCatalogModels = useMemo(() => {
		const efforts = modelEffortsQuery.data;
		if (!efforts || effortProbeModel === "" || selectedModel !== effortProbeModel) return catalogModels;
		return catalogModels.map((item) => item.id === effortProbeModel && item.efforts === undefined
			? { ...item, efforts: efforts.efforts, defaultEffort: efforts.defaultEffort }
			: item);
	}, [catalogModels, effortProbeModel, modelEffortsQuery.data, selectedModel]);
	const resetEffortForModel = useCallback(
		(value: string) => {
			if (!localOpenCode) setEffort(effortTouched ? value : undefined);
		},
		[effortTouched, localOpenCode],
	);
	const { selected: effortModel, effortChoices, unverifiedEfforts } = useModelTuning({
		models: cloudEffortsUnknown ? undefined : effortCatalogModels,
		model: selectedModel,
		effort: effort ?? defaultEffortForSelectedAgent,
		onEffortChange: setEffort,
		onEffortReset: resetEffortForModel,
		catalogLoaded: !cloudEffortsUnknown && modelCatalog !== undefined,
		catalogSource: isCloudProject ? undefined : modelCatalog?.source,
		catalogCustomEndpoint: isCloudProject ? undefined : modelCatalog?.customEndpoint,
		agentId: selectedAgent,
	});
	const effortOptions = isCloudProject && !selectedModelOrMode
		? []
		: effortChoices;
	// Freebuff's native catalog enumerates each model's entire effort ladder; once it loads, an omitted ladder means the model has no effort setting.
	const freebuffEffortsKnown = selectedAgent === "freebuff" && !isCloudProject && localCatalog !== undefined;
	const cloudStartEffort = cloudStartShown || ((modelTouched || rememberedModelIsValid) && cloudStartOption !== "" && selectedModel === cloudStartOption)
		? cloudNewSessionDefault?.reasoningEffort ?? "" : "";
	const cloudDefaultEffort = !isCloudProject ? "" : effortOptions.includes(cloudStartEffort) ? cloudStartEffort : effortOptions.includes("medium") ? "medium" : "";
	const defaultEffortSupported =
		!effortModel ||
		effortModel.efforts === undefined ||
		effortModel.efforts.includes(defaultEffortForSelectedAgent);
	const resolvedEffort = effort !== undefined
		? effort
		: ((defaultEffortSupported || localOpenCode ? defaultEffortForSelectedAgent : "") || cloudDefaultEffort);
	// A refreshed Freebuff catalog can remove a rung without changing the selected model.
	const selectedEffort = resolvedEffort && resolvedEffort !== "default" && (!freebuffEffortsKnown || effortOptions.includes(resolvedEffort)) ? resolvedEffort : "";
	const inheritedEffortForAgent = selectedAgent === configuredProjectAgent ? defaultWorkerEffort : "";
	const incompatibleInheritedEffort = Boolean(inheritedEffortForAgent && freebuffEffortsKnown && !effortOptions.includes(inheritedEffortForAgent));
	const inheritedEffort = incompatibleInheritedEffort ? "" : inheritedEffortForAgent;
	const implicitEffort = inheritedEffort || effortModel?.defaultEffort || "";
	const selectedAgentLabel = availableAgents?.find((item) => item.id === selectedAgent)?.label || selectedAgent;
	useResetStaleProjectTuning({
		projectId: isCloudProject || isStandalone ? undefined : projectQuery.data?.id,
		hostId,
		agent: selectedAgent,
		agentLabel: selectedAgentLabel,
		projectAgent: configuredProjectAgent,
		config: isCloudProject ? undefined : projectQuery.data?.config,
		catalog: localCatalog,
	});
	const permissionDiscovery = useChatPermissionModesQuery(hostId, usesChatPermissions ? selectedAgent : undefined);
	const chatPermissionModes = permissionDiscovery.data?.modes.get(selectedAgent);
	const projectPermissions = isCloudProject && projectWorkerAgent !== selectedAgent ? undefined
		: projectConfig?.worker?.agentConfig?.permissions ?? projectConfig?.agentConfig?.permissions;
	const wantedApproval = approvalMode ?? (APPROVAL_MODES.includes(projectPermissions as ApprovalMode) ? projectPermissions as ApprovalMode : isCloudProject ? "bypass-permissions" : settings?.harnessDefaults?.[selectedAgent]?.permissions ?? "auto");
	// An inherited or stale choice cannot invent an ACP mode. Use the agent's
	// normal approval behavior when it has no alternatives, never implicitly bypass.
	// Keep the chosen policy intact so switching back restores it.
	const usesNativePermissions = usesChatPermissions && chatPermissionModes?.length === 1 && chatPermissionModes[0] === "default";
	const effectiveApproval = usesNativePermissions ? "default" : wantedApproval;
	// Preserve omission so the daemon can apply project and harness defaults.
	// Only a default-only catalog needs a correction in the launch payload.
	const launchApproval = usesNativePermissions ? "default" : approvalMode;
	// With no provider default for the reported levels AO picks one, shows it as
	// selected, and sends it, so the picker matches what the task runs with.
	// Freebuff has no Chat mode, and its Terminal UI takes effort, so its Chat-to-TUI fallback keeps the picker.
	const hidesFallbackEffort = requiresTuiFallback && selectedAgent !== "freebuff";
	const aoDefaultEffort = hidesFallbackEffort || unverifiedEfforts ? undefined : fallbackEffort(effortOptions, implicitEffort);
	const effectiveEffort = isCloudProject
		? resolvedEffort && resolvedEffort !== "default" && (cloudEffortsUnknown || effortOptions.includes(resolvedEffort)) ? resolvedEffort : cloudDefaultEffort
		: selectedEffort
		? selectedEffort
		: aoDefaultEffort ?? (isStandalone && effortOptions.includes(implicitEffort) ? implicitEffort : "");
	// Cursor's effort and thinking are part of its model id; its effort button swaps the id.
	const cursorFamilies = listsModelVariants(selectedAgent)
		? collapseModelVariants((modelCatalog?.models ?? []).filter((item) => isConcreteModelID(item.id)))
		: undefined;
	const cursorChoice = cursorFamilies ? findModelVariant(cursorFamilies, selectedModel) : undefined;
	const pickCursorVariant = (want: { effort?: string; thinking?: boolean }) => {
		if (!cursorChoice) return;
		setModel(pickModelVariant(cursorChoice.family, { ...cursorChoice.variant, ...want }).id);
		setModelTouched(true);
	};
	const requestedEffort = listsModelVariants(selectedAgent) || effortBlockedForLaunch
		? undefined
		// Like the model, an untouched Settings effort is the daemon's to apply, but
		// only with the model: the daemon applies a saved effort only to a request
		// that names no model, so beside a sent model it is sent too.
		: !effortTouched && settingsEffortApplies && modelFromSettings && !daemonSeesProjectEffort
		? undefined
		: cloudStartShown && !effortTouched && !defaultEffortForSelectedAgent
		? undefined
		: isCloudProject
		? effectiveEffort || undefined
		: isStandalone
		// Standalone sessions have no project role to inherit from. Send the
		// concrete effort shown by the picker even when the UI is retrying in TUI
		// mode, otherwise the native harness may use a different default.
		? (effectiveEffort || undefined)
		// An empty explicit override clears an incompatible project/role value.
		: incompatibleInheritedEffort
			? effectiveEffort
		: effortTouched || effortFromPreference
			// With the model left to the daemon, a picked effort is sent even at the
			// catalog default, or the daemon would put the Settings effort in its place.
			? !effectiveEffort || (effectiveEffort === implicitEffort && !(effortTouched && modelFromSettings) && !(settingsEffortApplies && daemonSeesProjectEffort)) ? undefined : effectiveEffort
			: aoDefaultEffort;
	const effortCatalogUnavailable = !freebuffEffortsKnown && (!effortModel || effortModel.efforts === undefined);
	const effortAvailability: EffortAvailability = hidesFallbackEffort || effortBlockedForLaunch
		? "launch-unavailable"
		: effortOptions.length > 0
			? "supported"
			: effortCatalogUnavailable
				? "unknown"
				: "unsupported";
	// What the picker says about the cloud catalog, and what it warns of: a model
	// the catalog does not list, or no catalog to go on.
	const cloudModelSource = !isCloudProject
		? undefined
		: cloudCatalog
			? cloudCatalog.source === "worker"
				? t("newTask.cloudModelsVerified")
				: cloudCatalog.cliVersion
					? t("newTask.cloudModelsRelease", { agent: selectedAgentLabel, version: cloudCatalog.cliVersion })
					: t("newTask.cloudModelsCatalog", { agent: selectedAgentLabel })
			: localCatalogForCloud && cloudCatalogGap === "unavailable"
				? t("newTask.cloudCredentialModels")
				: cloudModelCatalogQuery.isFetching
					? t("settings.models.loading")
					: undefined;
	// Only the account's own list says a model will not run. Before Cloud has it
	// (the release list), a model that list lacks may well run, and Cloud is
	// learning the account's list, so nothing is flagged.
	const projectModelUnavailable = isConcreteModelID(projectModelForSelectedAgent) && cloudModelUnavailable(projectModelForSelectedAgent);
	const cloudModelWarning = !isCloudProject
		? undefined
		: cloudCatalog
			? cloudModelUnavailable(selectedModelOrMode)
				? t("newTask.cloudModelUnavailable", { model: selectedModelOrMode, agent: selectedAgentLabel })
				: projectModelUnavailable
					? t("newTask.cloudProjectModelUnavailable", { model: projectModelForSelectedAgent, agent: selectedAgentLabel })
					: undefined
			: cloudCatalogGap === "legacy"
				? t("newTask.cloudLegacyModels")
				: cloudCatalogGap === "unavailable" && !localCatalogForCloud
					? t("newTask.cloudModelsUnavailable", { agent: selectedAgentLabel })
					: cloudCatalogGap === "failed"
						? t("newTask.cloudModelsFailed", { agent: selectedAgentLabel })
						: undefined;
	// A Cloud task runs on the account's own connection for its agent. With none
	// that works (never connected, or refused since), the task cannot start, so
	// Create waits for the connection instead of spawning a session that fails
	// on its first turn. The project's own agent is chosen even when it is not
	// ready, so this is checked here and not only in the picker. A saved custom
	// model endpoint for the agent needs no login of its own.
	const cloudAgentWithdrawn = isCloudProject && !cloudAgentOffered(selectedAgent, cloudOffering.chatHarnesses);
	const cloudAgentWithdrawnText = cloudAgentWithdrawn && cloudOffering.loaded ? t("move.cloudAgentUnsupported", { agent: selectedAgentLabel }) : undefined;
	const cloudAgentSignedOut = !cloudAgentWithdrawn && isCloudProject && cloudConnectionsQuery.isSuccess && selectedAgent !== "" &&
		(CLOUD_AGENT_PROVIDERS as readonly string[]).includes(selectedAgent) && !selectedCloudConnection && !endpointConnection;
	const checkingChoice = claudePending || checkingCatalog || (effortProbeModel !== "" && (modelEffortsQuery.isPending || modelEffortsQuery.isFetching));
	const probeFailed = effortProbeModel !== "" && modelEffortsQuery.isError;
	const missingModel = removedClaudePick || localOpenCode && isConcreteModelID(selectedModel) && selectedModel !== unlistedProjectModel &&
		(!selectedCatalogModel || !isModelSelectable(selectedCatalogModel));
	// Undefined capabilities are unknown. Only an advertised list (including
	// an empty one) can disprove a choice. Keep the pick until the user edits it.
	const incompatibleEffort = localOpenCode && !effortBlockedForLaunch && selectedEffort !== "" &&
		effortModel?.efforts !== undefined && !effortOptions.includes(selectedEffort);
	const checkFailed = claudeFailed || catalogFailed || probeFailed;
	const localChoiceError = checkFailed ? t("newTask.modelCheckUnavailable", { agent: selectedAgentLabel })
		: checkingChoice ? undefined
		: missingModel ? t("newTask.selectedModelUnsupported")
		: incompatibleEffort ? t("newTask.selectedEffortUnsupported")
		: undefined;
	// An omitted agent or failed permission probe must still reach daemon admission
	// and its default-Chat-to-TUI fallback once initial discovery settles.
	const canSubmit =
		!checkingChoice && !localChoiceError &&
		hostConnected &&
		Boolean(projectId) &&
		!cloudCatalogLoading &&
		!endpointDiscoveryPending &&
		(!usesChatPermissions || !permissionDiscovery.isPending) &&
		(!isStandalone || selectedAgent !== "") &&
		selectedAgent !== "" &&
		(!hostId || Boolean(agentCatalog?.agents.some((candidate) => candidate.id === selectedAgent && isLaunchableAgent(candidate)))) &&
		(isCloudProject || isStandalone || projectQuery.data !== undefined) &&
		settings !== undefined &&
		(!hostId || agentsQuery.isSuccess) &&
		// Cloud refuses a model the account's own list lacks (MODEL_UNAVAILABLE),
		// so the picker's warning asks for another before a send.
		!cloudModelUnavailable(selectedModelOrMode) &&
		!cloudAgentWithdrawn &&
		!cloudAgentSignedOut;
	// Named for its remote origins; a local project that failed to load reports here too.
	// A cloud project is not read locally, so a lookup made before it was known to be
	// a cloud project must not linger as its error.
	// Scratchpad has no project agent to fall back to: with no ready agent, or no agent
	// list at all, a send could never start, so it says why at once.
	const standaloneAgentError = !isCloudProject && selectedAgent === ""
		? agentsQuery.error instanceof Error ? agentsQuery.error.message : agentsQuery.isSuccess && (!agentsUnchecked || firstChecksOverdue) ? t("newTask.noReadyAgent") : undefined
		: isCloudProject && selectedAgent === "" && cloudConnectionsQuery.isSuccess ? t("newTask.noReadyAgent") : undefined;
	// Scratchpad never reads a project, but its disabled query still sees an entry
	// another view cached under the same key, so that entry's error is not its own.
	const projectError = isCloudProject || isStandalone ? undefined : projectQuery.error;
	const loadError = !hostId ? (projectError instanceof Error ? projectError.message : (settings === undefined ? settingsError : undefined) ?? standaloneAgentError) : !hostConnected ? t("remote.hostOffline") :
		[projectError, agentsQuery.error].find((cause): cause is Error => cause instanceof Error)?.message ?? settingsError ??
			(agentsQuery.isSuccess && !agentCatalog?.agents.some(isLaunchableAgent) ? t("remote.noReadyAgent") : standaloneAgentError);
	// Keep the sign-in action available when authentication caused discovery to fail.
	const remoteLoadError = loadError ?? (modelAuthIssue === "required" ? undefined : localChoiceError);
	const refreshSelectedModels = useCallback(async () => {
		if (isCloudProject && endpointId) {
			// The endpoint's models: the control plane asks the endpoint again.
			await customModelsRef.current.refresh(endpointId);
			return;
		}
		if (isCloudProject) {
			// A cloud task's catalog is the control plane's: ask it again, and this
			// computer only when the answer still points here.
			if (!cloudCatalogAgent || !cloudOrg?.id) return;
			const result = await cloudModelCatalogQuery.refetch();
			if (!result || result.data || !listsLocalModelsForCloud(cloudModelCatalogGap(result.error), selectedAgent, modelScope)) return;
		}
		const refreshed = await refreshAgentModels(selectedAgent, modelScope, hostId);
		queryClient.setQueryData(agentModelsQueryKey(selectedAgent, modelScope, hostId), refreshed);
	}, [cloudCatalogAgent, cloudModelCatalogQuery.refetch, cloudOrg?.id, endpointId, hostId, isCloudProject, modelScope, queryClient, selectedAgent]);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const startAgentLogin = useCallback(() => {
		openGlobalSettings("harness", {
			focusAgentId: selectedAgent,
			...(hostId ? { hostId } : {}),
			// A cloud task runs on the cloud connection, so that is the login to fix.
			harnessView: isCloudProject ? "cloud" : "local",
			startLogin: true,
			preserveProject: true,
		});
	}, [hostId, isCloudProject, openGlobalSettings, selectedAgent]);
	// An expired login whose refresh token is still in date needs nothing from
	// the user on this computer: its daemon lets the task start and the agent
	// renews the token as it launches. A remote host may run an older daemon
	// that still rejects the spawn for a stale catalog, so keep the notice there.
	const loginRenewsItself = modelAuthIssue === "expired" && !hostId;
	const showModelNotice = Boolean(modelAuthIssue) && !loginRenewsItself;
	// Reading the list again can clear a failed or stale read, not a model the
	// account's own list lacks: that one is changed in the picker or settings.
	const modelWarningRetries = !checkingChoice && !(isCloudProject && cloudCatalog !== undefined &&
		(cloudModelUnavailable(selectedModelOrMode) || projectModelUnavailable));
	const modelWarning = isCloudProject
		? cloudAgentSignedOut
			? <CloudAgentLoginNotice agentLabel={selectedAgentLabel} onConnect={startAgentLogin} />
			: cloudAgentWithdrawnText ?? cloudModelWarning ?? (localCatalogForCloud ? modelWarningText : undefined)
		: modelAuthIssue && showModelNotice ? (
		<ModelCatalogNotice
			agentLabel={selectedAgentLabel}
			issue={modelAuthIssue}
			detail={modelWarningText}
			onLogin={startAgentLogin}
			onRetry={refreshSelectedModels}
		/>
	) : modelAuthIssue ? undefined : modelWarningText ?? (checkingChoice ? t("settings.models.loading") : undefined);
	// An endpoint that takes over the harness, or replaces its endpoint, runs
	// only the models it lists: a pick from the list before it starts over on
	// the endpoint's default.
	const pickOffEndpoint = Boolean(endpointCatalog) && model !== "" && cloudModelUnavailable(model);
	const previousEndpointId = useRef(endpointId);
	useEffect(() => {
		const before = previousEndpointId.current;
		previousEndpointId.current = endpointId;
		if (before === endpointId || !pickOffEndpoint) return;
		setModel("");
		setModelTouched(false);
	}, [endpointId, pickOffEndpoint]);

	useEffect(() => () => clearAttachments(), [clearAttachments]);

	// What the composer remembers for the selected agent, on a launch or on a
	// switch to another agent. A Cloud project keeps only what the user chose,
	// now or before: a model or effort shown because nothing was chosen is not
	// a preference, and remembering it would freeze it over the project's and
	// the orchestrator's from then on. A local project saves what it always did.
	const rememberedPreference = (on: "launch" | "agent-switch"): TaskComposerAgentPreference => {
		const modelChosen = modelTouched || rememberedModelIsValid || rememberedModeIsValid;
		if (!isCloudProject) {
			const keepModel = on === "agent-switch" || modelChosen;
			const rememberedEffort = rememberedConfigForSelectedAgent?.effort;
			// Keep the old effort for an unchanged model while its catalog cannot
			// verify it: the blocked launch sends no effort, and dropping it here
			// would erase the user's choice before the next Chat launch can use it.
			const effortStillValid = rememberedEffort !== undefined && (
				effortOptions.includes(rememberedEffort) ||
				(effortCatalogUnavailable && !modelTouched)
			);
			const keptEffort = requestedEffort ?? (effortBlockedForLaunch && effortStillValid ? rememberedEffort : undefined);
			return {
				model: selectedModel && keepModel ? requestedModel ?? "" : "",
				mode: selectedMode && keepModel ? requestedModel ?? "" : "",
				...(keptEffort ? { effort: keptEffort } : {}),
			};
		}
		// A level the user picked, as the task sends it; one the task does not
		// send as picked (its model lacks it, or it is the default) is not kept.
		const effortChosen = effortTouched
			? requestedEffort !== undefined && requestedEffort === (effort ?? "")
			: rememberedEffortIsExplicit;
		const keptEffort = effortTouched ? requestedEffort : rememberedConfigForSelectedAgent?.effort;
		return {
			model: selectedModel && modelChosen ? requestedModel ?? "" : "",
			mode: selectedMode && modelChosen ? requestedModel ?? "" : "",
			...(effortChosen && keptEffort !== undefined
				? { effort: keptEffort, effortChosen: true as const }
				: !effortTouched && unmarkedRememberedEffort !== "" ? { effort: unmarkedRememberedEffort } : {}),
		};
	};

	// The effort a launch sends. An explicit TUI launch cannot send effort to an
	// agent that needs a Chat launch for it, so the early agent selection and the
	// delegate payload follow the same rule.
	const launchEffort = (mode: TaskLaunchOptions["interfaceMode"]) =>
		mode === "tui" && effortNeedsChatLaunch ? undefined : requestedEffort;

	// Attachments and the one automatic capability retry can outlive the
	// selection checked at render. Never replay that payload across discovery.
	const checkLaunchCatalog = () => {
		if (!localOpenCode && !localClaude) return;
		const catalog = queryClient.getQueryState<typeof localCatalog>(agentModelsQueryKey(selectedAgent, modelScope, hostId));
		const result = effortProbeModel ? queryClient.getQueryState(probe.queryKey) : undefined;
		if (localClaude) {
			if (claudeLogin !== agentModelLoginRevision(queryClient, selectedAgent, hostId) || catalog?.data?.refreshState === "queued" ||
				catalog?.data?.warningCode === "auth_required" || modelLoginRevision !== undefined &&
				(modelLoginRevision !== catalog?.data?.modelLoginRevision || !catalog?.data?.models.some((item) => item.id === selectedModelOrMode)) ||
				(localCatalog?.inputFingerprint && localCatalog.inputFingerprint !== catalog?.data?.inputFingerprint)) {
				throw new TaskCreateError(t("newTask.modelCheckUnavailable", { agent: selectedAgentLabel }), "MODEL_CAPABILITIES_UNAVAILABLE");
			}
			return;
		}
		if (catalog?.status !== "success" || isRefreshingCatalog(catalog.data) || catalog.data?.refreshState === "error" ||
			agentModelCatalogRevision(queryClient, selectedAgent, catalog.data, hostId) !== revision ||
			(effortProbeModel && (result?.status !== "success" || result.fetchStatus !== "idle" || result.data !== modelEffortsQuery.data))) {
			throw new TaskCreateError(t("newTask.modelCheckUnavailable", { agent: selectedAgentLabel }), "MODEL_CAPABILITIES_UNAVAILABLE");
		}
	};

	// Rejects with the create error after recording it (and any fallback) here.
	const launch = async (brief: string, { interfaceMode, approvalMode: requestedApproval, clientRequestId, replay, attachments: files, folder }: TaskLaunchOptions = {}): Promise<string> => {
		if (!projectId || !canSubmit || isSubmitting) {
			throw new Error(remoteLoadError ?? cloudAgentWithdrawnText ?? (cloudAgentSignedOut ? t("newTask.cloudAgentSignedOut", { agent: selectedAgentLabel }) : t("newTask.unableToStart")));
		}

		takeOverComposer();
		setIsSubmitting(true);
		setError(undefined);
		setStatus(undefined);
		setErrorAction(undefined);
		setFallbackAction(undefined);
		const heldPreparation = taskPreparationRef.current;
		launchingPreparationRef.current = heldPreparation;
		let submittedPreparation = heldPreparation;
		try {
			const readinessCatalog = queryClient.getQueryData<AgentReadiness>(agentReadinessQueryKeyForHost(hostId)) ?? agentCatalog;
			const cachedAgent = readinessCatalog?.agents.find((candidate) => candidate.id === selectedAgent);
			const cachedReady = cachedAgent?.effectiveReadiness === "ready"
				&& cachedAgent.installation.freshness !== "stale"
				&& cachedAgent.authentication.freshness !== "stale";
			if (!isCloudProject && selectedAgent && !cachedReady) {
				// This check lacks the selected project's cwd and environment, so it
				// is advisory: the project-aware launch path remains authoritative.
				// It refreshes the readiness snapshot in the background rather than
				// holding the launch for a CLI probe that can take seconds.
				void Promise.resolve()
					.then(() => ensureAgentReadiness([selectedAgent], "launch", hostId))
					.then((readiness) => cacheAgentReadiness(queryClient, readiness, hostId))
					.catch(() => {});
			}
			const attachmentPayloads = files ?? (getAttachments().length > 0 || hasPendingWork() ? await toSettledPayload() : []);
			// One that resolved while the checks above ran is claimed too.
			submittedPreparation = heldPreparation || taskPreparationRef.current;
			launchingPreparationRef.current = submittedPreparation;
			const request: CreateTaskInput = {
				projectId,
				brief,
				...(branchOverride && !isCloudProject && !isStandalone ? { branch: branchOverride } : {}),
				...(replay ? {
					agent: replay.agent as CreateTaskInput["agent"],
					model: replay.model,
					effort: replay.effort,
					mode: replay.mode ?? (isCloudProject ? settings?.defaultSessionMode : undefined),
					approvalMode: replay.approvalMode,
					accountId: replay.accountId,
					fastMode: replay.fastMode,
					autoCompactWindow: replay.autoCompactWindow,
				} : {
					agent: selectedAgent ? (selectedAgent as CreateTaskInput["agent"]) : undefined,
					model: requestedModel,
					// Only explicit Codex picks set this; agent changes reset it, and TUI retries preserve it.
					effort: launchEffort(interfaceMode),
					// The local daemon applies the default session mode itself; the control
					// plane has none, so a cloud task carries it.
					mode: interfaceMode ?? (isCloudProject ? settings?.defaultSessionMode : undefined),
					approvalMode: requestedApproval ?? launchApproval,
					accountId,
					fastMode: requestedFast,
					autoCompactWindow: requestedAutoCompact,
				}),
				attachments: attachmentPayloads.length > 0 ? attachmentPayloads : undefined,
				taskPreparation: submittedPreparation || undefined,
				...(folder && !isCloudStandalone ? { folder } : {}),
			};
			// The endpoint of the agent this task starts. A replay repeats the one
			// it ran on, or none, whatever endpoint the agent has now.
			const taskEndpointId = replay ? replay.modelConnectionId
				: request.agent ? usableHarnessConnection(customConnections, request.agent)?.id : undefined;
			if (taskEndpointId) request.modelConnectionId = taskEndpointId;
			if (!isCloudProject && request.agent === "claude-code") {
				const revision = replay ? replay.modelLoginRevision : modelLoginRevision;
				if (revision) request.modelLoginRevision = revision;
			}
			const { taskPreparation: _, attachments: _attachments, ...requestPayload } = request;
			const payload = JSON.stringify({ ...requestPayload, attachmentIds: attachments.map((attachment) => attachment.id) });
			if (requestRef.current?.payload !== payload) {
				requestRef.current = { payload, id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}` };
			}
			const createRequest = { ...request, clientRequestId: clientRequestId ?? requestRef.current.id };
			let sessionId: string;
			checkLaunchCatalog();
			try {
				sessionId = await createTask(createRequest);
			} catch (err) {
				// A model list that went stale cannot vouch for the effort. Refresh it and
				// retry once; the same request id cannot create a second session.
				if (!(err instanceof TaskCreateError) || err.code !== "MODEL_CAPABILITIES_UNAVAILABLE") throw err;
				await refreshSelectedModels().catch(() => undefined);
				checkLaunchCatalog();
				try {
					sessionId = await createTask(createRequest);
				} catch (retryErr) {
					if (!(retryErr instanceof TaskCreateError) || retryErr.code !== "MODEL_CAPABILITIES_UNAVAILABLE") throw retryErr;
					throw new TaskCreateError(
						t("newTask.modelCheckUnavailable", {
							agent: selectedAgentLabel,
							defaultValue: "Couldn't confirm {{agent}}'s models right now. Try again in a moment.",
						}),
						retryErr.code,
						undefined,
						retryErr.status,
					);
				}
			}
			const preparationAfterSubmit = taskPreparationRef.current;
			taskPreparationRef.current = "";
			if (submittedPreparation && sessionId !== submittedPreparation) {
				cancelTaskPreparation(submittedPreparation, hostId);
			}
			if (preparationAfterSubmit && preparationAfterSubmit !== submittedPreparation && preparationAfterSubmit !== sessionId) {
				cancelTaskPreparation(preparationAfterSubmit, hostId);
			}
			if (selectedAgent) {
				const preference = rememberedPreference("launch");
				setAgentDrafts((current) => {
					const prev = current[selectedAgent];
					if (
						prev &&
						prev.model === preference.model &&
						prev.mode === preference.mode &&
						prev.effort === preference.effort &&
						prev.effortChosen === preference.effortChosen
					) return current;
					return { ...current, [selectedAgent]: preference };
				});
				rememberTaskComposerPreference(preferenceContext, selectedAgent, preference);
			}
			return sessionId;
		} catch (err) {
			const canBypassApprovals =
				err instanceof TaskCreateError &&
				err.code === "SESSION_MODE_UNSUPPORTED" &&
				hasErrorDetail(err.details, "missingCapabilities", "approvals") &&
				hasErrorDetail(err.details, "allowedApprovalModes", "bypass-permissions");
			setFallbackAction(
				canBypassApprovals
					? "bypass-permissions"
					: !isChatOnlyAgent(selectedAgent) && interfaceMode !== "tui" &&
							err instanceof TaskCreateError &&
							Boolean(err.code && CHAT_PREFLIGHT_CODES.has(err.code))
						? "tui"
						: undefined,
			);
			// A page that has since left this preparation no longer offers it for a retry.
			if (submittedPreparation && taskPreparationRef.current !== submittedPreparation) cancelTaskPreparation(submittedPreparation, hostId);
			let message = err instanceof Error ? err.message : t("newTask.unableToStart");
			if (err instanceof TaskCreateError) {
				if (err.code === "MODEL_LOGIN_CHANGED" && !isCloudProject) {
					void invalidateAgentModelCatalogs(queryClient, "claude-code", hostId);
				} else if (err.code === "UNSUPPORTED_MODEL") {
					if (!localOpenCode && !modelTouched && catalogDefaultOption) {
						if (catalogUsesModes) setMode(catalogDefaultOption);
						else setModel(catalogDefaultOption);
						setModelTouched(true);
						message = t("newTask.savedModelUnsupported", { defaultValue: "The saved model is unavailable. The agent default is selected. Review it and start again." });
					} else message = t("newTask.selectedModelUnsupported", { defaultValue: "The selected model is unavailable. Choose another model before starting." });
				} else if (err.code === "UNSUPPORTED_EFFORT") {
					if (!localOpenCode && !effortTouched) {
						setEffort(effortModel?.defaultEffort ?? "");
						setEffortTouched(true);
						message = t("newTask.savedEffortUnsupported", { defaultValue: "The saved effort is unavailable. The agent default is selected. Review it and start again." });
					} else message = t("newTask.selectedEffortUnsupported", { defaultValue: "The selected effort is unavailable. Choose another level before starting." });
				} else if (err.code === "CHAT_AGENT_UPDATE_REQUIRED") {
					const agent = typeof err.details?.agent === "string" ? err.details.agent : "";
					const version = typeof err.details?.minimumVersion === "string" ? err.details.minimumVersion : "";
					// An update command means the agent's own update does not fix it (Pi's pi-acp); the daemon's message names it.
					if (!err.details?.updateCommand && version && (AGENT_OPTIONS as readonly string[]).includes(agent)) {
						setErrorAction("update-agent");
						setAgentUpdate({ agent: agent as AgentId, starting: false });
						message = t("newTask.agentUpdateRequired", { agent: agentLabel(agent), version: versionLabel(version) });
					}
				} else if (err.code === "AGENT_BINARY_NOT_FOUND") {
					setErrorAction("install-agent");
					message = t("newTask.agentNotInstalled", { defaultValue: "This agent is not installed. Open Agents settings to install it, then try again." });
				} else if (err.code === "DEFAULT_BRANCH_UNRESOLVED") {
					message = t("newTask.branchUnresolved", { defaultValue: "Choose a base branch in project settings, then start again." });
				} else if (err.code === "BRANCH_ALREADY_EXISTS") {
					setErrorAction("choose-branch");
					message = err.message;
				} else if (err.code && COMPUTE_REFUSAL_CODES.has(err.code)) {
					// CREDITS_REQUIRED is answered with Top up, worded for what the credits
					// were for (details.usage). A refusal of the org's own compute keeps
					// the control plane's message and points an admin to Settings > Compute.
					const usage = typeof err.details?.usage === "string" ? err.details.usage : undefined;
					message = err.code === "CREDITS_REQUIRED" ? computeRefusalText(t, err.code, usage) ?? err.message : err.message;
					setErrorAction(err.code === "CREDITS_REQUIRED"
						? "top-up"
						: computeRefusalFixedInSettings(err.code) && computeAdmin ? "open-compute" : undefined);
				} else if (err.code === "BRANCH_CHECKED_OUT_ELSEWHERE") {
					if (!isCloudProject && !isStandalone) {
						setErrorAction("choose-branch");
						message = t("newTask.branchInUse", { defaultValue: "That branch is open in another worktree. Choose a new branch to start this task." });
					} else message = t("newTask.branchInUseElsewhere", { defaultValue: "That branch is open elsewhere. Choose another project or try again later." });
				} else if (err.code === FREE_CLOUD_USED_CODE && isCloudProject) {
					// The free hour is used: an owner or admin starts the trial from here,
					// anyone else is told who can. Settings stays closed.
					const manager = cloudOffering.canManageBilling;
					if (manager) setErrorAction("free-cloud-used");
					else message = t("cloudFree.createRefusedMember");
					reportFreeCloudCardShown({ reason: "create_refused", manager, moveHere: false });
				}
			}
			setError(message);
			throw err instanceof TaskCreateError
				? new TaskCreateError(message, err.code, err.details, err.status)
				: err instanceof Error ? err : new Error(message);
		} finally {
			launchingPreparationRef.current = "";
			setIsSubmitting(false);
		}
	};
	// The interface a plain submit asks for; a TUI-only agent cannot open Chat.
	const submitMode: TaskLaunchOptions["interfaceMode"] = isChatOnlyAgent(selectedAgent) ? "chat" : requiresTuiFallback ? "tui" : undefined;
	// A branch of the user's own does not use the prepared worktree.
	const earlyAgentSelection = preparedSessionId && canSubmit && !isSubmitting && !branchOverride
		? JSON.stringify(agentSelectionBody({
			agent: selectedAgent as CreateTaskInput["agent"],
			model: requestedModel,
			modelLoginRevision,
			effort: launchEffort(submitMode),
			mode: submitMode,
			approvalMode: launchApproval,
			accountId,
			fastMode: requestedFast,
			autoCompactWindow: requestedAutoCompact,
		}))
		: "";
	const earlyAgentTokenRef = useRef("");
	useEffect(() => {
		if (!earlyAgentSelection) return;
		const timer = window.setTimeout(() => {
			earlyAgentTokenRef.current = preparedSessionId;
			setEarlyAgent(preparedSessionId, JSON.parse(earlyAgentSelection), hostId);
		}, EARLY_AGENT_DELAY_MS);
		return () => window.clearTimeout(timer);
	}, [earlyAgentSelection, hostId, preparedSessionId]);
	// A branch override sends without this worktree, so its agent stops.
	const earlyAgentReleased = Boolean(preparedSessionId && canSubmit && !isSubmitting && branchOverride);
	useEffect(() => {
		if (earlyAgentReleased) setEarlyAgent(preparedSessionId, undefined, hostId);
	}, [earlyAgentReleased, hostId, preparedSessionId]);
	// A check that leaves no agent to send with stops the one started early, unless a send has claimed it.
	const earlyAgentOrphaned = Boolean(preparedSessionId && !isSubmitting && selectedAgent === "");
	useEffect(() => {
		if (!earlyAgentOrphaned || earlyAgentTokenRef.current !== preparedSessionId || taskPreparationRef.current !== preparedSessionId) return;
		earlyAgentTokenRef.current = "";
		setEarlyAgent(preparedSessionId, undefined, hostId);
	}, [earlyAgentOrphaned, hostId, preparedSessionId]);
	const launchFallback = (brief: string, clientRequestId?: string, files?: FileAttachmentPayload[], folder?: string) =>
		fallbackAction === "bypass-permissions"
			? launch(brief, { interfaceMode: isChatOnlyAgent(selectedAgent) ? "chat" : undefined, approvalMode: "bypass-permissions", clientRequestId, attachments: files, folder })
			: launch(brief, { interfaceMode: "tui", clientRequestId, attachments: files, folder });

	const changeAgent = (value: string) => {
		takeOverComposer();
		setError(undefined);
		setStatus(undefined);
		setErrorAction(undefined);
		setBranchOverride("");
		if (selectedAgent) {
			const preference = rememberedPreference("agent-switch");
			setAgentDrafts((current) => ({ ...current, [selectedAgent]: preference }));
		}
		setAgent(value);
		setAgentTouched(true);
		setModel("");
		setMode("");
		setEffort(undefined);
		setModelTouched(false);
		setEffortTouched(false);
		setFastMode(false);
		setAutoCompactWindow(undefined);
	};

	// The agents the new chat page's picker offers, ranked as in New Task.
	const agentChoices = useMemo(() => composerAgentChoices({
		agents: isCloudProject ? cloudAgents : agentCatalog?.agents,
		cloud: isCloudProject,
		hostId,
		launchableLocalDefault,
		chatAgents: chatSwitchTargets(settings?.chatHarnesses),
		fallbackAgents: AGENT_OPTIONS.map((agent) => unknownAgentReadiness(agent, agentLabel(agent))),
		reasons: { notInstalled: t("agentSwitch.notInstalled"), notSignedIn: t("agentSwitch.notSignedIn"), needsSetup: t("agentSelector.needsSetup"), cannotStart: t("agentSwitch.cannotStart") },
	}), [agentCatalog?.agents, cloudAgents, hostId, isCloudProject, launchableLocalDefault, settings?.chatHarnesses, t]);
	const catalogProjectId = isCloudProject || isStandalone ? "" : projectId ?? "";
	// A pick from the picker's other agents: that agent, with the model and effort chosen
	// alongside it, if any. Its catalog is cached, since the picker lists its models.
	const switchAgent = (harness: string, pick: { model?: string; effort?: string } = {}) => {
		if (harness !== selectedAgent) changeAgent(harness);
		if (pick.model) {
			// Cloud's lists name models only; this computer's may name launch modes.
			const catalog = isCloudProject ? undefined : queryClient.getQueryData(agentModelsQueryOptions(harness, catalogProjectId, hostId).queryKey);
			if (catalog?.selectionMode === "mode") {
				setMode(pick.model);
				setModel("");
			} else {
				setModel(pick.model);
				setMode("");
			}
			setModelTouched(true);
		}
		if (pick.effort && !listsModelVariants(harness)) {
			setEffort(pick.effort);
			setEffortTouched(true);
		}
	};

	// A cloud task shows the effort it sends.
	const shownEffort = isCloudProject ? effectiveEffort : selectedEffort;
	const showEffort = cursorChoice ? cursorChoice.family.efforts.length > 1 : !hidesFallbackEffort && !effortBlockedForLaunch && (effortOptions.length > 0 || Boolean(shownEffort && shownEffort !== "default"));
	// The same choices in the chat composer's shape, so the new chat page can use its settings bar.
	// The orchestrator's model says so in the model menus.
	const orchestratorModelHint = orchestratorModelIsValid
		? { id: orchestratorModelForSelectedAgent, label: t("newTask.sameAsOrchestrator") }
		: undefined;
	// The project's off-catalog pin is listed here too, so /new can re-select it, but
	// it is never the default and stays out of the catalog the automatic picks read.
	const chatModels = useMemo<ChatModel[]>(() => [
		...effortCatalogModels.map((item) => ({
			id: item.id,
			displayName: item.id === "auto" ? t("settings.models.autoRouteLabel") : catalogUsesModes ? modelChoiceLabel(item) : item.label,
			default: Boolean(item.isDefault),
			efforts: effortBlockedForLaunch ? undefined : item.efforts,
			defaultEffort: effortBlockedForLaunch ? undefined : item.defaultEffort,
			...(item.supportsFast && !isCloudProject ? { supportsFast: true } : {}),
			...(isCloudProject && item.unavailableReason ? { unavailableReason: item.unavailableReason } : {}),
			...(orchestratorModelHint?.id === item.id ? { hint: orchestratorModelHint.label } : {}),
		})),
		...(unlistedProjectModel !== "" && !effortCatalogModels.some((item) => item.id === unlistedProjectModel)
			? [{ id: unlistedProjectModel, displayName: unlistedProjectModel, default: false, hint: pinnedNote }]
			: []),
	], [effortBlockedForLaunch, effortCatalogModels, catalogUsesModes, isCloudProject, orchestratorModelHint?.id, orchestratorModelHint?.label, pinnedNote, t, unlistedProjectModel]);
	const turnSettings: TurnSettings = {
		model: (selectedModel || selectedMode) || undefined,
		reasoningEffort: showEffort && !listsModelVariants(selectedAgent) ? effectiveEffort || undefined : undefined,
		// Display the inherited policy even when the daemon applies it at launch.
		approvalMode: effectiveApproval,
		...(requestedFast ? { fastMode: true } : {}),
	};
	const chooseTurnSettings = (next: TurnSettings) => {
		if ((next.model ?? "") !== (turnSettings.model ?? "")) {
			if (catalogUsesModes) {
				setMode(next.model ?? "");
				setModel("");
				setEffort(effortTouched ? "" : undefined);
			} else {
				setModel(next.model ?? "");
				setMode("");
			}
			setModelTouched(true);
		}
		if ((next.reasoningEffort ?? "") !== (turnSettings.reasoningEffort ?? "")) {
			setEffort(next.reasoningEffort ?? "");
			setEffortTouched(true);
		}
		if (next.approvalMode && next.approvalMode !== turnSettings.approvalMode) setApprovalMode(next.approvalMode);
		if (Boolean(next.fastMode) !== Boolean(turnSettings.fastMode)) setFastMode(Boolean(next.fastMode));
	};
	// The free hour is used: Start the trial in Checkout (the plan the free hour
	// ran on), or choose a plan when the org can no longer start a trial.
	const updateAgentForChat = useUpdateAgentForChat(hostId);
	// The started job is the selected host's; its end is reported here, since a remote host's job reaches no sidebar.
	const watchedJobs = useQuery({ ...installJobsQueryOptions(hostId), enabled: Boolean(watchedUpdate), refetchInterval: watchedUpdate ? 1_000 : false });
	const endWatchedUpdate = (watch: NonNullable<typeof watchedUpdate>, job?: InstallJob) => {
		setWatchedUpdate(undefined);
		if (composerGeneration.current !== watch.generation) return;
		setStatus(undefined);
		if (job?.status === "succeeded") {
			setStatus(t("newTask.agentUpdated", { agent: agentLabel(watch.agent) }));
			return;
		}
		setError(job?.error || (job ? t("settings.harness.updateFailed") : t("newTask.agentUpdateInterrupted", { agent: agentLabel(watch.agent) })));
		setErrorAction("update-agent");
		setAgentUpdate({ agent: watch.agent, starting: false });
	};
	useEffect(() => {
		if (!watchedUpdate) return;
		const job = watchedJobs.data?.find((candidate) => candidate.target === watchedUpdate.agent);
		// An earlier run of the same target is not this update's outcome.
		if (job && (Date.parse(job.startedAt ?? "") || 0) >= watchedUpdate.startedAt) {
			if (!isActiveInstallJob(job)) {
				endWatchedUpdate(watchedUpdate, job);
				return;
			}
			// Stamped with the fetch's own time, so cached data after a failed poll is never a fresh sighting.
			watchedUpdateSeenAt.current = Math.max(watchedUpdateSeenAt.current, watchedJobs.dataUpdatedAt);
		}
		// A run the daemon lost (a restart), or a daemon that stopped answering, never ends on its own.
		// Judged only at a poll, so a hidden window, where polling pauses, never reads as a lost run.
		if (Math.max(watchedJobs.dataUpdatedAt, watchedJobs.errorUpdatedAt) - watchedUpdateSeenAt.current >= UPDATE_JOB_LOST_MS) endWatchedUpdate(watchedUpdate);
	// oxlint-disable-next-line react-hooks/exhaustive-deps -- endWatchedUpdate is rebuilt each render; it only reads refs and setters, so it must not re-run the poll check.
	}, [watchedJobs.dataUpdatedAt, watchedJobs.errorUpdatedAt, watchedJobs.data, watchedUpdate]);
	const startAgentUpdate = async (agent: AgentId) => {
		if (agentUpdate?.starting) return;
		const generation = composerGeneration.current;
		setAgentUpdate({ agent, starting: true });
		const result = await updateAgentForChat(agent);
		if (composerGeneration.current !== generation) return;
		setAgentUpdate({ agent, starting: false });
		if (result.job && !isFailedInstallJob(result.job)) {
			setError(undefined);
			setErrorAction(undefined);
			setStatus(t("newTask.agentUpdateStarted", { agent: agentLabel(agent) }));
			if (isActiveInstallJob(result.job)) {
				watchedUpdateSeenAt.current = Date.now();
				setWatchedUpdate({ agent, generation, startedAt: Date.parse(result.job.startedAt ?? "") || 0 });
			}
			return;
		}
		if (result.noUpdate || result.inUse) {
			openGlobalSettings("harness", { focusAgentId: agent, ...(hostId ? { hostId } : {}), harnessView: "local", preserveProject: true });
			return;
		}
		setError(result.job?.error || result.error || t("settings.harness.updateFailed"));
	};
	const freeCloudTrialAction = (orgId: string): { label: string; onClick: () => void; input?: undefined } => {
		const cached = orgId === cloudOrg?.id ? cloudBillingCache.data : queryClient.getQueryData<CloudCpBillingSummary>([...cloudBillingQueryKey, orgId]);
		const trialDays = freeCloudTrialOffer(cached)?.trialDays ?? 0;
		return {
			label: trialDays > 0 ? t("settings.billing.startTrial", { count: trialDays }) : t("cloudFree.choosePlan"),
			onClick: () => {
				if (trialDays <= 0) {
					openCloudUpgrade("free_cloud_used");
					return;
				}
				if (trialCheckoutPending.current) return;
				trialCheckoutPending.current = true;
				void startFreeCloudTrialCheckout(cloudClient, orgId).catch((cause: unknown) => {
					setError(t("cloudFree.checkoutFailed", { message: cause instanceof Error ? cause.message : String(cause) }));
				}).finally(() => {
					trialCheckoutPending.current = false;
				});
			},
		};
	};

	return {
		launch,
		launchFallback,
		// What a plain send would request right now, to save alongside a send.
		launchSnapshot: (): LaunchReplay => ({
			agent: selectedAgent || undefined,
			model: requestedModel,
			modelLoginRevision,
			effort: requestedEffort,
			approvalMode: launchApproval,
			mode: submitMode,
			accountId,
			fastMode: requestedFast,
			autoCompactWindow: requestedAutoCompact,
			modelConnectionId: isCloudProject ? endpointConnection?.id : undefined,
		}),
		account: accountProvider && !isCloudProject ? {
			provider: accountProvider,
			value: accountId,
			choose: (id: string | undefined) => setAccountPicks((picks) => ({ ...picks, [accountProvider]: id })),
		} : undefined,
		// The interface a plain send starts in, including the Settings default.
		effectiveInterface: (submitMode ?? settings?.defaultSessionMode ?? "tui") as "chat" | "tui",
		refreshModels: refreshSelectedModels,
		preparedSessionId,
		notePreparationUsed,
		briefTyped,
		noteBriefTyped,
		submitMode,
		isCloudProject,
		isCoderCloudProject,
		canSubmit,
		isSubmitting,
		isDirty: modelTouched || effortTouched || attachments.length > 0,
		error: localChoiceError ? undefined : error,
		status,
		errorAction: errorAction === "update-agent" && agentUpdate ? {
			label: agentUpdate.starting ? t("newTask.updatingAgent") : t("newTask.updateAgent"),
			onClick: () => void startAgentUpdate(agentUpdate.agent),
		} : errorAction === "install-agent" ? {
			label: t("newTask.openHarnessSettings", { defaultValue: "Open Agents settings" }),
			onClick: () => openGlobalSettings("harness", { focusAgentId: selectedAgent, ...(hostId ? { hostId } : {}), harnessView: "local", preserveProject: true }),
		} : errorAction === "open-compute" ? {
			label: t("compute.openSettings"),
			onClick: () => openGlobalSettings("compute", { preserveProject: true }),
		} : errorAction === "top-up" ? {
			label: t("settings.credits.topUp"),
			onClick: () => void router.navigate({ to: "/usage", search: { scope: "cloud", view: "aoCloud" }, state: { usageRequest: Date.now() } }),
		} : errorAction === "choose-branch" ? {
			label: t("newTask.chooseNewBranch", { defaultValue: "Choose new branch" }),
			input: {
				label: t("newTask.newBranchPrompt", { defaultValue: "New branch name" }),
				value: branchDraft,
				onChange: setBranchDraft,
			},
			onClick: () => {
				if (!branchDraft.trim()) return;
				setBranchOverride(branchDraft.trim());
				setErrorAction(undefined);
				setError(undefined);
				setStatus(t("newTask.newBranchReady", { branch: branchDraft.trim(), defaultValue: "Branch {{branch}} selected for your next task." }));
			},
		} : errorAction === "free-cloud-used" && cloudOrg?.id ? freeCloudTrialAction(cloudOrg.id) : undefined,
		remoteLoadError,
		remoteLoadErrorAction: !loadError && remoteLoadError && checkFailed ? {
			label: t("newTask.modelNotice.retry"),
			onClick: () => {
				if (probeFailed) void modelEffortsQuery.refetch({ cancelRefetch: false });
				else if (localModelCatalogQuery.isError) void localModelCatalogQuery.refetch({ cancelRefetch: false });
				else void refreshSelectedModels().catch(() => undefined);
			},
		// "Set one up in Settings" gets the way there. A remote host's agents are set up on that host.
		} : !hostId && remoteLoadError === t("newTask.noReadyAgent") ? {
			label: t("newTask.openHarnessSettings", { defaultValue: "Open Agents settings" }),
			onClick: () => openGlobalSettings("harness", { harnessView: isCloudProject ? "cloud" : "local", preserveProject: true }),
		} : undefined,
		modelWarning,
		modelWarningRetries,
		fallbackAction,
		fallbackLabel: fallbackAction === "bypass-permissions"
			? t("newTask.startWithoutApprovals", { defaultValue: "Start without approvals" })
			: t("newTask.createAsTui"),
		agent: {
			label: t("newTask.agent"),
			placeholder: t("newTask.selectAgent"),
			value: selectedAgent,
			agents: isCloudProject ? cloudAgents : agentCatalog?.agents,
			disabled:
				isSubmitting || (!isCloudProject && agentsQuery.isFetching && agentCatalog === undefined),
			onChange: changeAgent,
		},
		model: {
			agentId: selectedAgent,
			agentLabel: selectedAgentLabel,
			projectId: isStandalone || isCloudStandalone ? "" : (projectId ?? ""),
			disabled: isSubmitting,
			value: selectedModel,
			mode: selectedMode,
			catalog: modelCatalog,
			fetching: localCatalogInUse ? localModelCatalogQuery.isFetching : cloudModelCatalogQuery.isFetching,
			loading:
				selectedAgent !== "" &&
				(localCatalogInUse
					? localModelCatalogQuery.isFetching && localModelCatalogQuery.data === undefined
					: cloudModelCatalogQuery.isFetching && cloudCatalog === undefined),
			onModelChange: (value: string) => {
				if (localClaude) {
					setClaudePick(localCatalog?.models.some((item) => item.id === value) ? { hostId, id: value } : undefined);
				}
				setModel(value);
				setMode("");
				setModelTouched(true);
				// OpenCode keeps an explicit pick visible for correction while the
				// new model's levels are being checked.
				if (localOpenCode) return;
				// Effort levels are per-model, so a level the newly chosen model
				// does not advertise has to be dropped rather than carried over. A
				// cloud model Cloud's catalog does not list may still take it. The
				// cloud default shows no effort, so it starts from the project's.
				if (isCloudProject && value === "") {
					setEffort(effortTouched ? inheritedEffort : undefined);
					return;
				}
				const listed = cloudCatalog?.models.find((item) => item.id === value);
				const nextEfforts = listed
					? listed.efforts
					: modelCatalog?.models?.find((item) => item.id === value)?.efforts;
				const keepUnknown = isCloudProject && !listed && nextEfforts === undefined;
				setEffort((current) => {
					const active = current ?? (defaultEffortForSelectedAgent || cloudDefaultEffort);
					if (active === "" || keepUnknown || nextEfforts?.includes(active)) return current;
					return effortTouched ? "" : undefined;
				});
			},
			onModeChange: (value: string) => {
				setMode(value);
				setModel("");
				setModelTouched(true);
				// A mode replaces the model entirely, so no model vouches for a
				// previously chosen level any more.
				setEffort(effortTouched ? "" : undefined);
			},
		},
		effort: cursorChoice ? {
			disabled: isSubmitting,
			options: cursorChoice.family.efforts,
			value: cursorChoice.variant.effort ?? "",
			onChange: (value: string) => pickCursorVariant({ effort: value }),
		} : {
			disabled: isSubmitting,
			options: effortOptions,
			value: effectiveEffort,
			onChange: (value: string) => {
				setEffort(value);
				setEffortTouched(true);
			},
		},
		attachments: {
			items: attachments.map(({ id, name, dataUrl }) => ({ id, name, previewUrl: dataUrl })),
			error: attachmentError,
			onAddFiles: (files: File[]) => void addFiles(files),
			onRemove: removeAttachment,
		},
		showEffort,
		chatModels,
		catalogSource: isCloudProject ? undefined : modelCatalog?.source,
		customEndpointCatalog: isCloudProject ? undefined : modelCatalog?.customEndpoint,
		approvalModes: usesChatPermissions ? chatPermissionModes ?? [] : undefined,
		turnSettings,
		chooseTurnSettings,
		// The agent's own compaction for a local task, where AO can set it; it starts with it.
		autoCompact: compactKind
			? { value: requestedAutoCompact, beforeStart: true, onChange: setAutoCompactWindow }
			: undefined,
		agentChoices,
		catalogProjectId,
		// A Cloud task's organization: the agent switch lists Cloud's models for the account.
		catalogCloudOrgId: isCloudProject ? cloudOrg?.id : undefined,
		// The agents a Cloud task runs on their own endpoint, with its models.
		catalogEndpointCatalogs: isCloudProject ? endpointCatalogs : undefined,
		switchAgent,
		renderAgentControl: (control: TaskComposerAgentControl) => <DesktopAgentControl {...control} hostId={hostId} manageView={isCloudProject ? "cloud" : "local"} />,
		renderEffortControl: (control: TaskComposerEffortControl) => <TaskEffortPicker {...control} value={control.value || cloudDefaultEffort} defaultEffort={cursorChoice ? undefined : inheritedEffort || effortModel?.defaultEffort} availability={cursorChoice ? "supported" : effortAvailability} unverified={cursorChoice ? false : unverifiedEfforts} agentId={selectedAgent}
			footer={cursorChoice?.family.hasThinkingChoice ? <ToggleRow label={t("agentSwitch.thinking")} checked={cursorChoice.variant.thinking} onChange={(thinking) => pickCursorVariant({ thinking })} /> : undefined} />,
		renderModelControl: (control: TaskComposerModelControl) => <TaskModelPicker {...control}
			hostId={hostId}
			onRefresh={isCloudProject && !cloudCatalogAgent ? undefined : refreshSelectedModels}
			allowNativeSelection={isCloudProject}
			footer={cloudModelSource}
			modelHint={orchestratorModelHint}
			showFollowAgentAction={Boolean(catalogDefaultOption || !isConcreteModelID(projectModelOrMode))} />,
	};
}


/** The picks a composer had for one project, parked while it shows a project of the other kind (local or Cloud). */
type ParkedComposerPicks = {
	/** The agent the picks were made with; they never come back for another. */
	agent: string;
	model: string;
	mode: string;
	effort: string;
	modelTouched: boolean;
	effortTouched: boolean;
};

// The launch form as a standalone composer. The app starts tasks from the new
// chat page; this view keeps the launch logic exercised in isolation.
export function TaskComposer({
	projectId,
	hostId,
	onCreated,
	onDirtyChange,
	onSubmittingChange,
	autoFocusTitle,
	createLabel,
}: TaskComposerProps) {
	const { t } = useTranslation();
	const taskPlaceholder = useMemo(() => {
		const placeholders = t("newTask.taskPlaceholders" as never, { returnObjects: true }) as string[];
		return Array.isArray(placeholders)
			? (placeholders[Math.floor(Math.random() * placeholders.length)] ?? "")
			: "";
	}, [t]);
	const task = useTaskLaunch({ projectId, hostId });
	const [isPromptDirty, setIsPromptDirty] = useState(false);
	const isDirty = isPromptDirty || task.isDirty;
	const { noteBriefTyped } = task;
	const handlePromptChange = useCallback((value: string) => {
		const nextDirty = value.trim() !== "";
		if (nextDirty) noteBriefTyped();
		setIsPromptDirty((wasDirty) => (wasDirty === nextDirty ? wasDirty : nextDirty));
	}, [noteBriefTyped]);
	useEffect(() => {
		onDirtyChange?.(isDirty);
	}, [isDirty, onDirtyChange]);
	useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
	useEffect(() => {
		onSubmittingChange?.(task.isSubmitting);
	}, [task.isSubmitting, onSubmittingChange]);
	useEffect(() => () => onSubmittingChange?.(false), [onSubmittingChange]);
	// The hook records a failure for display, so a rejected create just stays put.
	const settle = (created: Promise<string>) => void created.then(onCreated, () => undefined);

	return (
		<TaskComposerView
			autoFocusPrompt={autoFocusTitle}
			canSubmit={task.canSubmit}
			onPromptChange={handlePromptChange}
			labels={{
				addFile: t("newTask.addFile"),
				effort: t("settings.models.effort"),
				fallbackAction: task.fallbackLabel,
				removeFile: (name) => t("newTask.removeFile", { name }),
				runsWith: t("newTask.runsWith"),
				start: createLabel ?? t("newTask.start"),
				task: t("newTask.task"),
				taskPlaceholder,
			}}
			agent={task.agent}
			model={task.model}
			effort={task.effort}
			attachments={task.attachments}
			submission={{
				showFallbackAction: task.fallbackAction !== undefined,
				error: task.error ?? task.remoteLoadError ?? undefined,
				status: task.status,
				errorAction: task.error ? task.errorAction : task.remoteLoadErrorAction,
				isSubmitting: task.isSubmitting,
				modelWarning: task.modelWarning,
				onFallbackAction: (brief) => settle(task.launchFallback(brief)),
				onSubmit: (brief) => settle(task.launch(brief, { interfaceMode: task.submitMode })),
			}}
			renderAgentControl={task.renderAgentControl}
			renderEffortControl={task.renderEffortControl}
			renderModelControl={task.renderModelControl}
			renderSubmitControl={({ disabled, loading, label }) => (
				<Button type="submit" data-telemetry-id="task.start" disabled={disabled} loading={loading} loadingLabel={t("newTask.starting")}>
					{label}
				</Button>
			)}
			showEffort={task.showEffort}
		/>
	);
}

const APPROVAL_MODES: ApprovalMode[] = ["default", "accept-edits", "auto", "bypass-permissions"];

/**
 * The model of the newest Cloud session of this agent that named one, when the
 * catalog still lists it: Cloud keeps no last use per model, and a session
 * records the model it was started with.
 */
export function lastCloudSessionModel(sessions: CloudCpSession[] | undefined, agent: string, catalog: { id: string }[]): string {
	const newest = (sessions ?? [])
		.filter((session) => session.harness === agent && namesCloudModel(agent, session.model ?? "") && catalog.some((item) => item.id === session.model))
		.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
	return newest?.model ?? "";
}

// How long the page waits after its agent settles before starting a Cloud session.

/** A Cloud session the new chat page started ahead of its brief. */
/**
 * Seeds a new Cloud session's Chat settings (CloudSessionChatSurface reads this
 * key) with what its task was started with, so its composer shows them. Only a
 * picked approval mode is saved as the user's pick.
 */
function rememberCloudChatSettings(
	orgId: string,
	sessionId: string,
	harness: string,
	input: Pick<CreateTaskInput, "model" | "effort" | "approvalMode">,
): void {
	const saved = {
		...(input.model ? { model: input.model } : {}),
		...(input.effort ? { reasoningEffort: input.effort } : {}),
		...(input.approvalMode ? { approvalMode: input.approvalMode, approvalModeChosen: true } : {}),
	};
	if (Object.keys(saved).length === 0) return;
	try {
		window.localStorage.setItem(`cloud-chat-settings:${orgId}:${sessionId}:${toAgentProvider(harness)}`, JSON.stringify(saved));
	} catch {
		// The composer then shows the session's own defaults.
	}
}

// Both local and cloud list only harnesses that can run, plus a way to manage
// them: local logins, or cloud connections for cloud projects.
function DesktopAgentControl({ hostId, manageView, ...control }: TaskComposerAgentControl & { hostId?: string; manageView: "local" | "cloud" }) {
	const { t } = useTranslation();
	return (
		<RequiredAgentField
			{...control}
			hostId={hostId}
			manageView={manageView}
			managementLabel={(manageView === "cloud" ? t("agentSelector.manageCloud") : t("agentSelector.manage")).replace(/[.…]+$/u, "")}
			variant="chip"
			triggerClassName="composer-toolbar-option w-fit"
			contentClassName={COMPOSER_MENU_WIDTH}
		/>
	);
}
