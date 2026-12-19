import { useEffect, useState } from "react";
import { ApiError, getComputerUseTimeline } from "./api";
import type { ConversationTurn } from "./chat/types";
import { machineIdentity, type ServerConfig } from "./config";
import { shouldKeepPolling } from "./connectionError";

const POLL_MS = 8_000;
/** How long the daemon's LAN lockout lasts after a 429. */
const LOCKOUT_MS = 60_000;

type Read = { scope: string; newest: number | null; unsupported?: boolean };

export type ComputerUseActivity = {
	/** The session has made a computer-use call: the menu can open its steps. */
	hasSteps: boolean;
	/** The running turn has made one: the composer shows its shortcut. */
	active: boolean;
};

/**
 * Computer use has no device lease, so this reads the session's timeline: once
 * when the chat opens and again when a turn starts or ends. It polls only while
 * a turn runs in a session that already has steps, and stops once that turn
 * makes one. A session's first step therefore lists Computer use in the menu
 * when its turn ends. Steps from earlier turns stay reachable through the menu.
 */
export function useComputerUseActivity(config: ServerConfig | null | undefined, id: string, visible: boolean, runningTurn: ConversationTurn | undefined): ComputerUseActivity {
	const scope = config && id ? `${machineIdentity(config)}\n${id}` : "";
	// Only the real start: a queued turn has none yet, and its enqueue time
	// could match steps the previous turn made after it.
	const start = runningTurn?.startedAt ? Date.parse(runningTurn.startedAt) : Number.NaN;
	const turn = runningTurn?.id ?? "";
	const [read, setRead] = useState<Read>();
	const [retry, setRetry] = useState(0);
	const known = read?.scope === scope ? read : undefined;
	const newest = known?.newest ?? null;
	const unsupported = Boolean(known?.unsupported);
	const active = Boolean(turn) && Number.isFinite(start) && newest !== null && newest >= start;
	const live = visible && Boolean(turn) && Number.isFinite(start) && newest !== null && !active;

	// One read on open, on each turn start and end, and after a lockout.
	useEffect(() => {
		if (!visible || !config || !scope || unsupported) return;
		const controller = new AbortController();
		const reader = timelineReader(config, id, scope, controller.signal, setRead, setRetry);
		void reader.read();
		return () => { controller.abort(); reader.cancel(); };
	}, [config, id, retry, scope, turn, unsupported, visible]);

	// Then, while the running turn may still make its first step, every few seconds.
	useEffect(() => {
		if (!live || !config || unsupported) return;
		const controller = new AbortController();
		const reader = timelineReader(config, id, scope, controller.signal, setRead, setRetry);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const tick = async () => {
			if (await reader.read() && !controller.signal.aborted) timer = setTimeout(() => void tick(), POLL_MS);
		};
		timer = setTimeout(() => void tick(), POLL_MS);
		return () => { controller.abort(); reader.cancel(); clearTimeout(timer); };
	}, [config, id, live, retry, scope, unsupported]);

	return { hasSteps: newest !== null, active };
}

/** read() resolves whether polling may go on. */
function timelineReader(
	config: ServerConfig,
	id: string,
	scope: string,
	signal: AbortSignal,
	setRead: (read: Read) => void,
	setRetry: (update: (retry: number) => number) => void,
) {
	let lockout: ReturnType<typeof setTimeout> | undefined;
	return {
		async read(): Promise<boolean> {
			try {
				const entries = await getComputerUseTimeline(config, id, signal);
				if (signal.aborted) return false;
				const times = entries.map((entry) => Date.parse(entry.at)).filter(Number.isFinite);
				setRead({ scope, newest: times.length ? Math.max(...times) : null });
				return true;
			} catch (cause) {
				if (signal.aborted || !(cause instanceof ApiError)) return !signal.aborted;
				// Older daemons keep the timeline loopback-only.
				if (cause.status === 404) {
					setRead({ scope, newest: null, unsupported: true });
					return false;
				}
				// Wait out the lockout once instead of extending it with more reads.
				if (cause.status === 429) {
					lockout = setTimeout(() => setRetry((retry) => retry + 1), LOCKOUT_MS);
					return false;
				}
				return shouldKeepPolling(cause.status);
			}
		},
		cancel() { clearTimeout(lockout); },
	};
}
