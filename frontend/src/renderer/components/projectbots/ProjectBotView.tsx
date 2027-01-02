import { SquareTerminal } from "@/components/app-icons";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudMeUserId } from "../../hooks/useCloudMeUserId";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { type OrchestratorTarget, orchestratorTargetKey, useEnsureChatOrchestrator, useOrchestratorArrival, useProjectRepos, useSetOrchestratorIdentity, type OrchestratorIdentityView } from "../../hooks/useProjectBot";
import { useProviderConnections } from "../../hooks/useProviderConnections";
import { useConnectedHosts, useHostConnection } from "../../hooks/useHostConnection";
import { useCloudWorkspacesLoading, useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { useSavedTerminal } from "../../hooks/useSavedTerminal";
import { apiErrorMessage } from "../../lib/api-client";
import { CloudCpError } from "../../lib/cloud-cp";
import { PLAN_LIMIT_CODES } from "../../lib/cloud-error-copy";
import { labelForHost } from "../../lib/host-clients";
import { cloudAgentOffered } from "../../lib/cloud-agents";
import { selectCloudOrchestratorHarness } from "../../lib/cloud-orchestrator";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { sessionNavigateTarget } from "../../lib/navigate-to-session";
import { createTerminalMux, muxUrlFromApiBase } from "../../lib/terminal-mux";
import { useShellMaybe } from "../../lib/shell-context";
import { useResolvedTheme, useUiStore } from "../../stores/ui-store";
import { earlierTerminalOrchestrator, isOrchestratorSession, isProjectBotWorkspace, newestActiveOrchestrator, type WorkspaceSession, type WorkspaceSummary } from "../../types/workspace";
import { BotChatSurface, BotNotice, BotSettingUp } from "../bots/BotChatSurface";
import { useLeaveMissingPlace } from "../../hooks/useLeaveMissingPlace";
import { onRestoredPlace } from "../../lib/recent-places";
import { useSavedRowState } from "../../lib/sidebar-snapshot";
import { BotMascot } from "../bots/BotMascot";
import { BotOpsProvider, projectBotView, useProjectBotOps } from "../bots/bot-ops";
import { CloudMark } from "../CloudMark";
import { HostReconnectingEmpty } from "../HostOfflineStatus";
import { SplitPaneTerminal } from "../SplitView";
import { Button } from "../ui/button";
import { SavedTerminalPane } from "./SavedTerminalPane";
import { FirstOpenSetup } from "./FirstOpenSetup";
import { type BotWorkspace, isOwnOrchestrator } from "./ProjectBotsSidebar";

/** Where a project's orchestrator lives: its host's daemon, this machine's, or Orchestrator Cloud. */
export function orchestratorTargetOf(workspace: Pick<WorkspaceSummary, "kind" | "cloudOrgId"> | undefined, hostId?: string): OrchestratorTarget {
	return workspace?.kind === "cloud" && workspace.cloudOrgId ? { cloudOrgId: workspace.cloudOrgId } : { hostId };
}

/**
 * The project as this window knows it, from the host's project list, or this
 * machine's with the cloud projects in it.
 */
export function useProjectWorkspace(projectId: string, hostId?: string): { workspace?: WorkspaceSummary; loading: boolean; searching: boolean } {
	const local = useWorkspaceQuery({ enabled: !hostId });
	const connected = useConnectedHosts().includes(hostId ?? "");
	const remote = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId) && connected });
	const cloudLoading = useCloudWorkspacesLoading(!hostId);
	const list = hostId ? remote.data : local.data;
	const workspace = list?.find((item) => item.id === projectId);
	// The Cloud projects arrive after this machine's: one not found yet may be among them.
	const loading = hostId ? remote.isLoading || (!workspace && (remote.isFetching || (connected && remote.isPending))) : local.isLoading || (!workspace && cloudLoading);
	return { workspace, loading, searching: loading && !workspace && (Boolean(hostId) || !local.isLoading) };
}

function listedCloudHomeKept(session: WorkspaceSession): boolean {
	return !session.cloud || ["running", "paused"].includes(session.cloud.desiredState ?? "running");
}

