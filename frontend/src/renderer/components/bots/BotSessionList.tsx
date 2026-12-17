import { getDisplayStatusLabel, NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "@aoagents/product-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readBotSessionAhead } from "../../lib/bot-navigation";
import { formatTimeTerse } from "../../lib/format-time";
import { LOCAL_HOST } from "../../lib/hosts";
import { sessionNavigateTarget } from "../../lib/navigate-to-session";
import { getSessionStatusDotView } from "../../lib/session-presentation";
import { cn } from "../../lib/utils";
import type { WorkspaceSession } from "../../types/workspace";
import { Pressable } from "../ui/pressable";
import { useBotOps } from "./bot-ops";
import { BOT_PANEL_LIST_LIMIT, ShowMoreRow } from "./ShowMoreRow";

/**
 * The sessions a bot started, from its operations (the bots API for a
 * standalone bot, the project for a project's orchestrator). Each shows the
 * daemon's derived status, never anything read from the chat.
 */
export function BotSessionList({ framed = true }: {
	/** In a rounded box with a line between rows (the panel); off for plain rows (the overview card). */
	framed?: boolean;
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
	if (isLoading) return <p className="text-sm text-muted-foreground">{t("bots.sessions.loading")}</p>;
	if (failed) return <p role="alert" className="text-sm text-error">{t("bots.sessions.loadFailed")}</p>;
	if (!sessions?.length) return <p className="text-sm text-muted-foreground">{t("bots.sessions.empty")}</p>;
	return (
		<ul className={framed ? "flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" : "-mx-1.5 flex flex-col"} aria-label={t("bots.sessions.title")}>
			{(expanded ? sessions : sessions.slice(0, BOT_PANEL_LIST_LIMIT)).map((session) => {
				const dot = getSessionStatusDotView(session, t);
				const status = getDisplayStatusLabel(session.displayStatus ?? "", (key, values) => t(key as never, values));
				const pr = session.prs?.[0];
				const time = formatTimeTerse(session.lastInteractionAt ?? session.lastUserMessageAt ?? session.updatedAt);
				return (
					<li key={session.id}>
						<Pressable
							className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "relative flex w-full min-w-0 items-center gap-2.5 text-sm focus-visible:ring-2 focus-visible:ring-ring/60", framed ? "min-h-10 px-3" : "min-h-8 rounded-md px-1.5")}
							onClick={() => open(session)}
						>
							<NavRowHighlight />
							<span aria-hidden="true" className={cn("relative size-2 shrink-0 rounded-full", dot.className, dot.breathe && "animate-pulse motion-reduce:animate-none")} />
							<span className="relative min-w-0 flex-1 truncate text-foreground">{session.title || session.id}</span>
							{/* In words too, not only the dot's colour. */}
							<span className="relative shrink-0 text-xs text-muted-foreground">{status}</span>
							{pr ? <span className="relative shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">#{pr.number}</span> : null}
							{time ? <span className="relative shrink-0 text-xs tabular-nums text-muted-foreground">{time}</span> : null}
						</Pressable>
					</li>
				);
			})}
			{sessions.length > BOT_PANEL_LIST_LIMIT ? <ShowMoreRow expanded={expanded} onToggle={() => setExpanded((open) => !open)} /> : null}
		</ul>
	);
}
