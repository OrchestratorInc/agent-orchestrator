import type { ServerConfig } from "./config";
import type { ConnStatus } from "./store";

/**
 * One machine's connection, as every screen reads it.
 *
 * Before this, each surface guessed from a different mix of `loading`,
 * `connection`, `error` and whether a config was set, and each attempt to reach
 * a machine reset those fields as if nothing were known: a machine that was
 * down went back to "Connecting" (and the board back to its spinner) on every
 * retry, and one that was connected went back to "Connecting" on every return
 * to the app.
 *
 * The phase is what is known about the machine, and changes only when an
 * attempt or a poll settles:
 *
 *   unknown ──attempt──▶ connecting ──answered──▶ connected
 *                            │                      │  ▲
 *                       unanswered            unanswered│answered
 *                            ▼                      ▼  │
 *                         offline ◀─────────────── offline
 *
 * A later attempt (a retry, a re-race, the check after a resume) only sets
 * `attempting`; it never takes a machine back to connecting. Leaving the app
 * keeps the phase too: the route a machine was reached by must be checked again
 * before a credential is sent to it (a LAN address can belong to another
 * machine when the phone wakes), which is the verified config being null, not
 * the machine being unknown again.
 */
export type MachinePhase = "unknown" | "connecting" | "connected" | "offline";

export type MachineReach = {
	phase: MachinePhase;
	/** An attempt to reach the machine is running. Never a loading state on its own. */
	attempting: boolean;
};

export type ReachEvent =
	/** An attempt to find a verified route started: the first, a retry, a re-race, a resume check. */
	| "attempt"
	/** An attempt found a verified route. The machine's phase waits for its first answer. */
	| "routed"
	/** The machine answered a poll on a verified route. */
	| "answered"
	/** An attempt found no route, or a poll got no usable answer. */
	| "unanswered"
	/** The app left the foreground: nothing is running, the phase stands. */
	| "suspend"
	/** A different machine or pairing: nothing is known about it yet. */
	| "reset";

export const UNKNOWN_REACH: MachineReach = { phase: "unknown", attempting: false };

export function nextReach(reach: MachineReach, event: ReachEvent): MachineReach {
	switch (event) {
		case "attempt":
			return same(reach, { phase: reach.phase === "unknown" ? "connecting" : reach.phase, attempting: true });
		case "routed":
			return same(reach, { phase: reach.phase === "unknown" ? "connecting" : reach.phase, attempting: false });
		case "answered":
			return same(reach, { phase: "connected", attempting: false });
		case "unanswered":
			return same(reach, { phase: "offline", attempting: false });
		case "suspend":
			return same(reach, { phase: reach.phase, attempting: false });
		case "reset":
			return same(reach, UNKNOWN_REACH);
	}
}

function same(previous: MachineReach, next: MachineReach): MachineReach {
	return previous.phase === next.phase && previous.attempting === next.attempting ? previous : next;
}

/** Nothing is known about the machine yet: the only time a screen may show it as loading. */
export function reachIsLoading(reach: MachineReach): boolean {
	return reach.phase === "unknown" || reach.phase === "connecting";
}

/**
 * The transport state older readers use: open only with a verified route to a
 * machine that has answered. A connected machine whose route is being checked
 * again (after a resume, or a re-race) is "connecting", never "closed", so
 * nothing reads it as offline in that window.
 */
export function reachConnection(reach: MachineReach, verified: ServerConfig | null): ConnStatus {
	if (reach.phase === "offline") return "closed";
	if (reach.phase === "connected" && verified) return "open";
	return "connecting";
}

/**
 * The machine as a person reads it: connected while its route is checked again,
 * offline while it is retried. The status words and dots are drawn from this,
 * not from `connection`. A host without a reach (Orchestrator Cloud) keeps its own.
 */
export function reachStatus(host: { reach?: MachineReach; connection: ConnStatus }): ConnStatus {
	if (!host.reach) return host.connection;
	if (host.reach.phase === "connected") return "open";
	if (host.reach.phase === "offline") return "closed";
	return "connecting";
}

/** What a machine whose check settled without an answer tells a waiting action. */
export class MachineUnreachableError extends Error {
	constructor(name?: string | null) {
		const machine = name?.trim();
		super(`Couldn't reach ${machine || "your machine"}. Make sure Orchestrator is running there, then try again.`);
		this.name = "MachineUnreachableError";
	}
}

type Waiter = { resolve: (config: ServerConfig) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/**
 * Actions waiting for a machine's verified route. A wait ends when the route is
 * verified, when the attempt it waits on settles without one, or after
 * `limitMs` (an attempt is bounded well below it; this only keeps a wait from
 * outliving a lost settle).
 */
export function createConnectionWaiters(limitMs = 60_000) {
	const waiting = new Map<string, Set<Waiter>>();
	const take = (hostId: string): Waiter[] => {
		const set = waiting.get(hostId);
		waiting.delete(hostId);
		return set ? [...set] : [];
	};
	return {
		wait(hostId: string, onTimeout: () => Error): Promise<ServerConfig> {
			return new Promise<ServerConfig>((resolve, reject) => {
				const set = waiting.get(hostId) ?? new Set<Waiter>();
				waiting.set(hostId, set);
				const waiter: Waiter = {
					resolve, reject,
					timer: setTimeout(() => {
						set.delete(waiter);
						reject(onTimeout());
					}, limitMs),
				};
				set.add(waiter);
			});
		},
		has(hostId: string): boolean {
			return (waiting.get(hostId)?.size ?? 0) > 0;
		},
		resolve(hostId: string, config: ServerConfig) {
			for (const waiter of take(hostId)) {
				clearTimeout(waiter.timer);
				waiter.resolve(config);
			}
		},
		reject(hostId: string, error: Error) {
			for (const waiter of take(hostId)) {
				clearTimeout(waiter.timer);
				waiter.reject(error);
			}
		},
	};
}

export type ConnectionWaiters = ReturnType<typeof createConnectionWaiters>;
