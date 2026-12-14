import { getDisplayStatusLabel, NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "@aoagents/product-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { type BotSession, useBotSessions } from "../../hooks/useBots";
import { toWorkspaceSession } from "../../hooks/useWorkspaceQuery";
import { readBotSessionAhead } from "../../lib/bot-navigation";
import { formatTimeTerse } from "../../lib/format-time";
import { getSessionStatusDotView } from "../../lib/session-presentation";
import { cn } from "../../lib/utils";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../../types/workspace";
import { Pressable } from "../ui/pressable";

function sessionTitle(session: BotSession) {
	return session.displayName || session.terminalTitle || session.id;
}

/**
 * The sessions a bot started, read from the daemon by bot and parent session.
 * Each shows the daemon's derived status, never anything read from the chat.
 */
export function BotSessionList({ botId, homeSessionId, framed = true }: {
	botId: string;
	homeSessionId?: string;
	/** In a rounded box with a line between rows (the panel); off for plain rows (the overview card). */
	framed?: boolean;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const router = useRouter();
	const queryClient = useQueryClient();
	const latestClick = useRef(0);
	// A click still waiting when the list goes away (the panel closed, say) opens nothing.
	useEffect(() => {
		const clicks = latestClick;
		return () => {
			clicks.current += 1;
		};
	}, []);
	// The bot stays on screen until the session can draw its chat, then the session opens in its place.
	// Only the last click opens, and only while the user is still where they clicked: a read that
	// finishes after another click, or after they went to another bot or page, must not take them back.
	const open = (sessionId: string, session: WorkspaceSession) => {
		const click = ++latestClick.current;
		const from = router.state.location.pathname;
		void readBotSessionAhead(queryClient, sessionId, session).then(() => {
			if (click === latestClick.current && router.state.location.pathname === from) void navigate({ to: "/sessions/$sessionId", params: { sessionId } });
		});
	};
	const { data: sessions, isLoading, error } = useBotSessions(botId, homeSessionId);
	if (!homeSessionId) return null;
	if (isLoading) return <p className="text-sm text-muted-foreground">{t("bots.sessions.loading")}</p>;
	if (error) return <p role="alert" className="text-sm text-error">{t("bots.sessions.loadFailed")}</p>;
	if (!sessions?.length) return <p className="text-sm text-muted-foreground">{t("bots.sessions.empty")}</p>;
	return (
		<ul className={framed ? "flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" : "-mx-1.5 flex flex-col"} aria-label={t("bots.sessions.title")}>
			{sessions.map((session) => {
				const view = toWorkspaceSession(session, { id: STANDALONE_WORKSPACE_ID, name: "" });
				const dot = getSessionStatusDotView(view, t);
				const status = getDisplayStatusLabel(session.displayStatus, (key, values) => t(key as never, values));
				const pr = session.prs?.[0];
				const time = formatTimeTerse(session.lastInteractionAt ?? session.lastUserMessageAt ?? session.lastEventAt);
				return (
					<li key={session.id}>
						<Pressable
							className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "relative flex w-full min-w-0 items-center gap-2.5 text-sm focus-visible:ring-2 focus-visible:ring-ring/60", framed ? "min-h-10 px-3" : "min-h-8 rounded-md px-1.5")}
							onClick={() => open(session.id, view)}
						>
							<NavRowHighlight />
							<span aria-hidden="true" className={cn("relative size-2 shrink-0 rounded-full", dot.className, dot.breathe && "animate-pulse motion-reduce:animate-none")} />
							<span className="relative min-w-0 flex-1 truncate text-foreground">{sessionTitle(session)}</span>
							{/* In words too, not only the dot's colour. */}
							<span className="relative shrink-0 text-xs text-muted-foreground">{status}</span>
							{pr ? <span className="relative shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">#{pr.number}</span> : null}
							{time ? <span className="relative shrink-0 text-xs tabular-nums text-muted-foreground">{time}</span> : null}
						</Pressable>
					</li>
				);
			})}
		</ul>
	);
}
