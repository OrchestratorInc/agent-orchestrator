import { ProjectSettingsSection } from "@aoagents/product-ui";
import { useTranslation } from "react-i18next";
import { Clock, Eye, Trash2 } from "@/components/app-icons";
import { type OrchestratorFollowUp, useOrchestratorFollowUps } from "../../hooks/useOrchestratorFollowUps";
import type { OrchestratorTarget } from "../../hooks/useProjectBot";
import type { MessageKey } from "../../i18n";
import { apiErrorMessage } from "../../lib/api-client";
import type { WorkspaceSession } from "../../types/workspace";
import { followUpCondition, followUpTimeText, isReminder } from "../bots/OrchestratorFollowUpLine";
import { SettingsRow } from "../settings/SettingsRow";
import { Button } from "../ui/button";

function kindKey(f: OrchestratorFollowUp): MessageKey {
	if (isReminder(f)) return "followUps.kind.reminder";
	return f.target === "pr" ? "followUps.kind.prWatch" : "followUps.kind.watch";
}

/** Orchestrator V2 settings: the reminders and watches its orchestrator set up, each with a way to remove it. */
export function OrchestratorFollowUpsSettings({ projectId, target = {}, sessions = [] }: {
	projectId: string;
	target?: OrchestratorTarget;
	sessions?: readonly WorkspaceSession[];
}) {
	const { t, i18n } = useTranslation();
	const followUps = useOrchestratorFollowUps(projectId, target);
	const open = followUps.data?.filter((f) => f.status === "open");
	const targetText = (f: OrchestratorFollowUp) => {
		if (f.target === "pr") return f.pr ?? "";
		if (f.target === "user" && !isReminder(f)) return t("followUps.you");
		if (f.workerSessionId && !isReminder(f)) return sessions.find((session) => session.id === f.workerSessionId)?.title || t("followUps.aWorker");
		return f.instruction;
	};
	const timeText = (f: OrchestratorFollowUp) => {
		if (isReminder(f) && f.dueAt) return followUpTimeText(f.dueAt, i18n.language);
		const condition = followUpCondition(f, t);
		return f.dueAt ? t("followUps.until", { condition, time: followUpTimeText(f.dueAt, i18n.language) }) : condition;
	};
	if (!followUps.available) return null;
	return (
		<ProjectSettingsSection title={t("followUps.settings.title")} grouped={Boolean(open?.length)}>
			{open?.length ? open.map((f) => (
				<SettingsRow
					key={f.id}
					icon={isReminder(f) ? Clock : Eye}
					data-follow-up-row={f.id}
					label={<span className="flex min-w-0 items-baseline gap-1.5"><span className="shrink-0">{t(kindKey(f))}</span><span aria-hidden="true" className="text-muted-foreground">·</span><span className="min-w-0 truncate" title={targetText(f)}>{targetText(f)}</span></span>}
					description={<span title={f.instruction}>{timeText(f)}</span>}
				>
					{followUps.cancel ? (
						<Button
							type="button"
							variant="destructive-ghost"
							size="icon-xs"
							aria-label={t("followUps.settings.remove", { what: targetText(f) })}
							title={t("followUps.settings.removeShort")}
							loading={followUps.canceling.includes(f.id)}
							onClick={() => followUps.cancel?.(f.id)}
						>
							<Trash2 className="size-icon-sm" />
						</Button>
					) : null}
				</SettingsRow>
			)) : followUps.failed ? (
				<div role="alert" className="flex items-center gap-2 px-(--settings-row-inset) text-control text-error">
					<span className="min-w-0">{t("followUps.settings.loadFailed")}</span>
					<Button type="button" variant="ghost" size="xs" onClick={() => void followUps.refetch()}>{t("notify.retry")}</Button>
				</div>
			) : (
				<p className="px-(--settings-row-inset) text-control text-settings-muted">{followUps.data ? t("followUps.settings.empty") : t("followUps.settings.loading")}</p>
			)}
			{followUps.cancelError ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{apiErrorMessage(followUps.cancelError, t("followUps.settings.removeFailed"))}</p> : null}
		</ProjectSettingsSection>
	);
}
