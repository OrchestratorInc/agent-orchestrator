import { getDisplayStatusLabel, NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "@aoagents/product-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readBotSessionAhead } from "../../lib/bot-navigation";
import type { OrchestratorChildView } from "../../hooks/useOrchestratorChildren";
import { useWorkerActions } from "../../hooks/useWorkerActions";
import { cloudSessionsQueryKey } from "../../hooks/useWorkspaceQuery";
import { formatTimeTerse } from "../../lib/format-time";
import { LOCAL_HOST } from "../../lib/hosts";
import { sessionNavigateTarget } from "../../lib/navigate-to-session";
import { getSessionRowIndicator, isSessionRowWorkingIndicator } from "../../lib/session-presentation";
import { cn } from "../../lib/utils";
import { classifyWorker, NO_WORKER_FILTERS, sortWorkers, workerMatches, type ClassifiedWorker, type WorkerFilters } from "../../lib/worker-groups";
import { useSessionListOptions } from "../../lib/worker-list-options";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { ConfirmDialog } from "../ConfirmDialog";
import { SESSION_MARKER_ICONS, SessionActivityGlyph, SessionMarkerIcon } from "../SessionMarkerGlyph";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { WorkerMessageForm, WorkerRowActions } from "../WorkerListControls";
import { useBotOps } from "./bot-ops";
import { BOT_PANEL_LIST_LIMIT, ShowMoreRow } from "./ShowMoreRow";

/** A session as the worker rules read it, so the list filters and sorts like a worker list. */
function toWorker(session: WorkspaceSession): OrchestratorChildView {
	return {
		id: session.id,
		title: session.title || session.id,
		provider: session.provider,
		status: session.status,
		activity: session.activity ?? null,
		isTerminated: session.isTerminated === true,
		updatedAt: session.updatedAt,
		prs: session.prs ?? [],
		branch: session.branch ?? "",
		startupError: session.cloud?.startupError,
		runtimeState: session.cloud?.runtimeState,
	};
}

const isOpenPr = (pr: OrchestratorChildView["prs"][number]) => pr.state === "open" || pr.state === "draft";

/** The bot's sessions the filters keep, each once, as the worker rules read them. */
export function matchingBotSessions(sessions: readonly WorkspaceSession[], filters: WorkerFilters): ClassifiedWorker[] {
	const byId = new Map(sessions.map((session) => [session.id, session]));
	return [...byId.values()].map((session) => classifyWorker(toWorker(session))).filter((worker) => workerMatches(worker, filters));
}

/**
 * The sessions a bot started, from its operations (the bots API for a
 * standalone bot, the project for a project's orchestrator). Each shows the
 * daemon's derived status, never anything read from the chat. The panel's
 * Filter and View buttons narrow and order it; a Cloud session's row can also
 * message the session, copy its branch and kill it.
 */
export function BotSessionList({ framed = true, filters = NO_WORKER_FILTERS, onFilters }: {
	/** In a rounded box with a line between rows (the panel); off for plain rows (the overview card). */
	framed?: boolean;
	filters?: WorkerFilters;
	onFilters?: (update: (current: WorkerFilters) => WorkerFilters) => void;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const router = useRouter();
	const queryClient = useQueryClient();
	const latestClick = useRef(0);
	const [expanded, setExpanded] = useState(false);
	// A click still waiting when the list goes away (the panel closed, say) opens nothing.
	useEffect(() => {
		const clicks = latestClick;
		return () => {
			clicks.current += 1;
		};
	}, []);
	// A session opens on the host it runs on: a self-hosted orchestrator's
	// workers are that host's sessions, not this machine's.
	// The bot stays on screen until a local session can draw its chat, then the session opens in its place.
	// Only the last click opens, and only while the user is still where they clicked: a read that
	// finishes after another click, or after they went to another bot or page, must not take them back.
	const open = (session: WorkspaceSession) => {
		const target = sessionNavigateTarget(undefined, session.id, session.hostId ?? LOCAL_HOST);
		if (session.hostId || session.cloud) {
			void navigate(target);
			return;
		}
		const click = ++latestClick.current;
		const from = router.state.location.pathname;
		void readBotSessionAhead(queryClient, session.id, session).then(() => {
			if (click === latestClick.current && router.state.location.pathname === from) void navigate(target);
		});
	};
	const { data: sessions, isLoading, failed } = useBotOps().sessions;
	const { density, sort } = useSessionListOptions();
	const rows = useMemo(() => {
		const byId = new Map((sessions ?? []).map((session) => [session.id, session]));
		return sortWorkers(matchingBotSessions(sessions ?? [], filters), sort).flatMap((worker) => {
			const session = byId.get(worker.child.id);
			return session ? [{ session, child: worker.child }] : [];
		});
	}, [sessions, filters, sort]);
	if (isLoading) return <p className="text-sm text-muted-foreground">{t("bots.sessions.loading")}</p>;
	if (failed) return <p role="alert" className="text-sm text-error">{t("bots.sessions.loadFailed")}</p>;
	if (!sessions?.length) return <p className="text-sm text-muted-foreground">{t("bots.sessions.empty")}</p>;
	if (rows.length === 0) {
		const onlyPullRequest = filters.hasPullRequest && filters.repositories.length === 0;
		const message = onlyPullRequest ? t("bots.sessions.noPullRequest", { count: sessions.length }) : t("bots.sessions.noMatch");
		if (!framed || !onFilters) return <p role="status" className="text-sm text-muted-foreground">{message}</p>;
		return (
			<div className="flex flex-col items-start gap-2 rounded-xl bg-card px-3 py-3.5">
				<p role="status" className="text-sm text-muted-foreground">{message}</p>
				<Button onClick={() => onFilters((current) => ({ ...current, repositories: [], hasPullRequest: false }))} size="xs" variant="secondary">
					{t("bots.sessions.showAll", { count: sessions.length })}
				</Button>
			</div>
		);
	}
	return (
		<ul className={framed ? "@container flex flex-col divide-y divide-border overflow-hidden rounded-xl bg-card" : "@container -mx-1.5 flex flex-col"} aria-label={t("bots.sessions.title")}>
			{(expanded ? rows : rows.slice(0, BOT_PANEL_LIST_LIMIT)).map(({ session, child }) => (
				<SessionRow child={child} compact={density === "compact"} framed={framed} key={session.id} onOpen={() => open(session)} session={session} />
			))}
			{rows.length > BOT_PANEL_LIST_LIMIT ? <ShowMoreRow expanded={expanded} onToggle={() => setExpanded((open) => !open)} /> : null}
		</ul>
	);
}

function SessionRow({ session, child, framed, compact, onOpen }: { session: WorkspaceSession; child: OrchestratorChildView; framed: boolean; compact: boolean; onOpen: () => void }) {
	const { t } = useTranslation();
	const [menuOpen, setMenuOpen] = useState(false);
	const [composing, setComposing] = useState(false);
	const indicator = getSessionRowIndicator(session);
	const tone = indicator === null ? "text-muted-foreground" : indicator === "working" ? "text-status-working" : indicator === "fixing_ci" ? "text-status-validating" : SESSION_MARKER_ICONS[indicator].tone;
	const status = getDisplayStatusLabel(session.displayStatus ?? "", (key, values) => t(key as never, values));
	const pr = session.prs?.[0];
	const time = formatTimeTerse(session.lastInteractionAt ?? session.lastUserMessageAt ?? session.updatedAt);
	// Messaging and killing go through the control plane, so only a Cloud session's row has them.
	const actions = framed && session.cloud !== undefined;
	const openPr = child.prs.find(isOpenPr);
	return (
		<li className={actions ? "group/row relative" : undefined}>
			<Pressable
				className={cn(
					NAV_ROW_HIGHLIGHT_HOST_CLASS,
					"relative flex w-full min-w-0 items-center gap-2.5 text-sm focus-visible:ring-2 focus-visible:ring-ring/60",
					framed ? cn(compact ? "min-h-8" : "min-h-10", "px-3") : "min-h-8 rounded-md px-1.5",
				)}
				onClick={onOpen}
				onKeyDown={
					actions
						? (event) => {
								if (event.metaKey || event.ctrlKey || event.altKey) return;
								if (event.key === "m" || event.key === "M") {
									event.preventDefault();
									setComposing(true);
								} else if (event.key === "." || (event.key === "F10" && event.shiftKey)) {
									event.preventDefault();
									setMenuOpen(true);
								} else if ((event.key === "o" || event.key === "O") && openPr) {
									event.preventDefault();
									window.open(openPr.url, "_blank", "noopener,noreferrer");
								}
							}
						: undefined
				}
			>
				<NavRowHighlight />
				<span className="relative min-w-0 flex-1 truncate text-foreground">{session.title || session.id}</span>
				<span className={cn("relative flex shrink-0 items-center gap-1.5 text-xs", tone)} title={status}>
					{indicator === null ? null : isSessionRowWorkingIndicator(indicator) ? <SessionActivityGlyph state={indicator} /> : <SessionMarkerIcon marker={indicator} />}
					<span className={indicator === null ? undefined : "sr-only @[22rem]:not-sr-only"}>{status}</span>
				</span>
				{/* The row's actions take this room while the pointer or focus is on the row. */}
				<span
					className={cn(
						"relative flex shrink-0 items-center justify-end gap-2.5",
						actions && "min-w-12 group-hover/row:invisible group-focus-within/row:invisible",
						actions && menuOpen && "invisible",
					)}
				>
					{pr ? <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">#{pr.number}</span> : null}
					{time ? <span className="text-xs tabular-nums text-muted-foreground">{time}</span> : null}
				</span>
			</Pressable>
			{actions ? (
				<CloudSessionActions
					child={child}
					compact={compact}
					composing={composing}
					menuOpen={menuOpen}
					onComposing={setComposing}
					onMenuOpenChange={setMenuOpen}
					onOpen={onOpen}
					session={session}
				/>
			) : null}
		</li>
	);
}

function CloudSessionActions({
	session,
	child,
	compact,
	composing,
	menuOpen,
	onComposing,
	onMenuOpenChange,
	onOpen,
}: {
	session: WorkspaceSession;
	child: OrchestratorChildView;
	compact: boolean;
	composing: boolean;
	menuOpen: boolean;
	onComposing: (on: boolean) => void;
	onMenuOpenChange: (open: boolean) => void;
	onOpen: () => void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const actions = useWorkerActions(session);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [draft, setDraft] = useState("");
	const [killing, setKilling] = useState(false);
	const send = (text: string) => {
		actions.sendMessage.mutate(
			{ worker: child, text: text.trim() },
			{
				onSuccess: () => {
					setDraft((current) => (current === text ? "" : current));
					onComposing(false);
					showGlobalToast(t("inspector.workersMessageSent", { name: child.title }), undefined, "success");
				},
				onError: () => showGlobalToast(t("inspector.workersMessageFailed", { name: child.title }), undefined, "error"),
			},
		);
	};
	const kill = () => {
		actions.kill.mutate(child, {
			onSuccess: () => {
				setKilling(false);
				void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
			},
			onError: () => {
				setKilling(false);
				showGlobalToast(t("inspector.workersKillFailed", { name: child.title }), undefined, "error");
			},
		});
	};
	return (
		<>
			<WorkerRowActions
				child={child}
				className={cn("invisible group-hover/row:visible group-focus-within/row:visible", compact ? "top-1" : "top-2", menuOpen && "visible")}
				menuOpen={menuOpen}
				onCompose={() => onComposing(true)}
				onKill={() => setKilling(true)}
				onMenuOpenChange={onMenuOpenChange}
				onOpen={onOpen}
				tabIndex={0}
			/>
			{composing ? (
				<WorkerMessageForm child={child} className="px-3" draft={draft} onClose={() => onComposing(false)} onDraftChange={setDraft} onSend={send} sending={actions.sendMessage.isPending} />
			) : null}
			<ConfirmDialog
				busy={actions.kill.isPending}
				confirmLabel={t("inspector.workersKillConfirm")}
				description={child.prs.some(isOpenPr) ? t("inspector.workersKillBodyWithPr") : t("inspector.workersKillBody")}
				destructive
				initialFocus="cancel"
				onConfirm={kill}
				onOpenChange={(open) => {
					if (!open) setKilling(false);
				}}
				open={killing}
				title={t("inspector.workersKillTitle", { name: child.title })}
			/>
		</>
	);
}
