import { ProjectSettingsSection } from "@aoagents/product-ui";
import { useTranslation } from "react-i18next";
import { useProjectRepos, type OrchestratorTarget } from "../../hooks/useProjectBot";
import type { WorkspaceSummary } from "../../types/workspace";
import { BotReposSection } from "../bots/BotPanel";
import { BotOpsProvider, projectRepoView, useProjectBotOps, type BotView } from "../bots/bot-ops";
import { Button } from "../ui/button";

/**
 * Orchestrator V2 settings: the orchestrator's repositories, listed, added and
 * removed with the same controls as its panel.
 */
export function OrchestratorReposSettings({ workspace, name, color, target = {} }: {
	workspace: WorkspaceSummary;
	name: string;
	color?: string;
	target?: OrchestratorTarget;
}) {
	const { t } = useTranslation();
	const ops = useProjectBotOps(workspace, target, undefined, undefined, { routines: false });
	const repos = useProjectRepos(workspace.id, target);
	const view: BotView = {
		id: target.hostId ? `${target.hostId}:${workspace.id}` : workspace.id,
		name,
		color: color ?? "",
		orchestrator: true,
		repos: (repos.data ?? []).map(projectRepoView),
	};
	return (
		<ProjectSettingsSection large title={t("settings.project.repositories")}>
			{repos.data ? (
				// Neither Enter in a repository field nor the clone dialog's own form, which
				// reaches here through React's tree, may submit the settings form around them.
				<div
					onKeyDown={(event) => { if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.currentTarget.contains(event.target)) event.preventDefault(); }}
					onSubmit={(event) => event.stopPropagation()}
				>
					<BotOpsProvider ops={ops}>
						<BotReposSection bot={view} hideTitle grouped />
					</BotOpsProvider>
				</div>
			) : repos.isError ? (
				<div role="alert" className="flex items-center gap-2 px-(--settings-row-inset) text-control text-error">
					<span className="min-w-0">{t("bots.repos.loadFailed")}</span>
					<Button type="button" variant="ghost" size="xs" loading={repos.isFetching} onClick={() => void repos.refetch()}>{t("notify.retry")}</Button>
				</div>
			) : (
				<p role="status" className="px-(--settings-row-inset) text-control text-settings-muted">{t("firstRun.reposLoading")}</p>
			)}
		</ProjectSettingsSection>
	);
}
