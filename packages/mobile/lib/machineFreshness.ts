// How current one machine's rows are, as the dot beside its name says it.
// Free of React Native imports so it can be unit-tested directly.
//
// This replaced a full-width banner above the board. The banner spoke for one
// machine without naming it, while the board mixed that machine's rows with
// Cloud's and other machines'. It also keyed its red state on the poll's error,
// which a failed endpoint race never sets, so a machine that had stopped
// answering read as an amber "Showing data from 3m ago" instead.
//
// The state belongs to the machine, so it is drawn on the machine: a dot on its
// filter chip and beside its name on each row. Healthy machines draw nothing.

import { classifyLink, EMPTY_LINK_TRACKER, type LinkTracker, type PhoneNetwork } from "./linkHealth";
import { STALE_AFTER_MS, staleAgeLabel } from "./screenState";
import type { Theme } from "./theme";

/**
 * - live: current, or still making its first connection. Draws nothing.
 * - lagging: its rows have not been refreshed for a while, or it has just
 *   stopped answering. Amber.
 * - unreachable: it has stopped answering for long enough to call it down, or
 *   it answers with an error (a rejected password, an incompatible version).
 *   Red.
 */
export type MachineFreshness = "live" | "lagging" | "unreachable";

export type FreshnessInput = {
	connection: "closed" | "connecting" | "open";
	loading: boolean;
	error: string | null;
	/** The HTTP status of the last failure; null when nothing answered at all. */
	errorStatus?: number | null;
	lastSyncAt: number;
	linkTracker?: LinkTracker;
};

/**
 * The phone having no network is not the machine's fault, so it never lights a
 * machine's dot: every machine would turn red at once and the cause would be
 * nowhere on screen. The page says it once instead (see `phoneOffline`).
 */
export function machineFreshness(host: FreshnessInput, phone: PhoneNetwork, now: number): MachineFreshness {
	const link = classifyLink(host.linkTracker ?? EMPTY_LINK_TRACKER, phone, now);
	if (link === "phone-offline") return "live";
	if (link === "unreachable") return "unreachable";
	// Answered, but with an error: the link works and the machine said no. A
	// failure with no status (a timeout, a refused connection) is the link's,
	// and classifyLink gives that its grace period above.
	if (host.connection !== "open" && host.error && host.errorStatus != null && !host.loading) return "unreachable";
	if (link === "reconnecting") return "lagging";
	// Never synced is a first connection, which the board's loader covers.
	if (host.lastSyncAt > 0 && now - host.lastSyncAt >= STALE_AFTER_MS) return "lagging";
	return "live";
}

/** Freshness per machine id, for the chips and rows to look up. */
export function freshnessByHost(
	hosts: readonly (FreshnessInput & { hostId: string })[],
	phone: PhoneNetwork,
	now: number,
): Map<string, MachineFreshness> {
	return new Map(hosts.map((host) => [host.hostId, machineFreshness(host, phone, now)]));
}

/** A string that changes only when some machine's freshness does, for memo keys. */
export function freshnessKey(freshness: ReadonlyMap<string, MachineFreshness>): string {
	let key = "";
	for (const [id, state] of freshness) if (state !== "live") key += `${id}=${state}\n`;
	return key;
}

export type FreshnessTone = "muted" | "warning" | "danger";

/** The dot's tone for a machine, or null for a live one, which wears no dot. */
export function freshnessTone(freshness: MachineFreshness | undefined): FreshnessTone | null {
	return freshness === "unreachable" ? "danger" : freshness === "lagging" ? "warning" : null;
}

export function freshnessColor(t: Pick<Theme, "red" | "amber" | "textTertiary">, tone: FreshnessTone): string {
	return tone === "danger" ? t.red : tone === "warning" ? t.amber : t.textTertiary;
}

/** Spoken after the machine's name, so a screen reader hears what the dot shows. */
export function freshnessAccessibilityLabel(freshness: MachineFreshness | undefined): string {
	switch (freshness) {
		case "lagging":
			return "updates delayed";
		case "unreachable":
			return "can't reach";
		default:
			return "";
	}
}

