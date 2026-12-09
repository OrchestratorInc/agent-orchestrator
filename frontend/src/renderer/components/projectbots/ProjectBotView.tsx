import { useNavigate } from "@tanstack/react-router";
import { PanelRight, X } from "@/components/app-icons";
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useEnsureChatOrchestrator, useProjectRepos, useSetOrchestratorIdentity, type EnsureChatResult, type OrchestratorIdentityView } from "../../hooks/useProjectBot";
import { useRemoteHosts } from "../../hooks/useRemoteHosts";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery, useWorkspaceSession } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { inspectorMaxWidthCss } from "../../lib/inspector-width";
import type { WorkspaceSummary } from "../../types/workspace";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { noDragStyle, PageTopbar } from "../PageTopbar";
import { INSPECTOR_SPRING_EASING, INSPECTOR_SPRING_MS, SessionInspectorRail, inspectorSizing } from "../SessionInspectorRail";
import { BotLookPopover } from "../bots/BotLookPopover";
import { BotMascot } from "../bots/BotMascot";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { type BotCharacter, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { onboardingPanelDescriptionClass, onboardingPanelTitleClass } from "../../lib/onboarding-ui";
import { cn } from "../../lib/utils";
import { BotCharacterPicker } from "../bots/BotCharacterPicker";
import { BotColorPicker } from "../bots/BotColorPicker";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { ProjectBotPanel, ProjectRepoSetupCard, ProjectRepoTray } from "./ProjectBotPanel";

const SIZING = { ...inspectorSizing("summary"), defaultWidth: 380, storageKey: "ao.projectBots.panelWidthPx" };

function Notice({ children, alert, action }: { children: ReactNode; alert?: boolean; action?: ReactNode }) {
	return (
		<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
			<p role={alert ? "alert" : "status"} className={alert ? "text-sm text-error" : "text-sm text-muted-foreground"}>{children}</p>
			{action}
		</div>
	);
}

/** The project as this window knows it, from the local or the host's project list. */
export function useProjectWorkspace(projectId: string, hostId?: string): { workspace?: WorkspaceSummary; loading: boolean } {
	const local = useWorkspaceQuery({ enabled: !hostId, includeCloud: false });
	const remote = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId) });
	const list = hostId ? remote.data : local.data;
	return {
		workspace: list?.find((workspace) => workspace.id === projectId),
		loading: hostId ? remote.isLoading : local.isLoading,
	};
}

/**
 * Asked once, the first time a project opens in V2: its orchestrator's name
 * (the project's by default), look and objective. Save and Skip both mark it
 * set up; the switch to Chat runs behind it either way.
 */
