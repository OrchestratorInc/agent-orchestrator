// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	attentionZone,
	getAgentActivityView,
	getAttentionZoneView,
	getSessionRowIndicator,
	getSessionRowMarker,
	getSessionStatusDotView,
	getSessionStatusView,
	getSessionTimelinePillView,
	isAgentActivityWorking,
	isSessionIdle,
} from "./session-presentation";
import type { WorkspaceSession } from "../types/workspace";

function sessionWith(overrides: Partial<WorkspaceSession>): WorkspaceSession {
	return {
		id: "sess-1",
		workspaceId: "ws-1",
		workspaceName: "my-app",
		title: "fix-bug",
		provider: "claude-code",
		branch: "feat/x",
		status: "working",
		updatedAt: "2026-01-01T00:00:00Z",
		prs: [],
		...overrides,
	};
}

const openPr: WorkspaceSession["prs"][number] = {
	number: 7,
	url: "https://github.com/acme/app/pull/7",
	state: "open",
	ci: "unknown",
	review: "none",
	mergeability: "unknown",
	reviewComments: false,
	updatedAt: "2026-01-01T00:00:00Z",
};

describe("session presentation", () => {
	describe("sidebar row indicator", () => {
		const mergeable: Partial<WorkspaceSession> = {
			status: "mergeable",
			scmStatus: "mergeable",
			kanbanColumn: "ready",
			displayStatus: "Mergeable",
			prs: [{ ...openPr, mergeability: "mergeable", ci: "passing", review: "approved" }],
		};

		it("shows the working spinner while the agent works, even with a PR open", () => {
			expect(getSessionRowIndicator(sessionWith({
				...mergeable,
				status: "working",
				activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
			}))).toBe("working");
		});

		it("shows the fixing_ci state while an active agent is fixing CI failures", () => {
			expect(getSessionRowIndicator(sessionWith({
				status: "working",
				scmStatus: "ci_failed",
				kanbanColumn: "validating",
				displayStatus: "Fixing CI failures",
				activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
			}))).toBe("fixing_ci");
		});

		it("shows the PR icon once the agent is idle", () => {
			expect(getSessionRowIndicator(sessionWith({
				...mergeable,
				activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
			}))).toBe("ready");
		});

		it("flags a session waiting on the user ahead of its PR", () => {
			expect(getSessionRowIndicator(sessionWith({
				...mergeable,
				status: "needs_input",
				activity: { state: "waiting_input", lastActivityAt: "2026-01-01T00:00:00Z" },
			}))).toBe("input");
		});

		it("asks rather than alarms for a permission prompt, and keeps the red alert for failures", () => {
			expect(getSessionRowIndicator(sessionWith({
				status: "idle",
				activity: { state: "blocked", lastActivityAt: "2026-01-01T00:00:00Z" },
			}))).toBe("input");
			expect(getSessionRowIndicator(sessionWith({
				status: "ci_failed",
				displayStatus: "CI failing",
				activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" },
			}))).toBe("attention");
		});

		it("spins while the session is still being set up", () => {
			expect(getSessionRowIndicator(sessionWith({ ...mergeable, provisionState: "provisioning" }))).toBe("working");
		});

		it("never spins for a terminated session", () => {
			expect(getSessionRowIndicator(sessionWith({
				status: "terminated",
				displayStatus: "Terminated",
				activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" },
			}))).toBeNull();
		});
	});

	it.each([
		["Waiting on base PR", null],
		["Needs approval", "review"],
		["Review failed", "review"],
		["Review cancelled", "review"],
		// A worker phrase says nothing about the PR.
		["Exited", null],
		["Approved", "ready"],
		["Mergeable", "ready"],
		["Merge conflicts", "attention"],
	] as const)("maps ready-to-merge sessions with %s to marker %s", (displayStatus, marker) => {
		expect(getSessionRowMarker(sessionWith({
			status: "pr_open",
			scmStatus: "pr_open",
			kanbanColumn: "ready",
			displayStatus,
		}))).toBe(marker);
	});

	it.each([
		["needs_attention", "Exited", "attention"],
		["finished", "Merged", "merged"],
		// An older daemon's needs_review: a person-action status needs attention.
		["needs_review", "Exited", "attention"],
	] as const)("maps a %s session with a PR showing %s to marker %s", (kanbanColumn, displayStatus, marker) => {
		expect(getSessionRowMarker(sessionWith({
			status: "ci_failed",
			scmStatus: "ci_failed",
			kanbanColumn,
			displayStatus,
			prs: [openPr],
		}))).toBe(marker);
	});

	it("gives the merge mark only to a finished session whose PR merged", () => {
		const finished = (overrides: Partial<WorkspaceSession>) =>
			getSessionRowMarker(sessionWith({ status: "idle", kanbanColumn: "finished", ...overrides }));
		// A task reported done with no PR: nothing merged, so no merge mark.
		expect(finished({ displayStatus: "Done", prs: [] })).toBeNull();
		expect(finished({ displayStatus: "Merged", prs: [{ ...openPr, state: "merged" }] })).toBe("merged");
		// An older daemon sends no phrase: the merged PR still decides.
		expect(finished({ prs: [{ ...openPr, state: "merged" }] })).toBe("merged");
		expect(finished({ prs: [] })).toBeNull();
	});

	it("keeps a stopped agent with no PR quiet in Needs attention unless it asked something", () => {
		const stopped = (overrides: Partial<WorkspaceSession>) =>
			getSessionRowMarker(sessionWith({ status: "idle", kanbanColumn: "needs_attention", displayStatus: "Idle", ...overrides }));
		expect(stopped({})).toBeNull();
		expect(stopped({ displayStatus: "Exited" })).toBeNull();
		// Merged PRs are history: a session prompted again after they landed
		// and then stopped is as quiet as one with no PR.
		expect(stopped({ prs: [{ ...openPr, state: "merged" }] })).toBeNull();
		expect(stopped({ displayStatus: "Needs input", activity: { state: "waiting_input", lastActivityAt: "" } })).toBe("input");
	});

	it.each([
		["Review cancelled", null],
		["Review failed", "review"],
		["Review scheduled", null],
		["Reviewing", null],
	] as const)("maps validating sessions with %s to marker %s", (displayStatus, marker) => {
		expect(getSessionRowMarker(sessionWith({
			status: "commented",
			scmStatus: "commented",
			kanbanColumn: "validating",
			displayStatus,
		}))).toBe(marker);
	});

	it.each([
		["active", "Working", true, "bg-status-working animate-status-pulse"],
		["idle", "Idle", false, "bg-status-idle"],
		["waiting_input", "Input Needed", false, "bg-status-needs-you"],
		["blocked", "Awaiting Decision", false, "bg-status-needs-you"],
		["exited", "Exited", false, "bg-status-exited"],
		["unknown", "Unknown", false, "bg-status-unknown"],
	] as const)("maps %s agent activity to %s", (state, label, breathe, indicatorClassName) => {
		expect(getAgentActivityView({ state, lastActivityAt: "" })).toMatchObject({
			label,
			breathe,
			indicatorClassName,
		});
	});

	it("uses raw agent activity, not session status, for working indicators", () => {
		expect(isAgentActivityWorking({ state: "active", lastActivityAt: "" })).toBe(true);
		expect(isAgentActivityWorking({ state: "idle", lastActivityAt: "" })).toBe(false);
		expect(isAgentActivityWorking(undefined)).toBe(false);
	});

	it.each([
		["working", "Working"],
		["idle", "Idle"],
		["needs_input", "Input needed"],
		["no_signal", "No signal"],
		["ci_failed", "CI failed"],
		["changes_requested", "Changes requested"],
		["review_pending", "Review pending"],
		["draft", "Draft PR"],
		["pr_open", "PR open"],
		["approved", "Approved"],
		["mergeable", "Ready"],
		["merged", "Merged"],
		["exited", "Exited"],
		["terminated", "Terminated"],
		["unknown", "Unknown status"],
	] as const)("maps %s session status to %s", (status, label) => {
		expect(getSessionStatusView(status).label).toBe(label);
	});

	it("uses distinct session-card tones for idle, no signal, and PR waiting states", () => {
		expect(getSessionStatusView("idle").className).toBe("text-status-idle");
		expect(getSessionStatusView("no_signal").className).toBe("text-status-unknown");
		expect(getSessionStatusView("draft").className).toBe("text-status-in-review");
		expect(getSessionStatusView("pr_open").className).toBe("text-status-in-review");
		expect(getSessionStatusView("review_pending").className).toBe("text-status-in-review");
		expect(getSessionStatusView("exited").className).toBe("text-status-exited");
	});

	it.each([
		["approved", "merge", "Ready to merge"],
		["mergeable", "merge", "Ready to merge"],
		["needs_input", "action", "Needs you"],
		["exited", "action", "Needs you"],
		["no_signal", "action", "Needs you"],
		["ci_failed", "action", "Needs you"],
		["changes_requested", "action", "Needs you"],
		["unknown", "action", "Needs you"],
		["review_pending", "pending", "In review"],
		["pr_open", "pending", "In review"],
		["draft", "pending", "In review"],
		["working", "working", "Working"],
		["idle", "working", "Working"],
		["merged", "merge", "Ready to merge"],
		["terminated", "done", "Terminated"],
	] as const)("maps %s to the %s attention zone", (status, zone, label) => {
		expect(attentionZone(sessionWith({ status }))).toBe(zone);
		expect(getAttentionZoneView(status)).toMatchObject({ zone, label });
	});

	it.each([
		["idle", "bg-status-working"],
		["working", "bg-status-working"],
		["needs_input", "bg-status-needs-you"],
		["exited", "bg-passive"],
		["no_signal", "bg-status-needs-you"],
		["ci_failed", "bg-status-needs-you"],
		["changes_requested", "bg-status-needs-you"],
		["unknown", "bg-status-needs-you"],
		["draft", "bg-status-validating"],
		["pr_open", "bg-status-validating"],
		["review_pending", "bg-status-validating"],
		["approved", "bg-status-ready"],
		["mergeable", "bg-status-ready"],
		["merged", "bg-status-merged"],
		["terminated", "bg-status-terminated"],
	] as const)("paints the %s session dot with its board-lane tone", (status, dotClassName) => {
		expect(getSessionStatusDotView(sessionWith({ status }))).toMatchObject({ className: dotClassName });
	});

	it.each([
		["building", "bg-status-working"],
		["validating", "bg-status-validating"],
		["needs_attention", "bg-status-needs-you"],
		["ready", "bg-status-ready"],
		["finished", "bg-status-merged"],
		["archive", "bg-status-terminated"],
	] as const)("paints a session in the %s lane with the card's lane tone", (kanbanColumn, dotClassName) => {
		expect(getSessionStatusDotView(sessionWith({ status: "working", kanbanColumn, prs: [openPr] }))).toMatchObject({
			className: dotClassName,
		});
	});

	it("keeps the dot quiet for a stopped agent with no PR in Needs attention", () => {
		expect(getSessionStatusDotView(sessionWith({ status: "idle", kanbanColumn: "needs_attention", displayStatus: "Idle" }))).toEqual({
			className: "bg-passive",
			breathe: false,
		});
			expect(getSessionStatusDotView(sessionWith({
			status: "idle", kanbanColumn: "needs_attention", displayStatus: "Idle", prs: [{ ...openPr, state: "merged" }],
		}))).toEqual({ className: "bg-passive", breathe: false });
	});

	it("lets a session that needs the user override its lane tone", () => {
		const needsYou = (overrides: Partial<WorkspaceSession>) =>
			getSessionStatusDotView(sessionWith({ kanbanColumn: "ready", scmStatus: "pr_open", ...overrides }));

		expect(needsYou({ status: "needs_input" }).className).toBe("bg-status-needs-you");
		expect(needsYou({ status: "working", activity: { state: "waiting_input", lastActivityAt: "" } }).className).toBe(
			"bg-status-needs-you",
		);
		expect(needsYou({ status: "working", activity: { state: "blocked", lastActivityAt: "" } }).className).toBe(
			"bg-status-needs-you",
		);
		for (const displayStatus of ["Blocked", "Needs input", "CI failing", "Merge conflicts", "Changes requested"]) {
			expect(needsYou({ status: "working", displayStatus }).className).toBe("bg-status-needs-you");
		}
		// A calm display phrase keeps the lane tone.
		expect(needsYou({ status: "working", displayStatus: "Needs approval" }).className).toBe("bg-status-ready");
	});

	it("prefers SCM state over runtime status for the dot tone", () => {
		// A running agent drives status to `working`, which would erase every PR
		// tone in the sidebar. SCM state wins so the row keeps its lane tone.
		const merged = sessionWith({
			status: "working",
			scmStatus: "merged",
			activity: { state: "active", lastActivityAt: "" },
		});

		expect(getSessionStatusDotView(merged)).toEqual({ className: "bg-status-merged", breathe: false });
	});

	it("flags only sessions waiting on the user for the alert icon", () => {
		const flagged = (overrides: Partial<WorkspaceSession>) => getSessionStatusDotView(sessionWith(overrides)).needsInput;

		expect(flagged({ status: "needs_input" })).toBe(true);
		expect(flagged({ status: "working", activity: { state: "waiting_input", lastActivityAt: "" } })).toBe(true);
		expect(flagged({ status: "working", activity: { state: "blocked", lastActivityAt: "" } })).toBe(true);
		expect(flagged({ status: "working", kanbanColumn: "ready", scmStatus: "pr_open", displayStatus: "Blocked" })).toBe(true);
		// Needs attention, but not waiting on input: keeps the orange-red dot.
		expect(flagged({ status: "ci_failed", displayStatus: "CI failing" })).toBeUndefined();
		expect(flagged({ status: "working" })).toBeUndefined();
	});

	it("holds the dot still for a merged or closed PR even while the agent keeps running", () => {
		const active = { state: "active", lastActivityAt: "" } as const;

		expect(
			getSessionStatusDotView(sessionWith({ status: "working", kanbanColumn: "ready", displayStatus: "Merged", activity: active })),
		).toEqual({ className: "bg-status-merged", breathe: false });
		expect(
			getSessionStatusDotView(
				sessionWith({ status: "working", kanbanColumn: "ready", displayStatus: "Closed without merge", activity: active }),
			),
		).toEqual({ className: "bg-status-exited", breathe: false });
		// A mergeable PR is not done: its agent may still be working on it.
		expect(
			getSessionStatusDotView(sessionWith({ status: "working", kanbanColumn: "ready", displayStatus: "Mergeable", activity: active })),
		).toEqual({ className: "bg-status-ready", breathe: true });
	});

	it("paints a Merged display status purple only inside the Ready lane", () => {
		const dot = (overrides: Partial<WorkspaceSession>) => getSessionStatusDotView(sessionWith(overrides)).className;

		expect(dot({ status: "working", kanbanColumn: "ready", displayStatus: "Merged" })).toBe("bg-status-merged");
		expect(dot({ status: "working", kanbanColumn: "ready", displayStatus: "Mergeable" })).toBe("bg-status-ready");
		// A merged PR beside a live failing one does not speak for the session.
		expect(dot({ status: "ci_failed", scmStatus: "ci_failed", kanbanColumn: "validating", displayStatus: "CI failing" })).toBe(
			"bg-status-needs-you",
		);
		expect(dot({ status: "terminated", kanbanColumn: "archive", displayStatus: "Terminated" })).toBe("bg-status-terminated");
	});

	it("keeps board-section color while raw working activity starts the motion", () => {
		const scmStatus = "mergeable" as const;

		expect(
			getSessionStatusDotView(sessionWith({ status: "idle", scmStatus, activity: { state: "idle", lastActivityAt: "" } })),
		).toEqual({ className: "bg-status-ready", breathe: false });
		expect(
			getSessionStatusDotView(
				sessionWith({ status: "working", scmStatus, activity: { state: "active", lastActivityAt: "" } }),
			),
		).toEqual({ className: "bg-status-ready", breathe: true });
	});

	it("colours the dot from the PR the card's phrase describes, not the worst PR", () => {
		// Two PRs: the card reads "Mergeable" from one while the other fails CI,
		// so scmStatus aggregates to ci_failed. The dot must agree with the card.
		const session = sessionWith({ status: "idle", scmStatus: "ci_failed", kanbanColumn: "ready", displayStatus: "Mergeable" });

		expect(getSessionStatusDotView(session)).toEqual({ className: "bg-status-ready", breathe: false });
	});

	it.each(["Working", "", undefined])("falls back to SCM state for the phrase %s", (displayStatus) => {
		const session = sessionWith({
			status: "working",
			scmStatus: "mergeable",
			displayStatus,
			activity: { state: "active", lastActivityAt: "" },
		});

		expect(getSessionStatusDotView(session)).toEqual({ className: "bg-status-ready", breathe: true });
	});

	it("uses a blinking blue dot when an idle-section session starts working", () => {
		expect(
			getSessionStatusDotView(
				sessionWith({ status: "idle", activity: { state: "active", lastActivityAt: "" } }),
			),
		).toEqual({ className: "bg-status-working", breathe: true });
	});

	it("paints a closed-without-merge session red", () => {
		expect(
			getSessionStatusDotView(
				sessionWith({ status: "idle", displayStatus: "Closed without merge" }),
			),
		).toEqual({ className: "bg-status-exited", breathe: false });
	});

	it("keeps activity indicator color independent from PR and CI presentation", () => {
		const active = getAgentActivityView({ state: "active", lastActivityAt: "" });
		const idle = getAgentActivityView({ state: "idle", lastActivityAt: "" });

		expect(active.indicatorClassName).toBe("bg-status-working animate-status-pulse");
		expect(idle.indicatorClassName).toBe("bg-status-idle");
	});

	it("uses a muted accent treatment for In Review instead of idle gray", () => {
		expect(getAttentionZoneView("review_pending")).toMatchObject({
			dot: "var(--color-status-in-review)",
			titleClassName: "text-status-in-review",
			dotClassName: "bg-status-in-review",
		});
	});

	it("classifies only backend-derived idle sessions for the work lane", () => {
		expect(isSessionIdle(sessionWith({ status: "idle" }))).toBe(true);
		expect(
			isSessionIdle(
				sessionWith({
					status: "idle",
					activity: { state: "active", lastActivityAt: "" },
					prs: [openPr],
				}),
			),
		).toBe(true);
		expect(
			isSessionIdle(
				sessionWith({
					status: "working",
					activity: { state: "idle", lastActivityAt: "" },
					prs: [openPr],
				}),
			),
		).toBe(false);
		expect(
			isSessionIdle(
				sessionWith({
					status: "working",
					activity: { state: "active", lastActivityAt: "" },
				}),
			),
		).toBe(false);
		expect(isSessionIdle(sessionWith({ status: "working" }))).toBe(false);
	});

	it.each([
		["no_signal", "No Signal", "var(--color-status-unknown)"],
		["ci_failed", "CI Failed", "var(--color-status-exited)"],
		["changes_requested", "Changes Requested", "var(--color-status-needs-you)"],
	] as const)("centralizes the %s timeline pill", (status, label, tone) => {
		expect(getSessionTimelinePillView(status)).toMatchObject({ label, tone, breathe: false });
	});
});
