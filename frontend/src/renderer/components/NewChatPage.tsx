import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { apiErrorException } from "../lib/api-error-exception";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Cloud, Folder, FolderPlus, Monitor, Plus, Smartphone, StickyNote } from "@/components/app-icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useRemoteHostWorkspacesQuery, useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { useDefaultMachine, type DefaultMachine } from "../hooks/useDefaultMachine";
import { useDefaultHost } from "../hooks/useTestSuite";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { useConnectedHosts, useHostConnection } from "../hooks/useHostConnection";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { fetchWorkspaceFilePaths, seedOpeningLocalEcho, useStageAttachments, type ConversationLocalEcho } from "../hooks/useConversation";
import { hasFileAttachments, purgeFileAttachments, type FileAttachmentPayload } from "../hooks/useFileAttachments";
import { apiErrorMessage } from "../lib/api-client";
import { PLAN_REFUSAL_CODES } from "../lib/cloud-cp/client";
import { dropReportPrompt, sessionNameFromBrief } from "../lib/report-problem";
import { chatDraftScopeKey, getChatComposerMutation, newChatDraftScope, readChatSessionDraft, writeChatAttachments, writeChatComposerText } from "../lib/chat-drafts";
import { labelForHost } from "../lib/host-clients";
import { useLeftSidebarV2Enabled } from "../lib/left-sidebar-v2";
import { LOCAL_HOST, refKey } from "../lib/hosts";
import { hostsWithRepo } from "../lib/repo-hosts";
import { offlineReason } from "../lib/remote-host-offline";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../lib/saved-remote-hosts";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { refreshAfterCreate } from "../lib/created-session";
import { openComposerModelPicker, toggleComposerDictation } from "../lib/composer-shortcuts";
import { useSessionShortcut } from "../hooks/useAppShortcut";
import { CLOUD_PROJECT_KIND, CLOUD_STANDALONE_WORKSPACE_ID, isScratchpadWorkspace, sessionLastMessageTimestamp, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { isOwnOrchestrator, sidebarOrchestrators } from "./projectbots/ProjectBotsSidebar";
import { BotMascot } from "./bots/BotMascot";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { STANDALONE_AGENTS_FEATURE } from "../lib/cloud-offering";
import { standaloneAgentProjectId } from "../lib/cloud-standalone-agents";
import type { ApprovalMode, ChatConfigOption, ChatConfigOptionValue, ChatModel, ConversationSnapshot, TurnSettings } from "../types/conversation";
import { readChatSettingsTemplate, readChatSkills } from "../lib/chat-settings-template";
import { mergeChatSkills, useAgentSkillsQuery } from "../hooks/useAgentSkillsQuery";
import { agentModelDisplayLabel } from "../lib/agent-model-choices";
import { ChatWorkspace } from "./chat/ChatWorkspace";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { spawnAttachmentPaths, stagedAttachmentParts, withSpawnAttachmentReferences } from "./chat/messageAttachments";
import { decodeSentAttachment, rememberSentAttachments, type SentAttachmentSource } from "../lib/sent-attachment-previews";
import { markQuickDetailsEntry } from "../lib/quick-details-entry";
import { handOffComposerDraft, type ComposerHandoff } from "../lib/chat-context-bus";
import { sessionUiKey } from "../lib/hosts";
import { startingConversationSnapshot } from "./chat/OrchestratorStartingChat";
import { LaunchSettingsBar, rememberLaunchSettings, rememberOpeningStart, type LaunchSettings } from "./chat/LaunchSettingsBar";
import { hasProviderPermissionMode, partitionConfigOptions, TRIGGER_CLASS, TurnSettingsBar, withUltracode } from "./chat/TurnSettingsBar";
import { DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "./ui/dropdown-menu";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { fetchDevices, isPhone, mobileDevicesQueryKey } from "./settings/MobileDevicesSection";
import { useUiStore } from "../stores/ui-store";
import { BareTopbarDragStrip } from "./BareTopbarDragStrip";
import { CloudMark } from "./CloudMark";
import { HomeRecents, useOpenOrchestratorShortcut } from "./HomeRecents";
import { ProjectIcon } from "./ProjectIcon";
import { SessionTabsTopbar } from "./PageTopbar";
import { useTaskLaunch, type LaunchReplay } from "./TaskComposer";
import { agentAccountChoiceOption, agentAccountUsable, oneRowPerLogin, useAgentAccounts } from "../hooks/useAgentAccounts";
import { switchEffort, type AccountChoice } from "./chat/AgentSwitchPicker";
import { accountLetters } from "../lib/account-identity";
import { Button } from "./ui/button";
import { cn } from "../lib/utils";
import { useSessionLinkNavigation } from "../lib/use-session-link-navigation";
import { isWindowsPlatform } from "../lib/platform";
import { isWindowsWorkspacePath } from "../lib/workspace-file-path";
import { MAX_CLOUD_CP_BINARY_BYTES } from "../../shared/cloud-binary";
import { TryCloudNudge } from "./nudges/Nudges";
import { ConfirmDialog } from "./ConfirmDialog";
import { Input } from "./ui/input";
import { folderScope, useProjectFolders, type FolderScope, type ListedFolder } from "../hooks/useSessionFolders";

type NewChatPageProps = { projectId: string; hostId?: string; report?: boolean; home?: boolean };

/**
 * The new chat page on the computer its address names. One that names none goes
 * to the host chosen in Settings, before the page shows when that host is ready.
 * A chat already said to start here stays once something is typed. One that went
 * there comes back when Settings no longer name that host.
 */
export function NewChatPage({ projectId, hostId: namedHost, report, home = false }: NewChatPageProps) {
	// Reads the saved draft while rendering.
	"use no memo";
	const { t } = useTranslation();
	const navigate = useNavigate();
	const hostId = namedHost === LOCAL_HOST ? undefined : namedHost;
	const machine = useDefaultMachine(projectId, hostId);
	const sending = useUiStore((state) => state.newChatSending);
	const [saidHere, setSaidHere] = useState<string>();
	if ((machine?.problem === "offline" || machine?.problem === "noProject") && saidHere !== projectId) setSaidHere(projectId);
	const sentTo = useUiStore((state) => state.newChatSentTo);
	const chosen = useDefaultHost();
	const back = hostId !== undefined && sentTo?.hostId === hostId && sentTo.projectId === projectId && chosen !== hostId && !sending && newChatDraftCanMove(false, hostId);
	const there = !namedHost && !report && !sending && machine?.projectId !== undefined && newChatDraftCanMove(saidHere === projectId) ? machine : undefined;
	const moves = back || there !== undefined;
	const targetHost = there?.hostId;
	const targetProject = back ? sentTo.from : there?.projectId;
	useEffect(() => {
		if (!moves) return;
		if (!moveNewChatDraft(hostId, targetHost)) useUiStore.getState().showGlobalToast(t("chat.draft.saveFailed"), undefined, "error");
		if (targetHost && targetProject) useUiStore.setState({ newChatSentTo: { hostId: targetHost, projectId: targetProject, from: projectId } });
		void navigate({ to: home ? "/" : "/new", search: { project: targetProject, host: targetHost }, replace: true });
	}, [home, hostId, moves, navigate, projectId, t, targetHost, targetProject]);
	// The mark is for that one visit: a chat opened there later is the person's own choice.
	const left = !moves && sentTo !== undefined && (sentTo.hostId !== hostId || sentTo.projectId !== projectId);
	useEffect(() => {
		if (left) useUiStore.setState({ newChatSentTo: undefined });
	}, [left]);
	if (moves) return null;
	return <NewChat projectId={projectId} hostId={hostId} namedHost={namedHost} defaultMachine={report ? undefined : machine} report={report} home={home} />;
}

/**
 * New task as a chat that has no session yet. The first send creates the
 * session; the page keeps the brief on screen and hands it to the session's own
 * chat, so starting a task reads as one continuous conversation.
 */
// A page opened from Report a problem is `report`: its agent runs on Scratchpad only.
// `home` is the same page as Home ("/"), with the recent orchestrators under the composer.
// `namedHost` is `hostId` as the address gives it: "local" once this computer was picked for this chat.
function NewChat({ projectId, hostId, namedHost, defaultMachine, report, home = false }: NewChatPageProps & { namedHost?: string; defaultMachine?: DefaultMachine }) {
	useTelemetrySurface("new_chat");
	const { t } = useTranslation();
	const navigate = useNavigate();
	const router = useRouter();
	const queryClient = useQueryClient();
	// Picks made here stay on this page: Home keeps its recents.
	const pagePath = home ? "/" : "/new";
	// A Cloud task's session starts spinning up as the page opens (not Coder's).
	const task = useTaskLaunch({ projectId, hostId });
	const folder = useNewChatFolder(projectId, hostId, !report);
	const folderRef = useRef(folder.request);
	folderRef.current = folder.request;
	// ao:// links in the echoed brief open in place, as in every other chat.
	const openSessionLink = useSessionLinkNavigation(hostId);
	const hostAccounts = useAgentAccounts(Boolean(task.account), hostId);
	const providerRows = task.account ? (hostAccounts.data ?? []).filter((row) => row.provider === task.account?.provider) : [];
	const accountRows = oneRowPerLogin(providerRows, task.account?.value ?? providerRows.find((row) => row.default)?.id);
	const providerLetters = accountLetters(providerRows);
	const accountChoice: AccountChoice | undefined = task.account && accountRows.length > 0 ? {
		options: accountRows.map((row) => agentAccountChoiceOption(row, accountRows, t, providerLetters)),
		value: task.account.value ?? accountRows.find((row) => row.default)?.id,
		onPick: task.account.choose,
		disabled: accountRows.length < 2,
	} : undefined;
	// Sends read the latest render's launch, not the one they started in.
	const taskRef = useRef(task);
	taskRef.current = task;
	const stalePick = Boolean(task.account?.value && hostAccounts.data && !accountRows.some((row) => row.id === task.account?.value && agentAccountUsable(row)));
	useEffect(() => {
		if (stalePick) taskRef.current.account?.choose(undefined);
	}, [stalePick]);
	// The page this render shows. A send is bound to the page it started on.
	const targetRef = useRef({ projectId, hostId });
	targetRef.current = { projectId, hostId };
	// The session's own composer shortcuts, before the session exists.
	useSessionShortcut("model-picker", () => { openComposerModelPicker(); });
	useSessionShortcut("dictate", toggleComposerDictation);
	useOpenOrchestratorShortcut(projectId, hostId);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	// One draft per host, so switching project keeps what was typed.
	const hostKey = hostId ?? "local";
	const { baseUrl: remoteBase } = useHostConnection(hostId);
	const draftId = `new-chat:${hostKey}`;
	const developerMode = useUiStore((state) => state.developerMode);
	const orchestrators = useOrchestratorMode() === "v2";
	const draftRevision = useUiStore((state) => state.newChatDraftRevision);
	const draftScope = useMemo(() => newChatDraftScope(hostId), [hostId]);
	// A restored draft reports its text and caret too; only an edit counts as typing.
	const [restoredDraft, setRestoredDraft] = useState(() => ({ revision: draftRevision, text: readChatSessionDraft(draftScope).composer.text }));
	if (restoredDraft.revision !== draftRevision) {
		setRestoredDraft({ revision: draftRevision, text: readChatSessionDraft(draftScope).composer.text });
	}
	const { noteBriefTyped } = task;
	const noteComposerInput = useCallback((text: string) => {
		if (text && text !== restoredDraft.text) noteBriefTyped();
	}, [noteBriefTyped, restoredDraft.text]);
	// Drafts are kept per computer, so the typed brief follows the switch. Staged
	// attachments live on the computer that staged them and stay behind.
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const choosesDefaultHost = useDefaultHost() !== LOCAL_HOST;
	const switchHost = (nextHost: string | undefined, nextProject: string, pickedHere = false) => {
		if (composerRef.current?.hasUnsavedText?.()) {
			showGlobalToast(t("chat.draft.saveFailed"), undefined, "error");
			return;
		}
		if (nextHost !== hostId) {
			const { attachments } = readChatSessionDraft(draftScope).composer;
			if (!moveNewChatDraft(hostId, nextHost)) {
				showGlobalToast(t("chat.draft.saveFailed"), undefined, "error");
				return;
			}
			if (attachments.length > 0) showGlobalToast(t("newTask.attachmentsStay", { count: attachments.length }));
		}
		const staysHere = choosesDefaultHost && (pickedHere || namedHost === LOCAL_HOST);
		void navigate({ to: pagePath, search: { project: nextProject, host: nextHost ?? (staysHere ? LOCAL_HOST : undefined) }, replace: true });
	};
	const [echo, setEcho] = useState<ConversationLocalEcho>();
	// A follow-up typed while the session is created goes on to the session's composer.
	const composerRef = useRef<ChatComposerHandle | null>(null);
	useEffect(() => {
		openNewChatComposers.set(hostKey, composerRef);
		return () => {
			if (openNewChatComposers.get(hostKey) === composerRef) openNewChatComposers.delete(hostKey);
		};
	}, [hostKey]);
	// The settings bar the brief was sent with, held still until the session takes over.
	const [launched, setLaunched] = useState<LaunchSettings>();
	// A failed fallback start has no composer send to report it, so the page does.
	const [fallbackFailed, setFallbackFailed] = useState(false);
	// A load error a send already reported in the composer.
	const [reportedLoadError, setReportedLoadError] = useState<string>();
	// Why the daemon refused a retry of a send whose first answer was lost.
	const [refusedRetry, setRefusedRetry] = useState<string>();
	// The reason the composer shows with a refused brief, so a notice under it does not repeat it.
	const [reportedSendError, setReportedSendError] = useState<string>();
	// A fallback start keeps its request id until it is answered, so a retry after a
	// lost response cannot create a second session.
	const fallbackRequest = useRef<string | undefined>(undefined);
	const fallbackInFlight = useRef(false);
	// The fallback starts the brief the box still shows, so the box stays shut meanwhile.
	const [fallbackStarting, setFallbackStarting] = useState(false);
	const [heldAttachments, setHeldAttachments] = useState<FileAttachmentPayload[]>([]);
	const [attachmentsPreparing, setAttachmentsPreparing] = useState(false);
	const onHeldAttachmentsChange = useCallback((attachments: FileAttachmentPayload[], preparing: boolean) => {
		setHeldAttachments(attachments);
		setAttachmentsPreparing(preparing);
	}, []);
	// Bumped when a saved launch is resolved, so the page re-reads it.
	const [, setLaunchRevision] = useState(0);
	// "@" files and attachments go through the prepared worktree's session, which
	// becomes the task's session on send. Until it is ready, and in Scratchpad, which
	// has none, attachments stay in the composer and are uploaded with the task.
	const preparedId = task.preparedSessionId || undefined;
	const workspaceFiles = useQuery({
		queryKey: ["new-chat-files", hostKey, preparedId ?? ""],
		enabled: Boolean(preparedId),
		retry: false,
		staleTime: 30_000,
		// The worktree is still being created when the id arrives; ask again until it
		// exists, backing off so a stalled preparation is not polled every 1.5s.
		refetchInterval: (query) => (query.state.data ? 30_000 : Math.min(1_500 * 2 ** query.state.errorUpdateCount, 15_000)),
		// Each read restarts the host's expiry for this preparation, so keep
		// reading while the window is hidden: the page still holds the worktree.
		refetchIntervalInBackground: true,
		queryFn: async () => {
			// The host restarts the expiry as the read arrives, so time it from its start.
			const readAt = Date.now();
			const { data, error } = await fetchWorkspaceFilePaths(preparedId as string, hostId);
			if (error) throw error;
			return { paths: data?.paths ?? [], truncated: Boolean(data?.truncated), readAt };
		},
	});
	// A read that answered restarted the host's expiry; the next visit offers a
	// kept preparation by its time.
	const { notePreparationUsed } = task;
	const lastReadAt = workspaceFiles.data?.readAt;
	useEffect(() => {
		if (preparedId && lastReadAt) notePreparationUsed(preparedId, lastReadAt);
	}, [lastReadAt, notePreparationUsed, preparedId]);
	const stagePrepared = useStageAttachments(preparedId, hostId);
	// A Cloud task carries files when its control plane takes them: they ride
	// the first message of its Chat session, in a project or of its own
	// (createCloudTask), up to the size one upload may be.
	const cloudOffering = useCloudOffering(task.isCloudProject);
	const cloudFiles = useMemo(() => task.isCloudProject && cloudOffering.maxAttachmentBytes !== undefined
		? { maxBytes: Math.min(cloudOffering.maxAttachmentBytes, MAX_CLOUD_CP_BINARY_BYTES) } : undefined,
	[cloudOffering.maxAttachmentBytes, task.isCloudProject]);
	// A draft keeps the files it brought from a target that takes them; here
	// they stay with why this target takes none, until they are removed.
	const attachmentsRefusal = task.isCloudProject && cloudOffering.loaded && !cloudFiles
		? projectId === CLOUD_STANDALONE_WORKSPACE_ID
			? t("newTask.cloudAttachmentsUnsupported", { defaultValue: "File attachments are not supported for cloud tasks yet." })
			: t("newTask.cloudProjectNoFiles", { defaultValue: "Files can't start a task in this Cloud project yet. Remove them to continue." })
		: undefined;
	const workspaceReady = Boolean(preparedId && workspaceFiles.data);
	// Files staged into one project's worktree do not exist in another's.
	const attachmentsProject = useRef(projectId);
	if (attachmentsProject.current !== projectId) {
		attachmentsProject.current = projectId;
		writeChatAttachments(draftScope, []);
	}
	// "/" skills come from this computer's agent; a Cloud task's agent runs in its sandbox without them.
	// The host reads the agent's skill folders, so a first chat with an agent lists
	// them too; the list a session of this agent last reported comes first.
	const scannedSkills = useAgentSkillsQuery(task.agent.value, projectId, hostId, !task.isCloudProject);
	const skills = useMemo(
		() => task.isCloudProject ? [] : mergeChatSkills(readChatSkills(task.agent.value, hostId, projectId), scannedSkills),
		[hostId, projectId, scannedSkills, task.agent.value, task.isCloudProject],
	);
	const snapshot = useMemo<ConversationSnapshot>(
		() => ({ ...startingConversationSnapshot(draftId, task.agent.value || "claude-code"), controller: { state: "ready" } }),
		[draftId, task.agent.value],
	);
	// A session of this agent already reported its own settings: draw exactly those
	// controls, holding this chat's choices, so the bar never changes on handoff.
	// Those are this computer's agent's. A Cloud task's agent runs in its sandbox,
	// and its session's bar lists Cloud's own models, so the bar here does too.
	const harness = task.agent.value;
	const template = useMemo(
		() => task.isCloudProject ? undefined : readChatSettingsTemplate(harness, hostId),
		[harness, hostId, task.isCloudProject],
	);
	// Claude Code's Ultracode, asked for in the opening message. Only a local chat keeps it
	// for the messages after, so a Cloud task does not offer it.
	const [ultracodeOn, setUltracodeOn] = useState(false);
	const offersUltracode = harness === "claude-code" && !task.isCloudProject;
	const barFor = (settings: TurnSettings): LaunchSettings => {
		const providerOptions = template ? draftProviderOptions(template.options, harness, task.chatModels, settings, task.approvalModes) : undefined;
		return {
			harness,
			projectId: task.catalogProjectId,
			hostId,
			models: providerOptions ? [] : task.chatModels,
			catalogSource: task.catalogSource,
			customEndpointCatalog: task.customEndpointCatalog,
			settings,
			configOptions: providerOptions,
			showApprovalMode: !task.approvalModes || task.approvalModes.length > 0,
			approvalModes: task.approvalModes,
			// A Cloud task with no model picked runs the project's or the agent's
			// default, as the New Task picker words it; it needs no choice.
			...(task.isCloudProject ? { unsetModelLabel: t("newTask.cloudConfiguredDefault") } : {}),
			...(offersUltracode ? { ultracode: ultracodeOn } : {}),
		};
	};
	const barSettings = barFor(task.turnSettings);
	const providerOptions = barSettings.configOptions;
	// Sends capture the bar as it is once loading finishes, not as it was at Enter.
	const barRef = useRef(barSettings);
	barRef.current = barSettings;
	const chooseProviderOption = (optionId: string, value: ChatConfigOptionValue) => {
		const option = template?.options.find((candidate) => candidate.id === optionId);
		if (!option || !("value" in value)) return;
		// Partitioning returns copies of the options, so match them by id.
		const grouped = partitionConfigOptions(template?.options ?? []);
		const choice = option.choices.find((candidate) => candidate.value === value.value);
		if (grouped.model.some((candidate) => candidate.id === optionId)) {
			const model = choice ? catalogModelFor(choice, harness, task.chatModels) : undefined;
			if (model) task.chooseTurnSettings({ ...task.turnSettings, model: model.id });
		} else if (grouped.effort.some((candidate) => candidate.id === optionId)) {
			task.chooseTurnSettings({ ...task.turnSettings, reasoningEffort: value.value === "default" ? undefined : value.value });
		} else if (grouped.mode?.id === optionId && choice?.permissionMode) {
			task.chooseTurnSettings({ ...task.turnSettings, approvalMode: choice.permissionMode });
		}
	};

	// A send whose response was lost is retried with the same request id. It is saved
	// with its project and request, so the retry repeats exactly that request, even
	// after a reload; the page returns to that project until it is resolved.
	const pendingLaunch = readPendingLaunch(hostKey, draftScope);
	useEffect(() => {
		if (!pendingLaunch || pendingLaunch.projectId === projectId) return;
		void navigate({
			to: pagePath,
			search: { project: pendingLaunch.projectId === STANDALONE_WORKSPACE_ID ? undefined : pendingLaunch.projectId, host: namedHost, report },
			replace: true,
		});
	}, [namedHost, navigate, pagePath, pendingLaunch, projectId, report]);
	// A request placed before the Cloud lists answered, or an old link, can name
	// a Cloud standalone agent's project. An agent takes no new task: once the
	// lists know it, the page moves to where one starts, another agent beside the
	// person's own and the Scratchpad beside one shared with them. A report page
	// already goes back to Scratchpad by itself (below), keeping its report flag.
	const listedWorkspaces = useWorkspaceQuery({ enabled: !hostId }).data;
	// A remote host's projects live under its own cache key; the local list above
	// says nothing about that machine's paths.
	const { data: hostWorkspaces } = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId), subscribed: Boolean(hostId) });
	const workspaceRootPath = (hostId ? hostWorkspaces : listedWorkspaces)?.find((workspace) => workspace.id === projectId)?.path;
	const caseInsensitiveFilePaths = !task.isCloudProject && (isWindowsWorkspacePath(workspaceRootPath) || (!hostId && isWindowsPlatform()));
	const agentWorkspace = hostId ? undefined : listedWorkspaces?.find((workspace) => workspace.id === projectId && workspace.standaloneAgent);
	useEffect(() => {
		if (!agentWorkspace || pendingLaunch || report) return;
		void navigate({
			to: pagePath,
			search: { project: agentWorkspace.shared ? undefined : CLOUD_STANDALONE_WORKSPACE_ID, host: undefined },
			replace: true,
		});
	}, [agentWorkspace, navigate, pagePath, pendingLaunch, report]);
	const resolveLaunch = (clientMessageId: string) => {
		clearPendingLaunch(hostKey, clientMessageId);
		setLaunchRevision((revision) => revision + 1);
	};

	// Escape leaves, as closing the old dialog did; the draft is kept. Not while
	// Settings (which closes on the same key) or an input method owns it.
	const pendingRef = useRef(false);
	useEffect(() => {
		let settingsOwnsEscape = false;
		const noteSettings = (event: KeyboardEvent) => {
			if (event.key === "Escape") settingsOwnsEscape = useUiStore.getState().settingsModal !== null;
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
			if (home || settingsOwnsEscape || pendingRef.current) return;
			if (document.querySelector('[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]')) return;
			if (router.history.canGoBack()) router.history.back();
		};
		window.addEventListener("keydown", noteSettings, true);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("keydown", noteSettings, true);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [home, router]);

	// A Coder project keeps the New Task dialog and its own start-up: a link here hands over to it.
	useEffect(() => {
		if (!task.isCoderCloudProject) return;
		void navigate({ to: pagePath, search: { host: namedHost }, replace: true });
		useUiStore.getState().requestNewTask(projectId, hostId);
	}, [hostId, namedHost, navigate, pagePath, projectId, task.isCoderCloudProject]);

	useEffect(
		() => scheduleAfterPaint(() => {
			void router.preloadRoute(sessionNavigateTarget(projectId, "preload", hostId)).catch(() => undefined);
		}),
		[hostId, projectId, router],
	);

	const openSession = async (
		sessionId: string,
		brief: ConversationLocalEcho,
		settings: LaunchSettings,
		interfaceMode: "chat" | "tui",
		target: { projectId: string; hostId?: string },
		live?: LiveSend,
	) => {
		// The session's chat shows the brief from its first frame; cloud and
		// terminal sessions open on their own surfaces and need none of it.
		const sessionChat = !taskRef.current.isCloudProject && interfaceMode === "chat";
		if (sessionChat) {
			markQuickDetailsEntry(sessionUiKey(sessionId, target.hostId));
			seedOpeningLocalEcho(queryClient, sessionId, target.hostId, brief);
			rememberLaunchSettings(queryClient, sessionId, target.hostId, settings);
			rememberOpeningStart(queryClient, sessionId, target.hostId, brief.createdAt);
		}
		// A Cloud task is already on the board (the launch refreshed the Cloud list).
		if (!taskRef.current.isCloudProject) await refreshAfterCreate(queryClient, sessionId, target.hostId);
		// A Cloud standalone agent opens in the project the control plane made for it.
		const sessionProjectId = target.projectId === CLOUD_STANDALONE_WORKSPACE_ID ? standaloneAgentProjectId(sessionId) : target.projectId;
		const finishOpen = () => {
			if (live?.detached) {
				if (sessionChat && live.followUp) handOffComposerDraft(sessionUiKey(sessionId, target.hostId), { ...live.followUp, send: false });
				return;
			}
			if (!mounted.current) return;
			const here = targetRef.current;
			if (here.projectId === target.projectId && here.hostId === target.hostId) {
				const followUp = sessionChat ? composerRef.current?.takeDraft() : undefined;
				if (followUp) handOffComposerDraft(sessionUiKey(sessionId, target.hostId), followUp);
				void navigate({ ...sessionNavigateTarget(sessionProjectId, sessionId, target.hostId), replace: true });
				return;
			}
			setEcho(undefined);
			setLaunched(undefined);
		};
		if (live?.detached || !live?.settled) {
			finishOpen();
		} else {
			void live.settled.then(() => scheduleImmediateTask(finishOpen));
		}
	};

	// Files sent with the brief show in it at once, under the paths the daemon
	// gives them, drawn from the bytes still here: on this page first, then in
	// the session's chat, whose own message keeps the same pictures.
	const openingAttachments = (text: string, attachments: readonly FileAttachmentPayload[] | undefined) => {
		const held = attachments ?? [];
		const paths = spawnAttachmentPaths(held.map((attachment) => attachment.mimeType));
		// Decoded once, so the page and then the session share one URL and the picture never reloads.
		const previews: SentAttachmentSource[] = held.map((attachment, index) => ({
			path: paths[index]!,
			mimeType: attachment.mimeType,
			bytes: attachment.file?.size ?? Math.floor((attachment.data.length * 3) / 4),
			file: attachment.file ?? (attachment.data ? decodeSentAttachment(attachment.data, attachment.mimeType) : undefined),
		}));
		// The page's message tiles belong to its draft chat; its inline images to the prepared worktree's session.
		if (previews.length > 0) {
			rememberSentAttachments(previews, draftId);
			if (preparedId) rememberSentAttachments(previews, preparedId);
		}
		return {
			text: withSpawnAttachmentReferences(text, paths),
			showInSession: (sessionId: string) => {
				if (previews.length > 0) rememberSentAttachments(previews, sessionId);
			},
		};
	};

	// On a New Task request, the send the composer waits on lets go and finishes in the background.
	const liveSend = useRef<LiveSend | null>(null);
	const send = (text: string, attachments?: FileAttachmentPayload[], clientMessageId: string = crypto.randomUUID()) => {
		let release!: () => void;
		const released = new Promise<void>((resolve) => { release = resolve; });
		const live: LiveSend = {
			id: clientMessageId,
			name: briefName(text) || t("newTask.untitledBrief"),
			projectId: targetRef.current.projectId,
			namedHost,
			report: Boolean(report),
			hadFiles: Boolean(attachments?.length),
			retry: false,
			inFlight: false,
			resetRequested: false,
			detached: false,
			release,
		};
		liveSend.current = live;
		const settled = Promise.race([startTask(text, attachments, clientMessageId, live), released]).finally(() => {
			if (liveSend.current === live) liveSend.current = null;
		});
		live.settled = settled;
		return settled;
	};
	const detach = (live: LiveSend) => {
		// A retry of a send whose answer was lost keeps its request id on this page, so it cannot start twice.
		if (live.detached || live.retry) return;
		live.detached = true;
		live.followUp = composerRef.current?.takeDraft();
		useUiStore.setState((state) => ({ newChatBackgroundStarts: [...state.newChatBackgroundStarts, { id: live.id, hostKey, name: live.name }] }));
		live.release();
		// Once the composer has settled the released send, a fresh page takes over.
		setTimeout(() => useUiStore.setState((state) => ({ newChatPageKey: state.newChatPageKey + 1 })), 0);
	};

	const startTask = async (text: string, attachments: FileAttachmentPayload[] | undefined, clientMessageId: string, live: LiveSend) => {
		const target = { ...targetRef.current };
		const folderAtSend = folderRef.current;
		folder.hold();
		const saved = readPendingLaunch(hostKey, draftScope, clientMessageId);
		live.retry = Boolean(saved);
		const opening = openingAttachments(text, attachments);
		const brief = { clientMessageId, text: opening.text, createdAt: new Date().toISOString() };
		setEcho(brief);
		setRefusedRetry(undefined);
		// Held still from Enter; replaced by the loaded bar once the page is ready.
		setLaunched(saved?.settings ?? barRef.current);
		try {
			// A saved send belongs to its own project; the page is on its way back there.
			if (saved && saved.projectId !== target.projectId) throw new Error(t("newTask.unableToStart"));
			// A send right after opening waits for the project and agents to load,
			// unless loading has already failed or the page has gone.
			const readyNow = taskRef.current.canSubmit;
			if (!readyNow && !taskRef.current.remoteLoadError) {
				await until(() => !mounted.current || taskRef.current.canSubmit || Boolean(taskRef.current.remoteLoadError), 10_000);
			}
			if (!mounted.current || !taskRef.current.canSubmit) {
				// The composer shows this reason with the returned brief, so the notice below steps aside.
				setReportedLoadError(taskRef.current.remoteLoadError);
				throw Object.assign(new Error(taskRef.current.remoteLoadError ?? t("newTask.unableToStart")), { code: "TASK_NOT_READY" });
			}
			// Nothing was created yet, so a page that moved to another project or host
			// returns the brief rather than starting it there.
			const here = targetRef.current;
			if (here.projectId !== target.projectId || here.hostId !== target.hostId) {
				throw Object.assign(new Error(t("newTask.unableToStart")), { code: "TASK_RETARGETED" });
			}
			const launch = taskRef.current;
			const settings = saved?.settings ?? barRef.current;
			const replay = saved?.replay ?? { ...launch.launchSnapshot(), ...(folderAtSend ? { folder: folderAtSend } : {}) };
			setLaunched(settings);
			// Ultracode is the one saved with the send, so a retry asks for it as the first try did.
			const launching = launch.launch(settings.ultracode ? withUltracode(text) : text, { clientRequestId: clientMessageId, replay, attachments, folder: replay.folder });
			writePendingLaunch(hostKey, { clientMessageId, projectId: target.projectId, replay, settings });
			live.inFlight = true;
			if (live.resetRequested) detach(live);
			const sessionId = await launching;
			opening.showInSession(sessionId);
			clearPendingLaunch(hostKey, clientMessageId);
			await openSession(sessionId, brief, settings, replay.mode ?? launch.effectiveInterface, target, live);
		} catch (error) {
			if (live.detached) {
				clearPendingLaunch(hostKey, clientMessageId);
				reportBackgroundStartFailure(t, live, hostId, live.followUp ? `${text}\n\n${live.followUp.text}` : text, error);
				return;
			}
			setEcho(undefined);
			// Only a refusal from the daemon is final: it returns the brief with the
			// reason. A lost response, or a failure after the session may have started,
			// stays uncertain, so the composer retries with the same request id. A refused
			// retry says nothing about the attempt whose answer was lost: the composer
			// still holds it, so it stays pinned to its project and settings.
			if (saved && !sendIsUncertain(error)) setRefusedRetry(apiErrorMessage(error, t("newTask.unableToStart")));
			if (sendIsUncertain(error) || saved) throw error;
			resolveLaunch(clientMessageId);
			keepFollowUpBelowBrief();
			const refused = Object.assign(apiErrorException(error, t("newTask.unableToStart")), { code: "TASK_CREATE_FAILED" });
			setReportedSendError(refused.message);
			throw refused;
		} finally {
			if (live.detached) useUiStore.setState((state) => ({ newChatBackgroundStarts: state.newChatBackgroundStarts.filter((start) => start.id !== clientMessageId) }));
		}
	};

	// A refused brief comes back to the box only while the box is empty; a follow-up
	// typed as it started would keep the brief out of sight. The follow-up leaves the
	// box, and once the composer has put the brief back (as this send rejects), it
	// returns below it.
	const keepFollowUpBelowBrief = () => {
		const followUp = composerRef.current?.takeDraft();
		if (!followUp) return;
		setTimeout(() => {
			if (!mounted.current) return;
			const brief = readChatSessionDraft(draftScope).composer.text.replace(/\s+$/, "");
			composerRef.current?.setDraft(brief ? `${brief}\n\n${followUp.text}` : followUp.text);
		}, 0);
	};

	// The fallback starts what the composer holds now; a brief the user cleared stays cleared.
	const sendFallback = async () => {
		const text = readChatSessionDraft(draftScope).composer.text.trim();
		// A second click before the page re-renders must not start it twice.
		if (!text || fallbackInFlight.current || attachmentsPreparing) return;
		fallbackInFlight.current = true;
		const target = { ...targetRef.current };
		fallbackRequest.current ??= crypto.randomUUID();
		const clientMessageId = fallbackRequest.current;
		const opening = openingAttachments(text, heldAttachments);
		const brief = { clientMessageId, text: opening.text, createdAt: new Date().toISOString() };
		const fallback = task.fallbackAction;
		// The bar shows what the fallback actually sends.
		const settings = fallback === "bypass-permissions"
			? barFor({ ...task.turnSettings, approvalMode: "bypass-permissions" })
			: barSettings;
		setFallbackFailed(false);
		setFallbackStarting(true);
		setEcho(brief);
		setLaunched(settings);
		try {
			const sessionId = await task.launchFallback(settings.ultracode ? withUltracode(text) : text, clientMessageId, heldAttachments, folderRef.current);
			opening.showInSession(sessionId);
			fallbackRequest.current = undefined;
			writeChatComposerText(draftScope, "");
			writeChatAttachments(draftScope, []);
			purgeFileAttachments(chatDraftScopeKey(draftScope));
			await openSession(sessionId, brief, settings, fallback === "tui" ? "tui" : task.effectiveInterface, target);
		} catch (error) {
			if (!sendIsUncertain(error)) fallbackRequest.current = undefined;
			// The hook keeps the reason; the notice below shows it.
			setFallbackFailed(true);
			setEcho(undefined);
		} finally {
			fallbackInFlight.current = false;
			setFallbackStarting(false);
		}
	};

	const pending = Boolean(echo);
	const resetNonce = useUiStore((state) => state.newChatResetNonce);
	const seenResetNonce = useRef(resetNonce);
	useEffect(() => {
		if (seenResetNonce.current === resetNonce) return;
		seenResetNonce.current = resetNonce;
		const live = liveSend.current;
		if (!live) return;
		// Until its launch has begun the send still needs this page; it lets go once it has.
		live.resetRequested = true;
		if (live.inFlight) detach(live);
	}, [resetNonce]);
	// Leaving Home mid-send (the sidebar, a link) unmounts it with no reset, so it lets
	// the send go on in the background here, as a reset does. A layout cleanup runs
	// before the composer goes, so a follow-up typed meanwhile still reaches the session.
	const detachRef = useRef(detach);
	detachRef.current = detach;
	useLayoutEffect(() => () => {
		const live = liveSend.current;
		if (!home || !live) return;
		live.resetRequested = true;
		if (live.inFlight) detachRef.current(live);
	}, [home]);
	const backgroundStart = useUiStore((state) => state.newChatBackgroundStarts.findLast((start) => start.hostKey === hostKey));
	const errorToastShown = useUiStore((state) => state.globalToasts.some((toast) => toast.tone === "error"));
	const backgroundStartCount = useUiStore((state) => state.newChatBackgroundStarts.filter((start) => start.hostKey === hostKey).length);
	const frozen = pending || Boolean(pendingLaunch);
	const frozenSettings = launched ?? pendingLaunch?.settings;
	// A saved send took a report page to its project; once settled, the report goes back.
	useEffect(() => {
		if (!report || frozen || projectId === STANDALONE_WORKSPACE_ID) return;
		void navigate({ to: pagePath, search: { host: hostId, report }, replace: true });
	}, [frozen, hostId, navigate, pagePath, projectId, report]);
	useEffect(() => {
		if (!report && !frozen) dropReportPrompt(draftScope);
	}, [draftScope, frozen, report]);
	pendingRef.current = pending;
	const startingStandaloneTitle = echo && !hostId && projectId === STANDALONE_WORKSPACE_ID
		? briefName(echo.text) || t("chat.startup.startingSession")
		: undefined;
	// From the send on, the shell gives this page the session's top bar, before the
	// first message paints, so the message sits where the session shows it.
	useLayoutEffect(() => {
		useUiStore.getState().setNewChatSending(pending, startingStandaloneTitle);
		return () => useUiStore.getState().setNewChatSending(false);
	}, [pending, startingStandaloneTitle]);
	// After a refused send the composer shows the load error itself, so the notice
	// drops the text and keeps only the action, which the composer cannot show.
	const loadErrorInComposer = task.remoteLoadError === reportedLoadError;
	// The composer already shows a refused send's reason with its brief: the notice keeps only the way out.
	const sendErrorInComposer = task.error !== undefined && task.error === reportedSendError;
	const notice = pending ? null : task.error && (task.errorAction || fallbackFailed) ? (
		<div role={sendErrorInComposer ? undefined : "alert"} className={cn("flex items-center gap-2 px-1 text-xs text-destructive", sendErrorInComposer && "justify-end")}>
			{sendErrorInComposer ? null : <span>{task.error}</span>}
			{task.errorAction ? <div className="flex items-center gap-2">
				{task.errorAction.input ? <input
					aria-label={task.errorAction.input.label}
					value={task.errorAction.input.value}
					onChange={(event) => task.errorAction?.input?.onChange(event.target.value)}
					data-field="compact"
					className="min-w-0 max-w-40 rounded border border-current bg-background px-2 py-1 text-foreground"
				/> : null}
				<Button size="sm" variant="ghost" disabled={Boolean(task.errorAction.input && !task.errorAction.input.value.trim())} onClick={task.errorAction.onClick}>{task.errorAction.label}</Button>
				{task.fallbackAction ? <Button size="sm" variant="secondary" disabled={attachmentsPreparing} onClick={() => void sendFallback()}>{task.fallbackLabel}</Button> : null}
			</div> : null}
		</div>
	) : task.status ? (
		<p role="status" className="px-1 text-xs text-foreground">{task.status}</p>
	) : task.fallbackAction ? (
		<div className="flex items-center justify-end">
			<Button size="sm" variant="secondary" disabled={attachmentsPreparing} onClick={() => void sendFallback()}>{task.fallbackLabel}</Button>
		</div>
	) : pendingLaunch && refusedRetry ? (
		<p role="alert" className="px-1 text-xs text-destructive">{refusedRetry}</p>
	) : task.remoteLoadError && (!loadErrorInComposer || task.remoteLoadErrorAction) ? (
		<div role={loadErrorInComposer ? undefined : "alert"} className="flex items-center gap-2 px-1 text-xs text-destructive">
			{loadErrorInComposer ? null : <span>{task.remoteLoadError}</span>}
			{task.remoteLoadErrorAction ? <Button size="sm" variant="ghost" onClick={task.remoteLoadErrorAction.onClick}>{task.remoteLoadErrorAction.label}</Button> : null}
		</div>
	) : typeof task.modelWarning === "string" ? (
		<div className="flex items-center gap-2 px-1">
			<p role="status" className="min-w-0 text-xs text-warning">{task.modelWarning}</p>
			{task.modelWarningRetries ? (
				<Button size="xs" variant="ghost" className="shrink-0" onClick={() => void task.refreshModels().catch(() => undefined)}>
					{t("newTask.modelNotice.retry")}
				</Button>
			) : null}
		</div>
	) : task.modelWarning || (backgroundStart ? (
		// -mt-2 cancels the column gap: out of the flow, the centred composer stays put.
		<div className="relative -mt-2 h-0">
			<p role="status" className="absolute inset-x-0 top-2 truncate px-1 text-xs text-muted-foreground">
				{backgroundStartCount > 1 ? t("newTask.startingManyInBackground", { count: backgroundStartCount }) : t("newTask.startingInBackground", { name: backgroundStart.name })}
			</p>
		</div>
	) : null);

	return (
		<div className="relative flex h-full min-h-0 flex-col" data-telemetry-surface="new_chat">
			{/* No session yet: the shared session frame with no tabs holds the header's
			    place and surface, so nothing moves or changes colour at handoff. The
			    divider is dropped (styles.css) so the bar reads as bare chrome. */}
			<div aria-hidden="true" className="new-chat-topbar flex h-toolbar w-full shrink-0 overflow-hidden">
				<SessionTabsTopbar hideActions tabs={null} />
			</div>
			{/* The placeholder bar above is its drag region; without it (bar-less panel) this keeps the top edge draggable. */}
			<BareTopbarDragStrip />
			<ChatWorkspace
				// A different project is a different worktree: the composer reloads its
				// draft (text kept, staged files dropped above). So does a draft written
				// from outside this page.
				key={`${projectId}:${draftRevision}`}
				snapshot={snapshot}
				onSessionLinkOpen={openSessionLink}
				uiSessionId={draftId}
				assetBaseUrl={remoteBase}
				assetSessionId={preparedId ?? ""}
				remoteHostId={hostId}
				startsInCloud={task.isCloudProject}
				startsInProjectId={projectId}
				// The pending launch below tracks its own unanswered send.
				parkUnsentSends={false}
				// The session is titled after its brief, so the tab already reads that way.
				sessionTitle={echo ? sessionNameFromBrief(stagedAttachmentParts(echo.text).body) : t("command.newTask")}
				sessionRole="worker"
				hideHeader
				centerInWindow
				welcomeHeading={report ? t("report.heading") : undefined}
				localEchos={echo ? [echo] : undefined}
				openingStartedAt={echo?.createdAt}
				// A local chat's session composer takes over what is typed while it starts.
				followUpWhileOpening={!task.isCloudProject && task.effectiveInterface === "chat" && !fallbackStarting}
				composerRef={composerRef}
				// A Cloud task whose control plane takes no files offers none. A send
				// whose answer was lost keeps the files it went with until its outcome
				// is known: its retry carries them under the same request, and only a
				// new send meets a target that takes none.
				holdAttachments={!task.isCloudProject || Boolean(cloudFiles) || Boolean(pendingLaunch)}
				cloudAttachments={cloudFiles}
				attachmentsRefusal={pendingLaunch ? undefined : attachmentsRefusal}
				onHeldAttachmentsChange={onHeldAttachmentsChange}
				onStageAttachments={workspaceReady ? stagePrepared : undefined}
				filePaths={workspaceFiles.data?.paths}
				filePathsCaseInsensitive={caseInsensitiveFilePaths}
				filePathsTruncated={workspaceFiles.data?.truncated}
				filePathsLoading={workspaceFiles.isLoading}
				skills={skills}
				emptyComposerPlaceholder={task.isCloudProject ? t("chat.welcome.cloudPlaceholder") : undefined}
				composerTray={
					<>
						<NewChatProjectPicker orchestrators={orchestrators} projectId={projectId} hostId={hostId} disabled={frozen || report} onChange={switchHost} />
						{folder.folders ? (
							<NewChatFolderPicker
								folders={folder.folders}
								choice={pendingLaunch ? folderChoiceOf(pendingLaunch.replay.folder, folder.folders) : folder.choice}
								disabled={frozen}
								onChange={folder.choose}
							/>
						) : null}
						{defaultMachine || (developerMode && !orchestrators) ? <NewChatHostPicker projectId={projectId} hostId={hostId} defaultMachine={defaultMachine} disabled={frozen || report} onChange={(host, project) => switchHost(host, project, true)} /> : null}
						{hostId ? null : <MobileConnected />}
					</>
				}
				onComposerInput={task.briefTyped ? undefined : noteComposerInput}
				onSend={send}
				busy={pending}
				// The Cloud session started for this task is still coming up.
				// The session's own composer controls from the start: the same bar, held
				// still once sent, with the agent at the top of the model menu.
				draftSettings={frozen ? (frozenSettings ? <LaunchSettingsBar {...frozenSettings} /> : null) : (
					<>
						<TurnSettingsBar
							models={barSettings.models}
							catalogSource={barSettings.catalogSource}
							customEndpointCatalog={barSettings.customEndpointCatalog}
							settings={barSettings.settings}
							harness={harness}
							onChange={providerOptions && hasProviderPermissionMode(providerOptions) ? undefined : task.chooseTurnSettings}
							configOptions={providerOptions}
							onChangeConfigOption={providerOptions ? chooseProviderOption : undefined}
							showApprovalMode={barSettings.showApprovalMode}
							unsetModelLabel={barSettings.unsetModelLabel}
							approvalModes={barSettings.approvalModes}
							// The session's own picker, so the bar is the one the chat keeps. With no
							// session to switch yet, picking another agent changes it at once.
							agentSwitch={{
								projectId: task.catalogProjectId,
								cloudOrgId: task.catalogCloudOrgId,
								endpointCatalogs: task.catalogEndpointCatalogs,
								hostId,
								agents: task.agentChoices,
								disabled: task.agent.disabled,
								onPendingChange: (next) => {
									if (next) task.switchAgent(next.harness, { model: next.model, effort: switchEffort(next) });
								},
								account: accountChoice,
								...(offersUltracode ? { ultracode: { on: ultracodeOn, onChange: setUltracodeOn } } : {}),
								...(task.autoCompact ? { autoCompact: task.autoCompact } : {}),
							}}
							autoSelectEffortOnOpen
						/>
					</>
				)}
				draftNotice={home ? <>{notice}{frozen || report ? null : <HomeRecents />}</> : notice}
			/>
			{/* Try Cloud for someone who only works locally: one quiet line at the bottom
			    that never moves the composer, gone once a task is on its way. */}
			<div className="pointer-events-none absolute inset-x-0 bottom-8">
				<TryCloudNudge hidden={task.isCloudProject || Boolean(hostId) || frozen || Boolean(echo) || Boolean(report) || Boolean(backgroundStart) || errorToastShown} />
			</div>
		</div>
	);
}

