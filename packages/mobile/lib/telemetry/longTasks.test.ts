import { describe, expect, it, vi } from "vitest";
import { observeLongTasks, type LongTaskObserverClass } from "./longTasks";

function fakeObserver(supported: readonly string[] | undefined, opts: { throwOnObserve?: boolean } = {}) {
	const instances: { callback: (list: { getEntries(): { duration: number }[] }) => void; observed?: string[]; disconnected: boolean }[] = [];
	class Observer {
		static supportedEntryTypes = supported;
		private readonly instance: (typeof instances)[number];
		constructor(callback: (list: { getEntries(): { duration: number }[] }) => void) {
			this.instance = { callback, disconnected: false };
			instances.push(this.instance);
		}
		observe(options: { entryTypes: string[] }) {
			if (opts.throwOnObserve) throw new TypeError("unsupported");
			this.instance.observed = options.entryTypes;
		}
		disconnect() {
			this.instance.disconnected = true;
		}
	}
	const deliver = (...durations: number[]) => instances[0]?.callback({ getEntries: () => durations.map((duration) => ({ duration })) });
	return { Observer: Observer as unknown as LongTaskObserverClass, instances, deliver };
}

describe("observeLongTasks", () => {
	it("reports each long task's duration until stopped", () => {
		const fake = fakeObserver(["mark", "longtask"]);
		const seen = vi.fn();
		const stop = observeLongTasks(fake.Observer, seen);
		expect(fake.instances[0]?.observed).toEqual(["longtask"]);
		fake.deliver(64, 230);
		expect(seen.mock.calls).toEqual([[64], [230]]);
		stop();
		expect(fake.instances[0]?.disconnected).toBe(true);
	});

	// A notification queued before the stop is delivered after it.
	it("forwards nothing once stopped", () => {
		const fake = fakeObserver(["longtask"]);
		const seen = vi.fn();
		const stop = observeLongTasks(fake.Observer, seen);
		stop();
		fake.deliver(400);
		expect(seen).not.toHaveBeenCalled();
	});

	it("observes nothing where long tasks or the observer are missing", () => {
		const seen = vi.fn();
		expect(() => observeLongTasks(undefined, seen)()).not.toThrow();
		const noLongTasks = fakeObserver(["mark", "measure"]);
		observeLongTasks(noLongTasks.Observer, seen)();
		expect(noLongTasks.instances).toHaveLength(0);
		const noList = fakeObserver(undefined);
		observeLongTasks(noList.Observer, seen)();
		expect(noList.instances).toHaveLength(0);
	});

	it("gives up quietly when observing throws", () => {
		const fake = fakeObserver(["longtask"], { throwOnObserve: true });
		const stop = observeLongTasks(fake.Observer, vi.fn());
		expect(() => stop()).not.toThrow();
	});
});
