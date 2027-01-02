// Reminders and watches an orchestrator set up: what each is called in its chat
// and its details, in the desktop's words.

/** One reminder or watch, the same from a paired machine and from Orchestrator Cloud. */
export type FollowUp = {
	id: string;
	kind: "timer" | "event_watch";
	target: "worker" | "user" | "pr";
	workerSessionId?: string;
	/** What a watch waits for: a worker's state, a user event or a PR event. */
	event?: string;
	/** A watch's pull request, as owner/repo#12. */
	pr?: string;
	instruction: string;
	status: "open" | "fired" | "canceled" | "timed_out" | "satisfied";
	dueAt?: string;
	/** The turn that set it up, and the one it woke the orchestrator for. */
	createdTurnId?: string;
	firedTurnId?: string;
};

const CONDITIONS: Record<string, string> = {
	ci_finished: "until CI finishes",
	closed: "until it merges or closes",
	new_commits: "for new commits",
	review_requested: "until your review is requested",
	addressed: "until your comments are addressed",
	needs_user: "until it needs you",
	done: "until it finishes",
	needs_input: "until it needs you",
	blocked: "until it needs you",
	stuck: "until it needs you",
	silent: "until it goes quiet",
	checkpoint: "until it confirms",
	any: "until it confirms",
	user_replied: "Waiting for your reply",
	question_answered: "Waiting for your answer",
	user_returned: "Waiting for you to come back",
};

const DAY_WORDS: Record<number, string> = { [-1]: "Yesterday", 0: "Today", 1: "Tomorrow" };

/** "Today 9:00", "Tomorrow 9:00", "Fri 9:00" or "Jan 3, 9:00". The day words are written out: Hermes has no Intl.RelativeTimeFormat. */
export function followUpTime(iso: string, now = new Date(), locale?: string): string {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const ahead = Math.round((day(at) - day(now)) / 86_400_000);
	const time = at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
	if (DAY_WORDS[ahead]) return `${DAY_WORDS[ahead]} ${time}`;
	if (ahead > 1 && ahead < 7) return `${at.toLocaleDateString(locale, { weekday: "short" })} ${time}`;
	return `${at.toLocaleDateString(locale, { month: "short", day: "numeric" })}, ${time}`;
}

export const isReminder = (followUp: FollowUp) => followUp.kind === "timer";

const conditionOf = (followUp: FollowUp) => (followUp.event && CONDITIONS[followUp.event]) || "";

/** Its line under the reply that set it up: "Watching #412 until CI finishes", "Reminder set · Tomorrow 9:00". */
export function followUpLine(followUp: FollowUp, workerName?: string, now?: Date): string {
	if (isReminder(followUp)) return followUp.dueAt ? `Reminder set · ${followUpTime(followUp.dueAt, now)}` : "Reminder set";
	const condition = conditionOf(followUp);
	if (followUp.target === "user") return condition || "Waiting on you";
	const what = followUp.target === "pr" ? followUp.pr?.slice(Math.max(0, followUp.pr.lastIndexOf("#"))) : workerName || "a worker";
	return ["Watching", what, condition].filter(Boolean).join(" ");
}

/** What the details list calls it, and when it comes. */
export function followUpRow(followUp: FollowUp, workerName?: string, now?: Date): { name: string; detail: string } {
	const time = followUp.dueAt ? followUpTime(followUp.dueAt, now) : "";
	if (isReminder(followUp)) return { name: followUp.instruction, detail: ["Reminder", time].filter(Boolean).join(" · ") };
	const condition = conditionOf(followUp);
	return {
		name: followUp.target === "pr" ? followUp.pr ?? "" : followUp.target === "user" ? "You" : workerName || "A worker",
		detail: [followUp.target === "pr" ? "PR watch" : "Watch", condition && time ? `${condition} · stops ${time}` : condition || time].filter(Boolean).join(" · "),
	};
}
