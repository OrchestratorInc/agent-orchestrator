import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, useBotSessions } from "../../hooks/useBots";

export type BotPanelSection = "sessions" | "repos" | "objective";

function Row({ label, count, onClick, children }: { label: string; count?: number; onClick: () => void; children: ReactNode }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/60"
		>
			<span className="flex items-center gap-1 text-xs text-muted-foreground">
				{label}
				{count ? <span className="tabular-nums">{count}</span> : null}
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
	return (
		<section
			aria-label={t("bots.overview.title")}
			className="flex w-full flex-col divide-y divide-border rounded-xl border border-(--color-border-overlay) bg-overlay p-1 shadow-(--shadow-popover)"
		>
			{sessions.length ? (
				<Row label={t("bots.sessions.title")} count={sessions.length} onClick={() => onOpen("sessions")}>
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
