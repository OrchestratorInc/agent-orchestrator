import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { taskSections, type TaskDefinition, canPlan, type PilotTask, type PilotTree, type PlanChange, type TaskDetails } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

export type PlanTarget = { edit?: PilotTask; parent?: string; split?: PilotTask; cancel?: PilotTask };
type Props = { project: string; target: PlanTarget; tree: PilotTree; close: () => void; saved: (task: PilotTask) => void };

function flatten(tasks: PilotTask[]): PilotTask[] {
	return tasks.flatMap(t => [t, ...flatten(t.children ?? [])]);
}

export function PlanDialog(props: Props) {
	const { target, close } = props;
	const [busy, setBusy] = useState(false);
	const id = target.edit?.id;
	const details = useQuery({
		queryKey: ["pilot-plan", props.project, id], enabled: !!id, queryFn: () => aoBridge.remotes.taskDetails(id!, props.project),
		gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
	});
	return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
		<DialogContent className="pilot-plan" aria-describedby={undefined} showCloseButton={!busy} onInteractOutside={event => event.preventDefault()}>
			<DialogTitle>{target.edit?.state === "review" ? "Review " + id : id ? "Edit " + id : target.parent ? "New subtask" : "New task"}</DialogTitle>
			{id && !details.data ? details.isError ? <button onClick={() => void details.refetch()}>Unable to load task. Retry</button> : "Loading task…" :
				<PlanForm {...props} details={details.data} busy={busy} setBusy={setBusy} />}
		</DialogContent>
	</Dialog>;
}

