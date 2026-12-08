import {
	attentionZone,
	attentionZoneOrder,
	boardAttentionZoneOrder,
	boardKanbanColumnOrder,
	getAgentActivityView as getPortableAgentActivityView,
	getAttentionZoneView as getPortableAttentionZoneView,
	getAttentionZoneViewForZone as getPortableAttentionZoneViewForZone,
	getKanbanColumnView as getPortableKanbanColumnView,
	getSessionStatusView as getPortableSessionStatusView,
	getSessionTimelinePillView as getPortableSessionTimelinePillView,
	isAgentActivityWorking,
	isSessionIdle,
	type AgentActivityView,
	type AttentionZone,
	type AttentionZoneView,
	type KanbanColumn,
	type KanbanColumnView,
	type ProductUITranslator,
	type SessionStatusView,
	type SessionTimelinePillStatus,
	type SessionTimelinePillView,
	sessionAwaitsDecision,
} from "@aoagents/product-ui";
import type { TFunction } from "i18next";
import { appI18n, type MessageKey } from "../i18n";
import { toKanbanColumn, type SessionActivity, type SessionStatus } from "../types/workspace";

/** The app's translations, as product-ui's views take them. */
export function productUITranslator(t: TFunction): ProductUITranslator {
	return (key, values) => t(key as MessageKey, values);
}

export function getAgentActivityView(
	activity?: SessionActivity | null,
	t: TFunction = appI18n.t,
): AgentActivityView {
	return getPortableAgentActivityView(activity, productUITranslator(t));
}

export function getSessionStatusView(
	status: SessionStatus,
	t: TFunction = appI18n.t,
): SessionStatusView {
	return getPortableSessionStatusView(status, productUITranslator(t));
}

export function getAttentionZoneView(
	status: SessionStatus,
	t: TFunction = appI18n.t,
): AttentionZoneView {
	return getPortableAttentionZoneView(status, productUITranslator(t));
}

export function getAttentionZoneViewForZone(
	zone: AttentionZone,
	t: TFunction = appI18n.t,
): AttentionZoneView {
	return getPortableAttentionZoneViewForZone(zone, productUITranslator(t));
}

export type SessionStatusDotView = {
	className: string;
	breathe: boolean;
	/** The agent is waiting on the user; the sidebar swaps the dot for a question mark. */
	needsInput?: true;
};

// The session dot carries two independent signals. Colour matches the card on
// the board: the lane the session sits in (building, validating, in review,
// ready; a merged PR is purple), which survives a running agent — `status` is
// activity-first, so it collapses to `working` the moment an agent wakes and
// would otherwise take every pull request tone with it. A session that needs
// the user overrides the lane with the card's needs-attention tone. Finished
// sessions (archive lane) go grey.
//
// Motion stays on raw agent activity, except once the PR is done for good
// (merged or closed): the card drops its loader there, so the dot holds still
// even if the agent keeps running.
export function getSessionStatusDotView(
	session: {
		activity?: SessionActivity | null;
		displayStatus?: string;
		kanbanColumn?: KanbanColumn;
		prs?: readonly { state?: string }[];
		scmStatus?: SessionStatus;
		status: SessionStatus;
	},
	t: TFunction = appI18n.t,
): SessionStatusDotView {
	const breathe = isAgentActivityWorking(session.activity);
	const sectionStatus: SessionStatus = session.scmStatus ?? session.status;
	const dot = (className: string): SessionStatusDotView => ({ className, breathe });

	if (session.displayStatus === "Closed without merge") {
		return { className: getSessionStatusView("exited", t).dotClassName, breathe: false };
	}
	if (sectionStatus === "exited") return dot("bg-passive");
	if (sessionNeedsInput(session)) return { ...dot("bg-status-needs-you"), needsInput: true };
	if (sessionNeedsYou(session)) return dot("bg-status-needs-you");

	const column = toKanbanColumn(session.kanbanColumn, sectionStatus);
	// An older daemon leaves a merged PR in Ready; the card paints it purple
	// there, and the dot follows. A current daemon moves it to Finished.
	const merged = session.displayStatus ? session.displayStatus === "Merged" : sectionStatus === "merged";
	if (merged && (column === "ready" || column === "finished")) {
		return { className: getSessionStatusView("merged", t).dotClassName, breathe: false };
	}
	// A stopped agent with no PR waits in Needs attention; its row stays quiet.
	if (!breathe && column === "needs_attention" && !hasLivePR(session)) return dot("bg-passive");
	return dot(getKanbanColumnView(column, t).dotClassName);
}

