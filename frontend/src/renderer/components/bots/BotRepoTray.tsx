import { Folder, Plus, X } from "@/components/app-icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { apiErrorMessage } from "../../lib/api-client";
import { Button } from "../ui/button";
import { BotRepoAdder } from "./BotRepoAdder";
import { CloudRepoAddRow } from "./CloudRepoSources";
import { useBotRepoAdd } from "./BotRepoSetup";
import { type BotView, useBotOps } from "./bot-ops";

/**
 * The repos under the composer on a bot's first page: each repo with a remove
 * button, then "+ Repo" with the same folder and clone choices as the panel.
 * Every change saves to the bot at once; a folder that isn't a Git repo on a
 * remote yet gets a setup card below the row and joins once it's set up. A
 * removal that is refused (a Setup step still runs in that repo, say) says
 * why below the row.
 */
export function BotRepoTray({ bot }: { bot: BotView }) {
	const { t } = useTranslation();
	const ops = useBotOps();
	const adding = useBotRepoAdd(bot, ops.saveRepos);
	const [removeError, setRemoveError] = useState<unknown>();
	const trayTrigger = (
		<Button type="button" variant="quiet" size="xs" className="text-muted-foreground">
			<Plus aria-hidden="true" />
			{t("bots.repos.trayAdd")}
		</Button>
	);
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label={t("bots.repos.title")}>
			{bot.repos.map((repo) => (
				<span key={repo.id} className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md pl-2 text-sm text-foreground">
					<Folder aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
					<span className="truncate text-xs" title={repo.path}>{repo.name}</span>
					<Button
						type="button"
						variant="quiet"
						size="icon-xs"
						aria-label={t("bots.repos.remove", { name: repo.name })}
						disabled={ops.savingRepos}
						onClick={() => {
							setRemoveError(undefined);
							void ops.saveRepos(bot.repos.filter((item) => item.id !== repo.id).map((item) => item.path)).catch(setRemoveError);
						}}
					>
						<X aria-hidden="true" />
					</Button>
				</span>
			))}
			{removeError ? (
				<p role="alert" className="basis-full px-1 text-xs text-error">
					{apiErrorMessage(removeError, t("bots.saveFailed"))}
				</p>
			) : null}
			{ops.repoKind === "github" ? (
				// A cloud orchestrator's repos are GitHub repositories: From GitHub, or a folder that joins as one.
				<CloudRepoAddRow bot={bot} saveRepos={ops.saveRepos} cloudOrgId={ops.cloudOrgId} disabled={ops.savingRepos} trigger={trayTrigger} cardClassName="basis-full pt-1" />
			) : (
				<>
					<BotRepoAdder
						orchestrator={bot.orchestrator}
						disabled={ops.savingRepos || adding.settingUp}
						existingPaths={bot.repos.map((repo) => repo.path)}
						onAdd={adding.add}
						trigger={trayTrigger}
					/>
					{adding.element ? <div className="basis-full pt-1">{adding.element}</div> : null}
				</>
			)}
		</div>
	);
}
