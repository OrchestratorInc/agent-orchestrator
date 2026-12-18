import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { type OrchestratorTarget, useDiscardNewOrchestrator, useEnsureChatOrchestrator, useProjectRepos, useSetOrchestratorIdentity, type EnsureChatResult, type OrchestratorIdentityView } from "../../hooks/useProjectBot";
import { useRemoteHosts } from "../../hooks/useRemoteHosts";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { forgetBotSetup } from "../../lib/bot-setup";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSummary } from "../../types/workspace";
import { BotChatSurface, BotNotice } from "../bots/BotChatSurface";
import { BotOpsProvider, projectBotView, useProjectBotOps } from "../bots/bot-ops";
import { CloudMark } from "../CloudMark";
import { Button } from "../ui/button";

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
	const remote = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId) });
	const list = hostId ? remote.data : local.data;
	return {
		workspace: list?.find((workspace) => workspace.id === projectId),
		loading: hostId ? remote.isLoading : local.isLoading,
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
	const marked = useRef("");
	useEffect(() => {
		if (!needed || marked.current === projectId) return;
		marked.current = projectId;
		mutate({ setUp: true });
	}, [needed, projectId, mutate]);
}

function ensureChatNotice(result: EnsureChatResult | undefined, t: TFunction): { text: string; alert: boolean } {
	switch (result?.state) {
		case "waiting":
			return { text: t("projectBots.chat.waiting"), alert: false };
		case "failed":
			return { text: result.reason || t("projectBots.chat.failed"), alert: true };
		default:
			return { text: t("projectBots.chat.switching"), alert: false };
	}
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
	const { hosts } = useRemoteHosts();
	const host = hostId ? hosts.find((item) => item.hostId === hostId) : undefined;
	const offline = Boolean(hostId) && host?.status !== "connected";
	const bot = workspace?.identity;
	const target = orchestratorTargetOf(workspace, hostId);
	const ensure = useEnsureChatOrchestrator(projectId, target, Boolean(bot) && !offline);
	useMarkOrchestratorSetUp(offline ? undefined : bot, projectId, target);
	const homeId = ensure.data?.state === "ready" ? ensure.data.session?.id ?? "" : "";
	// Another window can restart or switch the orchestrator after ready; ask
	// again once the one this view is bound to stops being a live Chat session.
	const homeStillLive = workspace?.sessions.some((session) =>
		session.id === homeId && session.kind === "orchestrator" && session.isTerminated !== true && session.mode === "chat") ?? false;
	const refetchEnsure = ensure.refetch;
	const homeWasLive = useRef({ id: "", live: false });
	useEffect(() => {
		const seen = homeWasLive.current;
		if (seen.id !== homeId) homeWasLive.current = { id: homeId, live: homeStillLive };
		else if (seen.live && !homeStillLive) {
			homeWasLive.current = { id: homeId, live: false };
			void refetchEnsure();
		} else if (homeStillLive) homeWasLive.current = { id: homeId, live: true };
	}, [homeId, homeStillLive, refetchEnsure]);
	const gone = !loading && !workspace;
	// Back from the onboarding's repos page deletes the orchestrator and goes back
	// a step itself, so its going is not a reason to leave for home.
	const leaving = useRef(false);
	useEffect(() => {
		if (gone && !leaving.current) void navigate({ to: "/" });
	}, [gone, navigate]);

	if (!workspace) return loading ? <BotNotice>{t("projectBots.loading")}</BotNotice> : null;
	if (!bot) {
		// A control plane without orchestrators, or a host whose daemon predates
		// V2, lists its projects without a bot.
		if (target.cloudOrgId) return <BotNotice alert>{t("projectBots.cloudTooOld")}</BotNotice>;
		return <BotNotice alert>{t("projectBots.hostTooOld", { host: host?.label ?? hostId ?? "" })}</BotNotice>;
	}
	if (offline) return <BotNotice alert>{t("projectBots.hostOffline", { host: host?.label ?? hostId ?? "" })}</BotNotice>;

	const notice = ensureChatNotice(ensure.data, t);
	const retry = <Button size="sm" variant="outline" onClick={() => void ensure.refetch()}>{t("projectBots.chat.retry")}</Button>;
	const noHome = ensure.error ? (
		<BotNotice alert action={retry}>{apiErrorMessage(ensure.error, t("projectBots.chat.failed"))}</BotNotice>
	) : (
		<BotNotice alert={notice.alert} action={ensure.data?.state === "failed" ? retry : undefined}>{notice.text}</BotNotice>
	);
	return (
		<>
			<ProjectOrchestrator
				workspace={workspace}
				bot={bot}
				target={target}
				hostLabel={host?.label}
				homeId={homeId}
				noHome={noHome}
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
				leaving={leaving}
			/>
		</>
	);
}

function ProjectOrchestrator({ workspace, bot, target, hostLabel, homeId, noHome, panelOpen, onPanelOpenChange, leaving }: {
	workspace: WorkspaceSummary;
	bot: OrchestratorIdentityView;
	target: OrchestratorTarget;
	hostLabel?: string;
	homeId: string;
	noHome: React.ReactNode;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
	/** Set while Back or ✕ deletes it, so the page does not leave for home on its own. */
	leaving: { current: boolean };
}) {
	const { t } = useTranslation();
	const ops = useProjectBotOps(workspace, target, homeId || undefined, hostLabel);
	const repos = useProjectRepos(workspace.id, target).data ?? [];
	const view = projectBotView(workspace, bot, repos, homeId || undefined);
	const navigate = useNavigate();
	const discard = useDiscardNewOrchestrator(workspace.id, target);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const openNewOrchestrator = useUiStore((state) => state.openNewOrchestrator);
	// Back or ✕ on the onboarding's repos step gives up the just-made orchestrator,
	// so it leaves no stray one behind. Back reopens the placement step with this
	// name and look; it is deleted first, so the name is free again there.
	const leaveSetup = async (back: boolean) => {
		if (leaving.current) return;
		leaving.current = true;
		try {
			await discard();
		} catch (error) {
			leaving.current = false;
			showGlobalToast(t("shell.couldNotRemoveProjectNamed", { name: bot.name }), apiErrorMessage(error, t("shell.couldNotRemoveProject")), { tone: "error", dismissible: true });
			return;
		}
		forgetBotSetup(view.id);
		await navigate({ to: "/", replace: true });
		if (back) openNewOrchestrator({ step: "where", name: bot.name, look: bot.color });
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
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
				onSetupBack={() => void leaveSetup(true)}
				onSetupClose={() => void leaveSetup(false)}
			/>
		</BotOpsProvider>
	);
}
