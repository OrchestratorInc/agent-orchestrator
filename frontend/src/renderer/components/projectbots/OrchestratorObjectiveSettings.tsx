import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import { ORCHESTRATOR_OBJECTIVE_MAX_LENGTH, useSetOrchestratorIdentity, type OrchestratorTarget } from "../../hooks/useProjectBot";
import { ConfirmDialog } from "../ConfirmDialog";
import { InstructionsField, instructionsTextAreaClass } from "../ProjectInstructionsSettings";
import { OrchestratorIdentitySaveContext } from "./OrchestratorLookSettings";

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
 * The orchestrator's objective and how it works toward it, on its General page. Each field saves when focus
 * leaves it, through the identity route of the daemon or Cloud the orchestrator lives on, which owns what a
 * change does: a new objective clears its rules.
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
	const reportSave = useContext(OrchestratorIdentitySaveContext);
	const [saved, setSaved] = useState(() => savedFrom(identity));
	const [objective, setObjective] = useState(saved.objective);
	const [rules, setRules] = useState(saved.rules);
	const [confirmClear, setConfirmClear] = useState(false);
	const [error, setError] = useState<string>();
	const saveQueued = useRef(false);
	const saving = useRef(false);

	const objectiveText = objective.trim();
	const objectiveChanged = objectiveText !== saved.objective.trim();
	const rulesChanged = editsRules && objectiveText !== "" && rules.trim() !== saved.rules.trim();
	const objectiveInvalid = tooLong(objective, ORCHESTRATOR_OBJECTIVE_MAX_LENGTH);
	const rulesInvalid = rulesChanged && tooLong(rules, OBJECTIVE_RULES_MAX_BYTES);
	const dirty = objectiveChanged || rulesChanged;
	const clears = objectiveText === "" && saved.objective !== "";

	const upstreamKey = JSON.stringify(savedFrom(identity));
	const seenUpstream = useRef(upstreamKey);
	useEffect(() => {
		if (dirty || write.isPending || seenUpstream.current === upstreamKey) return;
		seenUpstream.current = upstreamKey;
		const next = JSON.parse(upstreamKey) as Saved;
		setSaved(next);
		setObjective(next.objective);
		setRules(next.rules);
	}, [dirty, upstreamKey, write.isPending]);

	const changes = (): IdentityInput => {
		const body: IdentityInput = {};
		if (objectiveChanged) body.objective = objectiveText;
		if (rulesChanged) body.objectiveRules = rules.trim();
		return body;
	};
	const persist = async (body: IdentityInput) => {
		const before = saved;
		saving.current = true;
		setError(undefined);
		reportSave("saving");
		try {
			const result = await write.mutateAsync(body) as { project?: { identity?: Identity } } | undefined;
			const next = result?.project?.identity ? savedFrom(result.project.identity) : {
				objective: body.objective ?? before.objective,
				rules: body.objectiveRules ?? (body.objective !== undefined && body.objective !== before.objective ? "" : before.rules),
			};
			setSaved(next);
			setObjective((current) => current.trim() === (body.objective ?? before.objective.trim()) ? next.objective : current);
			setRules((current) => current.trim() === (body.objectiveRules ?? before.rules.trim()) ? next.rules : current);
			reportSave("saved");
			onSaved?.(result?.project);
			return true;
		} catch (cause) {
			reportSave("idle");
			setError(apiErrorMessage(cause, t("settings.project.saveFailed")));
			return false;
		} finally {
			saving.current = false;
		}
	};
	const commit = () => {
		if (!dirty || objectiveInvalid || rulesInvalid) return;
		if (saving.current) {
			saveQueued.current = true;
			return;
		}
		if (clears) {
			setError(undefined);
			setConfirmClear(true);
			return;
		}
		void persist(changes());
	};
	useEffect(() => {
		if (saving.current || !saveQueued.current) return;
		saveQueued.current = false;
		commit();
	});
	const clear = async () => {
		if (await persist({ objective: "" })) setConfirmClear(false);
	};

	const saveOnLeave = useRef<() => void>(() => {});
	useEffect(() => {
		saveOnLeave.current = () => {
			if (!dirty || objectiveInvalid || rulesInvalid || clears || saving.current) return;
			write.mutate(changes(), { onSuccess: (result) => onSaved?.((result as { project?: unknown } | undefined)?.project) });
		};
	});
	useEffect(() => () => saveOnLeave.current(), []);

	return <>
		<InstructionsField htmlFor="orchestratorObjective" label={t("settings.orchestrator.objective")} hint={<p>{t("settings.orchestrator.objectiveHint")}</p>}>
			<textarea
				id="orchestratorObjective"
				className={cn(instructionsTextAreaClass, "min-h-21")}
				aria-invalid={objectiveInvalid || undefined}
				placeholder={t("projectBots.objective.placeholder")}
				value={objective}
				onChange={(event) => setObjective(event.target.value)}
				onBlur={commit}
			/>
		</InstructionsField>
		{objectiveInvalid ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{t("settings.orchestrator.objectiveTooLong")}</p> : null}
		{objectiveText !== "" ? <InstructionsField htmlFor="orchestratorObjectiveRules" label={t("settings.orchestrator.objectiveRules")} hint={<p>{t("settings.orchestrator.objectiveRulesHint")}</p>}>
			{editsRules
				? <textarea
					id="orchestratorObjectiveRules"
					className={cn(instructionsTextAreaClass, "min-h-21")}
					aria-invalid={rulesInvalid || undefined}
					placeholder={t("settings.orchestrator.objectiveRulesNone")}
					value={rules}
					onChange={(event) => setRules(event.target.value)}
					onBlur={commit}
				/>
				: <p id="orchestratorObjectiveRules" className={cn("max-h-72 overflow-y-auto whitespace-pre-wrap px-(--settings-row-inset) py-3 text-sm", saved.rules ? "text-foreground" : "text-muted-foreground")}>{saved.rules || t("settings.orchestrator.objectiveRulesNone")}</p>}
		</InstructionsField> : null}
		{objectiveChanged && !rulesChanged && saved.objective !== "" ? <p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("settings.orchestrator.objectiveRulesReset")}</p> : null}
		{rulesInvalid ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{t("settings.orchestrator.objectiveRulesTooLong")}</p> : null}
		{error && !confirmClear ? <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{error}</p> : null}
		<ConfirmDialog
			open={confirmClear}
			title={t("settings.orchestrator.objectiveClearTitle")}
			description={t("settings.orchestrator.objectiveClearDescription")}
			confirmLabel={t("settings.orchestrator.objectiveClear")}
			destructive
			busy={write.isPending}
			busyLabel={t("settings.project.saving")}
			error={confirmClear ? error : undefined}
			onConfirm={() => void clear()}
			onOpenChange={(open) => {
				setConfirmClear(open);
				if (!open && saved.objective !== "") setObjective(saved.objective);
			}}
		/>
	</>;
}
