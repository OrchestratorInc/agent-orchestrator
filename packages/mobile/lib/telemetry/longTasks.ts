// Notices the JS thread running one task for 50 ms or more, from React Native's
// PerformanceObserver ("longtask" entries, reported in release builds too).
// Unlike the stall probe's timer, which Android drives from the UI thread, this
// sees the JS thread alone on both platforms. The observer class is passed in,
// so this is tested without a device; where it or long tasks are missing it
// observes nothing.

type LongTaskEntry = { duration: number };
type ObserverInstance = { observe(options: { entryTypes: string[] }): void; disconnect(): void };
export type LongTaskObserverClass = {
	new (callback: (list: { getEntries(): LongTaskEntry[] }) => void): ObserverInstance;
	readonly supportedEntryTypes?: readonly string[];
};

/** Calls `onLongTask` with each long task's duration; returns the stop. */
export function observeLongTasks(Observer: LongTaskObserverClass | undefined, onLongTask: (durationMs: number) => void): () => void {
	if (typeof Observer !== "function" || !Observer.supportedEntryTypes?.includes("longtask")) return () => {};
	// Notifications are delivered later, at idle priority, and disconnecting does
	// not drop one already queued: nothing reaches the caller once stopped.
	let stopped = false;
	try {
		const observer = new Observer((list) => {
			if (stopped) return;
			for (const entry of list.getEntries()) onLongTask(entry.duration);
		});
		observer.observe({ entryTypes: ["longtask"] });
		return () => {
			stopped = true;
			observer.disconnect();
		};
	} catch {
		return () => {};
	}
}
