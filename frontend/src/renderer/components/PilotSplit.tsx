import { useRef, useState } from "react";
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
			setError("The save result is unknown. Retry the same request.");
		} finally {
			saving.current = false;
			setBusy(false);
		}
	}

	return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
		<DialogContent className="pilot-plan" aria-describedby={undefined} showCloseButton={!busy} onInteractOutside={event => event.preventDefault()}>
			<DialogTitle>{cancel ? "Cancel " + task.id : "Split " + task.id + " into subtasks"}</DialogTitle>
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
						<p>Tasks that depend on this task stay blocked. Subtasks keep their current state.</p>
						<label>Reason<textarea required value={reason} onChange={event => setReason(event.target.value)} /></label>
					</> : <>
						<div className="plan-grid">
							<label>Subtask<select value={index} onChange={event => select(Number(event.target.value))}>
								{tasks.map((item, i) => <option key={item.key} value={i}>{i + 1}. {item.title || "Untitled"}</option>)}
							</select></label>
							<Button type="button" variant="outline" disabled={tasks.length >= 100} onClick={() => {
								setTasks([...tasks, subtask(next.current++)]);
								select(tasks.length);
							}}>Add subtask</Button>
							<Button type="button" variant="outline" disabled={tasks.length <= 1} onClick={remove}>Remove</Button>
						</div>
						<label>Title<input maxLength={500} value={current.title} onChange={event => update({ title: event.target.value })} /></label>
						<label>Task type<select value={current.definition.type} onChange={event =>
							update({ definition: { type: event.target.value as TaskDefinition["type"] } })}>
							<option value="execution">Execution</option><option value="discovery">Discovery</option>
						</select></label>
						{taskSections[current.definition.type].map(([key, label]) => <label key={key}>{label}
							{key === "hypothesis" && " (optional)"}
							<textarea rows={2} maxLength={12000} value={current.definition[key] ?? ""} onChange={event =>
								update({ definition: { ...current.definition, [key]: event.target.value } })} />
						</label>)}
						{tasks.length > 1 && <div>
							<strong>Wait for subtasks</strong>
							{tasks.filter(item => item !== current).map(item => <label key={item.key} className="plan-review">
								<input type="checkbox" checked={current.after.includes("@" + item.key)} onChange={event => {
									const ref = "@" + item.key;
									update({ after: event.target.checked ? [...current.after, ref] : current.after.filter(id => id !== ref) });
								}} />{item.title || "Untitled subtask " + (tasks.indexOf(item) + 1)}
							</label>)}
						</div>}
						<label>Pull request base<select value={current.stacked_on ?? ""} onChange={event =>
							update({ stacked_on: event.target.value || undefined })}>
							<option value="">main</option>
							{tasks.slice(0, index).map((item, i) => <option value={"@" + item.key} key={item.key}>
								Branch of {item.title || "subtask " + (i + 1)}</option>)}
						</select></label>
						{actor !== "principal" && <label className="plan-review">
							<input type="checkbox" checked={reviewed} onChange={event => setReviewed(event.target.checked)} />
							I checked all subtasks against ASD-STE100
						</label>}
					</>}
				</fieldset></div>
				{error && <p role="alert">{error}</p>}
				<footer>
					<Button variant="outline" type="button" disabled={busy} onClick={close}>Close</Button>
					<Button type="submit" disabled={busy || (!retry && (cancel ? !reason.trim() :
						!tasks.every(complete) || (actor !== "principal" && !reviewed)))}>
						{retry ? "Retry save" : cancel ? "Cancel task" : "Save split"}
					</Button>
				</footer>
			</form>
		</DialogContent>
	</Dialog>;
}
