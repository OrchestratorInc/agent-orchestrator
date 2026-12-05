import { Plus } from "@/components/app-icons";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, useBotSessions, useReplaceBotRepos } from "../../hooks/useBots";
import { Button } from "../ui/button";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";
import { BotRepoAdder } from "./BotRepoAdder";
import { BotSessionList } from "./BotSessionList";

export type BotPanelSection = "sessions" | "repos";

function Part({ title, count, action, children }: { title: string; count?: number; action?: ReactNode; children: ReactNode }) {
	return (
		<section aria-label={title} className="flex flex-col gap-2 py-3">
			<div className="flex min-h-6 items-center justify-between gap-2">
				<h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
					{title}
					{count ? <span className="tabular-nums">{count}</span> : null}
				</h3>
				{action}
			</div>
			{children}
		</section>
	);
}

/**
 * A bot's short overview, floating at the right of its chat: its repos as chips with + to add one
 * (with none, a prompt to add one, in the colour of anything waiting on the
 * user) and the sessions it started. The header's overview button hides it.
 */
export function BotOverviewCard({ bot }: { bot: Bot; onOpen: (section: BotPanelSection) => void }) {
	const { t } = useTranslation();
	const { data: sessions = [] } = useBotSessions(bot.id, bot.homeSessionId);
	const replace = useReplaceBotRepos();
	return (
		<section
			aria-label={t("bots.overview.title")}
			className="flex w-full flex-col divide-y divide-border rounded-xl border border-(--color-border-overlay) bg-overlay px-3 shadow-(--shadow-popover)"
		>
			<Part
				title={t("bots.repos.title")}
				action={
					<BotRepoAdder
						disabled={replace.isPending}
						existingPaths={bot.repos.map((repo) => repo.path)}
						onAdd={(path) => replace.mutateAsync({ botId: bot.id, repos: [...botRepoInputs(bot.repos), { path }] })}
						trigger={
							<Button variant="quiet" size="icon-xs" aria-label={t("bots.repos.add")} title={t("bots.repos.add")}>
								<Plus aria-hidden="true" />
							</Button>
						}
					/>
				}
			>
				{bot.repos.length ? (
					<ul className="flex flex-wrap gap-1.5">
						{bot.repos.map((repo) => (
							<li key={repo.id} className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg bg-muted px-2 py-1" title={repo.path}>
								<WorkspaceEntryIcon kind="dir" name={repo.name} className="size-3.5" />
								<span className="truncate text-xs text-foreground">{repo.name}</span>
							</li>
						))}
					</ul>
				) : (
					<p className="text-sm text-status-needs-you">{t("bots.repos.noneShort")}</p>
				)}
			</Part>
			{sessions.length ? (
				<Part title={t("bots.sessions.title")} count={sessions.length}>
					<BotSessionList botId={bot.id} homeSessionId={bot.homeSessionId} framed={false} />
				</Part>
			) : null}
		</section>
	);
}
