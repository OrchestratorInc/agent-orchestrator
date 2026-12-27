import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PresenceLevel, PresenceSource } from "./app-presence";
import { CLOUD_POLL_IDLE_MIN_MS, CLOUD_POLL_MIN_MS, cloudPollMs, createCloudPacer, jitteredMs, type CloudPacer, type CloudPollBase, type CloudPollOptions } from "./cloud-poll";

function fakePresence(initial: PresenceLevel = "active") {
	let level = initial;
	const listeners = new Set<() => void>();
	const source: PresenceSource = {
		level: () => level,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return {
		source,
		set(next: PresenceLevel) {
			level = next;
			for (const listener of [...listeners]) listener();
		},
	};
}

const MINUTES_10 = 10 * 60_000;

describe("cloudPollMs", () => {
	it("reads nothing while away or without an interval", () => {
		expect(cloudPollMs("away", 60_000)).toBeUndefined();
		const bases: CloudPollBase[] = [false, null, undefined, 0, -1, Number.NaN, Infinity];
		for (const base of bases) expect(cloudPollMs("active", base)).toBeUndefined();
	});

	it("raises an interval to 30 s while active and 2 minutes while idle, unless the person waits on it", () => {
		expect(cloudPollMs("active", 5_000)).toBe(CLOUD_POLL_MIN_MS);
		expect(cloudPollMs("active", 90_000)).toBe(90_000);
		expect(cloudPollMs("idle", 5_000)).toBe(CLOUD_POLL_IDLE_MIN_MS);
		expect(cloudPollMs("idle", 600_000)).toBe(600_000);
		expect(cloudPollMs("active", 5_000, { userDriven: true })).toBe(5_000);
		expect(cloudPollMs("idle", 5_000, { userDriven: true })).toBe(CLOUD_POLL_IDLE_MIN_MS);
	});

	it("jitters a wait +-20%", () => {
		expect([jitteredMs(1_000, 0), jitteredMs(1_000, 0.5), jitteredMs(1_000, 1)]).toEqual([800, 1_000, 1_200]);
		expect([jitteredMs(1_000, -1), jitteredMs(1_000, 2)]).toEqual([800, 1_200]);
	});

	it("keeps a lease's own time while shown, and renews nothing while away", () => {
		for (const unit of [0, 1]) {
			expect(cloudPollMs("active", 5_000, { lease: true }, unit)).toBe(5_000);
			expect(cloudPollMs("idle", 13 * 60_000, { lease: true }, unit)).toBe(13 * 60_000);
		}
		expect(cloudPollMs("away", 5_000, { lease: true })).toBeUndefined();
	});

	it("goes on while away, at the idle pace, only for what someone has to hear of then", () => {
		expect(cloudPollMs("away", 60_000, { whileAway: true }, 0)).toBe(CLOUD_POLL_IDLE_MIN_MS);
		expect(cloudPollMs("away", 60_000, { whileAway: true }, 1)).toBe(CLOUD_POLL_IDLE_MIN_MS * 1.2);
		expect(cloudPollMs("away", 60_000, { whileAway: false })).toBeUndefined();
	});

	it("spreads each wait +-20% and never under the floor", () => {
		expect(cloudPollMs("active", 60_000, {}, 0)).toBe(48_000);
		expect(cloudPollMs("active", 60_000, {}, 1)).toBe(72_000);
		expect(cloudPollMs("active", 30_000, {}, 0)).toBe(30_000);
		expect(cloudPollMs("active", 30_000, {}, 1)).toBe(36_000);
		expect(cloudPollMs("idle", 60_000, {}, 0)).toBe(120_000);
		expect(cloudPollMs("active", 5_000, { userDriven: true }, 0)).toBe(4_000);
		expect(cloudPollMs("active", 5_000, { userDriven: true }, 1)).toBe(6_000);
	});
});

describe("cloud pacer", () => {
	let client: QueryClient;
	let stops: Array<() => void>;

	beforeEach(() => {
		vi.useFakeTimers();
		client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000, gcTime: Infinity } } });
		stops = [];
	});

	afterEach(() => {
		for (const stop of stops) stop();
		client.clear();
		vi.useRealTimers();
	});

	/** Mounts an observer whose refetchInterval is paced, and records when each read started. */
	async function observe(pacer: CloudPacer, base: number, options?: CloudPollOptions, key = "cloud-test") {
		const reads: number[] = [];
		const observer = new QueryObserver(client, {
			queryKey: [key],
			queryFn: async () => {
				reads.push(Date.now());
				return reads.length;
			},
			refetchInterval: (query) => pacer.poll(query, base, options),
		});
		stops.push(observer.subscribe(() => undefined));
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toHaveLength(1);
		return reads;
	}

	const gaps = (reads: number[]) => reads.slice(1).map((at, index) => at - reads[index]!);

	it("reads every 30 to 36 s while active, with waits that differ", async () => {
		const presence = fakePresence();
		const reads = await observe(createCloudPacer({ presence: presence.source }), 5_000);
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		const waits = gaps(reads);
		expect(waits.length).toBeGreaterThanOrEqual(16);
		expect(waits.length).toBeLessThanOrEqual(20);
		expect(Math.min(...waits)).toBeGreaterThanOrEqual(CLOUD_POLL_MIN_MS);
		expect(Math.max(...waits)).toBeLessThanOrEqual(36_000);
		expect(new Set(waits).size).toBeGreaterThan(1);
	});

	it("keeps a shorter interval the person waits on, +-20%", async () => {
		const presence = fakePresence();
		const reads = await observe(createCloudPacer({ presence: presence.source }), 5_000, { userDriven: true });
		await vi.advanceTimersByTimeAsync(60_000);
		const waits = gaps(reads);
		expect(Math.min(...waits)).toBeGreaterThanOrEqual(4_000);
		expect(Math.max(...waits)).toBeLessThanOrEqual(6_000);
		expect(waits.length).toBeGreaterThanOrEqual(10);
	});

	it("reads every 2 to 2.4 minutes while idle", async () => {
		const presence = fakePresence("idle");
		const reads = await observe(createCloudPacer({ presence: presence.source }), 5_000, { userDriven: true });
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		const waits = gaps(reads);
		expect(waits.length).toBeGreaterThanOrEqual(4);
		expect(Math.min(...waits)).toBeGreaterThanOrEqual(CLOUD_POLL_IDLE_MIN_MS);
		expect(Math.max(...waits)).toBeLessThanOrEqual(144_000);
	});

	it("reads nothing while away and reads at once on coming back when a read is due", async () => {
		const presence = fakePresence();
		const reads = await observe(createCloudPacer({ presence: presence.source }), 60_000);
		presence.set("away");
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		expect(reads).toHaveLength(1);
		presence.set("active");
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toHaveLength(2);
		// Then on the timer again.
		await vi.advanceTimersByTimeAsync(72_000);
		expect(reads).toHaveLength(3);
	});

	it.each([
		["polling view first", [60_000, false]],
		["polling view last", [false, 60_000]],
	] as const)("polls a query again after coming back when another view shows it without polling (%s)", async (_order, bases) => {
		const presence = fakePresence();
		const pacer = createCloudPacer({ presence: presence.source });
		let reads = 0;
		for (const base of bases) {
			const observer = new QueryObserver(client, {
				queryKey: ["shared"],
				queryFn: async () => ++reads,
				refetchInterval: (query) => pacer.poll(query, base),
			});
			stops.push(observer.subscribe(() => undefined));
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toBe(1);
		presence.set("away");
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		expect(reads).toBe(1);
		presence.set("active");
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toBe(2);
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		expect(reads).toBeGreaterThanOrEqual(2 + 8);
		expect(reads).toBeLessThanOrEqual(2 + 13);
	});

	it.each([
		["shorter", (wait: number) => wait < 54_000, -2_000, 0],
		["shorter", (wait: number) => wait < 54_000, 2_000, 1],
		["longer", (wait: number) => wait > 66_000, -2_000, 0],
	] as const)("reads on coming back only once the wait it drew has passed: %s than its interval", async (_which, fits, offset, more) => {
		const presence = fakePresence();
		let wait = Number.NaN;
		let reads = 0;
		// Apps draw different waits: one whose first wait is far from the interval.
		for (let app = 0; app < 100 && !fits(wait); app++) {
			const pacer = createCloudPacer({ presence: presence.source, random: () => app / 100 });
			reads = 0;
			const observer = new QueryObserver(client, {
				queryKey: ["drawn", app],
				queryFn: async () => ++reads,
				refetchInterval: (query) => {
					const next = pacer.poll(query, 60_000);
					if (next !== false) wait = next;
					return next;
				},
			});
			const stop = observer.subscribe(() => undefined);
			await vi.advanceTimersByTimeAsync(0);
			if (fits(wait)) stops.push(stop);
			else stop();
		}
		expect(fits(wait)).toBe(true);
		presence.set("away");
		await vi.advanceTimersByTimeAsync(wait + offset);
		expect(reads).toBe(1);
		presence.set("active");
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toBe(1 + more);
	});

	it("reads on coming back what was marked as changed while away, however recent, but not a read that failed", async () => {
		const presence = fakePresence();
		const pacer = createCloudPacer({ presence: presence.source });
		const counts = { changed: 0, failed: 0 };
		for (const key of ["changed", "failed"] as const) {
			const observer = new QueryObserver(client, {
				queryKey: [key],
				queryFn: async () => {
					counts[key]++;
					if (key === "failed") throw new Error("down");
					return counts[key];
				},
				refetchInterval: (query) => pacer.poll(query, 60_000),
			});
			stops.push(observer.subscribe(() => undefined));
		}
		await vi.advanceTimersByTimeAsync(0);
		presence.set("away");
		await client.invalidateQueries({ refetchType: "none" });
		await vi.advanceTimersByTimeAsync(5_000);
		expect(counts).toEqual({ changed: 1, failed: 1 });
		presence.set("active");
		await vi.advanceTimersByTimeAsync(0);
		expect(counts).toEqual({ changed: 2, failed: 1 });
	});

	describe("a change heard while away", () => {
		/** A shown query whose reads take a second, and fail while `down`; `poll` is its interval. */
		function shown(poll: CloudPollBase = 60_000) {
			const presence = fakePresence();
			const pacer = createCloudPacer({ presence: presence.source });
			const server = { reads: 0, down: false };
			const observer = new QueryObserver(client, {
				queryKey: ["heard"],
				queryFn: async () => {
					const read = ++server.reads;
					await new Promise((resolve) => setTimeout(resolve, 1_000));
					if (server.down) throw new Error("down");
					return read;
				},
				refetchInterval: (query) => pacer.poll(query, poll),
			});
			stops.push(observer.subscribe(() => undefined));
			const query = client.getQueryCache().find({ queryKey: ["heard"] })!;
			/** Leaves, hears a change, and stays away for `ms`. */
			const hear = async (ms: number) => {
				presence.set("away");
				pacer.readOnReturn(query);
				await vi.advanceTimersByTimeAsync(ms);
			};
			const comeBack = async (ms = 1_500) => {
				presence.set("active");
				await vi.advanceTimersByTimeAsync(ms);
			};
			return { observer, server, presence, hear, comeBack };
		}

		it("is read once on return though a read from before it ended after it", async () => {
			const { observer, server, presence, hear, comeBack } = shown();
			await vi.advanceTimersByTimeAsync(1_500);
			void observer.refetch();
			await vi.advanceTimersByTimeAsync(100);
			await hear(2_000);
			expect([server.reads, observer.getCurrentResult().data]).toEqual([2, 2]);
			await comeBack();
			expect([server.reads, observer.getCurrentResult().data]).toEqual([3, 3]);
			presence.set("away");
			await comeBack();
			expect(server.reads).toBe(3);
		});

		it.each([
			["the first read", false],
			["a later read", true],
		])("is read once more when someone is back while %s from before it is still under way", async (_which, later) => {
			const { observer, server, hear, comeBack } = shown();
			if (later) {
				await vi.advanceTimersByTimeAsync(1_500);
				void observer.refetch();
			}
			await vi.advanceTimersByTimeAsync(100);
			const before = server.reads;
			await hear(100);
			await comeBack(3_000);
			expect([server.reads, observer.getCurrentResult().data]).toEqual([before + 1, before + 1]);
		});

		it("is read once on return after failed reads, whether or not the query still polls, and stays until a read succeeds", async () => {
			for (const poll of [60_000, false] as const) {
				const { observer, server, presence, hear, comeBack } = shown(poll);
				server.down = true;
				await vi.advanceTimersByTimeAsync(1_500);
				await hear(2_000);
				await comeBack();
				expect(server.reads).toBe(2);
				// That read failed too: the next return reads again.
				presence.set("away");
				await comeBack();
				expect(server.reads).toBe(3);
				// Any read that begins after the change and succeeds will do.
				server.down = false;
				void observer.refetch();
				await vi.advanceTimersByTimeAsync(1_500);
				presence.set("away");
				await comeBack();
				expect(server.reads).toBe(4);
				stops.pop()!();
				client.clear();
			}
		});

		it.each([
			["ended", 1_500],
			["is still under way", 100],
		])("is not read again on return when a read that began after it %s", async (_how, ms) => {
			const { observer, server, hear, comeBack } = shown();
			await vi.advanceTimersByTimeAsync(1_500);
			await hear(100);
			void observer.refetch();
			await vi.advanceTimersByTimeAsync(ms);
			await comeBack();
			expect([server.reads, observer.getCurrentResult().data]).toEqual([2, 2]);
		});

		it("is left to the next view when nothing shows the query on return", async () => {
			const { server, hear, comeBack } = shown();
			await vi.advanceTimersByTimeAsync(1_500);
			await hear(100);
			stops.pop()!();
			await comeBack();
			expect(server.reads).toBe(1);
			expect(client.getQueryState(["heard"])?.isInvalidated).toBe(true);
		});
	});

	it("reads nothing on coming back for a query whose views all stopped polling", async () => {
		const presence = fakePresence();
		const pacer = createCloudPacer({ presence: presence.source });
		let reads = 0;
		const observer = new QueryObserver(client, {
			queryKey: ["stops"],
			queryFn: async () => ++reads,
			refetchInterval: (query) => pacer.poll(query, reads >= 2 ? false : 30_000),
		});
		stops.push(observer.subscribe(() => undefined));
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		expect(reads).toBe(2);
		presence.set("away");
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		presence.set("active");
		await vi.advanceTimersByTimeAsync(MINUTES_10);
		expect(reads).toBe(2);
	});

	it("does not read on coming back when the last read is recent", async () => {
		const presence = fakePresence();
		const reads = await observe(createCloudPacer({ presence: presence.source }), 60_000);
		presence.set("away");
		await vi.advanceTimersByTimeAsync(10_000);
		presence.set("active");
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toHaveLength(1);
	});

	it("speeds up at once from idle to active when the active interval has passed", async () => {
		const presence = fakePresence("idle");
		const reads = await observe(createCloudPacer({ presence: presence.source }), 30_000);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(reads).toHaveLength(1);
		presence.set("active");
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toHaveLength(2);
	});

	it("gives the same wait until the query is read again", async () => {
		const presence = fakePresence();
		const pacer = createCloudPacer({ presence: presence.source });
		await observe(pacer, 60_000);
		const query = client.getQueryCache().find({ queryKey: ["cloud-test"] })!;
		const first = pacer.poll(query, 60_000);
		expect(pacer.poll(query, 60_000)).toBe(first);
		await query.fetch();
		await vi.advanceTimersByTimeAsync(1);
		// A later read draws again; over a few reads the wait changes.
		const draws = new Set([first]);
		for (let read = 0; read < 5; read++) {
			await vi.advanceTimersByTimeAsync(1);
			await query.fetch();
			draws.add(pacer.poll(query, 60_000));
		}
		expect(draws.size).toBeGreaterThan(1);
	});

	it("runs every subscriber of a key on one timer, not while away, and at once on coming back", () => {
		const presence = fakePresence();
		const pacer = createCloudPacer({ presence: presence.source, random: () => 0.5 });
		const a = vi.fn();
		const b = vi.fn();
		const stopA = pacer.subscribeTicker("hosts", 30_000, a);
		const stopB = pacer.subscribeTicker("hosts", 30_000, b);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(30_000);
		expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
		presence.set("away");
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(MINUTES_10);
		expect(a).toHaveBeenCalledTimes(1);
		presence.set("active");
		expect([a.mock.calls.length, b.mock.calls.length]).toEqual([2, 2]);
		presence.set("idle");
		vi.advanceTimersByTime(119_000);
		expect(a).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(1_000);
		expect(a).toHaveBeenCalledTimes(3);
		stopA();
		vi.advanceTimersByTime(120_000);
		expect([a.mock.calls.length, b.mock.calls.length]).toEqual([3, 4]);
		stopB();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps ticking when one subscriber throws", () => {
		const presence = fakePresence();
		const pacer = createCloudPacer({ presence: presence.source, random: () => 0.5 });
		const fine = vi.fn();
		stops.push(pacer.subscribeTicker("k", 30_000, () => {
			throw new Error("boom");
		}));
		stops.push(pacer.subscribeTicker("k", 30_000, fine));
		// The failure is thrown again on its own, just after the tick (a 0 ms
		// timer set during a fake tick runs 1 ms later).
		vi.advanceTimersByTime(30_000);
		expect(fine).toHaveBeenCalledTimes(1);
		expect(() => vi.advanceTimersByTime(1)).toThrow("boom");
		vi.advanceTimersByTime(29_999);
		expect(fine).toHaveBeenCalledTimes(2);
		expect(() => vi.advanceTimersByTime(1)).toThrow("boom");
	});

	it("says reads are paused only while away", () => {
		const presence = fakePresence();
		const pacer = createCloudPacer({ presence: presence.source });
		expect(pacer.readsPaused()).toBe(false);
		presence.set("idle");
		expect(pacer.readsPaused()).toBe(false);
		presence.set("away");
		expect(pacer.readsPaused()).toBe(true);
	});
});
