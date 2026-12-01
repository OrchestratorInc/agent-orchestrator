import { ChevronRight } from "@/components/app-icons";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, useBotSessions } from "../../hooks/useBots";
import { toWorkspaceSession } from "../../hooks/useWorkspaceQuery";
import { getSessionStatusDotView } from "../../lib/session-presentation";
import { cn } from "../../lib/utils";
import { STANDALONE_WORKSPACE_ID } from "../../types/workspace";

export type BotPanelSection = "sessions" | "repos" | "objective";

/** How many session dots the card shows before it stops. */
const MAX_DOTS = 6;

function Row({ label, count, onClick, children }: { label: string; count?: number; onClick: () => void; children: ReactNode }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="group/overview-row relative flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/60"
		>
			<span className="flex items-center gap-1 text-xs text-muted-foreground">
				{label}
				{count ? <span className="tabular-nums">{count}</span> : null}
				<ChevronRight aria-hidden="true" className="ml-auto size-3.5 opacity-0 group-hover/overview-row:opacity-100 group-focus-visible/overview-row:opacity-100" />
			</span>
			<span className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">{children}</span>
		</button>
	);
}

/** Whether the overview has anything to show: lines with nothing in them are left out. */
export function botOverviewHasContent(bot: Bot, sessionCount: number): boolean {
	return sessionCount > 0 || bot.repos.length > 0 || Boolean(bot.objective?.trim());
}

/**
 * A bot's short overview, floating at the right of its chat: its sessions at a
 * glance, its repos and its objective, one line each, each only when there is
 * something to show. Any line opens the full details panel at that section.
 * The header's overview button hides it.
 */
export function BotOverviewCard({ bot, onOpen }: { bot: Bot; onOpen: (section: BotPanelSection) => void }) {
	const { t } = useTranslation();
	const { data: sessions = [] } = useBotSessions(bot.id, bot.homeSessionId);
	const objective = bot.objective?.trim() ?? "";
	if (!botOverviewHasContent(bot, sessions.length)) return null;
	const dots = sessions.slice(0, MAX_DOTS).map((session) => getSessionStatusDotView(toWorkspaceSession(session, { id: STANDALONE_WORKSPACE_ID, name: "" }), t));
	return (
		<section
			aria-label={t("bots.overview.title")}
			className="flex w-full flex-col divide-y divide-border rounded-xl border border-(--color-border-overlay) bg-overlay p-1 shadow-(--shadow-popover)"
		>
			{sessions.length ? (
				<Row label={t("bots.sessions.title")} count={sessions.length} onClick={() => onOpen("sessions")}>
					<span aria-hidden="true" className="flex items-center gap-1">
						{dots.map((dot, index) => <span key={index} className={cn("size-2 shrink-0 rounded-full", dot.className)} />)}
					</span>
					<span className="truncate">{t("bots.overview.sessions", { count: sessions.length })}</span>
				</Row>
			) : null}
			{bot.repos.length ? (
				<Row label={t("bots.repos.title")} onClick={() => onOpen("repos")}>
					<span className="truncate font-mono text-xs" title={bot.repos.map((repo) => repo.path).join("\n")}>{bot.repos.map((repo) => repo.name).join(", ")}</span>
				</Row>
			) : null}
			{objective ? (
				<Row label={t("bots.objective")} onClick={() => onOpen("objective")}>
					<span className="line-clamp-2">{objective}</span>
				</Row>
			) : null}
		</section>
	);
}
