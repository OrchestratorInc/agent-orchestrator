import { useRef, useState } from "react";
import type { PilotTask } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

/** True when the Principal can release the claim on this task. */
export function canRelease(task: PilotTask, actor: string) {
	return actor === "principal" && task.state === "running" && !task.summary && !task.archived_at;
}

/** Asks the Principal for a reason, then releases the claim on a task. */
export function ReleaseDialog({ project, task, stopped, close, released }: {
	project: string; task: PilotTask; stopped: boolean; close: () => void; released: (task: PilotTask) => void;
}) {
	const [reason, setReason] = useState(stopped ? "The session that claimed this task stopped." : "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	// One request ID for each attempt, so that a retry checks the same request.
	const requestId = useRef(crypto.randomUUID());
	const saving = useRef(false);

	async function release() {
		if (saving.current || !reason.trim()) return;
		saving.current = true;
		setBusy(true);
		setError("");
		try {
			const result = await aoBridge.remotes.changePlan({ kind: "release", id: task.id, revision: task.revision,
				reason: reason.trim(), requestId: requestId.current }, project);
			if ("error" in result) {
				if (!["UNKNOWN", "TASK_HOME_UNAVAILABLE"].includes(result.code)) requestId.current = crypto.randomUUID();
				setError(result.code === "TASK_STALE" ? "This task has changed. Close this window and open it again." : result.error);
				return;
			}
			released(result.task);
			close();
		} catch {
			setError("Release not confirmed. Select Release to check the same request.");
		} finally {
			saving.current = false;
			setBusy(false);
		}
	}

	return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
		<DialogContent className="pilot-plan" aria-describedby={undefined} showCloseButton={!busy} onInteractOutside={event => event.preventDefault()}>
			<DialogTitle>Release {task.id}</DialogTitle>
			<form onSubmit={event => { event.preventDefault(); void release(); }}>
				<fieldset disabled={busy}>
					<strong>{task.title}</strong>
					<p>Claimed by {task.owner ?? "an agent"}{stopped && ". Its session stopped"}. After the release, the task is open and any agent can claim it.</p>
					<label>Reason<textarea autoFocus rows={3} maxLength={2000} required value={reason} onChange={event => setReason(event.target.value)} /></label>
				</fieldset>
				{error && <p role="alert">{error}</p>}
				<footer>
					<button type="button" disabled={busy} onClick={close}>Cancel</button>
					<button type="submit" disabled={busy || !reason.trim()}>{busy ? "Releasing…" : "Release"}</button>
				</footer>
			</form>
		</DialogContent>
	</Dialog>;
}

/** The claims that a stopped session still holds. Only the Principal sees it. */
export function StrandedClaims({ tasks, release }: { tasks: PilotTask[]; release: (task: PilotTask) => void }) {
	if (!tasks.length) return null;
	return <section className="pilot-stranded" aria-label="Stranded claims">
		<strong>Stranded claims</strong>
		<p>The session of the owner stopped. Release a claim to let another agent take the task.</p>
		<ul>{tasks.map(task => <li key={task.id}>
			<span>{task.id} · {task.title}<small>{task.owner}</small></span>
			<button aria-label={"Release stranded " + task.id} onClick={() => release(task)}>Release</button>
		</li>)}</ul>
	</section>;
}
