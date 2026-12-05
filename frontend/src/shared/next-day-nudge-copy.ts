/**
 * Text of the next-day nudge: the one notification someone gets the day after
 * their first day with AO, if they have not opened it again.
 *
 * PLACEHOLDER COPY. The final wording is still being chosen; swap the strings
 * here and nothing else changes. Keep titles to about 35 characters and bodies
 * to about 90, so neither macOS nor Windows truncates them.
 *
 * Which template is used depends on how far the person got on day one, read
 * from the daemon when they quit. Slots: {agent} is the agent's display name
 * (for example "Claude Code"), {task} the worker's title, {minutes} how long
 * that worker ran. A template whose slot has no value falls back to `generic`.
 */
export type NudgeTemplateId = "worker_finished" | "worker_started" | "never_started" | "generic";

export const NEXT_DAY_NUDGE_COPY: Record<NudgeTemplateId, { title: string; body: string }> = {
	worker_finished: {
		title: "{task}",
		body: "{agent} finished this yesterday in {minutes} min. Review it and start the next one.",
	},
	worker_started: {
		title: "{task}",
		body: "{agent} stopped when AO closed yesterday. Pick it up where it left off.",
	},
	never_started: {
		title: "Your first agent is set up",
		body: "Give it a task and keep working while it runs.",
	},
	generic: {
		title: "Orchestrator.inc",
		body: "Your agents are ready for today's work.",
	},
};

/** Longest title and body sent, after slots are filled. */
export const NUDGE_TITLE_MAX = 60;
export const NUDGE_BODY_MAX = 140;
