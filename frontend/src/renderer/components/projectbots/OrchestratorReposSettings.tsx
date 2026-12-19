import { ProjectSettingsSection } from "@aoagents/product-ui";
import { useTranslation } from "react-i18next";
import { useProjectRepos, type OrchestratorTarget } from "../../hooks/useProjectBot";
import type { WorkspaceSummary } from "../../types/workspace";
import { BotReposSection } from "../bots/BotPanel";
import { BotOpsProvider, useProjectBotOps, type BotView } from "../bots/bot-ops";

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
	const repos = useProjectRepos(workspace.id, target).data ?? [];
	const view: BotView = {
		id: target.hostId ? `${target.hostId}:${workspace.id}` : workspace.id,
		name,
		color: color ?? "",
		orchestrator: true,
		repos: repos.map((repo) => ({ id: repo.name, name: repo.name, path: repo.sourcePath || repo.relativePath })),
	};
	return (
		<ProjectSettingsSection title={t("settings.project.repositories")}>
			<BotOpsProvider ops={ops}>
				<BotReposSection bot={view} hideTitle grouped />
			</BotOpsProvider>
		</ProjectSettingsSection>
	);
}
