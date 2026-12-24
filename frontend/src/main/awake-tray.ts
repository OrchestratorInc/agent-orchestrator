import type { components } from "../api/schema";

/** Observe local system effects independently of renderer/window lifetime. */
export function createAwakeTrayMonitor(options: {
	baseURL: () => string | null;
	request: (url: string, init: RequestInit) => Promise<Response>;
	setState: (active: boolean | null) => void;
	/** Each change in the daemon's Stay Awake state, as GET /api/v1/awake returns it. */
	onAwakeState?: (state: unknown) => void;
	pollIntervalMs?: number;
	idlePollIntervalMs?: number;
}) {
	const activeIntervalMs = options.pollIntervalMs ?? 5000;
	const idleIntervalMs = options.idlePollIntervalMs ?? activeIntervalMs;
	let disposed = false;
	let inFlight = false;
	let lastAwake: string | undefined;
	let lastActive: boolean | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const schedule = () => {
		if (disposed) return;
		if (timer !== undefined) clearTimeout(timer);
		const delayMs = lastActive === false ? idleIntervalMs : activeIntervalMs;
		timer = setTimeout(() => {
			timer = undefined;
			void poll();
		}, delayMs);
		timer.unref?.();
	};
	// The sidebar shows the same state; forwarding each change saves it a poll of its own.
	const publishAwake = (state: unknown, base: string) => {
		if (disposed || base !== options.baseURL() || !options.onAwakeState) return;
		const json = JSON.stringify(state);
		if (json === lastAwake) return;
		lastAwake = json;
		options.onAwakeState(state);
	};
	const poll = async () => {
		if (disposed || inFlight) return;
		const base = options.baseURL();
		if (!base) {
			lastActive = null;
			options.setState(null);
			schedule();
			return;
		}
		inFlight = true;
		try {
			const read = async (route: string) => {
				const response = await options.request(`${base}/api/v1/${route}`, { signal: AbortSignal.timeout(3000) });
				if (!response.ok) throw new Error("Stay Awake status unavailable");
				return response.json();
			};
			const states = await Promise.allSettled([
				read("awake").then((state: components["schemas"]["AwakeState"]) => { publishAwake(state, base); return state.active; }),
				read("mobile/status").then((state: components["schemas"]["MobileStatusResponse"]) => state.keepAwake?.active),
			]);
			// A failed probe is not evidence that an existing wake hold ended.
			const active = states.some((state) => state.status === "fulfilled" && state.value === true)
				? true
				: states.every((state) => state.status === "fulfilled" && state.value === false) ? false : null;
			if (!disposed && base === options.baseURL()) {
				lastActive = active;
				options.setState(active);
			}
		} finally {
			inFlight = false;
			schedule();
		}
	};
	void poll();
	return {
		dispose() {
			disposed = true;
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		},
	};
}