/**
 * The agent's model, effort, and permission options, set to this chat's choices.
 * Undefined when they cannot show exactly what the task will start with; the page
 * then draws AO's own controls instead.
 */
function draftProviderOptions(options: ChatConfigOption[], harness: string, models: ChatModel[], settings: TurnSettings, approvalModes?: ApprovalMode[]): ChatConfigOption[] | undefined {
	const grouped = partitionConfigOptions(options);
	const out: ChatConfigOption[] = [];
	const model = grouped.model[0];
	if (!model) return undefined;
	// The agent's own rows, as its session's bar is given them. The bar folds a
	// Default row into the model its description names; folded here as well, that
	// model's row would be gone before the bar sees it (Fable, where it is this
	// agent's default).
	const rows = options.find((option) => option.id === model.id)?.choices ?? model.choices;
	// A saved template predates the live catalog: a model it does not list means it
	// can no longer show every choice, so AO's own controls take over.
	const listed = (item: ChatModel) => rows.some((choice) =>
		choice.value === item.id || choice.name === agentModelDisplayLabel(harness, item.displayName));
	if (models.some((item) => item.id !== "default" && !listed(item))) return undefined;
	// Only choices a new task can start with: those AO's model list also has.
	const modelChoices = rows.flatMap((choice) => {
		const listed = catalogModelFor(choice, harness, models);
		return listed ? [listed.hint ? { ...choice, hint: listed.hint } : choice] : [];
	});
	const chosen = models.find((item) => item.id === settings.model);
	const label = chosen ? agentModelDisplayLabel(harness, chosen.displayName) : undefined;
	const modelValue = modelChoices.find((choice) => choice.value === settings.model)?.value ??
		modelChoices.find((choice) => choice.name === label)?.value;
	if (!modelValue) return undefined;
	out.push({ ...model, choices: modelChoices, currentValue: modelValue });
	const effort = grouped.effort[0];
	if (!effort && chosen?.efforts?.some((value) => value !== "default")) return undefined;
	if (effort) {
		// Efforts belong to a model; the template's list must match the chosen one's.
		const offered = new Set(chosen?.efforts ?? []);
		const listedEfforts = effort.choices.map((choice) => choice.value).filter((value) => value !== "default");
		if (listedEfforts.length !== offered.size || listedEfforts.some((value) => !offered.has(value))) return undefined;
		out.push({ ...effort, currentValue: settings.reasoningEffort || "default" });
	}
	// A Cloud task sends its permission choice with the opening prompt, as a local one does.
	if (grouped.mode) {
		// Only choices a new task can start with: those with an AO permission equivalent.
		const choices = grouped.mode.choices.filter((choice) => choice.permissionMode && (!approvalModes || approvalModes.includes(choice.permissionMode)));
		const value = choices.find((choice) => choice.permissionMode === settings.approvalMode)?.value;
		if (!value) return undefined;
		out.push({ ...grouped.mode, choices, currentValue: value });
	}
	return out;
}

