import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { taskSections, type PilotTask, type PlanChange, type SplitSubtask, type TaskDefinition } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

function subtask(index: number): SplitSubtask {
	return { key: "subtask-" + index, title: "", definition: { type: "execution" }, after: [] };
}

function complete(task: SplitSubtask) {
	const sections = taskSections[task.definition.type];
	return task.title.trim() && sections.every(([key]) => key === "hypothesis" || task.definition[key]?.trim()) &&
		sections.reduce((total, [key]) => total + (task.definition[key]?.length ?? 0), 0) <= 12000;
}

export function SplitDialog({ task, actor, project, cancel, close, saved }: {
	task: PilotTask; actor: string; project: string; cancel?: boolean;
	close: () => void; saved: (task: PilotTask) => void;
}) {
	const { t } = useTranslation();
	const [tasks, setTasks] = useState(() => [subtask(1), subtask(2)]);
	const next = useRef(3);
	const [index, select] = useState(0);
	const [reason, setReason] = useState("");
	const [reviewed, setReviewed] = useState(false);
	const [busy, setBusy] = useState(false);
	const saving = useRef(false);
	const [retry, setRetry] = useState<PlanChange>();
	const [error, setError] = useState("");
	const current = tasks[index];
	const disabled = busy || !!retry;

	function update(fields: Partial<SplitSubtask>) {
		setTasks(items => items.map((item, i) => i === index ? { ...item, ...fields } : item));
	}

	function remove() {
		const ref = "@" + current.key;
		select(Math.max(0, index - 1));
		setTasks(items => items.filter(item => item !== current).map(item => ({
			...item, after: item.after.filter(id => id !== ref),
			stacked_on: item.stacked_on === ref ? undefined : item.stacked_on,
		})));
	}

	async function submit(change: PlanChange) {
		if (saving.current) return;
		saving.current = true;
		setBusy(true);
		setError("");
		try {
			const result = await aoBridge.remotes.changePlan(change, project);
			if ("error" in result) {
				setRetry(["UNKNOWN", "TASK_HOME_UNAVAILABLE"].includes(result.code) ? change : undefined);
				setError(result.error);
				return;
			}
			saved(result.task);
			close();
		} catch {
			setRetry(change);
			setError(t("pilot.split.unknown"));
		} finally {
			saving.current = false;
			setBusy(false);
		}
	}

	return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
		<DialogContent className="pilot-plan" aria-describedby={undefined} showCloseButton={!busy} onInteractOutside={event => event.preventDefault()}>
			<DialogTitle>{t(cancel ? "pilot.split.cancelTitle" : "pilot.split.title", { id: task.id })}</DialogTitle>
			<form onSubmit={event => {
				event.preventDefault();
				const target = { id: task.id, revision: task.revision, requestId: crypto.randomUUID() };
				if (retry) void submit(retry);
				else if (!busy) void submit(cancel ? { ...target, kind: "cancel", reason } :
					{ ...target, kind: "split", tasks: tasks.map(item => ({ ...item, ste_reviewed: reviewed })) });
			}}>
				<div className="pilot-split-fields"><fieldset disabled={disabled}>
					<p>{task.title}</p>
					{cancel ? <>
						<p>{t("pilot.split.cancelEffect")}</p>
						<label>{t("pilot.split.reason")}<textarea required value={reason} onChange={event => setReason(event.target.value)} /></label>
					</> : <>
						<div className="plan-grid">
							<label>{t("pilot.split.subtask")}<select value={index} onChange={event => select(Number(event.target.value))}>
								{tasks.map((item, i) => <option key={item.key} value={i}>{i + 1}. {item.title || t("pilot.split.untitled")}</option>)}
							</select></label>
							<Button type="button" variant="outline" disabled={tasks.length >= 100} onClick={() => {
								setTasks([...tasks, subtask(next.current++)]);
								select(tasks.length);
							}}>{t("pilot.split.add")}</Button>
							<Button type="button" variant="outline" disabled={tasks.length <= 1} onClick={remove}>{t("pilot.split.remove")}</Button>
						</div>
						<label>{t("pilot.split.subtaskTitle")}<input maxLength={500} value={current.title} onChange={event => update({ title: event.target.value })} /></label>
						<label>{t("pilot.split.type")}<select value={current.definition.type} onChange={event =>
							update({ definition: { type: event.target.value as TaskDefinition["type"] } })}>
							<option value="execution">{t("pilot.split.type.execution")}</option>
							<option value="discovery">{t("pilot.split.type.discovery")}</option>
						</select></label>
						{taskSections[current.definition.type].map(([key]) => <label key={key}>{t(`pilot.split.field.${key}`)}
							<textarea rows={2} maxLength={12000} value={current.definition[key] ?? ""} onChange={event =>
								update({ definition: { ...current.definition, [key]: event.target.value } })} />
						</label>)}
						{tasks.length > 1 && <div>
							<strong>{t("pilot.split.wait")}</strong>
							{tasks.filter(item => item !== current).map(item => <label key={item.key} className="plan-review">
								<input type="checkbox" checked={current.after.includes("@" + item.key)} onChange={event => {
									const ref = "@" + item.key;
									update({ after: event.target.checked ? [...current.after, ref] : current.after.filter(id => id !== ref) });
								}} />{item.title || t("pilot.split.untitledSubtask", { number: tasks.indexOf(item) + 1 })}
							</label>)}
						</div>}
						<label>{t("pilot.split.base")}<select value={current.stacked_on ?? ""} onChange={event =>
							update({ stacked_on: event.target.value || undefined })}>
							<option value="">{t("pilot.split.defaultBase")}</option>
							{tasks.slice(0, index).map((item, i) => <option value={"@" + item.key} key={item.key}>
								{t("pilot.split.stackOn", { title: item.title || t("pilot.split.numberedSubtask", { number: i + 1 }) })}</option>)}
						</select></label>
						{actor !== "principal" && <label className="plan-review">
							<input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} />
							{t("pilot.split.reviewed")}
						</label>}
					</>}
				</fieldset></div>
				{error && <p role="alert">{error}</p>}
				<footer>
					<Button variant="outline" type="button" disabled={busy} onClick={close}>{t("pilot.split.close")}</Button>
					<Button type="submit" disabled={busy || (!retry && (cancel ? !reason.trim() :
						!tasks.every(complete) || (actor !== "principal" && !reviewed)))}>
						{t(retry ? "pilot.split.retry" : cancel ? "pilot.split.cancelTask" : "pilot.split.save")}
					</Button>
				</footer>
			</form>
		</DialogContent>
	</Dialog>;
}
