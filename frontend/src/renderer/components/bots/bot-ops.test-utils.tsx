import type { ReactNode } from "react";
import type { WorkspaceSession } from "../../types/workspace";
import { type BotOps, BotOpsProvider, type BotRecentRepo } from "./bot-ops";

type TestBot = { id: string; repos: { name: string; path: string }[] };

/**
 * Bot operations for a screen under test: saving repos calls `saveRepos` with
 * the bot's id and the whole list (each kept repo by its name, a new one by
 * path), and `update` with the bot's id and the change.
 */
export function TestBotOps({ bot, saveRepos = async () => undefined, update = () => undefined, sessions, failed, recentRepos = [], host, children }: {
	bot: TestBot;
	saveRepos?: (input: { botId: string; repos: { name?: string; path: string }[] }) => Promise<unknown>;
	update?: (input: { botId: string; name?: string; color?: string; workersRunOn?: string }) => void;
	sessions?: WorkspaceSession[];
	failed?: boolean;
	recentRepos?: BotRecentRepo[];
	host?: BotOps["host"];
	children: ReactNode;
}) {
	const ops: BotOps = {
		saveRepos: (paths) => saveRepos({
			botId: bot.id,
			repos: paths.map((path) => {
				const kept = bot.repos.find((repo) => repo.path === path);
				return kept ? { name: kept.name, path } : { path };
			}),
		}),
		savingRepos: false,
		reposError: null,
		update: (patch) => update({ botId: bot.id, ...patch }),
		updating: false,
		updateError: null,
		recentRepos,
		host,
		sessions: { data: sessions, isLoading: false, failed: Boolean(failed) },
	};
	return <BotOpsProvider ops={ops}>{children}</BotOpsProvider>;
}