function SetUpOrchestratorDialog({ bot, projectId, hostId }: { bot: OrchestratorIdentityView; projectId: string; hostId?: string }) {
	const { t } = useTranslation();
	const setBot = useSetOrchestratorIdentity(projectId, hostId);
	const initial = parseBotLook(bot.color);
	const [name, setName] = useState(bot.name);
	const [color, setColor] = useState<string>(initial.color);
	const [character, setCharacter] = useState<BotCharacter>(initial.character);
	const [objective, setObjective] = useState(bot.objective ?? "");
	const look = botLookToken(color, character);
	const save = () => {
		const next = name.trim();
		setBot.mutate({
			name: next && (bot.nameSet || next !== bot.name) ? next : undefined,
			color: look !== bot.color ? look : undefined,
			objective: objective.trim() !== (bot.objective ?? "") ? objective.trim() : undefined,
			setUp: true,
		});
	};
	const skip = () => setBot.mutate({ setUp: true });
	return (
		<Dialog open onOpenChange={(open) => { if (!open && !setBot.isPending) skip(); }}>
			<DialogContent className="max-w-[min(440px,calc(100vw-24px))] gap-0 p-0" data-orchestrator-setup="">
				<DialogTitle className={cn(onboardingPanelTitleClass, "pt-4 text-center")}>{t("projectBots.setup.title")}</DialogTitle>
				<DialogDescription className={cn(onboardingPanelDescriptionClass, "text-center")}>{t("projectBots.setup.hint")}</DialogDescription>
				<form
					className="flex flex-col gap-5 px-4 pb-4"
					onSubmit={(event) => {
						event.preventDefault();
						save();
					}}
				>
					<div className="flex flex-col items-center gap-4">
						<BotCharacterPicker color={look} value={character} onChange={setCharacter} size="md" disabled={setBot.isPending} />
						<BotColorPicker value={color} onChange={setColor} disabled={setBot.isPending} label={t("projectBots.look")} />
					</div>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="orchestrator-setup-name">{t("projectBots.name")}</Label>
						<Input id="orchestrator-setup-name" value={name} maxLength={64} disabled={setBot.isPending} onChange={(event) => setName(event.target.value)} />
					</div>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="orchestrator-setup-objective">{t("projectBots.objective.title")}</Label>
						<Textarea
							id="orchestrator-setup-objective"
							placeholder={t("projectBots.objective.placeholder")}
							value={objective}
							maxLength={4000}
							rows={3}
							disabled={setBot.isPending}
							onChange={(event) => setObjective(event.target.value)}
						/>
					</div>
					{setBot.error ? <p role="alert" className="text-label leading-5 text-destructive">{apiErrorMessage(setBot.error, t("projectBots.saveFailed"))}</p> : null}
					<div className="flex justify-end gap-2">
						<Button type="button" variant="secondary" disabled={setBot.isPending} onClick={skip}>{t("projectBots.nameCard.skip")}</Button>
						<Button type="submit" variant="primary" disabled={setBot.isPending || !name.trim()}>{t("projectBots.nameCard.save")}</Button>
					</div>
				</form>
			</DialogContent>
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
 * A project as Orchestrator V2 shows it: a bot whose chat is the project's
 * orchestrator. Opening it brings that orchestrator to Chat, switching a
 * terminal one on its own; it never falls back to a terminal. The right panel
 * holds the bot's look, name and objective, its sessions and its repos.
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
	const ensure = useEnsureChatOrchestrator(projectId, hostId, Boolean(bot) && !offline);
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
	const homeQuery = useWorkspaceSession(homeId, hostId, Boolean(homeId));
	const home = homeQuery.data;
	const setBot = useSetOrchestratorIdentity(projectId, hostId);
	const repos = useProjectRepos(projectId, hostId);
	const noRepos = repos.isSuccess && repos.data.length === 0;
	const [reposLater, setReposLater] = useState(false);
	const splitRef = useRef<HTMLDivElement | null>(null);
	const [settledClosed, setSettledClosed] = useState(!panelOpen);
	useLayoutEffect(() => {
		if (panelOpen) setSettledClosed(false);
	}, [panelOpen]);
	const gone = !loading && !workspace;
	useEffect(() => {
		if (gone) void navigate({ to: "/" });
	}, [gone, navigate]);

	if (!workspace) return loading ? <Notice>{t("projectBots.loading")}</Notice> : null;
	if (!bot) {
		// A host whose daemon predates V2 lists its projects without a bot.
		return <Notice alert>{t("projectBots.hostTooOld", { host: host?.label ?? hostId ?? "" })}</Notice>;
	}
	if (offline) return <Notice alert>{t("projectBots.hostOffline", { host: host?.label ?? hostId ?? "" })}</Notice>;

	const notice = ensureChatNotice(ensure.data, t);
	const chat = ensure.error ? (
		<Notice alert action={<Button size="sm" variant="outline" onClick={() => void ensure.refetch()}>{t("projectBots.chat.retry")}</Button>}>
			{apiErrorMessage(ensure.error, t("projectBots.chat.failed"))}
		</Notice>
	) : home ? (
		<SessionChatSurface
			key={home.id}
			session={home}
			hostId={hostId}
			welcomeHeading={bot.objective ? bot.objective : t("projectBots.welcome")}
			welcomeLead={<BotLookPopover name={bot.name} look={bot.color} disabled={setBot.isPending} onChange={(color) => setBot.mutate({ color })} />}
			welcomePrompts={false}
			composerTray={<ProjectRepoTray projectId={projectId} hostId={hostId} />}
			openDocked
		/>
	) : (
		<Notice
			alert={notice.alert}
			action={ensure.data?.state === "failed" ? <Button size="sm" variant="outline" onClick={() => void ensure.refetch()}>{t("projectBots.chat.retry")}</Button> : undefined}
		>
			{notice.text}
		</Notice>
	);

	return (
		<div className="flex h-full min-h-0 flex-col" data-project-bot={projectId}>
			<PageTopbar
				lead={
					<div className="flex min-w-0 items-center gap-2" style={noDragStyle}>
						<BotMascot color={bot.color} size="sm" />
						<h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{bot.name}</h1>
						{host ? <span className="shrink-0 rounded-md bg-muted px-1.5 text-xs text-muted-foreground">{host.label}</span> : null}
					</div>
				}
				actions={
					<div className="flex items-center gap-1" style={noDragStyle}>
						<Button
							variant="quiet"
							size="icon-sm"
							aria-label={t("projectBots.togglePanel")}
							title={t("projectBots.togglePanel")}
							aria-pressed={panelOpen}
							onClick={() => onPanelOpenChange(!panelOpen)}
						>
							{panelOpen ? <X aria-hidden="true" /> : <PanelRight aria-hidden="true" />}
						</Button>
					</div>
				}
			/>
			<div
				ref={splitRef}
				className="session-split relative flex min-h-0 flex-1 overflow-hidden"
				style={{
					"--session-inspector-max-width": inspectorMaxWidthCss(SIZING.maxPercent, SIZING.chatMinWidth),
					"--session-inspector-motion-duration": `${INSPECTOR_SPRING_MS}ms`,
					"--session-inspector-motion-easing": INSPECTOR_SPRING_EASING,
					"--floating-panel-top": "0px",
				} as CSSProperties}
			>
				<div data-panel="" className="relative flex min-w-0 flex-1 flex-col">
					{bot.setUp ? null : <SetUpOrchestratorDialog bot={bot} projectId={projectId} hostId={hostId} />}
					{noRepos && !reposLater ? (
						<div className="shrink-0 px-6 pt-6">
							<ProjectRepoSetupCard projectId={projectId} hostId={hostId} hostLabel={host?.label} onLater={() => setReposLater(true)} />
						</div>
					) : null}
					<div className="relative min-h-0 min-w-0 flex-1">{chat}</div>
				</div>
				<SessionInspectorRail
					sessionKey={`${hostId ?? "local"}:${projectId}`}
					isOpen={panelOpen}
					onCloseAnimationComplete={() => setSettledClosed(true)}
					sizing={SIZING}
					settledClosed={!panelOpen && settledClosed}
					splitRef={splitRef}
				>
					<aside aria-label={t("projectBots.panel")} className="h-full min-h-0 overflow-y-auto">
						<ProjectBotPanel workspace={workspace} bot={bot} hostId={hostId} hostLabel={host?.label} />
					</aside>
				</SessionInspectorRail>
			</div>
		</div>
	);
}