/** False while KeepRecentAlive hides this page: it runs no effects then, but a pop-up it opened would stay up. */
function usePageShown(): boolean {
	const [shown, setShown] = useState(false);
	useLayoutEffect(() => {
		setShown(true);
		return () => setShown(false);
	}, []);
	return shown;
}

/**
 * The first time a project opens in V2, its owner is offered its orchestrator's
 * name and look; an answer or Skip marks it set up, so it is asked once.
 * Only the owner does that: a teammate's visit leaves it to them. With no known
 * creator there is nobody to ask, so it is marked set up.
 */
const STUCK_AFTER_MS = 30_000;
/** The switch gave up because the terminal never looked idle, or waits for an answer. */
const TERMINAL_BUSY_CODES = ["DRAIN_QUIESCENCE_UNVERIFIED", "DRAIN_DECISION_PENDING", "SOURCE_DRAIN_FAILED"];

/** Whether `pending` has held for STUCK_AFTER_MS on this orchestrator. */
function useStuck(pending: boolean, key: string): boolean {
	const [stuck, setStuck] = useState("");
	useEffect(() => {
		if (!pending) return;
		const timer = window.setTimeout(() => setStuck(key), STUCK_AFTER_MS);
		return () => {
			window.clearTimeout(timer);
			setStuck("");
		};
	}, [pending, key]);
	return pending && stuck === key;
}

function useFirstOpenSetup(workspace: WorkspaceSummary | undefined, bot: OrchestratorIdentityView | undefined, projectId: string, target: OrchestratorTarget) {
	const { mutate } = useSetOrchestratorIdentity(projectId, target);
	const needed = Boolean(workspace && bot && !bot.setUp);
	const cloudUserId = useCloudMeUserId(needed && Boolean(target.cloudOrgId));
	const own = Boolean(workspace && isProjectBotWorkspace(workspace) && isOwnOrchestrator(workspace as BotWorkspace, cloudUserId));
	// Keyed by host as well: a local and a host orchestrator can share a project id.
	const key = `${orchestratorTargetKey(target)}:${projectId}`;
	const [skipped, setSkipped] = useState<{ key: string; failed: boolean }>();
	const skippedHere = skipped?.key === key;
	const silent = needed && !own && !workspace?.cloudCreatedByUserId;
	// Once per orchestrator: a failed save is asked again on its next open, not in a loop.
	const marked = useRef("");
	useEffect(() => {
		if (!silent || marked.current === key) return;
		marked.current = key;
		mutate({ setUp: true });
	}, [silent, key, mutate]);
	return {
		asking: needed && own && !skippedHere,
		// One that never ran waits for the answer, so it starts under its name instead of restarting for it.
		holdsStart: needed && own && !(skippedHere && skipped.failed) && !workspace?.sessions.some(isOrchestratorSession),
		skip: () => {
			setSkipped({ key, failed: false });
			mutate({ setUp: true }, { onError: () => setSkipped({ key, failed: true }) });
		},
	};
}

/**
 * A project as Orchestrator V2 shows it: the same page as a bot's
 * (BotChatSurface), on the project's orchestrator, changing the project
 * through its BotOps. Opening it brings that orchestrator to Chat, switching a
 * terminal one on its own; it never falls back to a terminal.
 */
