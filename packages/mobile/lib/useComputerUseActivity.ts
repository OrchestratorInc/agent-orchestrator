import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getComputerUseTimeline } from "./api";
import type { ConversationTurn } from "./chat/types";
import { machineIdentity, type ServerConfig } from "./config";
import { shouldKeepPolling } from "./connectionError";

const POLL_MS = 8_000;
/** How long the daemon's LAN lockout lasts after a 429. */
const LOCKOUT_MS = 60_000;

type Read = { scope: string; newest: number | null };

export type ComputerUseActivity = {
	/** The session has made a computer-use call: the menu can open its steps. */
	hasSteps: boolean;
	/** The running turn has made one: the composer shows its shortcut. */
	active: boolean;
	/** Reads once now, whether or not the chat is visible: for a menu opening
	 * as its own route, which takes the chat's focus while it is open. */
	refresh: () => void;
};

/**
 * Computer use has no device lease, so this reads the session's timeline: once
 * when the chat opens and again when a turn starts or ends. It polls only while
 * a turn runs in a session that already has steps, and stops once that turn
 * makes one. A session's first step therefore lists Computer use in the menu
 * when its turn ends, or when the menu opens (`refresh`). Steps from earlier
 * turns stay reachable through the menu.
 */
export function useComputerUseActivity(config: ServerConfig | null | undefined, id: string, visible: boolean, runningTurn: ConversationTurn | undefined, activity?: string): ComputerUseActivity {
	const scope = config && id ? `${machineIdentity(config)}\n${id}` : "";
	// Only the real start: a queued turn has none yet, and its enqueue time
	// could match steps the previous turn made after it.
	const start = runningTurn?.startedAt ? Date.parse(runningTurn.startedAt) : Number.NaN;
	const turn = runningTurn?.id ?? "";
	const [read, setRead] = useState<Read>();
	const [retry, setRetry] = useState(0);
	// Shared by both readers below, per session: a refusal or lockout either
	// one meets holds the other too, and an older read never replaces a newer one.
	const gate = useRef<Gate>(newGate(scope, config));
	// A new pairing gets a fresh gate, so an old refusal does not hold it.
	if (gate.current.scope !== scope || gate.current.config !== config) gate.current = newGate(scope, config);
	const known = read?.scope === scope ? read : undefined;
	const newest = known?.newest ?? null;
	const active = Boolean(turn) && Number.isFinite(start) && newest !== null && newest >= start;
	const live = visible && Boolean(turn) && Number.isFinite(start) && newest !== null && !active;

	// One read on open, on each turn start and end, on each change of `activity`
	// (a terminal has no turns), and after a lockout. A 404
	// (an older daemon) holds nothing: the next of these reads asks again, so
	// the entry returns once the paired computer is updated.
	useEffect(() => {
		if (!visible || !config || !scope) return;
		const controller = new AbortController();
		void readTimeline(config, id, gate.current, controller.signal, setRead, setRetry);
		return () => controller.abort();
	}, [activity, config, id, retry, scope, turn, visible]);

	// Then, while the running turn may still make its first step, every few seconds.
	useEffect(() => {
		if (!live || !config) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tick = async () => {
			if (await readTimeline(config, id, gate.current, controller.signal, setRead, setRetry) && !controller.signal.aborted) timer = setTimeout(() => void tick(), POLL_MS);
		};
		timer = setTimeout(() => void tick(), POLL_MS);
		return () => { controller.abort(); clearTimeout(timer); };
	}, [config, id, live, retry, scope]);

	// A pending lockout retry belongs to its session: clear the timer of the
	// gate this effect started with, not the one that replaced it.
	useEffect(() => {
		const owned = gate.current;
		return () => clearTimeout(owned.lockout);
	}, [config, scope]);

	// The newest values for `refresh`, which stays the same function so the
	// menu that calls it is not rebuilt on every read.
	const latest = useRef({ config, id, scope });
	latest.current = { config, id, scope };
	const refreshing = useRef<AbortController>(undefined);
	const refresh = useCallback(() => {
		const { config, id, scope } = latest.current;
		if (!config || !scope) return;
		refreshing.current?.abort();
		const controller = new AbortController();
		refreshing.current = controller;
		void readTimeline(config, id, gate.current, controller.signal, setRead, setRetry);
	}, []);
	useEffect(() => () => refreshing.current?.abort(), []);

	return { hasSteps: newest !== null, active, refresh };
}

type Gate = {
	scope: string;
	config: ServerConfig | null | undefined;
	/** Reads started, and the newest one applied. */
	started: number;
	applied: number;
	/** Refused for good (401, 403, an incompatible host). */
	refused: boolean;
	/** Locked out (429) until this time. */
	until: number;
	lockout?: ReturnType<typeof setTimeout>;
};

function newGate(scope: string, config: ServerConfig | null | undefined): Gate {
	return { scope, config, started: 0, applied: 0, refused: false, until: 0 };
}

/** Resolves whether polling may go on. */
async function readTimeline(
	config: ServerConfig,
	id: string,
	gate: Gate,
	signal: AbortSignal,
	setRead: (read: Read) => void,
	setRetry: (update: (retry: number) => number) => void,
): Promise<boolean> {
	if (gate.refused || Date.now() < gate.until) return false;
	const order = ++gate.started;
	try {
		const entries = await getComputerUseTimeline(config, id, signal);
		// A read that lands after a refusal never restores what it cleared.
		if (signal.aborted || gate.refused || order < gate.applied) return !signal.aborted;
		gate.applied = order;
		const times = entries.map((entry) => Date.parse(entry.at)).filter(Number.isFinite);
		setRead({ scope: gate.scope, newest: times.length ? Math.max(...times) : null });
		return true;
	} catch (cause) {
		if (signal.aborted || !(cause instanceof ApiError)) return !signal.aborted;
		// Older daemons keep the timeline loopback-only: stop polling until the next read.
		if (cause.status === 404) {
			setRead({ scope: gate.scope, newest: null });
			return false;
		}
		// Wait out the lockout once instead of extending it with more reads.
		if (cause.status === 429) {
			if (Date.now() >= gate.until) {
				gate.until = Date.now() + LOCKOUT_MS;
				clearTimeout(gate.lockout);
				gate.lockout = setTimeout(() => setRetry((retry) => retry + 1), LOCKOUT_MS);
			}
			return false;
		}
		if (!shouldKeepPolling(cause.status)) {
			gate.refused = true;
			// Refused: stop offering what an earlier read found.
			setRead({ scope: gate.scope, newest: null });
			return false;
		}
		return true;
	}
}
