import { useTranslation } from "react-i18next";
import { ORCHESTRATOR_OBJECTIVE_MAX_LENGTH, orchestratorTargetKey, useSetOrchestratorIdentity, type OrchestratorTarget } from "../../hooks/useProjectBot";
import { utf8Bytes } from "../../lib/cloud-project-repos";
import { AutosaveTextField } from "../settings/AutosaveTextField";

type Identity = { objective?: string };

/**
 * The orchestrator's objective, on its General page. Saving goes through the identity route of the daemon or Cloud the
 * orchestrator lives on, which owns what a change does to the rules and pull request watches that came with it.
 */
export function OrchestratorObjectiveSettings({ projectId, target, identity, onSaved, readOnlyMessage }: {
	projectId: string;
	target: OrchestratorTarget;
	identity?: Identity;
	onSaved?: (project: unknown) => void | Promise<void>;
	readOnlyMessage?: string;
}) {
	const { t } = useTranslation();
	const write = useSetOrchestratorIdentity(projectId, target);
	return <AutosaveTextField
		id="orchestratorObjective"
		draftKey={`${orchestratorTargetKey(target)}/${projectId}/objective`}
		label={t("settings.orchestrator.objective")}
		hint={t("settings.orchestrator.objectiveHint")}
		placeholder={t("projectBots.objective.placeholder")}
		value={identity?.objective ?? ""}
		normalize={(text) => text.trim()}
		readOnlyMessage={readOnlyMessage}
		validate={(text) => utf8Bytes(text) > ORCHESTRATOR_OBJECTIVE_MAX_LENGTH ? t("settings.orchestrator.objectiveTooLong") : undefined}
		confirm={(next, saved) => next === "" && saved !== "" ? {
			title: t("settings.orchestrator.objectiveClearTitle"),
			description: t("settings.orchestrator.objectiveClearDescription"),
			confirmLabel: t("settings.orchestrator.objectiveClear"),
		} : undefined}
		save={async (objective) => {
			const result = await write.mutateAsync({ objective }) as { project?: { identity?: Identity } } | undefined;
			await onSaved?.(result?.project);
			return result?.project?.identity ? result.project.identity.objective ?? "" : objective;
		}}
	/>;
}
