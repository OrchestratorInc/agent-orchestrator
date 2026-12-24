import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { RunsOnChoices } from "../../hooks/useRunsOn";
import { placeOf, RUNS_ON_CLOUD, RUNS_ON_COMPUTER } from "../../lib/runs-on";
import { useUiStore } from "../../stores/ui-store";
import { newestActiveOrchestrator } from "../../types/workspace";
import { useCombinePair } from "../../hooks/useCombineOrchestrators";
import { CombineDialog } from "../CombineOrchestrators";
import { useRunsOnLabel, WorkersRunOnMenu } from "../RunsOnPicker";
import { SettingsOptionMenu } from "../settings/SettingsOptionMenu";
import { Button } from "../ui/button";
import { useBotOps } from "./bot-ops";

/** Where an orchestrator's new workers run, for one whose work may run in several places. */
export function RunsOnSection({ runsOn }: { runsOn: RunsOnChoices }) {
	const { t } = useTranslation();
	const ops = useBotOps();
	const openMoveSession = useUiStore((state) => state.openMoveSession);
	const home = placeOf(runsOn.home);
	const orchestrator = newestActiveOrchestrator(runsOn.home.sessions);
	// An orchestrator moves between its own computer and Cloud, also to a computer that has no project of it yet.
	const label = useRunsOnLabel();
	const places = [RUNS_ON_COMPUTER, RUNS_ON_CLOUD].flatMap((id) => {
		const option = runsOn.options.find((candidate) => candidate.id === id) ?? (home === RUNS_ON_CLOUD ? { id, kind: "computer" as const } : undefined);
		return option ? [{ value: id, label: label(option) }] : [];
	});
	const movable = home === RUNS_ON_CLOUD || home === RUNS_ON_COMPUTER;
	const pair = useCombinePair(runsOn.home);
	const [combining, setCombining] = useState(false);
	return (
		<section id="bot-panel-runs-on" className="flex flex-col gap-2" aria-label={t("runsOn.title")}>
			<h3 className="flex min-h-7 items-center text-xs font-medium text-muted-foreground">{t("runsOn.title")}</h3>
			<div className="overflow-hidden rounded-xl bg-card">
				{orchestrator && movable ? (
					<div className="flex min-h-10 items-center justify-between gap-3 border-border py-1.5 pr-1.5 pl-3 not-last:border-b">
						<span className="min-w-0 text-sm text-foreground">{t("runsOn.orchestrator")}</span>
						<SettingsOptionMenu
							aria-label={t("runsOn.orchestrator")}
							value={home}
							options={places}
							onChange={(place) => {
								// The dialog says what moves; the place changes once it has.
								if (place !== home) openMoveSession(orchestrator);
							}}
							disabled={places.length < 2 || orchestrator.moveStarted !== undefined}
							menuClassName="w-56"
							triggerClassName="max-w-3/5 shrink-0"
						/>
					</div>
				) : null}
				{pair ? (
					<div className="flex min-h-10 items-center justify-between gap-3 border-border py-1.5 pr-1.5 pl-3 not-last:border-b">
						<span className="min-w-0 text-sm text-foreground">{t("combine.also", { place: t(home === RUNS_ON_CLOUD ? "remote.thisComputer" : "shell.cloudProjectBadge") })}</span>
						<Button size="sm" variant="secondary" onClick={() => setCombining(true)}>{t("combine.open")}</Button>
					</div>
				) : null}
				{runsOn.options.length > 1 ? (
					<div className="flex min-h-10 items-center justify-between gap-3 py-1.5 pr-1.5 pl-3">
						<span className="min-w-0 text-sm text-foreground">{t("runsOn.setting")}</span>
						<WorkersRunOnMenu choices={runsOn} disabled={ops.updating} onChange={(workersRunOn) => ops.update({ workersRunOn })} />
					</div>
				) : null}
			</div>
			{runsOn.options.length > 1 ? <p className="px-1 text-xs text-muted-foreground">{t(runsOn.setting ? "runsOn.settingNote" : "runsOn.autoNote")}</p> : null}
			{pair && combining ? <CombineDialog pair={pair} onClose={() => setCombining(false)} /> : null}
		</section>
	);
}