// Errors raised after the daemon may have created the session: a retry with the
// same request id must be possible, so these never count as a final refusal.
const POST_START_ERRORS = new Set([
	"SPAWN_COMMIT_FAILED", "SPAWN_INTERNAL", "SPAWN_PROMPT_DELIVERY_FAILED", "SPAWN_LAUNCH_COMMAND_FAILED",
	"SPAWN_SUPERVISOR_FAILED", "SPAWN_PREPARE_LAUNCH_FAILED", "RUNTIME_CREATE_FAILED",
]);

/**
 * A send whose outcome is unknown: no answer, a server error (the create may
 * have gone through before it failed), a rate limit that names no plan limit,
 * or a failure after the session may exist.
 */
function sendIsUncertain(error: unknown): boolean {
	if (!(error instanceof Error)) return true;
	const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
	const status = "status" in error && typeof error.status === "number" ? error.status : undefined;
	if (status !== undefined && (status === 0 || status >= 500)) return true;
	// A plan's limit has its own message and its Upgrade; any other 429 is retried.
	if (status === 429) return !(code && PLAN_REFUSAL_CODES.has(code));
	if (code) return POST_START_ERRORS.has(code);
	return error.name !== "TaskCreateError";
}

type LiveSend = {
	id: string;
	name: string;
	projectId: string;
	namedHost?: string;
	report: boolean;
	hadFiles: boolean;
	retry: boolean;
	inFlight: boolean;
	resetRequested: boolean;
	detached: boolean;
	followUp?: ComposerHandoff;
	release: () => void;
	settled?: Promise<unknown>;
};

