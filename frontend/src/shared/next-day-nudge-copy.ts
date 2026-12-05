/**
 * Text of the next-day nudge: the one notification someone gets the day after
 * their first day with AO, if they have not opened it again.
 *
 * Swap or add strings here and nothing else changes. The worker templates are
 * still placeholders. Keep titles to about 35 characters and bodies
 * to about 90, so neither macOS nor Windows truncates them.
 *
 * Which template is used depends on how far the person got on day one, read
 * from the daemon when they quit. Slots: {agent} is the agent's display name
 * (for example "Claude Code"), {task} the worker's title, {minutes} how long
 * that worker ran. A template whose slot has no value falls back to `generic`.
 */
export type NudgeTemplateId = "worker_finished" | "worker_started" | "never_started" | "generic";

export interface NudgeCopy {
	/** Stable name of the wording, sent with the events so variants can be compared. Change it when the text changes. */
	id: string;
	title: string;
	body: string;
}

/**
 * Each template lists one or more variants. An install gets one of them at
 * random, fixed per install (a hash of install_id), so adding a line here is
 * all it takes to test another wording.
 */
export const NEXT_DAY_NUDGE_COPY: Record<NudgeTemplateId, readonly NudgeCopy[]> = {
	worker_finished: [
		{ id: "finished_review", title: "{task}", body: "{agent} finished this yesterday in {minutes} min. Review it and start the next one." },
	],
	worker_started: [
		{ id: "started_resume", title: "{task}", body: "{agent} stopped when AO closed yesterday. Pick it up where it left off." },
	],
	// Picked by Harshit, 2026-12-05.
	never_started: [
		{ id: "give_task", title: "Give AO a task", body: "Hand an agent something small and keep working while it runs." },
		{ id: "try_artifacts", title: "Try artifacts in AO", body: "Ask an agent to build a page, doc or chart you can share." },
		{ id: "real_repo", title: "Try AO on a real repo", body: "Pick a project and hand an agent its first task. It takes about a minute." },
	],
	generic: [
		{ id: "generic_ready", title: "Orchestrator.inc", body: "Your agents are ready for today's work." },
	],
};

/** Longest title and body sent, after slots are filled. */
export const NUDGE_TITLE_MAX = 60;
export const NUDGE_BODY_MAX = 140;
