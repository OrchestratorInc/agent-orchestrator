import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { components } from "../../api/schema";
import { Checkbox } from "./ui/checkbox";
import { Label } from "./ui/label";

export type MoveFitness = components["schemas"]["MoveFitness"];
type MoveFitnessFinding = components["schemas"]["MoveFitnessFinding"];

const SHOWN_SAMPLES = 3;

/** The paths, names or hosts a finding rests on, a few at most. */
function findingItems(finding: MoveFitnessFinding, t: TFunction): string {
	const samples = finding.evidence.map((evidence) => evidence.sample);
	const shown = samples.slice(0, SHOWN_SAMPLES).join(", ");
	return samples.length > SHOWN_SAMPLES ? t("move.fitness.more", { items: shown, extra: samples.length - SHOWN_SAMPLES }) : shown;
}

/** A check that found something that would break in the cloud: moving it takes an explicit Move anyway. */
export function fitnessBlocks(fitness: MoveFitness | undefined): boolean {
	return fitness?.verdict === "block";
}

/**
 * Stays on this computer: what a session needs that a move leaves behind,
 * from the daemon's check, each with what to do about it. Compact rows (the
 * batch dialog) leave the remedies out.
 */
export function MoveStaysHere({ fitness, compact = false }: { fitness?: MoveFitness; compact?: boolean }) {
	const { t } = useTranslation();
	if (!fitness || fitness.findings.length === 0) return null;
	return (
		<section aria-label={t("move.fitness.title")} data-testid="move-stays-here" data-fitness={fitness.verdict} className={compact ? "text-xs" : undefined}>
			{compact ? null : <p className="font-medium text-foreground">{t("move.fitness.title")}</p>}
			<ul className={compact ? "flex flex-col gap-0.5" : "mt-1 flex flex-col gap-1.5"}>
				{fitness.findings.map((finding) => (
					<li key={finding.code} data-finding={finding.code} data-severity={finding.severity}>
						<span className={finding.severity === "block" ? "text-warning" : "text-foreground"}>
							{t(`move.fitness.${finding.code}`, { items: findingItems(finding, t), defaultValue: finding.summary })}
						</span>
						{compact ? null : (
							<span className="block text-xs text-muted-foreground">{t(`move.fitness.remedy.${finding.code}`, { defaultValue: finding.remedy })}</span>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}

/** The explicit Move anyway a move of a session that needs this computer waits for. */
export function MoveAnyway({ checked, onCheckedChange, several = false }: { checked: boolean; onCheckedChange: (checked: boolean) => void; several?: boolean }) {
	const { t } = useTranslation();
	const id = useId();
	return (
		<div className="flex items-center gap-2 text-foreground" data-testid="move-anyway">
			<Checkbox id={id} checked={checked} onCheckedChange={(value) => onCheckedChange(value === true)} />
			<Label htmlFor={id}>{several ? t("move.fitness.confirmSeveral") : t("move.fitness.confirm")}</Label>
		</div>
	);
}