function PlanForm({ project, tree, target, details, saved, close, busy, setBusy }: Props & {
	details?: TaskDetails; busy: boolean; setBusy: (busy: boolean) => void;
}) {
	const { t } = useTranslation();
	const [current, setCurrent] = useState(details?.task);
	const [title, setTitle] = useState(current?.title ?? "");
	const [brief, setBrief] = useState(current?.brief ?? "");
	const [kind, setKind] = useState<TaskDefinition["type"]>(current?.definition?.type ?? "execution");
	const [values, setValues] = useState<Record<string, string>>(current?.definition ?? {});
	const [review, setReview] = useState(false);
	const [body, setBody] = useState("");
	const reviewing = current?.state === "review" && current.reviewer === "principal" && tree.actor === "principal";
	const [priority, setPriority] = useState(current?.priority ?? "P2");
	const [summary, setSummary] = useState(current?.summary ?? false);
	const [placement, setPlacement] = useState(current?.hosts.join(",") ?? "any");
	const [parent, setParent] = useState(current?.parent ?? target.parent ?? "");
	const [after, setAfter] = useState(details?.dependencies ?? []);
	const [filter, setFilter] = useState("");
	const [error, setError] = useState("");
	const [retry, setRetry] = useState<PlanChange>();
	const saving = useRef(false);
	const all = flatten(tree.tasks);
	const excluded = new Set(current ? flatten([all.find(t => t.id === current.id) ?? current]).map(t => t.id) : []);
	const groups = all.filter(t => t.summary && !t.archived_at && !excluded.has(t.id));
	const candidates = all.filter(t => !t.summary && t.id !== current?.id &&
		(after.includes(t.id) || (!t.archived_at && t.state !== "cancelled" && (t.id + " " + t.title).toLowerCase().includes(filter.trim().toLowerCase()))))
		.sort((a, b) => Number(after.includes(b.id)) - Number(after.includes(a.id)));
	const moved = current && parent !== (current.parent ?? "");
	const fixedParent = all.some(task => task.id === current?.parent && task.split);
	const locked = !!current && ((!reviewing && !canPlan(current, tree.actor)) ||
		(all.find(t => t.id === current.id)?.revision ?? 0) > current.revision);
	const disabled = busy || !!retry || locked;

	async function submit(change: PlanChange) {
		if (saving.current) return;
		saving.current = true;
		setBusy(true);
		setError("");
		try {
			const result = await aoBridge.remotes.changePlan(change, project);
			if ("error" in result) {
				setRetry(["UNKNOWN", "TASK_HOME_UNAVAILABLE"].includes(result.code) ? change : undefined);
				setError(result.code === "TASK_STALE" ? "This task has changed. Reopen it to see the latest version." : result.error);
				return;
			}
			setRetry(undefined);
			saved(result.task);
			if (change.kind === "create" || change.kind === "edit" || change.kind === "review") {
				close();
				return;
			}
			setCurrent(result.task);
			if (change.kind === "add") setAfter(ids => [...ids, change.prerequisite]);
			if (change.kind === "remove") setAfter(ids => ids.filter(id => id !== change.prerequisite));
		} catch {
			setRetry(change);
			setError("Save not confirmed. Retry to check the same request.");
		} finally {
			saving.current = false;
			setBusy(false);
		}
	}

	if (reviewing) {
		function decide(approve: boolean) {
			if (!current || disabled || !body.trim()) return;
			void submit({ kind: "review", id: current.id, revision: current.revision, approve, body, requestId: crypto.randomUUID() });
		}
		return <form onSubmit={event => event.preventDefault()}>
			<fieldset disabled={disabled}>
				<strong>{current.title} · Revision {current.revision}</strong>
				{current.definition && taskSections[current.definition.type].map(([key, label]) =>
					current.definition?.[key] && <div key={key}><strong>{label}</strong><div>{current.definition[key]}</div></div>)}
				{details?.history?.filter(event => event.action === "reviewed" && event.state === "open").map(event =>
					<details key={event.revision}><summary>Requested changes · R{event.revision}</summary>{event.feedback}</details>)}
				<div>Result<div>{current.result}</div></div>
				<div>Evidence<div>{current.evidence}</div></div>
				<label>Review notes<textarea value={body} rows={4} maxLength={12000} onChange={e => setBody(e.target.value)}
					placeholder="Give the reason for approval or specify the changes and the test for each change." /></label>
			</fieldset>
			{(locked || error) && <p role="alert">{error || "The task changed. Open it again."}</p>}
			<footer>{retry ? <button onClick={() => void submit(retry)}>Retry save</button> : <>
				<button disabled={disabled || !body.trim()} onClick={() => decide(false)}>Request changes</button>
				<button disabled={disabled || !body.trim()} onClick={() => decide(true)}>Approve</button>
			</>}</footer>
		</form>;
	}

	const sections = taskSections[kind];
	const definition: TaskDefinition = { type: kind };
	for (const [key] of sections) {
		if (values[key]?.trim()) definition[key] = values[key].trim();
	}
	const total = sections.reduce((sum, [key]) => sum + (definition[key]?.length ?? 0), 0);
	const incomplete = !summary && (total > 12000 || sections.some(([key]) => key !== "hypothesis" && !definition[key]));

	function save() {
		const fields = { title, priority, brief: summary ? brief : "", definition: summary ? undefined : definition, review: !summary && review, hosts: summary ? [] : placement.split(","), requestId: crypto.randomUUID() };
		if (current) void submit({ ...fields, kind: "edit", id: current.id, revision: current.revision });
		else void submit({ ...fields, kind: "create", parent: parent || null, after: summary ? [] : after });
	}

	return <form onSubmit={event => { event.preventDefault(); if (!disabled && !moved && !incomplete && title.trim()) save(); }}>
		<fieldset disabled={disabled}>
			{!current && <div className="plan-kind">
				<button type="button" aria-pressed={!summary} onClick={() => setSummary(false)}>Task</button>
				<button type="button" aria-pressed={summary} onClick={() => setSummary(true)}>Group</button>
			</div>}
			{summary && <p>Groups organize subtasks. Agents claim the individual tasks inside them.</p>}
			<label>Title<input autoFocus value={title} maxLength={500} required placeholder="What needs doing?" onChange={e => setTitle(e.target.value)} /></label>
			{summary ? <label>Description<textarea rows={2} maxLength={12000} value={brief} required={!!current?.brief}
				placeholder="Instructions for the agent" onChange={e => setBrief(e.target.value)} /></label> : <>
				{current?.feedback && <div>Requested changes<div>{current.feedback}</div></div>}
				{current && !current.definition && <div>Use the original instructions to complete the fields.
					{[current.brief, current.source, current.acceptance].map((value, index) => value && <div key={index}>{value}</div>)}</div>}
				<label>Task type<select value={kind} onChange={e => setKind(e.target.value as TaskDefinition["type"])}>
					<option value="execution">Execution · Deliver a result</option>
					<option value="discovery">Discovery · Answer a question</option>
				</select></label>
				{sections.map(([key, label, hint]) => <label key={key}>{label}{key === "hypothesis" && " (optional)"}
					<small>{hint}</small>
					<textarea aria-label={label} rows={2} required={key !== "hypothesis"} maxLength={12000}
						value={values[key] ?? ""} onChange={e => setValues({ ...values, [key]: e.target.value })} />
				</label>)}
				<small>{total} / 12000 characters</small>
				{current?.reviewer ? <p>Reviewer · {current.reviewer}</p> : tree.actor === "principal" &&
					<label className="plan-review"><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} />Require my review</label>}
			</>}
			<div className="plan-grid">
				<label>Priority<select value={priority} onChange={e => setPriority(e.target.value)}>
					{["P0 · Urgent", "P1 · High", "P2 · Normal", "P3 · Low"].map(name => <option key={name} value={name.slice(0, 2)}>{name}</option>)}
				</select></label>
				{!summary && <label>Allowed machines<select value={placement} onChange={e => setPlacement(e.target.value)}>
					<option value="any">Any machine</option>
					<option value="pc">PC only</option>
					<option value="the-closet">the-closet only</option>
					<option value="pc,the-closet">PC and the-closet only</option>
				</select></label>}
			</div>
			{fixedParent ? <p>{t("pilot.split.parent")} · {current?.parent}</p> : <div className="plan-parent">
				<label>Parent group<select value={parent} onChange={e => setParent(e.target.value)}>
					<option value="">Top level</option>
					{groups.map(g => <option key={g.id} value={g.id}>{g.id} · {g.title}</option>)}
				</select></label>
				{current && moved && <button type="button" onClick={() => void submit({ kind: "move", parent: parent || null,
					id: current.id, revision: current.revision, requestId: crypto.randomUUID() })}>Move now</button>}
			</div>}
			{!summary && <div>
				{!!details?.inherited_dependencies?.length && <p>{t("pilot.split.inherited", { ids: details.inherited_dependencies.join(", ") })}</p>}
				<label>Depends on ({after.length})<input type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Find a prerequisite by ID or title" /></label>
				<p>{current ? "Add and remove save immediately. " : ""}All prerequisites must finish before a claim.</p>
				<div className="plan-deps">
					{!candidates.length && <p>No matching tasks</p>}
					{candidates.map(task => {
						const selected = after.includes(task.id);
						return <div key={task.id}>
							<label>{!current && <input type="checkbox" checked={selected} onChange={() => setAfter(selected ? after.filter(id => id !== task.id) : [...after, task.id])} />}
								<span>{task.id} · {task.title}</span></label><small>{task.state}</small>
							{current && task.id !== current.stacked_on && !details?.inherited_dependencies?.includes(task.id) && <button type="button" aria-label={(selected ? "Remove " : "Add ") + task.id}
								onClick={() => void submit({ kind: selected ? "remove" : "add", prerequisite: task.id, id: current.id,
									revision: current.revision, requestId: crypto.randomUUID() })}>{selected ? "Remove" : "Add"}</button>}
						</div>;
					})}
				</div>
			</div>}
		</fieldset>
		{(error || locked) && <p role="alert">{error || "This task has changed. Close and reopen to see the latest version."}</p>}
		<footer>
			<button type="button" disabled={busy} onClick={close}>{current ? "Close" : "Cancel"}</button>
			{retry ? <button type="button" disabled={busy} onClick={() => void submit(retry)}>Retry save</button> :
				<button disabled={disabled || !!moved || !title.trim() || incomplete || (summary && !!current?.brief && !brief.trim())} type="submit">
					{busy ? "Saving…" : current ? "Save changes" : summary ? "Create group" : parent ? "Create subtask" : "Create task"}
				</button>}
		</footer>
	</form>;
}