function briefName(text: string): string {
	const name = sessionNameFromBrief(stagedAttachmentParts(text).body);
	return name.length > 48 ? `${name.slice(0, 47).trimEnd()}…` : name;
}

// Each host's open new chat composer, so a restore never replaces typing that was not saved.
const openNewChatComposers = new Map<string, RefObject<ChatComposerHandle | null>>();

/** Whether a computer's new chat holds nothing but text: files, and a send still unanswered, stay where they are. */
function newChatDraftCanMove(keepTyped: boolean, hostId?: string): boolean {
	const scope = newChatDraftScope(hostId);
	const { attachments, delivery } = readChatSessionDraft(scope).composer;
	if (delivery || attachments.length > 0 || hasFileAttachments(chatDraftScopeKey(scope))) return false;
	return !keepTyped || openNewChatComposers.get(hostId ?? "local")?.current?.isEmpty() !== false;
}

/** Moves the typed brief to another computer's draft, below any brief already waiting there. */
function moveNewChatDraft(from: string | undefined, to: string | undefined): boolean {
	const { text } = readChatSessionDraft(newChatDraftScope(from)).composer;
	if (!text) return true;
	const nextScope = newChatDraftScope(to);
	const waiting = readChatSessionDraft(nextScope).composer.text;
	if (waiting !== text && !writeChatComposerText(nextScope, waiting.trim() ? `${waiting}\n\n${text}` : text).ok) return false;
	writeChatComposerText(newChatDraftScope(from), "");
	return true;
}

