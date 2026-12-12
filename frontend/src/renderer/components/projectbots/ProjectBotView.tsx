import { useNavigate } from "@tanstack/react-router";
import { PanelRight, X } from "@/components/app-icons";
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useEnsureChatOrchestrator, useSetOrchestratorIdentity, type EnsureChatResult, type OrchestratorIdentityView } from "../../hooks/useProjectBot";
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
import { ProjectBotPanel, ProjectRepoTray } from "./ProjectBotPanel";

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
 * Asked once, the first time a project opens in V2: the bot's name (the
 * project's by default) and look. Save and Skip both mark it done; the chat
 * starts behind it either way.
 */
function NameYourBotCard({ bot, projectId, hostId }: { bot: OrchestratorIdentityView; projectId: string; hostId?: string }) {
	const { t } = useTranslation();
	const setBot = useSetOrchestratorIdentity(projectId, hostId);
	const [name, setName] = useState(bot.name);
	const [look, setLook] = useState(bot.color);
	const save = () => {
		const next = name.trim();
		setBot.mutate({
			name: next && (bot.nameSet || next !== bot.name) ? next : undefined,
			color: look !== bot.color ? look : undefined,
			setUp: true,
		});
	};
	return (
		<section aria-label={t("projectBots.nameCard.title")} className="mx-auto flex w-full max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-4">
			<div className="flex items-center gap-3">
				<BotLookPopover name={name || bot.name} look={look} size="md" onChange={setLook} disabled={setBot.isPending} />
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<h2 className="text-sm font-semibold text-foreground">{t("projectBots.nameCard.title")}</h2>
					<Input
						aria-label={t("projectBots.name")}
						value={name}
						maxLength={64}
						disabled={setBot.isPending}
						onChange={(event) => setName(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter") save();
						}}
					/>
				</div>
			</div>
			{setBot.error ? <p role="alert" className="text-sm text-error">{apiErrorMessage(setBot.error, t("projectBots.saveFailed"))}</p> : null}
			<div className="flex justify-end gap-2">
				<Button variant="ghost" size="sm" disabled={setBot.isPending} onClick={() => setBot.mutate({ setUp: true })}>{t("projectBots.nameCard.skip")}</Button>
				<Button size="sm" disabled={setBot.isPending || !name.trim()} onClick={save}>{t("projectBots.nameCard.save")}</Button>
			</div>
		</section>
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
					{bot.setUp ? null : (
						<div className="shrink-0 px-6 pt-6">
							<NameYourBotCard bot={bot} projectId={projectId} hostId={hostId} />
						</div>
					)}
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
						<ProjectBotPanel workspace={workspace} bot={bot} hostId={hostId} hostLabel={host?.label} homeSessionId={homeId} />
					</aside>
				</SessionInspectorRail>
			</div>
		</div>
	);
}
