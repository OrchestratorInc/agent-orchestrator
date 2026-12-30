import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { apiErrorMessage } from "../../lib/api-client";
import { ORCHESTRATOR_OBJECTIVE_MAX_LENGTH, useSetOrchestratorIdentity, type OrchestratorTarget } from "../../hooks/useProjectBot";
import { ConfirmDialog } from "../ConfirmDialog";
import { InstructionsField } from "../ProjectInstructionsSettings";
import { Button } from "../ui/button";

type IdentityInput = components["schemas"]["SetOrchestratorIdentityInput"];
type Identity = { objective?: string; objectiveRules?: string };
type Saved = { objective: string; rules: string };

/** The daemon's cap on objective rules, in UTF-8 bytes, shared with Cloud. */
const OBJECTIVE_RULES_MAX_BYTES = 8 * 1024;

const tooLong = (text: string, max: number) => new TextEncoder().encode(text.trim()).length > max;

function savedFrom(identity: Identity | undefined): Saved {
	return { objective: identity?.objective ?? "", rules: identity?.objectiveRules ?? "" };
}

/**
 * The orchestrator's objective and how it works toward it, on its General page. Saving goes through the identity
 * route of the daemon or Cloud the orchestrator lives on, which owns what a change does: a new objective clears its
 * rules.
 */