function reportBackgroundStartFailure(t: TFunction, live: LiveSend, hostId: string | undefined, text: string, error: unknown, blocked = false): void {
	const scope = newChatDraftScope(hostId);
	const uncertain = sendIsUncertain(error);
	const reason = uncertain ? t("newTask.backgroundStartUncertain") : apiErrorMessage(error, t("newTask.unableToStart"));
	const restore = () => {
		const { composer } = readChatSessionDraft(scope);
		const open = openNewChatComposers.get(hostId ?? "local")?.current;
		// The action closes its toast, so a box that is not free yet brings it back with the reason.
		if (composer.text.trim() || composer.attachments.length > 0 || open?.isEmpty() === false || open?.hasPendingAttachments?.() || composer.delivery || getChatComposerMutation(scope).pending || !writeChatComposerText(scope, text).ok) {
			reportBackgroundStartFailure(t, live, hostId, text, error, true);
			return;
		}
		useUiStore.setState((state) => ({ newChatDraftRevision: state.newChatDraftRevision + 1 }));
		useUiStore.getState().requestNewTask(live.projectId, live.namedHost, { report: live.report });
	};
	useUiStore.getState().showGlobalToast(
		t(uncertain ? "newTask.backgroundStartMaybe" : "newTask.backgroundStartFailed", { name: live.name }),
		blocked ? t("newTask.restoreNeedsEmptyBox") : live.hadFiles ? `${reason} ${t("newTask.backgroundFilesNotRestored")}` : reason,
		{ tone: "error", durationMs: 0, dismissible: true, action: { label: t("newTask.restoreBrief"), run: restore } },
	);
}