/**
 * The things a sidebar row may flag, in order of how much they ask of the
 * user. Everything else (working aside, which has its own spinner) is quiet, so
 * the few icons that appear stand out:
 *  - "input", amber question mark: the agent stopped to ask you something
 *    (a question, a decision or a permission prompt)
 *  - "attention", red: something went wrong that you have to fix (CI failing,
 *    merge conflicts or changes requested)
 *  - "ready", green: a PR you can merge
 *  (a needs-attention session always flags red)
 *  - "review", amber alert: a person's review is next (same amber as "input";
 *    the shape tells them apart)
 *  - "merged", purple and dimmed: a PR that has landed, nothing left to do
 */
export type SessionRowMarker = "input" | "attention" | "ready" | "review" | "merged";

/**
 * What a sidebar row says about its session, if anything, from the daemon's
 * display status (with a fallback to the status for an older daemon). Idle,
 * exited, draft, AO's active review and closed sessions get no marker: they need
 * nothing from the user, and the hover card has the detail.
 */
/** Ready-lane phrases that mean a person's review is next. */
const REVIEW_NEXT = new Set(["Needs approval", "Awaiting review", "Review failed", "Review cancelled"]);

/** Whether the session has an open or draft PR; merged and closed ones are history. */
function hasLivePR(session: { prs?: readonly { state?: string }[] }): boolean {
	return session.prs?.some((pr) => pr.state === "open" || pr.state === "draft") ?? false;
}

export function getSessionRowMarker(session: {
	activity?: SessionActivity | null;
	displayStatus?: string;
	kanbanColumn?: KanbanColumn;
	prs?: readonly { state?: string }[];
	scmStatus?: SessionStatus;
	status: SessionStatus;
}): SessionRowMarker | null {
	const sectionStatus: SessionStatus = session.scmStatus ?? session.status;
	const display = session.displayStatus;
	if (display === "Terminated" || sectionStatus === "terminated" || display === "Closed without merge") return null;

	if (sessionNeedsInput(session)) return "input";
	if (display === "CI failing" || display === "Merge conflicts" || display === "Changes requested") return "attention";
	if (!display && (session.status === "ci_failed" || session.status === "changes_requested")) {
		return "attention";
	}

	switch (toKanbanColumn(session.kanbanColumn, sectionStatus)) {
		case "needs_attention":
			// Failing CI or conflicts nobody is fixing, whatever the card says now.
			// A session with no live PR here only stopped (merged or closed PRs
			// are history); the lane shows it, and the row stays quiet unless it
			// asked something (flagged above).
			return hasLivePR(session) ? "attention" : null;
		case "validating":
			// AO's own review loop needs nothing from the user unless it failed.
			return display === "Review failed" ? "review" : null;
		case "ready":
			// An older daemon leaves merged PRs here.
			if (display ? display === "Merged" : sectionStatus === "merged") return "merged";
			if (display ? display === "Mergeable" || display === "Approved" : sectionStatus === "mergeable" || sectionStatus === "approved") {
				return "ready";
			}
			// A person's review is next: the approval the PR still needs, or AO's
			// own pass that failed or was cancelled. A worker phrase ("Exited")
			// says nothing about the PR, and a PR waiting on its stack parent
			// waits on another PR, so both stay quiet.
			return !display || REVIEW_NEXT.has(display) ? "review" : null;
		case "finished":
			// Only a merged PR earns the merge mark. A session that reported its
			// task done with no PR has nothing to merge and stays quiet, like a
			// closed one (dropped above).
			return display === "Merged" || sectionStatus === "merged" || session.prs?.some((pr) => pr.state === "merged")
				? "merged"
				: null;
		default:
			return null;
	}
}