/** What a machine's state says in one line, or null when there is nothing to say (see composerMachineState). */
export function freshnessLine({
	machine,
	freshness,
	lastSyncAt,
	phoneOffline,
	now,
}: {
	machine: string | undefined;
	freshness: MachineFreshness | undefined;
	lastSyncAt: number;
	phoneOffline: boolean;
	now: number;
}): { tone: FreshnessTone; text: string; retry: boolean } | null {
	// Under a minute, the age says nothing the state doesn't ("updated moments
	// ago" beside "Can't reach" reads as a contradiction), so it is left off.
	const age = lastSyncAt > 0 && now - lastSyncAt >= 60_000 ? ` · updated ${staleAgeLabel(now - lastSyncAt)}` : "";
	if (phoneOffline) return { tone: "muted", text: `You're offline${age}`, retry: false };
	const name = machine?.trim() || "your machine";
	if (freshness === "unreachable") return { tone: "danger", text: `Can't reach ${name}${age}`, retry: true };
	if (freshness !== "lagging") return null;
	// Lagging only because the link just dropped: the rows are still recent, so
	// their age says nothing useful yet.
	return { tone: "warning", text: age ? `${name}${age}` : `Reconnecting to ${name}…`, retry: true };
}

/**
 * What a chat's composer says about its machine, or null while it answers.
 *
 * The chat says it in the composer rather than in a line over the
 * conversation: sending is what an unreachable machine stops, and the field is
 * where the eye is when it matters. The states follow the Cloud composer's
 * language (ComposerStartingShimmer): motion while the app is getting the
 * machine back, stillness once it is stuck.
 *
 * - reconnecting: the link just dropped. The pill shimmers; a message sent now
 *   goes when the machine answers (useConversation re-sends a lost send for a
 *   minute), so sending stays open.
 * - unreachable: the machine is down, or answers with an error. The pill dims
 *   and its round button becomes Retry; the draft is kept for when it is back.
 * - offline: the phone has no network. Dimmed like unreachable, with nothing
 *   to retry: it comes back with the phone's network.
 */
export type ComposerMachineState = {
	kind: "reconnecting" | "unreachable" | "offline";
	/** The empty field's placeholder, and what a screen reader hears. */
	text: string;
};

export function composerMachineState({
	machine,
	freshness,
	lastSyncAt,
	phoneOffline,
	now,
}: {
	machine: string | undefined;
	freshness: MachineFreshness | undefined;
	lastSyncAt: number;
	phoneOffline: boolean;
	now: number;
}): ComposerMachineState | null {
	const line = freshnessLine({ machine, freshness, lastSyncAt, phoneOffline, now });
	if (!line) return null;
	if (phoneOffline) return { kind: "offline", text: line.text };
	if (freshness === "unreachable") return { kind: "unreachable", text: line.text };
	// Lagging: the shimmer says it is being worked on, so the age is left to the
	// board, where "updated 5m ago" beside a moving pill would read as stuck.
	return { kind: "reconnecting", text: `Reconnecting to ${machine?.trim() || "your machine"}…` };
}

/** A string that changes only when the composer's state or words do, for memo keys. */
export function composerMachineStateKey(state: ComposerMachineState | null): string {
	return state ? `${state.kind}\n${state.text}` : "";
}

/** What a machine's state does to the actions that need it. */
export type MachineIssue = {
	kind: ComposerMachineState["kind"];
	/** The machine's name, for copy. */
	machine: string;
};

/** Whether actions that need the machine can't run now. While it reconnects they wait for it instead. */
export function machineBlocks(issue: Pick<MachineIssue, "kind"> | null | undefined): boolean {
	return issue ? issue.kind !== "reconnecting" : false;
}

/** What the controls that need the machine say while it can't run them. */
export function machineIssueTitle(issue: MachineIssue): string {
	if (issue.kind === "offline") return "You're offline";
	return issue.kind === "unreachable" ? `Can't reach ${issue.machine}` : `Reconnecting to ${issue.machine}…`;
}

/** How old a list is, at the end of its first heading. */
export function listAgeText(kind: MachineIssue["kind"], lastSyncAt: number, now: number): string {
	if (kind === "reconnecting") return "Reconnecting…";
	const age = lastSyncAt > 0 && now - lastSyncAt >= 60_000 ? staleAgeLabel(now - lastSyncAt) : "";
	if (kind === "offline") return age ? `Offline · as of ${age}` : "Offline";
	return age ? `As of ${age}` : "Can't reach";
}
