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
 * connections are really free. Requests that run for minutes (a Setup, a device
 * boot, a clone, a message with images) also go out at once and are counted
 * (`holdLong`), without ever taking the last slots reads and actions need. Lanes are keyed by host name, as the native
 * limit is.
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

export type RequestPriority = "action" | "background";

/** Anything but a read is something the user did: a send, a steer, an approval. */
export function requestPriority(method: string | undefined): RequestPriority {
	const verb = (method ?? "GET").toUpperCase();
	return verb === "GET" || verb === "HEAD" ? "background" : "action";
}

type Waiter = { priority: RequestPriority; start: () => void };
// `long`: requests that run for minutes beside the queue (holdLong).
type Lane = { active: number; long: number; queue: Waiter[] };

export function createRequestLanes(limit = LANE_LIMIT) {
	const lanes = new Map<string, Lane>();
	const laneFor = (key: string): Lane => {
		let lane = lanes.get(key);
		if (!lane) {
			lane = { active: 0, long: 0, queue: [] };
			lanes.set(key, lane);
		}
		return lane;
	};
	// Reads leave one slot free for an action. Long requests use native
	// connections too, so each leaves one fewer, but never the last read's slot
	// or the action's beside it: a few Setups must not stop the screen.
	const room = (priority: RequestPriority, lane: Lane) => priority === "action"
		? Math.max(Math.min(2, limit), limit - lane.long)
		: Math.max(1, limit - lane.long - 1);
	const idle = (lane: Lane) => lane.active === 0 && lane.long === 0 && lane.queue.length === 0;
	const startWaiting = (key: string, lane: Lane) => {
		// Actions wait ahead of every read, so the head is always the next to go.
		while (lane.queue.length > 0 && lane.active < room(lane.queue[0].priority, lane)) lane.queue.shift()!.start();
		if (idle(lane)) lanes.delete(key);
	};
	const releaser = (key: string, lane: Lane) => {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			lane.active--;
			startWaiting(key, lane);
		};
	};
	return {
		/** A slot now when one is free to this kind of request and nothing it must follow is waiting; otherwise null. */
		take(key: string, priority: RequestPriority): (() => void) | null {
			const lane = laneFor(key);
			const ahead = priority === "action" ? lane.queue.some((other) => other.priority === "action") : lane.queue.length > 0;
			if (lane.active >= room(priority, lane) || ahead) return null;
			lane.active++;
			return releaser(key, lane);
		},
		/** Counts a request that goes out now whatever the lane holds; release it when it is done. */
		hold(key: string): () => void {
			const lane = laneFor(key);
			lane.active++;
			return releaser(key, lane);
		},
		/**
		 * Counts a request that goes out now and runs for minutes (a Setup, a
		 * device boot, a clone, an upload): it leaves the lane fewer slots, never
		 * fewer than one read and one action. Release it when it is done.
		 */
		holdLong(key: string): () => void {
			const lane = laneFor(key);
			lane.long++;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				lane.long--;
				startWaiting(key, lane);
			};
		},
		/**
		 * Waits for a slot: an action goes ahead of every read still waiting, and
		 * each kind keeps its order. Rejects with `abortError()` when `signal`
		 * aborts first, and the request is then never started.
		 */
		wait(key: string, priority: RequestPriority, signal: AbortSignal | null | undefined, abortError: () => Error): Promise<() => void> {
			const lane = laneFor(key);
			return new Promise((resolve, reject) => {
				const waiter: Waiter = {
					priority,
					start: () => {
						signal?.removeEventListener("abort", onAbort);
						lane.active++;
						resolve(releaser(key, lane));
					},
				};
				const onAbort = () => {
					const at = lane.queue.indexOf(waiter);
					if (at < 0) return;
					lane.queue.splice(at, 1);
					if (idle(lane)) lanes.delete(key);
					reject(abortError());
				};
				signal?.addEventListener("abort", onAbort);
				const firstRead = priority === "action" ? lane.queue.findIndex((other) => other.priority === "background") : -1;
				if (firstRead < 0) lane.queue.push(waiter);
				else lane.queue.splice(firstRead, 0, waiter);
			});
		},
	};
}

export type RequestLanes = ReturnType<typeof createRequestLanes>;

/** The app's lanes, shared by api.ts and the requests that go out beside it. */
export const requestLanes = createRequestLanes();

/**
 * Counts a request that goes out beside the queue (the reconnect's own) in its
 * host's lane, without waiting. Call the returned release once its body is read.
 */
export function holdLane(url: string): () => void {
	return requestLanes.hold(laneKey(url));
}
