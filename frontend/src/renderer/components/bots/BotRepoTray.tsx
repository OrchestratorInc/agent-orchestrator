import { Folder, Plus, X } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, useReplaceBotRepos } from "../../hooks/useBots";
import { Button } from "../ui/button";
import { BotRepoAdder } from "./BotRepoAdder";

/**
 * The repos under the composer on a bot's first page: each repo with a remove
 * button, then "+ Repo" with the same folder and clone choices as the panel.
 * Every change saves to the bot at once.
 */
export function BotRepoTray({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const replace = useReplaceBotRepos();
	const setRepos = (repos: ReturnType<typeof botRepoInputs>) => replace.mutateAsync({ botId: bot.id, repos });
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label={t("bots.repos.title")}>
			{bot.repos.map((repo) => (
				<span key={repo.id} className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md pl-2 text-sm text-foreground">
					<Folder aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
					<span className="truncate font-mono text-xs" title={repo.path}>{repo.name}</span>
					<Button
						type="button"
						variant="quiet"
						size="icon-xs"
						aria-label={t("bots.repos.remove", { name: repo.name })}
						disabled={replace.isPending}
						onClick={() => void setRepos(botRepoInputs(bot.repos.filter((item) => item.id !== repo.id))).catch(() => undefined)}
					>
						<X aria-hidden="true" />
					</Button>
				</span>
			))}
			<BotRepoAdder
				disabled={replace.isPending}
				existingPaths={bot.repos.map((repo) => repo.path)}
				onAdd={(path) => setRepos([...botRepoInputs(bot.repos), { path }])}
				trigger={
					<Button type="button" variant="quiet" size="xs" className="text-muted-foreground">
						<Plus aria-hidden="true" />
						{t("bots.repos.trayAdd")}
					</Button>
				}
			/>
		</div>
	);
}
