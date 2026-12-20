import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { canPlan, type PilotTask, type PilotTree, type PlanChange, type TaskDetails } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

export type PlanTarget = { edit?: PilotTask; parent?: string };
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
			<DialogTitle>{id ? "Edit " + id : target.parent ? "New subtask" : "New task"}</DialogTitle>
			{id && !details.data ? details.isError ? <button onClick={() => void details.refetch()}>Unable to load task. Retry</button> : "Loading task…" :
				<PlanForm {...props} details={details.data} busy={busy} setBusy={setBusy} />}
		</DialogContent>
	</Dialog>;
}

function PlanForm({ project, tree, target, details, saved, close, busy, setBusy }: Props & {
	details?: TaskDetails; busy: boolean; setBusy: (busy: boolean) => void;
}) {
	const [current, setCurrent] = useState(details?.task);
	const [title, setTitle] = useState(current?.title ?? "");
	const [brief, setBrief] = useState(current?.brief ?? "");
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
	const groups = all.filter(t => t.summary && !excluded.has(t.id));
	const candidates = all.filter(t => !t.summary && t.id !== current?.id &&
		(after.includes(t.id) || (t.state !== "cancelled" && (t.id + " " + t.title).toLowerCase().includes(filter.trim().toLowerCase()))))
		.sort((a, b) => Number(after.includes(b.id)) - Number(after.includes(a.id)));
	const moved = current && parent !== (current.parent ?? "");
	const locked = !!current && (!canPlan(current, tree.actor) ||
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
			if (change.kind === "create" || change.kind === "edit") {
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

	function save() {
		const fields = { title, priority, brief, hosts: summary ? [] : placement.split(","), requestId: crypto.randomUUID() };
		if (current) void submit({ ...fields, kind: "edit", id: current.id, revision: current.revision });
		else void submit({ ...fields, kind: "create", parent: parent || null, after: summary ? [] : after });
	}

	return <form onSubmit={event => { event.preventDefault(); if (!disabled && !moved && title.trim()) save(); }}>
		<fieldset disabled={disabled}>
			{!current && <div className="plan-kind">
				<button type="button" aria-pressed={!summary} onClick={() => setSummary(false)}>Task</button>
				<button type="button" aria-pressed={summary} onClick={() => setSummary(true)}>Group</button>
			</div>}
			{summary && <p>Groups organize subtasks. Agents claim the individual tasks inside them.</p>}
			<label>Title<input autoFocus value={title} maxLength={500} required placeholder="What needs doing?" onChange={e => setTitle(e.target.value)} /></label>
			<label>Description<textarea rows={2} maxLength={12000} value={brief} required={!!current?.brief}
				placeholder="Instructions for the agent" onChange={e => setBrief(e.target.value)} /></label>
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
			<div className="plan-parent">
				<label>Parent group<select value={parent} onChange={e => setParent(e.target.value)}>
					<option value="">Top level</option>
					{groups.map(g => <option key={g.id} value={g.id}>{g.id} · {g.title}</option>)}
				</select></label>
				{current && moved && <button type="button" onClick={() => void submit({ kind: "move", parent: parent || null,
					id: current.id, revision: current.revision, requestId: crypto.randomUUID() })}>Move now</button>}
			</div>
			{!summary && <div>
				<label>Depends on ({after.length})<input type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Find a prerequisite by ID or title" /></label>
				<p>{current ? "Add and remove save immediately. " : ""}All prerequisites must finish before a claim.</p>
				<div className="plan-deps">
					{!candidates.length && <p>No matching tasks</p>}
					{candidates.map(task => {
						const selected = after.includes(task.id);
						return <div key={task.id}>
							<label>{!current && <input type="checkbox" checked={selected} onChange={() => setAfter(selected ? after.filter(id => id !== task.id) : [...after, task.id])} />}
								<span>{task.id} · {task.title}</span></label><small>{task.state}</small>
							{current && <button type="button" aria-label={(selected ? "Remove " : "Add ") + task.id}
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
				<button disabled={disabled || !!moved || !title.trim() || (!!current?.brief && !brief.trim())} type="submit">
					{busy ? "Saving…" : current ? "Save changes" : summary ? "Create group" : parent ? "Create subtask" : "Create task"}
				</button>}
		</footer>
	</form>;
}