/**
 * A sidebar row spins while its agent works, from the moment it is set up.
 * Working wins over any PR state: the agent may already be on its next PR, and
 * the hover card has the PR detail.
 */
export function isSessionRowWorking(session: {
	activity?: SessionActivity | null;
	displayStatus?: string;
	provisionState?: string;
}): boolean {
	if (session.displayStatus === "Terminated") return false;
	return session.provisionState === "provisioning" || isAgentActivityWorking(session.activity);
}

export type SessionRowIndicator = "working" | "fixing_ci" | SessionRowMarker;

export function isSessionRowWorkingIndicator(indicator: SessionRowIndicator | null): indicator is "working" | "fixing_ci" {
	return indicator === "working" || indicator === "fixing_ci";
}

/**
 * The icon that leads a sidebar row: the working spinner while the agent works
 * (tinted validating-pink while fixing CI failures), then what the user has to
 * act on (input, CI, review), then the PR state. Null leaves the quiet dot.
 */
export function getSessionRowIndicator(
	session: Parameters<typeof getSessionRowMarker>[0] & Parameters<typeof isSessionRowWorking>[0],
): SessionRowIndicator | null {
	if (isSessionRowWorking(session)) {
		return session.displayStatus === "Fixing CI failures" ? "fixing_ci" : "working";
	}
	return getSessionRowMarker(session);
}

// The agent has stopped and is waiting on the user (a question or a decision):
// product-ui's sessionAwaitsDecision, which the board orders its lanes by too.
export function sessionNeedsInput(session: {
	activity?: SessionActivity | null;
	displayStatus?: string;
	status: SessionStatus;
}): boolean {
	return sessionAwaitsDecision(session);
}

/**
 * A sidebar row that shows the question mark: its agent is waiting on a
 * decision and is not working. The row's glyph and the sidebar's order both
 * read this, so a row that shows the mark is always among the first.
 */
export function asksForDecision(session: Parameters<typeof getSessionRowIndicator>[0]): boolean {
	return getSessionRowIndicator(session) === "input";
}

// Mirrors the board card's needs-attention check; waiting on input is handled
// before this by sessionNeedsInput.
function sessionNeedsYou(session: {
	displayStatus?: string;
	status: SessionStatus;
}): boolean {
	switch (session.displayStatus) {
		case "CI failing":
		case "Merge conflicts":
		case "Changes requested":
			return true;
		case undefined:
			// A daemon too old to send `displayStatus`: the card falls back to the zone.
			return attentionZone(session.status) === "action";
		default:
			return false;
	}
}

export function getKanbanColumnView(
	column: KanbanColumn,
	t: TFunction = appI18n.t,
): KanbanColumnView {
	return getPortableKanbanColumnView(column, productUITranslator(t));
}

export function getSessionTimelinePillView(
	status: SessionTimelinePillStatus,
	t: TFunction = appI18n.t,
): SessionTimelinePillView {
	return getPortableSessionTimelinePillView(status, productUITranslator(t));
}

/** Live labels for the current locale (getters re-resolve on each access). */
export const attentionZoneLabel: Record<AttentionZone, string> = {
	get merge() {
		return getAttentionZoneViewForZone("merge").label;
	},
	get action() {
		return getAttentionZoneViewForZone("action").label;
	},
	get pending() {
		return getAttentionZoneViewForZone("pending").label;
	},
	get working() {
		return getAttentionZoneViewForZone("working").label;
	},
	get done() {
		return getAttentionZoneViewForZone("done").label;
	},
};

export {
	attentionZone,
	attentionZoneOrder,
	boardAttentionZoneOrder,
	boardKanbanColumnOrder,
	isAgentActivityWorking,
	isSessionIdle,
};
export type {
	AgentActivityView,
	AttentionZone,
	AttentionZoneView,
	KanbanColumnView,
	SessionStatusView,
	SessionTimelinePillStatus,
	SessionTimelinePillView,
};