type PendingLaunch = { clientMessageId: string; projectId: string; replay: LaunchReplay; settings: LaunchSettings };
const PENDING_LAUNCH_KEY = "ao.newTask.pendingLaunch.v1";

function readPendingLaunches(): Record<string, PendingLaunch> {
	try {
		const parsed: unknown = JSON.parse(window.localStorage.getItem(PENDING_LAUNCH_KEY) ?? "{}");
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, PendingLaunch>) : {};
	} catch {
		return {};
	}
}

/**
 * This host's unresolved send, while the composer still holds its delivery; a send
 * the composer no longer holds is dropped. With an id, only that send.
 */
function readPendingLaunch(hostKey: string, scope: { sessionId: string; incarnation: string }, clientMessageId?: string): PendingLaunch | undefined {
	const saved = readPendingLaunches()[hostKey];
	if (!saved) return undefined;
	if (readChatSessionDraft(scope).composer.delivery?.clientMessageId !== saved.clientMessageId) {
		clearPendingLaunch(hostKey);
		return undefined;
	}
	return clientMessageId === undefined || saved.clientMessageId === clientMessageId ? saved : undefined;
}

function writePendingLaunch(hostKey: string, launch: PendingLaunch): void {
	try {
		window.localStorage.setItem(PENDING_LAUNCH_KEY, JSON.stringify({ ...readPendingLaunches(), [hostKey]: launch }));
	} catch {
		// Without it a retry after a reload rebuilds the request from the current picks.
	}
}

/** Drops this host's saved send; with an id, only when it is still that send. */
function clearPendingLaunch(hostKey: string, clientMessageId?: string): void {
	const all = readPendingLaunches();
	if (!(hostKey in all)) return;
	if (clientMessageId !== undefined && all[hostKey]?.clientMessageId !== clientMessageId) return;
	delete all[hostKey];
	try {
		window.localStorage.setItem(PENDING_LAUNCH_KEY, JSON.stringify(all));
	} catch {
		// Nothing to undo: an unreadable entry is dropped on the next read.
	}
}

/** Resolves once `ready` holds, or false when it has not within `ms`. */
async function until(ready: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!ready() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	return ready();
}

/** The catalog model a provider choice names, by id or by the name both show. */
function catalogModelFor(choice: { value: string; name: string }, harness: string, models: ChatModel[]): ChatModel | undefined {
	return models.find((item) => item.id === choice.value) ??
		models.find((item) => agentModelDisplayLabel(harness, item.displayName) === choice.name);
}

