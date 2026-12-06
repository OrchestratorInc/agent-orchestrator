import type { ConnectionFailure } from "./connectionError";
import type { LinkHealth } from "./linkHealth";
import type { MachinePhase } from "./machineConnection";

// The Settings "Connected desktop" row. It used to say "Paired" whenever an
// address was saved, so a desktop that had gone away still read as fine right
// above a Test connection row reporting it disconnected. The row now reports
// the board poll's live state, so the two can only disagree for one poll.

export type DesktopStatusTone = "neutral" | "ok" | "error";

export type DesktopStatus = { label: string; tone: DesktopStatusTone };

/**
 * `phase` is what is known about the machine (see machineConnection): it is
 * "Connecting…" only until its first attempt settles, and stays connected
 * while its route is checked again after a resume. `failure` is what the last
 * failed poll was classified as; null when the machine was never reached at
 * all, which is the machine being unreachable. `link` softens that: the phone
 * may be offline, or the link still recovering from a blip.
 */
export function describeDesktopStatus(input: {
	configured: boolean;
	phase: MachinePhase;
	failure: ConnectionFailure | null;
	link?: LinkHealth;
}): DesktopStatus {
	if (!input.configured) return { label: "Set up", tone: "neutral" };
	if (input.link === "phone-offline") return { label: "Phone offline", tone: "neutral" };
	if (input.phase === "connected") return { label: "Connected", tone: "ok" };
	if (input.phase === "unknown" || input.phase === "connecting") return { label: "Connecting…", tone: "neutral" };
	const failure = input.failure ?? "unreachable";
	if (input.link === "reconnecting" && (failure === "unreachable" || failure === "tunnel-rotated")) {
		return { label: "Reconnecting…", tone: "neutral" };
	}
	switch (failure) {
		case "incompatible-host":
			return { label: "Update Orchestrator", tone: "error" };
		case "auth":
			return { label: "Password rejected", tone: "error" };
		case "rate-limited":
			return { label: "Locked out", tone: "error" };
		case "server-error":
			return { label: "Machine error", tone: "error" };
		case "tunnel-rotated":
			return { label: "Address changed", tone: "error" };
		default:
			// Still paired, just not answering. Kept apart from "Set up" so an
			// offline desktop never reads as an unpaired phone.
			return { label: "Unreachable", tone: "error" };
	}
}
