// Presentation rules for the notification history list. Pure — no React Native
// or Expo imports — so the wording and the routing decision are unit-testable,
// the same split as pushStatus.ts / push.ts.
import type { Theme } from "./theme";
import type { MachineAppearance } from "./machineAppearance";

export type NotificationVisual = {
	/** lucide icon names, drawn from the renderer's own path data. */
	icon: "message-square-dot" | "git-pull-request-arrow" | "git-merge" | "git-pull-request-closed" | "bell";
	color: string;
	label: string;
};

export type NotificationSection<T> = {
	key: "attention" | "earlier";
	/**
	 * Absent for the read group: the split still orders unread first, but the
	 * rows below it are plainly older and did not need a word to say so.
	 */
	title?: "Needs attention";
	data: T[];
};

export type HostedNotification<T> = T & {
	hostId: string;
	hostName: string;
	hostAppearance?: MachineAppearance;
};

/** Stable identity for an item whose daemon-local id may exist on another host. */
export function notificationIdentity(hostId: string, id: string): string {
	return `${hostId}:${id}`;
}

/** Adds the owning machine to daemon records and produces one recent-first feed. */
export function notificationsAcrossHosts<T extends { id: string; createdAt: string }>(
	batches: readonly { hostId: string; hostName: string; hostAppearance?: MachineAppearance; items: readonly T[] }[],
): HostedNotification<T>[] {
	return batches
		.flatMap(({ hostId, hostName, hostAppearance, items }) => items.map((item) => ({ ...item, hostId, hostName, hostAppearance })))
		.sort((left, right) => {
			const recentFirst = Date.parse(right.createdAt) - Date.parse(left.createdAt);
			if (Number.isFinite(recentFirst) && recentFirst !== 0) return recentFirst;
			return `${left.hostId}:${left.id}`.localeCompare(`${right.hostId}:${right.id}`);
		});
}

export function notificationRowsForHost<T>(items: readonly T[], itemsHostId: string | undefined, activeHostId: string | undefined): readonly T[] {
	return activeHostId && itemsHostId === activeHostId ? items : [];
}

/**
 * Keeps actionable unread history ahead of settled items without disturbing
 * the daemon's newest-first order inside either group.
 */
export function notificationSections<T extends { status: string }>(items: readonly T[]): NotificationSection<T>[] {
	const attention = items.filter((item) => item.status === "unread");
	const earlier = items.filter((item) => item.status !== "unread");
	const sections: NotificationSection<T>[] = [];
	if (attention.length > 0) sections.push({ key: "attention", title: "Needs attention", data: attention });
	if (earlier.length > 0) sections.push({ key: "earlier", data: earlier });
	return sections;
}

/** Icon, colour and short label for one notification type. */
export function notificationVisual(t: Theme, type: string): NotificationVisual {
	switch (type) {
		case "needs_input":
			return { icon: "message-square-dot", color: t.amber, label: "Needs input" };
		case "ready_to_merge":
			return { icon: "git-pull-request-arrow", color: t.green, label: "Ready to merge" };
		case "pr_merged":
			// Not an action colour: merged is settled and not actionable. It went from
			// blue (an action still open) to the grey shared with "done" and "killed",
			// which undersold the one thing that did happen. Purple is merged's own
			// hue now, here and on the row and the card, so the word means one colour.
			return { icon: "git-merge", color: t.purple, label: "Merged" };
		case "pr_closed_unmerged":
			return { icon: "git-pull-request-closed", color: t.red, label: "Closed" };
		case "review_completed":
			return { icon: "git-pull-request-arrow", color: t.green, label: "Review completed" };
		case "review_changes_requested":
			return { icon: "message-square-dot", color: t.amber, label: "Review changes requested" };
		case "turn_finished":
			return { icon: "bell", color: t.green, label: "Replied" };
		// An orchestrator speaking for itself: a question it needs answered, or a
		// routine's result it passes on.
		case "orchestrator_message":
			return { icon: "message-square-dot", color: t.blue, label: "Orchestrator" };
		// Orchestrator Cloud's types, which share this list.
		case "agent_failed":
			return { icon: "bell", color: t.red, label: "Agent failed" };
		case "agent_completed":
			return { icon: "bell", color: t.green, label: "Completed" };
		case "pr_opened":
			return { icon: "git-pull-request-arrow", color: t.blue, label: "PR opened" };
		case "review_feedback":
			return { icon: "message-square-dot", color: t.amber, label: "Review feedback" };
		case "merge_requested":
			return { icon: "git-pull-request-arrow", color: t.amber, label: "Merge requested" };
		case "merge_request_merged":
			return { icon: "git-merge", color: t.purple, label: "Merged" };
		case "merge_request_rejected":
			return { icon: "git-pull-request-closed", color: t.red, label: "Merge rejected" };
		case "write_access_requested":
			return { icon: "message-square-dot", color: t.amber, label: "Write access" };
		case "write_access_approved":
			return { icon: "bell", color: t.green, label: "Can write" };
		case "write_access_declined":
			return { icon: "bell", color: t.textTertiary, label: "Write access" };
		default:
			return { icon: "bell", color: t.textTertiary, label: type || "Notification" };
	}
}

