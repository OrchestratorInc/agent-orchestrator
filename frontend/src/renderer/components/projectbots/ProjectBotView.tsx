import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { useOrchestratorHome } from "../../hooks/useOrchestratorPlaces";
import { useRunsOn } from "../../hooks/useRunsOn";
import { type OrchestratorTarget, orchestratorTargetKey, useEnsureChatOrchestrator, useForgetEnsuredChats, useProjectRepos, useSetOrchestratorIdentity, type OrchestratorIdentityView } from "../../hooks/useProjectBot";
import { useProviderConnections } from "../../hooks/useProviderConnections";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import { useCloudWorkspacesLoading, useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { CloudCpError } from "../../lib/cloud-cp";
import { PLAN_LIMIT_CODES } from "../../lib/cloud-error-copy";
import { labelForHost } from "../../lib/host-clients";
import { selectCloudOrchestratorHarness } from "../../lib/cloud-orchestrator";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { useShellMaybe } from "../../lib/shell-context";
import { useUiStore } from "../../stores/ui-store";
import { newestActiveOrchestrator, type WorkspaceSession, type WorkspaceSummary } from "../../types/workspace";
import { BotChatSurface, BotNotice, BotSettingUp } from "../bots/BotChatSurface";
import { placeOf, RUNS_ON_CLOUD } from "../../lib/runs-on";
import { CombineOffer } from "../CombineOrchestrators";
import { useMoveSignIn } from "../MoveCloudAccess";
import { BotMascot } from "../bots/BotMascot";
import { BotOpsProvider, type BotView, projectBotView, useProjectBotOps } from "../bots/bot-ops";
import { CloudMark } from "../CloudMark";
import { HostReconnectingEmpty } from "../HostOfflineStatus";
import { Button } from "../ui/button";
import { projectBotTarget } from "./ProjectBotsSidebar";

/** Where a project's orchestrator lives: its host's daemon, this machine's, or Orchestrator Cloud. */
export function orchestratorTargetOf(workspace: Pick<WorkspaceSummary, "kind" | "cloudOrgId"> | undefined, hostId?: string): OrchestratorTarget {
	return workspace?.kind === "cloud" && workspace.cloudOrgId ? { cloudOrgId: workspace.cloudOrgId } : { hostId };
}

/**
 * The project as this window knows it, from the host's project list, or this
 * machine's with the cloud projects in it.
 */
export function useProjectWorkspace(projectId: string, hostId?: string): { workspace?: WorkspaceSummary; loading: boolean } {
	const local = useWorkspaceQuery({ enabled: !hostId });
	const connected = useConnectedHosts().includes(hostId ?? "");
	const remote = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId) && connected });
	const cloudLoading = useCloudWorkspacesLoading(!hostId);
	const list = hostId ? remote.data : local.data;
	const workspace = list?.find((item) => item.id === projectId);
	return {
		workspace,
		// The Cloud projects arrive after this machine's: one not found yet may be among them.
		loading: hostId ? remote.isLoading || (!workspace && (remote.isFetching || (connected && remote.isPending))) : local.isLoading || (!workspace && cloudLoading),
	};
}

/**
 * The first time a project opens in V2 its orchestrator keeps the look and name
 * it was given (the project's name, a colour and the first character) and is
 * marked set up, with nothing asked: they change in its panel.
 */