export function OrchestratorObjectiveSettings({ projectId, target, identity, editsRules = true, onSaved }: {
	projectId: string;
	target: OrchestratorTarget;
	identity?: Identity;
	/** False for a control plane that does not take objective rules yet. */
	editsRules?: boolean;
	onSaved?: (project: unknown) => void;
}) {
	const { t } = useTranslation();
	const write = useSetOrchestratorIdentity(projectId, target);
	const [saved, setSaved] = useState(() => savedFrom(identity));
	const [editing, setEditing] = useState(false);
	const [confirmClear, setConfirmClear] = useState(false);
	const [error, setError] = useState<string>();
	const [objective, setObjective] = useState("");
	const [rules, setRules] = useState("");
	const upstreamKey = JSON.stringify(savedFrom(identity));
	const seenUpstream = useRef(upstreamKey);
	useEffect(() => {
		if (editing || write.isPending || seenUpstream.current === upstreamKey) return;
		seenUpstream.current = upstreamKey;
		setSaved(JSON.parse(upstreamKey) as Saved);
	}, [editing, upstreamKey, write.isPending]);

	const objectiveText = objective.trim();
	const objectiveChanged = objectiveText !== saved.objective.trim();
	const rulesChanged = editsRules && objectiveText !== "" && rules.trim() !== saved.rules.trim();
	const objectiveInvalid = tooLong(objective, ORCHESTRATOR_OBJECTIVE_MAX_LENGTH);
	const rulesInvalid = rulesChanged && tooLong(rules, OBJECTIVE_RULES_MAX_BYTES);
	const dirty = objectiveChanged || rulesChanged;

	const startEditing = () => {
		setObjective(saved.objective);
		setRules(saved.rules);
		setError(undefined);
		setEditing(true);
	};
	const persist = async (body: IdentityInput) => {
		setError(undefined);
		try {
			const result = await write.mutateAsync(body) as { project?: { identity?: Identity } } | undefined;
			const next = result?.project?.identity ? savedFrom(result.project.identity) : {
				objective: body.objective ?? saved.objective,
				rules: body.objectiveRules ?? (body.objective !== undefined && body.objective !== saved.objective ? "" : saved.rules),
			};
			setSaved(next);
			setEditing(false);
			onSaved?.(result?.project);
			return true;
		} catch (cause) {
			setError(apiErrorMessage(cause, t("settings.project.saveFailed")));
			return false;
		}
	};
	const save = () => {
		if (!dirty || objectiveInvalid || rulesInvalid || write.isPending) return;
		if (objectiveText === "" && saved.objective !== "") {
			setError(undefined);
			setConfirmClear(true);
			return;
		}
		const body: IdentityInput = {};
		if (objectiveChanged) body.objective = objectiveText;
		if (rulesChanged) body.objectiveRules = rules.trim();
		void persist(body);
	};
	const clear = async () => {
		if (await persist({ objective: "" })) setConfirmClear(false);
	};

	const objectiveHint = <p>{t("settings.orchestrator.objectiveHint")}</p>;
	const rulesHint = <p>{t("settings.orchestrator.objectiveRulesHint")}</p>;

	const clearDialog = <ConfirmDialog
		open={confirmClear}
		title={t("settings.orchestrator.objectiveClearTitle")}
		description={t("settings.orchestrator.objectiveClearDescription")}
		confirmLabel={t("settings.orchestrator.objectiveClear")}
		destructive
		busy={write.isPending}
		busyLabel={t("settings.project.saving")}
		error={confirmClear ? error : undefined}
		onConfirm={() => void clear()}
		onOpenChange={setConfirmClear}
	/>;

	if (!editing) {
		return <>
			<InstructionsField htmlFor="orchestratorObjective" label={t("settings.orchestrator.objective")} hint={objectiveHint}>
				<div className="flex w-full flex-col gap-3">
					{saved.objective
						? <p id="orchestratorObjective" className="whitespace-pre-wrap text-sm text-foreground">{saved.objective}</p>
						: <p id="orchestratorObjective" className="text-sm text-muted-foreground">{t("settings.orchestrator.objectiveNone")}</p>}
					<div className="flex flex-wrap items-center gap-2">
						<Button type="button" size="sm" variant="secondary" onClick={startEditing}>
							{t(saved.objective ? "settings.orchestrator.objectiveEdit" : "settings.orchestrator.objectiveSet")}
						</Button>
						{saved.objective ? <Button type="button" size="sm" variant="destructive-ghost" onClick={() => { setError(undefined); setConfirmClear(true); }}>{t("settings.orchestrator.objectiveClear")}</Button> : null}
					</div>
				</div>
			</InstructionsField>
			{saved.objective ? <InstructionsField htmlFor="orchestratorObjectiveRules" label={t("settings.orchestrator.objectiveRules")} hint={rulesHint}>
				<div className="max-h-72 w-full overflow-y-auto">
					{saved.rules
						? <p id="orchestratorObjectiveRules" className="whitespace-pre-wrap text-sm text-foreground">{saved.rules}</p>
						: <p id="orchestratorObjectiveRules" className="text-sm text-muted-foreground">{t("settings.orchestrator.objectiveRulesNone")}</p>}
				</div>
			</InstructionsField> : null}
			{error && !confirmClear ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{error}</p> : null}
			{clearDialog}
		</>;
	}

	return <>
		<InstructionsField htmlFor="orchestratorObjective" label={t("settings.orchestrator.objective")} hint={objectiveHint}>
			<div className="flex w-full flex-col gap-3">
				<textarea
					id="orchestratorObjective"
					className="settings-field-control min-h-28 w-full px-4 py-3 text-sm"
					disabled={write.isPending}
					aria-invalid={objectiveInvalid || undefined}
					placeholder={t("projectBots.objective.placeholder")}
					value={objective}
					onChange={(event) => setObjective(event.target.value)}
				/>
			</div>
		</InstructionsField>
		{objectiveInvalid ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{t("settings.orchestrator.objectiveTooLong")}</p> : null}
		{objectiveText !== "" ? <InstructionsField htmlFor="orchestratorObjectiveRules" label={t("settings.orchestrator.objectiveRules")} hint={rulesHint}>
			{editsRules
				? <textarea
					id="orchestratorObjectiveRules"
					className="settings-field-control min-h-40 w-full px-4 py-3 text-sm"
					disabled={write.isPending}
					aria-invalid={rulesInvalid || undefined}
					placeholder={t("settings.orchestrator.objectiveRulesPlaceholder")}
					value={rules}
					onChange={(event) => setRules(event.target.value)}
				/>
				: <p id="orchestratorObjectiveRules" className="max-h-72 w-full overflow-y-auto whitespace-pre-wrap text-sm text-muted-foreground">{saved.rules || t("settings.orchestrator.objectiveRulesNone")}</p>}
		</InstructionsField> : null}
		{objectiveChanged && !rulesChanged && saved.objective !== "" ? <p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("settings.orchestrator.objectiveRulesReset")}</p> : null}
		{rulesInvalid ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{t("settings.orchestrator.objectiveRulesTooLong")}</p> : null}
		{error && !confirmClear ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{error}</p> : null}
		{clearDialog}
		<div className="flex justify-end gap-2 px-(--settings-row-inset)">
			<Button type="button" size="sm" variant="secondary" disabled={write.isPending} onClick={() => { setEditing(false); setError(undefined); }}>{t("confirm.cancel")}</Button>
			<Button type="button" size="sm" variant="primary" loading={write.isPending} loadingLabel={t("settings.project.saving")} disabled={!dirty || objectiveInvalid || rulesInvalid} onClick={save}>
				{t("settings.orchestrator.objectiveSave")}
			</Button>
		</div>
	</>;
}
