import { Button } from "../ui/button";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, useBotSessions } from "../../hooks/useBots";
import { BOT_ROLE_LABEL_KEYS, botRoleOf } from "../../lib/bot-role";

export type BotPanelSection = "sessions" | "repos" | "role";

function Row({ label, count, onClick, children }: { label: string; count?: number; onClick: () => void; children: ReactNode }) {
	return (
		<Button
			type="button"
			variant="ghost"
			size="none"
			onClick={onClick}
			className="flex w-full min-w-0 flex-col items-stretch justify-start gap-0.5 whitespace-normal rounded-lg px-2.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring/60"
		>
			<span className="flex items-center gap-1 text-xs text-muted-foreground">
				{label}
				{count ? <span className="tabular-nums">{count}</span> : null}
			</span>
			<span className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">{children}</span>
		</Button>
	);
}

/**
 * A bot's short overview, floating at the right of its chat: its sessions at a
 * glance, its repos (or, with none, a prompt to add one, in the colour of
 * anything waiting on the user) and its role, one line each. Any line opens
 * the full details panel at that section. The header's overview button hides it.
 */
export function BotOverviewCard({ bot, onOpen }: { bot: Bot; onOpen: (section: BotPanelSection) => void }) {
	const { t } = useTranslation();
	const { data: sessions = [] } = useBotSessions(bot.id, bot.homeSessionId);
	const { role, detail } = botRoleOf(bot);
	const roleLabel = role === "custom" ? detail : role ? t(BOT_ROLE_LABEL_KEYS[role]) : "";
	const roleDetail = role && role !== "custom" ? detail : "";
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
			<Row label={t("bots.repos.title")} onClick={() => onOpen("repos")}>
				{bot.repos.length ? (
					<span className="truncate text-xs" title={bot.repos.map((repo) => repo.path).join("\n")}>{bot.repos.map((repo) => repo.name).join(", ")}</span>
				) : (
					<span className="truncate text-status-needs-you">{t("bots.repos.noneShort")}</span>
				)}
			</Row>
			{roleLabel ? (
				<Row label={t("bots.overview.role")} onClick={() => onOpen("role")}>
					<span className="flex min-w-0 flex-col">
						<span className="truncate">{roleLabel}</span>
						{roleDetail ? <span className="line-clamp-2 text-xs text-muted-foreground">{roleDetail}</span> : null}
					</span>
				</Row>
			) : null}
		</section>
	);
}