function useMarkOrchestratorSetUp(bot: OrchestratorIdentityView | undefined, projectId: string, target: OrchestratorTarget) {
	const { mutate } = useSetOrchestratorIdentity(projectId, target);
	const needed = Boolean(bot && !bot.setUp);
	// Once per orchestrator: a failed save is asked again on its next open, not in a loop.
	// Keyed by host as well: a local and a host orchestrator can share a project id.
	const key = `${orchestratorTargetKey(target)}:${projectId}`;
	const marked = useRef("");
	useEffect(() => {
		if (!needed || marked.current === key) return;
		marked.current = key;
		mutate({ setUp: true });
	}, [needed, key, mutate]);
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
	const { workspace, loading } = useProjectWorkspace(projectId, hostId);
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
	// The orchestrator may run in another of its places: this page then goes there, and never starts a second one here.
	const { home, sessions, left, settling } = useOrchestratorHome(workspace);
	// By id: each reader of the projects has its own copy of the Cloud ones.
	const elsewhere = home && (home.id !== workspace?.id || home.hostId !== workspace.hostId) ? home : undefined;
	useEffect(() => {
		if (elsewhere) void navigate({ ...projectBotTarget(elsewhere), replace: true });
	}, [elsewhere, navigate]);
	const ensure = useEnsureChatOrchestrator(projectId, target, Boolean(bot) && !offline && !guest && !elsewhere && !settling, mode === "v2" && workspace?.cloudOrchestratorMode === "v1");
	useForgetEnsuredChats(left?.map((place) => ({ projectId: place.id, target: orchestratorTargetOf(place, place.hostId) })) ?? []);
	useMarkOrchestratorSetUp(offline || guest || elsewhere || settling ? undefined : bot, projectId, target);
	const guestHomeId = guest ? newestActiveOrchestrator(workspace?.sessions.filter((session) => session.mode === "chat") ?? [])?.id ?? "" : "";
	// Until ensure-chat answers, the orchestrator it would answer with: the newest live one, already in Chat.
	const listedHome = target.cloudOrgId ? undefined : newestActiveOrchestrator(workspace?.sessions ?? []);
	const listedHomeId = listedHome?.mode === "chat" ? listedHome.id : "";
	const homeId = guest
		? guestHomeId
		: ensure.data?.state === "ready"
			? ensure.data.session?.id ?? ""
			: ensure.data === undefined && !ensure.error ? listedHomeId : "";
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
	const agentConnected = connections.isSuccess && Boolean(selectCloudOrchestratorHarness(connections.data));
	const agentMissing = Boolean(target.cloudOrgId) && !guest && startRefused && connections.isSuccess && !agentConnected;
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const signIn = useMoveSignIn();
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
		// The place this page is leaving must not start another one.
		if (guest || elsewhere) return;
		const seen = homeWasLive.current;
		if (seen.id !== homeId) homeWasLive.current = { id: homeId, live: homeStillLive };
		else if (seen.live && !homeStillLive) {
			homeWasLive.current = { id: homeId, live: false };
			void refetchEnsure();
		} else if (homeStillLive) homeWasLive.current = { id: homeId, live: true };
	}, [elsewhere, guest, homeId, homeStillLive, refetchEnsure]);
	const gone = hostUnsaved || (!loading && !workspace && !offline);
	useEffect(() => {
		if (gone) void navigate({ to: "/" });
	}, [gone, navigate]);

	const reconnecting = hostId ? <HostReconnectingEmpty hostId={hostId} description={t("projectBots.hostOffline")} /> : null;
	if (hostUnsaved) return null;
	if (!workspace) return offline ? reconnecting : loading ? <BotNotice>{t("projectBots.loading")}</BotNotice> : null;
	if (!bot) {
		// A control plane without orchestrators, or a host whose daemon predates
		// V2, lists its projects without a bot.
		if (target.cloudOrgId) return <BotNotice alert>{t("projectBots.cloudTooOld")}</BotNotice>;
		return <BotNotice alert>{t("projectBots.hostTooOld", { host: hostLabel ?? hostId ?? "" })}</BotNotice>;
	}

	const planLimit = ensure.data?.state === "failed" && PLAN_LIMIT_CODES.includes(ensure.data.reasonCode ?? "")
		? { reason: ensure.data.reason }
		: ensure.error instanceof CloudCpError && PLAN_LIMIT_CODES.includes(ensure.error.code ?? "") ? { reason: ensure.error.message } : undefined;
	const retry = <Button size="sm" variant="outline" onClick={() => void ensure.refetch()}>{t("projectBots.chat.retry")}</Button>;
	const noHome = offline ? reconnecting : guest ? (
		<BotNotice>{t("projectBots.chat.ownerStarts")}</BotNotice>
	) : agentMissing ? (
		<BotNotice action={<Button size="sm" variant="primary" onClick={() => openGlobalSettings("harness", { harnessView: "cloud" })}>{t("createProject.openHarnessSettings")}</Button>}>
			{t("projectBots.create.cloudAgentNeeded")}
		</BotNotice>
	) : planLimit ? (
		<BotLimitNotice bot={bot} reason={planLimit.reason} canUpgrade={Boolean(target.cloudOrgId) && offering.selfServeBilling && offering.canManageBilling} retry={retry} />
	) : ensure.error ? (
		<BotNotice alert action={retry}>{apiErrorMessage(ensure.error, t("projectBots.chat.failed"))}</BotNotice>
	) : ensure.data?.state === "failed" ? (
		<BotNotice alert action={retry}>{ensure.data.reason || t("projectBots.chat.failed")}</BotNotice>
	) : ensure.data?.state === "elsewhere" && !ensure.isFetching ? (
		// It moved to Cloud, whose projects are not listed here: signed out, or another account.
		// The answer kept from before it came back is asked again first.
		<BotNotice action={<Button size="sm" variant="primary" loading={signIn.waiting} loadingLabel={t("cloudSuggest.signingInShort")} disabled={signIn.disabled} onClick={signIn.start}>{t("move.signInShort")}</Button>}>{t("projectBots.chat.elsewhere", { name: bot.name })}</BotNotice>
	) : ensure.data?.state === "waiting" ? (
		<BotNotice>{t("projectBots.chat.waiting")}</BotNotice>
	) : (
		<BotSettingUp bot={bot} />
	);
	const noHomeFailed = offline || guest || Boolean(ensure.error) || ensure.data?.state === "failed";
	return (
		<>
			<CombineOffer project={workspace} />
			<ProjectOrchestrator
				workspace={workspace}
				sessions={sessions}
				bot={bot}
				target={target}
				hostLabel={hostLabel}
				homeId={homeId}
				// Shown only without a home chat: passed with one, every ensure-chat refetch would redraw the whole chat.
				noHome={homeId ? undefined : noHome}
				noHomeFailed={noHomeFailed}
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
			/>
		</>
	);
}

function ProjectOrchestrator({ workspace, sessions, bot, target, hostLabel, homeId, noHome, noHomeFailed, panelOpen, onPanelOpenChange }: {
	workspace: WorkspaceSummary;
	/** Its sessions in every place it has. */
	sessions?: readonly WorkspaceSession[];
	bot: OrchestratorIdentityView;
	target: OrchestratorTarget;
	hostLabel?: string;
	homeId: string;
	noHome: React.ReactNode;
	noHomeFailed: boolean;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const projectOps = useProjectBotOps(workspace, target, homeId || undefined, hostLabel, { sessions });
	const runsOn = useRunsOn(workspace.id, target.hostId);
	const ops = useMemo(() => (runsOn && (runsOn.options.length > 1 || placeOf(runsOn.home) === RUNS_ON_CLOUD) ? { ...projectOps, runsOn } : projectOps), [projectOps, runsOn]);
	const repos = useProjectRepos(workspace.id, target, !workspace.shared);
	const view: BotView = {
		...projectBotView(workspace, bot, repos.data ?? [], homeId || undefined),
		reposUnread: repos.data ? undefined : repos.isLoading ? "loading" : repos.isError ? "failed" : undefined,
	};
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
				noHome={noHome}
				noHomeFailed={noHomeFailed}
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
			/>
		</BotOpsProvider>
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
