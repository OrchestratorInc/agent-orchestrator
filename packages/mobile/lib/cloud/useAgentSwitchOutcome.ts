import { useEffect, useRef, useState } from "react";

/**
 * Reads the session once an agent switch has left Cloud's status, which drops a
 * finished one without saying how it ended, and reports when that read landed
 * (`onRead`): the session then names the agent that really runs, whichever it
 * is, as another device may have switched it again meanwhile. A failed read
 * proves nothing, so it is made again when the session is next read (`session`).
 */
export function useAgentSwitchOutcome({ runningId, started, session, read, onRead }: {
	/** The switch running now. */
	runningId: string | undefined;
	/** A switch still counts as started here. */
	started: boolean;
	session: unknown;
	read(): Promise<boolean>;
	onRead(): void;
}): void {
	const latest = useRef({ read, onRead });
	latest.current = { read, onRead };
	const watched = useRef(false);
	const failed = useRef(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (runningId) { watched.current = true; return; }
		if (!watched.current && !started) return;
		watched.current = false;
		let cancelled = false;
		void latest.current.read().catch(() => false).then((landed) => {
			if (cancelled) return;
			if (landed) latest.current.onRead();
			else failed.current = true;
		});
		return () => { cancelled = true; failed.current = false; };
	}, [attempt, runningId, started]);
	useEffect(() => {
		if (!failed.current) return;
		failed.current = false;
		setAttempt((count) => count + 1);
	}, [session]);
}
