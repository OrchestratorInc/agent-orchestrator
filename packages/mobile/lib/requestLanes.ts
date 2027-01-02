import { LANE_LIMIT } from "./requestLaneLimit";

/**
 * How many requests api.ts lets out to one machine at a time, and in what order.
 *
 * React Native's native HTTP stack holds only a few requests per host at a time
 * (OkHttp's default is 5) and queues the rest where nothing here can reorder
 * them or see how long they waited. After a return to the app the open chat
 * fetches everything it shows at once, about twenty requests; a message sent
 * then waited behind all of them, and on a slow link its 12 s timeout, which
 * ran from the moment it was made, expired before it reached the machine.
 *
 * Holding the queue here instead fixes both: no more than LANE_LIMIT requests
 * go to the native stack per host (its own limit, so nothing waits there), reads may take all but one of them, so an action the user took
 * (anything but a read) never waits for a read already out, an action goes
 * ahead of reads still waiting, and a request's timeout starts when it goes out.
 *
 * Requests that must not wait, the reconnect's own (identity probes, the
 * endpoint refresh, the device-token exchange), go to the native stack beside
 * the queue but are counted in it (`hold`), so the queue knows how many native
 * connections are really free.
 *
 * Requests that run for minutes (a Setup, a device boot, a clone, a message
 * with images) are "long": each holds a native connection that whole time, so
 * at most LANE_LIMIT - 2 of them run at once and the rest wait their turn
 * (their deadline, too, starts when they go out). That leaves one connection
 * for a read and one for an action however many are started, and the lane's
 * room shrinks by each long request running, so the native stack is never
 * asked for more than it runs. A message with images ("upload") is long too,
 * but it is the user's: it goes out at once, never waiting for a Setup to end,
 * and is counted with the long requests. Lanes are keyed by host name, as the
 * native limit is.
 *
 * Free of React Native imports so it can be unit-tested.
 */
// Per platform, at what the native stack runs at once (requestLaneLimit[.android].ts).
export { LANE_LIMIT };

/** The lane a URL's request belongs to: its host name, which the native per-host limit counts by. */
export function laneKey(url: string): string {
	const match = /^[a-z]+:\/\/(\[[^\]]*\]|[^/:?#]*)/i.exec(url);
	return (match?.[1] ?? url).toLowerCase();
}

export type RequestPriority = "action" | "background" | "prefetch";
/**
 * How a request waits in its lane: a read or an action; "long", one that runs
 * for minutes; or "upload", the user's own long request, which never waits.
 */
export type LanePlace = RequestPriority | "long" | "upload";

/** Anything but a read is something the user did: a send, a steer, an approval. */
export function requestPriority(method: string | undefined): RequestPriority {
	const verb = (method ?? "GET").toUpperCase();
	return verb === "GET" || verb === "HEAD" ? "background" : "action";
}

type Waiter = { priority: LanePlace; start: () => void; yielded?: boolean };

function nextWaiting(queue: Waiter[]): Waiter {
	const first = queue[0];
	if (first.priority === "prefetch" && !first.yielded) {
		const read = queue.findIndex((other) => other.priority === "background");
		if (read !== -1) {
			first.yielded = true;
			return queue.splice(read, 1)[0];
		}
	}
	return queue.shift()!;
}

// `long` counts the long requests running; `longQueue` holds those waiting, so
// one that cannot start never holds up the reads and actions behind it.
type Lane = { active: number; long: number; queue: Waiter[]; longQueue: Waiter[] };

export function createRequestLanes(limit = LANE_LIMIT) {
	const lanes = new Map<string, Lane>();
	const laneFor = (key: string): Lane => {
		let lane = lanes.get(key);
		if (!lane) {
			lane = { active: 0, long: 0, queue: [], longQueue: [] };
			lanes.set(key, lane);
		}
		return lane;
	};
	// Long requests leave a read and an action a connection each.
	const longLimit = Math.max(1, limit - 2);
	// Reads leave one slot free for an action; each long request running leaves
	// one fewer, never below that read and that action (longLimit sees to it,
	// uploads aside).
	const room = (priority: RequestPriority, lane: Lane) => priority === "action"
		? Math.max(Math.min(2, limit), limit - lane.long)
		: Math.max(1, limit - lane.long - 1);
	const idle = (lane: Lane) => lane.active === 0 && lane.long === 0 && lane.queue.length === 0 && lane.longQueue.length === 0;
	const startWaiting = (key: string, lane: Lane) => {
		while (lane.longQueue.length > 0 && lane.long < longLimit) lane.longQueue.shift()!.start();
		while (lane.queue.length > 0 && lane.active < room(lane.queue[0].priority as RequestPriority, lane)) nextWaiting(lane.queue).start();
		if (idle(lane)) lanes.delete(key);
	};
	const releaser = (key: string, lane: Lane, place: LanePlace) => {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (place === "long" || place === "upload") lane.long--;
			else lane.active--;
			startWaiting(key, lane);
		};
	};
	const occupy = (lane: Lane, place: LanePlace) => {
		if (place === "long" || place === "upload") lane.long++;
		else lane.active++;
	};
	return {
		/** A slot now when one is free to this kind of request and nothing it must follow is waiting; otherwise null. */
		take(key: string, priority: LanePlace): (() => void) | null {
			const lane = laneFor(key);
			if (priority === "long") {
				if (lane.long >= longLimit || lane.longQueue.length > 0) return null;
			} else if (priority !== "upload") {
				const ahead = priority === "action" ? lane.queue.some((other) => other.priority === "action") : lane.queue.length > 0;
				if (lane.active >= room(priority, lane) || ahead) return null;
			}
			occupy(lane, priority);
			return releaser(key, lane, priority);
		},
		/** Counts a request that goes out now whatever the lane holds; release it when it is done. */
		hold(key: string): () => void {
			const lane = laneFor(key);
			lane.active++;
			return releaser(key, lane, "background");
		},
		/**
		 * Waits for a slot: an action goes ahead of every read still waiting, and
		 * each kind keeps its order; a long request waits for another to end.
		 * Rejects with `abortError()` when `signal` aborts first, and the request
		 * is then never started.
		 */
		wait(key: string, priority: LanePlace, signal: AbortSignal | null | undefined, abortError: () => Error): Promise<() => void> {
			const lane = laneFor(key);
			// An upload never waits (take always lets it out); if asked, it waits as a long request would.
			const queue = priority === "long" || priority === "upload" ? lane.longQueue : lane.queue;
			return new Promise((resolve, reject) => {
				const waiter: Waiter = {
					priority,
					start: () => {
						signal?.removeEventListener("abort", onAbort);
						occupy(lane, priority);
						resolve(releaser(key, lane, priority));
					},
				};
				const onAbort = () => {
					const at = queue.indexOf(waiter);
					if (at < 0) return;
					queue.splice(at, 1);
					if (idle(lane)) lanes.delete(key);
					reject(abortError());
				};
				signal?.addEventListener("abort", onAbort);
				const firstRead = priority === "action" ? queue.findIndex((other) => other.priority !== "action") : -1;
				if (firstRead < 0) queue.push(waiter);
				else queue.splice(firstRead, 0, waiter);
			});
		},
	};
}

/** The app's lanes, shared by api.ts and the requests that go out beside it. */
export const requestLanes = createRequestLanes();

/**
 * Counts a request that goes out beside the queue (the reconnect's own) in its
 * host's lane, without waiting. Call the returned release once its body is read.
 */
export function holdLane(url: string): () => void {
	return requestLanes.hold(laneKey(url));
}
