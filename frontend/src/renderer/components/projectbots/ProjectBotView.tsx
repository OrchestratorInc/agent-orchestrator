import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { type OrchestratorTarget, useDiscardNewOrchestrator, useEnsureChatOrchestrator, useProjectRepos, useSetOrchestratorIdentity, type EnsureChatResult, type OrchestratorIdentityView } from "../../hooks/useProjectBot";
import { useRemoteHosts } from "../../hooks/useRemoteHosts";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { forgetBotSetup } from "../../lib/bot-setup";
import { useUiStore } from "../../stores/ui-store";
import { type BotCharacter, type BotColor, botLookToken, isBotColor, parseBotLook } from "../../lib/bot-palette";
import type { WorkspaceSummary } from "../../types/workspace";
import { BotChatSurface, BotNotice } from "../bots/BotChatSurface";
import { BotIdentityContent } from "../bots/BotIdentityContent";
import { BotOpsProvider, projectBotView, useProjectBotOps } from "../bots/bot-ops";
import { CloudMark } from "../CloudMark";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";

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
 * Asked once, the first time a project opens in V2: its orchestrator's look and
 * name (the project's by default), in the same pop-up that makes a bot. Save
 * and closing it both mark it set up; the switch to Chat runs behind it.
 */
function SetUpOrchestratorDialog({ bot, projectId, target }: { bot: OrchestratorIdentityView; projectId: string; target: OrchestratorTarget }) {
	const { t } = useTranslation();
	const setBot = useSetOrchestratorIdentity(projectId, target);
	const initial = parseBotLook(bot.color);
	const [name, setName] = useState(bot.name);
	const [color, setColor] = useState<BotColor>(isBotColor(initial.color) ? initial.color : "blue");
	const [character, setCharacter] = useState<BotCharacter>(initial.character);
	const save = () => {
		const next = name.trim();
		const look = botLookToken(color, character);
		setBot.mutate({
			name: next && (bot.nameSet || next !== bot.name) ? next : undefined,
			color: look !== bot.color ? look : undefined,
			setUp: true,
		});
	};
	const skip = () => {
		if (!setBot.isPending) setBot.mutate({ setUp: true });
	};
	return (
		<Dialog open onOpenChange={(open) => { if (!open) skip(); }}>
			<BotIdentityContent
				title={t("projectBots.setup.title")}
				name={name}
				onNameChange={setName}
				color={color}
				onColorChange={setColor}
				character={character}
				onCharacterChange={setCharacter}
				submitLabel={t("projectBots.nameCard.save")}
				busy={setBot.isPending}
				error={setBot.error ? apiErrorMessage(setBot.error, t("projectBots.saveFailed")) : undefined}
				onSubmit={save}
				onClose={skip}
			/>
		</Dialog>
	);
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
	useEffect(() => {
		if (gone) void navigate({ to: "/" });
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
			{bot.setUp ? null : <SetUpOrchestratorDialog bot={bot} projectId={projectId} target={target} />}
			<ProjectOrchestrator
				workspace={workspace}
				bot={bot}
				target={target}
				hostLabel={host?.label}
				homeId={homeId}
				noHome={noHome}
				panelOpen={panelOpen}
				onPanelOpenChange={onPanelOpenChange}
			/>
		</>
	);
}

function ProjectOrchestrator({ workspace, bot, target, hostLabel, homeId, noHome, panelOpen, onPanelOpenChange }: {
	workspace: WorkspaceSummary;
	bot: OrchestratorIdentityView;
	target: OrchestratorTarget;
	hostLabel?: string;
	homeId: string;
	noHome: React.ReactNode;
	panelOpen: boolean;
	onPanelOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const ops = useProjectBotOps(workspace, target, homeId || undefined, hostLabel);
	const repos = useProjectRepos(workspace.id, target).data ?? [];
	const view = projectBotView(workspace, bot, repos, homeId || undefined);
	const navigate = useNavigate();
	const discard = useDiscardNewOrchestrator(workspace.id, target);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// Back from the onboarding's repos page: the placement step again, with this
	// name and look, and the just-made orchestrator gone, so picking the other
	// place leaves no stray one behind.
	const setupBack = async () => {
		forgetBotSetup(view.id);
		await navigate({ to: "/orchestrators/new", search: { step: "where", name: bot.name, look: bot.color }, replace: true });
		try {
			await discard();
		} catch (error) {
			showGlobalToast(t("shell.couldNotRemoveProjectNamed", { name: bot.name }), apiErrorMessage(error, t("shell.couldNotRemoveProject")), { tone: "error", dismissible: true });
		}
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
				onSetupBack={() => void setupBack()}
			/>
		</BotOpsProvider>
	);
}
