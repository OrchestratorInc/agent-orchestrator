import { useTranslation } from "react-i18next";
import type { PendingApproval } from "../../lib/approvals";

export function WorkerSpawnDetails({ worker }: { worker: PendingApproval["worker"] }) {
	const { t } = useTranslation();
	if (!worker) return null;
	const settings = [
		[t("inspector.session"), worker.parentSessionId],
		[t("newTask.project"), worker.projectId],
		[t("automations.field.name"), worker.displayName],
		[t("approvals.workerHarness"), worker.harness],
		[t("remote.interface"), worker.mode],
		[t("settings.cloudProject.permissions"), worker.permissions],
		[t("newTask.model"), worker.model || t("agentSwitch.defaultModel")],
		[t("agentSwitch.effort"), worker.effort || t("agentSwitch.defaultModel")],
		[t("inspector.branch"), worker.branch],
		[t("approvals.workerBaseBranch"), worker.baseBranch],
	];
	return (
		<div className="my-2 max-h-52 overflow-auto text-xs text-foreground" tabIndex={0} aria-label={t("approvals.category.worker-spawn")}>
			<dl>
				{settings.filter(([, value]) => value).map(([label, value]) => (
					<div key={label} className="flex gap-2">
						<dt className="shrink-0 text-muted-foreground">{label}</dt>
						<dd className="break-all">{value}</dd>
					</div>
				))}
				<dt className="mt-2 text-muted-foreground">{t("automations.field.prompt")}</dt>
				<dd className="whitespace-pre-wrap break-words">{worker.prompt}</dd>
			</dl>
		</div>
	);
}