/**
 * Types whose session is the place to answer them. An orchestrator message's
 * session is the orchestrator itself, so a tap opens its chat.
 */
const OPENS_SESSION: ReadonlySet<string> = new Set(["needs_input", "turn_finished", "orchestrator_message"]);

/**
 * Where tapping a notification should land. Mirrors the routing PushManager
 * already applies to a notification tap, so opening an item from history and
 * opening it from the tray agree — the rule lives here rather than being written
 * twice.
 */
export function notificationTarget(n: { type: string; sessionId?: string; hostId?: string; prUrl?: string }, knownHosts: string | ReadonlySet<string> | undefined): string {
	// An older push has no machine identity. It cannot safely open (or mark read)
	// a same-ID session on whichever machine is currently selected. History passes
	// its current host; push taps can name any paired host.
	if (!n.hostId || !(typeof knownHosts === "string" ? n.hostId === knownHosts : knownHosts?.has(n.hostId))) return "/";
	const sessionId = n.sessionId?.trim();
	const hostId = encodeURIComponent(n.hostId);
	if ((n.type === "review_completed" || n.type === "review_changes_requested") && sessionId && n.prUrl) {
		return `/review/${encodeURIComponent(sessionId)}?prUrl=${encodeURIComponent(n.prUrl)}&hostId=${hostId}`;
	}
	return OPENS_SESSION.has(n.type) && sessionId ? `/session/${encodeURIComponent(sessionId)}?hostId=${hostId}` : `/prs?hostId=${hostId}`;
}

/** Compact "3m" / "4h" / "2d" stamp. Returns "" for an unparseable timestamp. */
export function relativeTime(iso: string, now: number = Date.now()): string {
	const then = Date.parse(iso);
	if (Number.isNaN(then)) return "";
	const secs = Math.max(0, Math.round((now - then) / 1000));
	if (secs < 60) return "now";
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	if (days < 7) return `${days}d`;
	return `${Math.floor(days / 7)}w`;
}

/**
 * What tapping a notification should do, given the state of the session behind
 * it. Ported from the renderer's NotificationItem, which decides this with:
 *
 *   offerRestore    = terminated && type === "needs_input"
 *   canOpenSession  = sessionId && sessionsReady && (!terminated || !offerRestore)
 *
 * Review outcomes are the exception: their payload identifies the exact PR,
 * so they can open review detail without waiting for the session board.
 * The distinction the remaining notifications draw is worth keeping: a terminated session behind
 * "needs input" has a paused agent and nothing to show, so restore is the only
 * sensible action. A terminated session behind a PR outcome describes work that
 * already finished — there is nothing to resume, so it stays readable rather
 * than being gated behind a restore nobody wants.
 */
export type NotificationAction =
	| { kind: "open"; sessionId: string }
	| { kind: "review"; sessionId: string; prUrl: string }
	| { kind: "restore"; sessionId: string }
	| { kind: "prs" }
	| { kind: "none" };

export function notificationAction(
	n: { type: string; sessionId?: string; prUrl?: string },
	state: { terminated: boolean; sessionsReady: boolean; restorable?: boolean },
): NotificationAction {
	const sessionId = n.sessionId?.trim();
	if (n.type === "review_completed" || n.type === "review_changes_requested") {
		return sessionId && n.prUrl
			? { kind: "review", sessionId, prUrl: n.prUrl }
			: { kind: "prs" };
	}
	// No session to open: a PR outcome still has somewhere useful to go.
	if (!sessionId) return n.type === "needs_input" ? { kind: "none" } : { kind: "prs" };
	// The board has not loaded yet, so whether it is terminated is unknown.
	// Guessing "open" would land on a screen that cannot resolve the session.
	if (!state.sessionsReady) return { kind: "none" };
	// One the daemon cannot restore (no workspace was ever recorded) just opens.
	const offerRestore = state.terminated && state.restorable !== false && n.type === "needs_input";
	if (offerRestore) return { kind: "restore", sessionId };
	return { kind: "open", sessionId };
}
