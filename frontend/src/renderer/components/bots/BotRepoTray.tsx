import { Folder, Plus, X } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, useReplaceBotRepos } from "../../hooks/useBots";
import { Button } from "../ui/button";
import { BotRepoAdder } from "./BotRepoAdder";
import { useBotRepoAdd } from "./BotRepoSetup";

/**
 * The repos under the composer on a bot's first page: each repo with a remove
 * button, then "+ Repo" with the same folder and clone choices as the panel.
 * Every change saves to the bot at once; a folder that isn't a Git repo on a
 * remote yet gets a setup card below the row and joins once it's set up.
 */
export function BotRepoTray({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const replace = useReplaceBotRepos();
	const setRepos = (repos: ReturnType<typeof botRepoInputs>) => replace.mutateAsync({ botId: bot.id, repos });
	const adding = useBotRepoAdd(bot, setRepos);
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
				disabled={replace.isPending || adding.settingUp}
				existingPaths={bot.repos.map((repo) => repo.path)}
				onAdd={adding.add}
				trigger={
					<Button type="button" variant="quiet" size="xs" className="text-muted-foreground">
						<Plus aria-hidden="true" />
						{t("bots.repos.trayAdd")}
					</Button>
				}
			/>
			{adding.element ? <div className="basis-full pt-1">{adding.element}</div> : null}
		</div>
	);
}
