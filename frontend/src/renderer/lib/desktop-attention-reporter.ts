/**
 * Tells every daemon this desktop is connected to (this computer's and each
 * remote host) whether the person is using the app, so each holds back phone
 * pushes the desktop already shows them.
 *
 * The daemon keeps an attended lease for ATTENTION_TTL_SECONDS. While attended,
 * it is renewed every ATTENTION_HEARTBEAT_MS; when the person leaves, every
 * daemon is told at once. If the app quits or loses the connection without
 * saying so, the lease runs out on its own.
 */

/** How often an attended lease is renewed. */
export const ATTENTION_HEARTBEAT_MS = 30_000;
/** How long a lease lasts without renewal; long enough to survive one missed heartbeat. */
export const ATTENTION_TTL_SECONDS = 75;

/** Statuses from a daemon too old to have the attention route. */
const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

export type AttentionTarget = {
	/** Changes when the target is a different daemon or address, so it is told afresh. */
	key: string;
	/** Sends the report; resolves with the HTTP status, or undefined when no response came. */
	report: (body: { attended: boolean; ttlSeconds: number }) => Promise<number | undefined>;
	/** Ends this desktop's lease, best effort. */
	forget: () => Promise<unknown>;
};

export type AttentionReporterDeps = {
	getAttended: () => Promise<boolean>;
	onAttendedChange: (listener: (attended: boolean) => void) => () => void;
	targets: () => AttentionTarget[];
	onTargetsChange: (listener: () => void) => () => void;
	setInterval?: (callback: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
};

/** Starts reporting; returns a function that stops and ends every lease. */
export function startAttentionReporter(deps: AttentionReporterDeps): () => void {
	let attended = false;
	let heardChange = false;
	let stopped = false;
	// Daemons that answered as too old. Skipped until they reconnect, so an old
	// remote host is not sent (and does not report) a failed request every heartbeat.
	const unsupported = new Set<string>();
	let known = new Set(deps.targets().map((target) => target.key));

	const reportTo = (target: AttentionTarget) => {
		if (stopped || unsupported.has(target.key)) return;
		void target.report({ attended, ttlSeconds: ATTENTION_TTL_SECONDS }).then(
			(status) => {
				if (status !== undefined && UNSUPPORTED_STATUSES.has(status)) unsupported.add(target.key);
			},
			() => undefined,
		);
	};
	const reportToAll = () => {
		for (const target of deps.targets()) reportTo(target);
	};
	const setAttended = (next: boolean) => {
		if (next === attended) return;
		attended = next;
		reportToAll();
	};

	const offChange = deps.onAttendedChange((next) => {
		heardChange = true;
		setAttended(next);
	});
	void deps.getAttended().then(
		(initial) => {
			// A change event is newer than this answer.
			if (!heardChange) setAttended(initial);
		},
		() => undefined,
	);

	const offTargets = deps.onTargetsChange(() => {
		const targets = deps.targets();
		const next = new Set(targets.map((target) => target.key));
		for (const key of unsupported) if (!next.has(key)) unsupported.delete(key);
		// A daemon newly connected learns at once; one that was attended-reported
		// before is renewed on the next heartbeat.
		if (attended) for (const target of targets) if (!known.has(target.key)) reportTo(target);
		known = next;
	});

	const startTimer = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms));
	const stopTimer = deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
	const timer = startTimer(() => {
		if (attended) reportToAll();
	}, ATTENTION_HEARTBEAT_MS);

	return () => {
		if (stopped) return;
		stopTimer(timer);
		offChange();
		offTargets();
		if (attended) {
			for (const target of deps.targets()) {
				if (!unsupported.has(target.key)) void target.forget().catch(() => undefined);
			}
		}
		stopped = true;
	};
}