export function ProjectBotView({ projectId, hostId, panelOpen, onPanelOpenChange }: {
	projectId: string;
	hostId?: string;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { workspace, loading, searching } = useProjectWorkspace(projectId, hostId);
	// The shell's host list: a second one here would start its own connects, retries and disconnects of the same hosts.
	const shell = useShellMaybe();
	const savedHost = shell?.remoteHosts?.find((item) => item.hostId === hostId);
	const connectedHosts = useConnectedHosts();
	const offline = Boolean(hostId) && !connectedHosts.includes(hostId ?? "");
	const hostUnsaved = Boolean(hostId) && shell?.remoteHostsSettled === true && !savedHost;
	const hostLabel = hostId ? labelForHost(hostId) ?? savedHost?.label : undefined;
	const bot = workspace?.identity;
	const mode = useOrchestratorMode();
	const target = orchestratorTargetOf(workspace, hostId);
	// A guest can't start the orchestrator, only join the one that is running.
	const guest = Boolean(workspace?.shared);
	// Reopening the app is not the person choosing to open the project, so it never switches it for everyone.
	const switchesToV2 = mode === "v2" && workspace?.cloudOrchestratorMode === "v1" && !onRestoredPlace(projectId);
	const setup = useFirstOpenSetup(workspace, offline || guest ? undefined : bot, projectId, target);
	const pageShown = usePageShown();
	const guestHomeId = guest ? newestActiveOrchestrator(workspace?.sessions.filter((session) => session.mode === "chat") ?? [])?.id ?? "" : "";
	// Until ensure-chat answers, or while the host is away, the orchestrator it would answer with: the newest live one, already in Chat.
	// A Cloud project it first switches to V2 waits for its answer.
	const listedHome = switchesToV2 ? undefined : newestActiveOrchestrator(workspace?.sessions ?? []);
	const listedHomeId = listedHome?.mode === "chat" && listedCloudHomeKept(listedHome) ? listedHome.id : "";
	// Only a project's first orchestrator says hello, so opening one already in Chat needs no switch.
	const switchesHost = mode === "v2" && Boolean(target.hostId) && !listedHomeId;
	const ensure = useEnsureChatOrchestrator(projectId, target, Boolean(bot) && !offline && !guest && !setup.holdsStart, switchesToV2 || switchesHost);
	// An ensure-chat error from before the host dropped says nothing once it is back, until ensure-chat answers again.
	const ensureKey = `${orchestratorTargetKey(target)}:${projectId}`;
	const [errorsAtDrop, setErrorsAtDrop] = useState<{ key: string; count: number }>();
	const heldSinceDrop = errorsAtDrop?.key === ensureKey;
	if (offline && !heldSinceDrop) setErrorsAtDrop({ key: ensureKey, count: ensure.errorUpdateCount });
	else if (!offline && errorsAtDrop && heldSinceDrop && (ensure.data !== undefined || ensure.errorUpdateCount > errorsAtDrop.count)) setErrorsAtDrop(undefined);
	const terminalId = ensure.data?.session?.id;
	const terminalSession = workspace?.sessions.find((session) => session.id === terminalId && session.mode !== "chat" && !session.isTerminated);
	const terminalAsks = ["waiting_input", "blocked"].includes(terminalSession?.activity?.state ?? "");
	// A host on an older version lets the terminal's turn end first; otherwise the move is a matter of seconds.
	const drains = ensure.data?.state === "switching" && ensure.data.transition?.phase === "draining" && ensure.data.transition.policy !== "interrupt" &&
		(Boolean(target.cloudOrgId) || terminalAsks || terminalSession?.activity?.state === "active");
	// Its chat is on screen while it leaves its terminal, so a message can be written at once.
	const moving = ensure.data?.state === "switching" && !drains && !offline && (!target.cloudOrgId || ensure.data.transition?.policy === "interrupt");
	const homeId = guest
		? guestHomeId
		: ensure.data?.state === "ready" || moving
			? ensure.data?.session?.id ?? ""
			: offline || (ensure.data === undefined && (!ensure.error || heldSinceDrop)) ? listedHomeId : "";
	// Another window can restart or switch the orchestrator after ready; ask
	// again once the one this view is bound to stops being a live Chat session.
	const homeStillLive = workspace?.sessions.some((session) =>
		session.id === homeId && session.kind === "orchestrator" && session.isTerminated !== true && session.mode === "chat") ?? false;
	const refetchEnsure = ensure.refetch;
	const startFailed = Boolean(ensure.error) || ensure.data?.state === "failed";
	const offering = useCloudOffering();
	const connections = useProviderConnections(Boolean(target.cloudOrgId) && !guest && startFailed);
	// Only a start the control plane refused can be for want of an agent; a server fault or a request that never arrived keeps its own error and Retry.
	const startRefused = ensure.data?.state === "failed" || (ensure.error instanceof CloudCpError && ensure.error.status >= 400 && ensure.error.status < 500);
	const agentConnected = connections.isSuccess && Boolean(selectCloudOrchestratorHarness(
		connections.data.filter((connection) => !offering.loaded || cloudAgentOffered(connection.provider, offering.chatHarnesses))));
	const agentMissing = Boolean(target.cloudOrgId) && !guest && startRefused && connections.isSuccess && !agentConnected;
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const agentWasMissing = useRef(false);
	useEffect(() => {
		agentWasMissing.current = false;
	}, [projectId]);
	useEffect(() => {
		if (!startFailed) {
			agentWasMissing.current = false;
			return;
		}
		// A list that failed to refresh says nothing: what was seen last stands.
		if (!connections.isSuccess) return;
		if (agentWasMissing.current && agentConnected) void refetchEnsure();
		agentWasMissing.current = agentMissing;
	}, [agentConnected, agentMissing, connections.isSuccess, projectId, refetchEnsure, startFailed]);
	const homeWasLive = useRef({ id: "", live: false });
	useEffect(() => {
		if (guest) return;
		const seen = homeWasLive.current;
		if (seen.id !== homeId) homeWasLive.current = { id: homeId, live: homeStillLive };
		else if (seen.live && !homeStillLive) {
			homeWasLive.current = { id: homeId, live: false };
			void refetchEnsure();
		} else if (homeStillLive) homeWasLive.current = { id: homeId, live: true };
	}, [guest, homeId, homeStillLive, refetchEnsure]);
	const savedRow = useSavedRowState("project", projectId, hostId);
	const awaitingRow = !workspace && savedRow === "pending";
	const rowError = workspace || (savedRow !== "unreachable" && savedRow !== "unread") ? undefined : t(savedRow === "unreachable" && !hostId ? "cloudError.unreachable" : "shell.couldNotLoadOrchestrators");
	const gone = hostUnsaved || (!loading && !workspace && !offline && !awaitingRow && !rowError);
	const leaving = useLeaveMissingPlace(gone || (!workspace && (offline || savedRow === "unreachable")), projectId, hostId, searching || (awaitingRow && !loading));
	useEffect(() => {
		if (gone && !leaving) void navigate({ to: "/" });
	}, [gone, leaving, navigate]);

	const terminalDraft = ensure.data?.reasonCode === "TERMINAL_DRAFT";
	const working = ((terminalDraft || !target.cloudOrgId) && ensure.data?.state === "waiting") || drains;
	const stuck = useStuck(!homeId && !offline && working, ensureKey);
	const readinessUnknown = ensure.data?.reasonCode === "AGENT_READINESS_UNKNOWN";
	const terminalBusy = ensure.data?.state === "failed" && TERMINAL_BUSY_CODES.includes(ensure.data.reasonCode ?? "");

	const reconnecting = hostId ? <HostReconnectingEmpty hostId={hostId} description={t("projectBots.hostOffline")} /> : null;
	if (hostUnsaved || leaving) return null;
	if (!workspace) return offline ? reconnecting : rowError ? <BotNotice alert>{rowError}</BotNotice> : loading || awaitingRow ? <BotNotice>{t("projectBots.loading")}</BotNotice> : null;
	if (!bot) {
		// A control plane without orchestrators, or a host whose daemon predates
		// V2, lists its projects without a bot.
		if (target.cloudOrgId) return <BotNotice alert>{t("projectBots.cloudTooOld")}</BotNotice>;
		return <BotNotice alert>{t("projectBots.hostTooOld", { host: hostLabel ?? hostId ?? "" })}</BotNotice>;
	}

	const planLimit = ensure.data?.state === "failed" && PLAN_LIMIT_CODES.includes(ensure.data.reasonCode ?? "")
		? { reason: ensure.data.reason }
		: ensure.error instanceof CloudCpError && PLAN_LIMIT_CODES.includes(ensure.error.code ?? "") ? { reason: ensure.error.message } : undefined;
	const retry = <Button size="sm" variant="outline" disabled={ensure.isFetching} onClick={() => void ensure.refetch()}>{t("projectBots.chat.retry")}</Button>;
	const openTerminal = terminalId ? (
		<Button size="sm" variant="outline" onClick={() => void navigate(sessionNavigateTarget(projectId, terminalId, hostId))}>{t("projectBots.chat.openTerminal")}</Button>
	) : null;
	const noHome = offline ? reconnecting : guest ? (
		<BotNotice>{t("projectBots.chat.ownerStarts")}</BotNotice>
	) : terminalBusy ? (
		<TerminalNotice alert session={terminalSession} action={<div className="flex gap-2">{openTerminal}{retry}</div>}>
			{t("projectBots.chat.terminalBusy")}
		</TerminalNotice>
	) : agentMissing ? (
		<BotNotice action={<Button size="sm" variant="primary" onClick={() => openGlobalSettings("harness", { harnessView: "cloud" })}>{t("createProject.openHarnessSettings")}</Button>}>
			{t("projectBots.create.cloudAgentNeeded")}
		</BotNotice>
	) : planLimit ? (
		<BotLimitNotice bot={bot} reason={planLimit.reason} canUpgrade={Boolean(target.cloudOrgId) && offering.selfServeBilling && offering.canManageBilling} retry={retry} />
	) : ensure.error ? (
		<BotNotice alert action={retry}>{apiErrorMessage(ensure.error, t("projectBots.chat.failed"))}</BotNotice>
	) : ensure.data?.state === "failed" || (stuck && readinessUnknown) ? (
		<TerminalNotice alert session={terminalSession} action={<div className="flex gap-2">{terminalSession ? openTerminal : null}{retry}</div>}>{ensure.data?.reason || t("projectBots.chat.failed")}</TerminalNotice>
	) : working && terminalId && !readinessUnknown ? (
		<TerminalNotice session={terminalSession} action={<div className="flex gap-2">{openTerminal}{stuck ? retry : null}</div>}>
			{t(terminalDraft ? "projectBots.chat.terminalDraft" : terminalAsks ? "projectBots.chat.workingAsks" : "projectBots.chat.working", { name: bot.name })}
			{stuck && !terminalDraft && !terminalAsks ? <><br />{t("projectBots.chat.workingLong")}</> : null}
		</TerminalNotice>
	) : ensure.data?.state === "waiting" ? (
		<BotNotice>{t("projectBots.chat.waiting")}</BotNotice>
	) : (
		<BotSettingUp bot={bot} />
	);
	const noHomeFailed = offline || guest || Boolean(ensure.error) || ensure.data?.state === "failed";
	const noHomeSettingUp = !noHomeFailed && ensure.data?.state !== "waiting" && !working;
	return (
		<>
			<ProjectOrchestrator
				workspace={workspace}
				bot={bot}
				target={target}
				hostLabel={hostLabel}
				homeId={homeId}
				moving={moving}
				// Shown only without a home chat: passed with one, every ensure-chat refetch would redraw the whole chat.
				noHome={homeId ? undefined : noHome}
				noHomeFailed={noHomeFailed}
				noHomeSettingUp={noHomeSettingUp}
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
			/>
			{setup.asking && pageShown ? <FirstOpenSetup projectId={projectId} target={target} bot={bot} onSkip={setup.skip} /> : null}
		</>
	);
}

function ProjectOrchestrator({ workspace, bot, target, hostLabel, homeId, moving, noHome, noHomeFailed, noHomeSettingUp, panelOpen, onPanelOpenChange }: {
	workspace: WorkspaceSummary;
	bot: OrchestratorIdentityView;
	target: OrchestratorTarget;
	hostLabel?: string;
	homeId: string;
	moving: boolean;
	noHome: React.ReactNode;
	noHomeFailed: boolean;
	noHomeSettingUp: boolean;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const ops = useProjectBotOps(workspace, target, homeId || undefined, hostLabel);
	const repos = useProjectRepos(workspace.id, target, !workspace.shared).data;
	const view = projectBotView(workspace, bot, repos, homeId || undefined);
	const home = workspace.sessions.find((session) => session.id === homeId);
	const { hostId, cloudOrgId } = target;
	const arrival = useOrchestratorArrival(workspace.id, homeId, target);
	const moved = useSavedTerminal(home && !workspace.shared && !moving ? home.id : undefined, { hostId, cloudOrgId });
	// The chat that arrives stays as it is until it is known where it starts.
	const [arrivingId, setArrivingId] = useState("");
	if (moving && arrivingId !== homeId) setArrivingId(homeId);
	else if (!moving && arrivingId && (arrivingId !== homeId || !moved.isLoading)) setArrivingId("");
	const reading = Boolean(home) && !workspace.shared && !moving && moved.isLoading && arrivingId !== homeId;
	const earlier = home && !workspace.shared && !moving ? earlierTerminalOrchestrator(workspace.sessions, home) : undefined;
	const terminalChatId = moved.data?.movedAt ? homeId : earlier?.id;
	const [viewingTerminal, setViewingTerminal] = useState("");
	const showsTerminal = Boolean(terminalChatId) && viewingTerminal === terminalChatId;
	return (
		<BotOpsProvider ops={ops}>
			<BotChatSurface
				key={view.id}
				bot={view}
				hostId={target.hostId}
				headerBadge={target.cloudOrgId ? (
					<span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 text-xs text-muted-foreground">
						<CloudMark />
						{t("projectBots.cloudBadge")}
					</span>
				) : hostLabel ? <span className="shrink-0 rounded-md bg-muted px-1.5 text-xs text-muted-foreground">{hostLabel}</span> : null}
				headerAction={terminalChatId ? (
					<Button size="sm" variant="quiet" onClick={() => setViewingTerminal(showsTerminal ? "" : terminalChatId)}>
						{showsTerminal ? null : <SquareTerminal aria-hidden="true" className="size-icon-sm" />}
						{t(showsTerminal ? "projectBots.chat.backToChat" : "projectBots.chat.viewTerminal")}
					</Button>
				) : null}
				cover={showsTerminal && terminalChatId ? {
					title: t("projectBots.chat.terminalTitle", { name: view.name }),
					content: <SavedTerminalPane key={terminalChatId} sessionId={terminalChatId} hostId={hostId} cloudOrgId={cloudOrgId} continued={terminalChatId === homeId} note={t("projectBots.chat.savedTerminalReadOnly")} />,
				} : undefined}
				arrival={moving || arrivingId === homeId && arrivingId ? arrival : undefined}
				held={reading}
				movedAt={moved.data?.movedAt ?? undefined}
				noHome={noHome}
				noHomeFailed={noHomeFailed}
				noHomeSettingUp={noHomeSettingUp}
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
			/>
		</BotOpsProvider>
	);
}

const WORKER_TARGET = { kind: "worker" } as const;

/** Why the orchestrator is not in Chat yet, over its live terminal: what it said before and what it does now. */
function TerminalNotice({ session, alert, action, children }: { session?: WorkspaceSession; alert?: boolean; action: React.ReactNode; children: React.ReactNode }) {
	const theme = useResolvedTheme();
	const shell = useShellMaybe();
	const { baseUrl } = useHostConnection(session?.hostId);
	const createMux = useMemo(() => (baseUrl ? () => createTerminalMux(muxUrlFromApiBase(baseUrl)) : undefined), [baseUrl]);
	const ready = session?.hostId ? Boolean(baseUrl) : shell?.daemonStatus?.state === "ready";
	if (!session || !ready) return <BotNotice alert={alert} action={action}>{children}</BotNotice>;
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex shrink-0 items-center justify-between gap-4 border-b border-border px-4 py-2">
				<p role={alert ? "alert" : "status"} className={alert ? "text-sm text-error" : "text-sm text-muted-foreground"}>{children}</p>
				<div className="shrink-0">{action}</div>
			</div>
			<div className="min-h-0 flex-1">
				<SplitPaneTerminal createMux={createMux} daemonReady focusRequested={false} session={session} target={WORKER_TARGET} theme={theme} />
			</div>
		</div>
	);
}

/** The bot itself says its plan's limit stopped it from starting, with what to do next. */
function BotLimitNotice({ bot, reason, canUpgrade, retry }: { bot: OrchestratorIdentityView; reason?: string; canUpgrade: boolean; retry: React.ReactNode }) {
	const { t } = useTranslation();
	return (
		<div role="alert" data-testid="bot-limit-notice" className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
			<BotMascot color={bot.color} className="h-20 w-24" />
			<div className="flex max-w-md flex-col gap-1.5">
				<p className="text-subtitle font-semibold text-foreground">{t("projectBots.chat.limitReached")}</p>
				<p className="text-sm text-muted-foreground">{reason?.trim() || t("cloud.planLimit.refused")}</p>
			</div>
			<div className="flex items-center gap-2">
				{canUpgrade ? <Button size="sm" variant="primary" onClick={() => openCloudUpgrade("limit_notice")}>{t("cloud.planLimit.upgrade")}</Button> : null}
				{retry}
			</div>
		</div>
	);
}
