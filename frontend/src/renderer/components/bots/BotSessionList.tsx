import { getDisplayStatusLabel, NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "@aoagents/product-ui";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { formatTimeTerse } from "../../lib/format-time";
import { getSessionStatusDotView } from "../../lib/session-presentation";
import { cn } from "../../lib/utils";
import { Pressable } from "../ui/pressable";
import { useBotOps } from "./bot-ops";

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
	const { data: sessions, isLoading, failed } = useBotOps().sessions;
	if (isLoading) return <p className="text-sm text-muted-foreground">{t("bots.sessions.loading")}</p>;
	if (failed) return <p role="alert" className="text-sm text-error">{t("bots.sessions.loadFailed")}</p>;
	if (!sessions?.length) return <p className="text-sm text-muted-foreground">{t("bots.sessions.empty")}</p>;
	return (
		<ul className={framed ? "flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-card" : "-mx-1.5 flex flex-col"} aria-label={t("bots.sessions.title")}>
			{sessions.map((session) => {
				const dot = getSessionStatusDotView(session, t);
				const status = getDisplayStatusLabel(session.displayStatus ?? "", (key, values) => t(key as never, values));
				const pr = session.prs?.[0];
				const time = formatTimeTerse(session.lastInteractionAt ?? session.lastUserMessageAt ?? session.updatedAt);
				return (
					<li key={session.id}>
						<Pressable
							className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "relative flex w-full min-w-0 items-center gap-2.5 text-sm focus-visible:ring-2 focus-visible:ring-ring/60", framed ? "min-h-10 px-3" : "min-h-8 rounded-md px-1.5")}
							onClick={() => void navigate({ to: "/sessions/$sessionId", params: { sessionId: session.id } })}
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
		</ul>
	);
}