function NewChatProjectPicker({ orchestrators, projectId, hostId, disabled, onChange }: { orchestrators: boolean; projectId: string; hostId?: string; disabled?: boolean; onChange: (hostId: string | undefined, projectId: string, pickedHere: boolean) => void }) {
	const { t } = useTranslation();
	const savedHosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const localWorkspaces = useWorkspaceQuery().data ?? [];
	const remoteWorkspaces = useRemoteWorkspaces().data ?? [];
	const everyMachine = orchestrators || savedHosts.length > 0;
	const workspaces = everyMachine ? [...localWorkspaces, ...remoteWorkspaces]
		: hostId ? remoteWorkspaces.filter((workspace) => workspace.hostId === hostId) : localWorkspaces;
	const offering = useCloudOffering(orchestrators || !hostId);
	const cloudStandalone = (orchestrators || !hostId) && offering.ready && Boolean(offering.org) && offering.features.includes(STANDALONE_AGENTS_FEATURE);
	const cloudUserId = useCloudMeUserId(orchestrators);
	const [machine, setMachine] = useState("");
	const orchestratorProjectIds = useSidebarViewStore((state) => state.orchestratorProjectIds);
	const orchestratorOrder = useSidebarViewStore((state) => state.orchestratorOrder);
	const orchestratorSort = useSidebarViewStore((state) => state.orchestratorSort);
	const orchestratorActivityAt = useSidebarViewStore((state) => state.orchestratorActivityAt);
	const pinnedOrchestratorIds = useSidebarViewStore((state) => state.pinnedOrchestratorIds);
	const projects = workspaces.filter((workspace) => workspace.id !== STANDALONE_WORKSPACE_ID && !isScratchpadWorkspace(workspace) && !workspace.shared);
	const choices = orchestrators
		? sidebarOrchestrators(projects, [], { orchestratorProjectIds, orchestratorOrder, orchestratorSort, orchestratorActivityAt, pinnedOrchestratorIds, cloudUserId })
			.filter((project) => isOwnOrchestrator(project, cloudUserId))
		: projects
			.map((workspace) => ({ workspace, at: projectActivityAt(workspace) }))
			.sort((left, right) => right.at - left.at)
			.map(({ workspace }) => workspace);
	const destination = (id: string, host: string | undefined, label: string, project?: WorkspaceSummary) => ({
		value: refKey({ host: host ?? LOCAL_HOST, id }), id, host, label, project,
		machine: project?.kind === CLOUD_PROJECT_KIND || id === CLOUD_STANDALONE_WORKSPACE_ID ? "cloud" : host ?? LOCAL_HOST,
	});
	const savedHost = (id: string) => savedHosts.find((host) => host.hostId === id);
	const hostStatus = (id: string) => {
		const host = savedHost(id);
		if (!host || host.status === "connected") return undefined;
		return t(host.status === "connecting" ? "remote.reconnectingUnnamed" : "remote.offline");
	};
	const options = [
		...(everyMachine || !hostId ? [destination(STANDALONE_WORKSPACE_ID, undefined, t("standalone.sessionOption"))] : []),
		...(everyMachine ? savedHosts.map((host) => ({ ...destination(STANDALONE_WORKSPACE_ID, host.hostId, t("standalone.sessionOption")), disabled: host.status !== "connected" })) : []),
		...(hostId && !(everyMachine && savedHost(hostId)) ? [destination(STANDALONE_WORKSPACE_ID, hostId, t("standalone.sessionOption"))] : []),
		...(cloudStandalone || projectId === CLOUD_STANDALONE_WORKSPACE_ID
			? [destination(CLOUD_STANDALONE_WORKSPACE_ID, undefined, t("standalone.cloudWorkspaceName"))]
			: []),
		...choices.map((project) => destination(project.id, project.hostId, orchestrators ? project.identity?.name ?? project.name : project.name, project)),
	];
	const byKey = new Map(options.map((option) => [option.value, option]));
	const value = refKey({ host: hostId ?? LOCAL_HOST, id: projectId });
	const selected = byKey.get(value);
	const current = selected?.project ?? projects.find((project) => project.id === projectId && project.hostId === hostId);
	const selectedProjectName = selected?.label ?? current?.name ?? t(orchestrators ? "newTask.selectOrchestrator" : "newTask.selectProject");
	const machineLabel = (id: string) => labelForHost(id) ?? savedHost(id)?.label ?? id;
	const hostLabel = hostId ? machineLabel(hostId) : savedHosts.length > 0 && selected?.machine === LOCAL_HOST ? t("remote.thisComputer") : undefined;
	const requestCreateProject = useUiStore((state) => state.requestCreateProject);
	const requestCreateProjectOn = useUiStore((state) => state.requestCreateProjectOn);
	const projectAvatars = useProjectAvatars(orchestrators ? [] : projects);
	const projectIcon = (id: string, project: WorkspaceSummary | undefined, size: string, className?: string) => {
		if (orchestrators && project?.identity) return <BotMascot color={project.identity.color} size="xs" className={size} />;
		return <NewChatProjectIcon project={project} projectId={id} avatarUrl={project ? projectAvatars.get(projectAvatarKey(project)) : undefined} size={size} className={className} />;
	};
	const machines = new Set(options.map((option) => option.machine));
	const showFilter = everyMachine && machines.size > 1;
	const filter = showFilter && machines.has(machine) ? machine : "";
	const machineName = (id: string) => {
		if (!id) return t("artifacts.locationAll");
		if (id === LOCAL_HOST) return t("remote.thisComputer");
		if (id === "cloud") return t("shell.cloudProjectBadge");
		return machineLabel(id);
	};
	const filteredHost = filter ? savedHost(filter) : undefined;
	const createOn = filter || hostId || LOCAL_HOST;
	const createHost = createOn === LOCAL_HOST ? undefined : createOn;
	const createOffered = createOn !== "cloud" && (!createHost || savedHost(createHost)?.status === "connected");
	return (
		<SettingsOptionMenu
			aria-label={`${t(orchestrators ? "newTask.orchestrator" : "newTask.project")}: ${selectedProjectName}`}
			value={value}
			options={filter ? options.filter((option) => option.machine === filter) : options}
			onChange={(key) => {
				const option = byKey.get(key);
				if (!option) return;
				// This computer's copy of the project already open on a host: only the computer changes.
				const sameProject = hostId !== undefined && (option.id === projectId || hostsWithRepo(localWorkspaces, remoteWorkspaces, option.project).some((copy) => copy.hostId === hostId && copy.projectId === projectId));
				onChange(option.host, option.id, !option.host && (filter === LOCAL_HOST || sameProject));
			}}
			onCloseAutoFocus={() => setMachine("")}
			menuHeader={showFilter && (
				<>
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>
							<span className="flex-1">{t("createProject.machine")}</span>
							<span className="max-w-36 truncate ps-4">{machineName(filter)}</span>
						</DropdownMenuSubTrigger>
						<DropdownMenuSubContent>
							<DropdownMenuRadioGroup value={filter} onValueChange={setMachine}>
								{["", ...machines].map((id) => (
									<DropdownMenuRadioItem key={id} value={id} onSelect={(event) => event.preventDefault()}>
										{machineName(id)}
										{hostStatus(id) ? <DropdownMenuShortcut>{hostStatus(id)}</DropdownMenuShortcut> : null}
									</DropdownMenuRadioItem>
								))}
							</DropdownMenuRadioGroup>
						</DropdownMenuSubContent>
					</DropdownMenuSub>
					{filteredHost?.status === "offline" ? <DropdownMenuLabel role="status">{offlineReason(filteredHost, t)}</DropdownMenuLabel> : null}
					<DropdownMenuSeparator />
				</>
			)}
			disabled={disabled}
			menuAlign="start"
			menuClassName={cn("menu-keeps-icons max-h-72", showFilter ? "w-72" : "w-48")}
			triggerVariant="ghost"
			triggerClassName={cn(TRIGGER_CLASS, "w-fit shrink-0")}
			showCaret={false}
			// Icon and label share the row's colour, so hover changes both together.
			menuItemClassName="gap-2! [&_svg]:text-current!"
			action={createOffered ? {
				label: t("newTask.createNew"),
				icon: <Plus aria-hidden="true" className="size-icon-sm shrink-0" />,
				onSelect: createHost ? () => requestCreateProjectOn(createHost) : requestCreateProject,
			} : undefined}
			renderTrigger={() => (
				<span className="inline-flex min-w-0 items-center gap-1.5">
					{projectIcon(projectId, current, "size-icon-sm", "text-muted-foreground")}
					<span className="min-w-0 truncate">{selectedProjectName}</span>
					{current?.kind === CLOUD_PROJECT_KIND ? <CloudMark /> : null}
					{hostLabel ? <span className="shrink-0 text-muted-foreground">· {hostLabel}</span> : null}
				</span>
			)}
			renderMenuItem={({ value }) => {
				const option = byKey.get(value);
				if (!option) return null;
				return (
					<>
						{projectIcon(option.id, option.project, "size-icon-md")}
						<span className="min-w-0 truncate">{option.label}</span>
						{option.project?.kind === CLOUD_PROJECT_KIND ? <CloudMark className="ml-auto" /> : null}
						{showFilter && option.host ? (
							<DropdownMenuShortcut className="max-w-1/2">
								<span className="block truncate">{hostStatus(option.host) ? `${machineName(option.host)} · ${hostStatus(option.host)}` : machineName(option.host)}</span>
							</DropdownMenuShortcut>
						) : null}
					</>
				);
			}}
		/>
	);
}

/** A new session's folder: an existing one by id, a new one by name, or none. */
type FolderChoice = { id: string } | { name: string } | null;

const NEW_FOLDER_OPTION = "new-folder";
// The daemon reads a name shaped like a folder id as that id.
const FOLDER_ID_SHAPE = /^fld_[0-9a-f]{12}$/u;

function folderChoiceOf(request: string | undefined, folders: readonly ListedFolder[]): FolderChoice {
	if (!request) return null;
	return folders.some((folder) => folder.id === request) ? { id: request } : { name: request };
}

/**
 * The folder a new session is filed in, in the list that will show it. Until the
 * user picks, it is the folder of the session they last had open, when that is
 * one of this list's folders, so the picker always shows what a send files.
 */
function useNewChatFolder(projectId: string, hostId: string | undefined, enabled: boolean) {
	const local = useWorkspaceQuery().data;
	const remote = useRemoteWorkspaces().data;
	const project = (hostId ? remote : local)?.find((workspace) => workspace.id === projectId && workspace.hostId === hostId);
	const projectFound = Boolean(project);
	const { cloudOrgId, kind: projectKind, shared, standaloneAgent } = project ?? {};
	const sidebarShowsFolders = useLeftSidebarV2Enabled() && enabled;
	const scope = useMemo((): FolderScope | null => {
		if (!sidebarShowsFolders) return null;
		if (projectId === STANDALONE_WORKSPACE_ID) return { key: sessionUiKey(STANDALONE_WORKSPACE_ID, hostId), projectId: STANDALONE_WORKSPACE_ID, hostId };
		if (!projectFound) return null;
		return folderScope({ cloudOrgId, id: projectId, hostId, kind: projectKind, shared, standaloneAgent });
	}, [cloudOrgId, hostId, projectFound, projectId, projectKind, shared, sidebarShowsFolders, standaloneAgent]);
	const folders = useProjectFolders(scope);
	const lastOpenSessionKey = useUiStore((state) => state.lastOpenSessionKey);
	const [pick, setPick] = useState<{ scopeKey: string; choice: FolderChoice }>();
	const [held, setHeld] = useState(false);
	const suggested = lastOpenSessionKey ? folders?.find((each) => each.sessionKeys.includes(lastOpenSessionKey)) : undefined;
	const picked: FolderChoice = scope && pick?.scopeKey === scope.key ? pick.choice : suggested && !held ? { id: suggested.id } : null;
	const pickedId = picked && "id" in picked ? picked.id : undefined;
	const choice = pickedId && !folders?.some((each) => each.id === pickedId) ? null : picked;
	return {
		folders,
		choice,
		request: choice ? ("id" in choice ? choice.id : choice.name) : undefined,
		choose: (next: FolderChoice) => {
			if (scope) setPick({ scopeKey: scope.key, choice: next });
		},
		hold: () => {
			setHeld(true);
			if (scope) setPick({ scopeKey: scope.key, choice });
		},
	};
}

/** Picks the sidebar folder a new session starts in. A new folder is named here and made with the session. */
function NewChatFolderPicker({ folders, choice, disabled, onChange }: { folders: readonly ListedFolder[]; choice: FolderChoice; disabled?: boolean; onChange: (choice: FolderChoice) => void }) {
	const { t } = useTranslation();
	const [naming, setNaming] = useState(false);
	const options = [
		{ value: "", label: t("newTask.noFolder") },
		...folders.map((each) => ({ value: each.id, label: each.name })),
		...(choice && "name" in choice ? [{ value: NEW_FOLDER_OPTION, label: choice.name }] : []),
	];
	const value = !choice ? "" : "id" in choice ? choice.id : NEW_FOLDER_OPTION;
	const label = options.find((option) => option.value === value)?.label ?? t("newTask.noFolder");
	return (
		<>
			<SettingsOptionMenu
				aria-label={`${t("newTask.folder")}: ${label}`}
				value={value}
				options={options}
				onChange={(next) => {
					if (next === NEW_FOLDER_OPTION) return;
					onChange(next ? { id: next } : null);
				}}
				disabled={disabled}
				menuAlign="start"
				menuClassName="max-h-72 w-48"
				triggerVariant="ghost"
				// oxlint-disable-next-line shadcn/require-static-classes -- the tray's shared pill (TRIGGER_CLASS), as on the project picker beside it
				triggerClassName={cn(TRIGGER_CLASS, "w-fit shrink-0")}
				showCaret={false}
				action={{
					label: t("shell.newFolder"),
					icon: <FolderPlus aria-hidden="true" className="size-icon-sm shrink-0" />,
					onSelect: () => setNaming(true),
				}}
				renderTrigger={() => (
					<span className="inline-flex min-w-0 items-center gap-1.5">
						<Folder aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
						<span className="min-w-0 truncate">{label}</span>
					</span>
				)}
			/>
			<NewFolderDialog
				folders={folders}
				open={naming}
				onOpenChange={setNaming}
				onConfirm={(name) => {
					const existing = folders.find((each) => each.name.toLocaleLowerCase() === name.toLocaleLowerCase());
					onChange(existing ? { id: existing.id } : { name });
				}}
			/>
		</>
	);
}

const MAX_FOLDER_NAME_LEN = 80;

function NewFolderDialog({ folders, open, onOpenChange, onConfirm }: { folders: readonly ListedFolder[]; open: boolean; onOpenChange: (open: boolean) => void; onConfirm: (name: string) => void }) {
	const { t } = useTranslation();
	const inputRef = useRef<HTMLInputElement>(null);
	const [draft, setDraft] = useState("");
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			const taken = new Set(folders.map((each) => each.name.toLocaleLowerCase()));
			let initial = t("shell.newFolder");
			for (let n = 2; taken.has(initial.toLocaleLowerCase()); n += 1) initial = `${t("shell.newFolder")} ${n}`;
			setDraft(initial);
		}
	}
	useEffect(() => {
		if (!open) return;
		const frame = requestAnimationFrame(() => inputRef.current?.select());
		return () => cancelAnimationFrame(frame);
	}, [open]);
	const name = draft.trim().replace(/\s+/gu, " ");
	const usable = Boolean(name) && !FOLDER_ID_SHAPE.test(name);
	const save = () => {
		onOpenChange(false);
		onConfirm(name);
	};
	return (
		<ConfirmDialog
			confirmDisabled={!usable}
			confirmLabel={t("createProject.create")}
			description={t("newTask.newFolderNote")}
			onConfirm={save}
			onOpenChange={onOpenChange}
			open={open}
			title={t("shell.newFolder")}
		>
			<Input
				aria-label={t("shell.folderName")}
				maxLength={MAX_FOLDER_NAME_LEN}
				onChange={(event) => setDraft(event.target.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" || event.nativeEvent.isComposing || !usable) return;
					event.preventDefault();
					save();
				}}
				ref={inputRef}
				value={draft}
			/>
		</ConfirmDialog>
	);
}

/**
 * Picks which computer runs the task, among those with a project for this repository.
 * With a host chosen for new chats it always shows, with why that host does not run this one.
 */
function NewChatHostPicker({ projectId, hostId, defaultMachine, disabled, onChange }: { projectId: string; hostId?: string; defaultMachine?: DefaultMachine; disabled?: boolean; onChange: (hostId: string | undefined, projectId: string) => void }) {
	const { t } = useTranslation();
	const local = useWorkspaceQuery().data ?? [];
	const remote = useRemoteWorkspaces().data ?? [];
	const connected = useConnectedHosts();
	const current = hostId ?? LOCAL_HOST;
	const source = (hostId ? remote.filter((workspace) => workspace.hostId === hostId) : local).find((workspace) => workspace.id === projectId);
	// Every computer has a Scratchpad.
	const hosts = defaultMachine && projectId === STANDALONE_WORKSPACE_ID
		? [LOCAL_HOST, ...connected].map((host) => ({ hostId: host, projectId }))
		: hostsWithRepo(local, remote, source);
	const label = (host: string) => (host === LOCAL_HOST ? t("remote.thisComputer") : labelForHost(host) ?? (host === defaultMachine?.hostId ? defaultMachine.label : host));
	const note = hostId || !defaultMachine?.problem ? undefined
		: defaultMachine.problem === "connecting" ? t("remote.connecting", { label: defaultMachine.label })
			: t(defaultMachine.problem === "offline" ? "newTask.defaultHostOffline" : "newTask.defaultHostNoProject", { host: defaultMachine.label });
	const content = (
		<span className="inline-flex min-w-0 items-center gap-1.5">
			<Monitor aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
			<span className="min-w-0 truncate">{label(current)}</span>
			{note ? <span className="min-w-0 truncate text-muted-foreground">· {note}</span> : null}
		</span>
	);
	if (hosts.length < 2) return defaultMachine ? <span role="status" className="inline-flex h-7 min-w-0 items-center px-3 text-control text-muted-foreground">{content}</span> : null;
	return (
		<SettingsOptionMenu
			aria-label={[t("newTask.runOn", { host: label(current) }), note].filter(Boolean).join(" · ")}
			value={current}
			options={hosts.map((host) => ({ value: host.hostId, label: label(host.hostId) }))}
			onChange={(value) => {
				const host = hosts.find((each) => each.hostId === value);
				if (host && host.hostId !== current) onChange(host.hostId === LOCAL_HOST ? undefined : host.hostId, host.projectId);
			}}
			disabled={disabled}
			menuAlign="start"
			menuClassName="w-56 max-h-72"
			triggerClassName={cn(TRIGGER_CLASS, "w-fit shrink-0")}
			showCaret={false}
			renderTrigger={() => content}
		/>
	);
}

/** When the project was last active: its newest session, timed as the sidebar times it. */
function projectActivityAt(workspace: WorkspaceSummary): number {
	return workspace.sessions.reduce((latest, session) => Math.max(latest, sessionLastMessageTimestamp(session)), 0);
}

// A project draws the sidebar's icon (its repository owner's avatar, or the
// letter tile or folder); the scratchpads keep their own glyphs. `size` is a
// size-icon-* class: menu rows size their icons to size-icon-md, so labels line up.
function NewChatProjectIcon({ project, projectId, avatarUrl, size, className }: { project?: WorkspaceSummary; projectId: string; avatarUrl?: string; size: string; className?: string }) {
	if (projectId === STANDALONE_WORKSPACE_ID) return <StickyNote aria-hidden="true" className={cn(size, "shrink-0", className)} />;
	if (projectId === CLOUD_STANDALONE_WORKSPACE_ID) return <Cloud aria-hidden="true" className={cn(size, "shrink-0", className)} />;
	if (!project) return <Folder aria-hidden="true" className={cn(size, "shrink-0", className)} />;
	return (
		<span aria-hidden="true" className={cn("inline-flex shrink-0 [&>svg]:size-full", size, className)}>
			<ProjectIcon avatarUrl={avatarUrl} expanded={false} name={project.name} seed={project.path || project.id} />
		</span>
	);
}

function scheduleImmediateTask(task: () => void): void {
	if (typeof MessageChannel === "function") {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			channel.port2.close();
			task();
		};
		channel.port2.postMessage(undefined);
		return;
	}
	queueMicrotask(task);
}

function scheduleAfterPaint(task: () => void): () => void {
	let cancelled = false;
	let idleId: number | undefined;
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	const run = () => {
		if (!cancelled) task();
	};
	const frameId = window.requestAnimationFrame(() => {
		if (cancelled) return;
		if (typeof window.requestIdleCallback === "function") {
			idleId = window.requestIdleCallback(run, { timeout: 1000 });
		} else {
			timeoutId = setTimeout(run, 0);
		}
	});
	return () => {
		cancelled = true;
		window.cancelAnimationFrame(frameId);
		if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
			window.cancelIdleCallback(idleId);
		}
		if (timeoutId !== undefined) clearTimeout(timeoutId);
	};
}

/** Shown while a paired phone has the app open, so a task started here can be followed there. */
function MobileConnected() {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const [ready, setReady] = useState(false);
	useEffect(() => scheduleAfterPaint(() => setReady(true)), []);
	const { data } = useQuery({
		queryKey: mobileDevicesQueryKey,
		queryFn: fetchDevices,
		enabled: ready,
		refetchInterval: ready ? 10_000 : false,
		retry: false,
	});
	const live = data?.filter((device) => device.live && isPhone(device)) ?? [];
	if (live.length === 0) return null;
	return (
		<Button
			type="button"
			variant="quiet"
			size="sm"
			className="ml-auto w-fit"
			title={live.map((device) => device.deviceName).filter(Boolean).join(", ") || undefined}
			onClick={() => openGlobalSettings("mobile")}
		>
			<Smartphone aria-hidden="true" className="size-icon-sm shrink-0" />
			{t("newTask.phoneConnected", { count: live.length })}
		</Button>
	);
}
