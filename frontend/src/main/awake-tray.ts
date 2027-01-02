import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { components } from "../api/schema";

type AwakeState = components["schemas"]["AwakeState"];
type MobileStatus = components["schemas"]["MobileStatusResponse"];

/** The menu's Stay Awake switch: whether this Mac can stay awake, and whether it was asked to. */
export type AwakeToggleState = { supported: boolean; on: boolean };

/** Observe local system effects independently of renderer/window lifetime. */
export function createAwakeTrayMonitor(options: {
	baseURL: () => string | null;
	request: (url: string, init: RequestInit) => Promise<Response>;
	setState: (active: boolean | null) => void;
	/** Each change in the Stay Awake switch, or null while the daemon cannot say. */
	setToggle?: (state: AwakeToggleState | null) => void;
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
	let lastToggle: string | undefined;
	let lastHold: string | undefined;
	let lastMobile: { base: string; status: MobileStatus } | undefined;
	let pollAgain = false;
	let writes = 0;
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
	const read = async (base: string, route: string) => {
		const response = await options.request(`${base}/api/v1/${route}`, { signal: AbortSignal.timeout(3000) });
		if (!response.ok) throw new Error("Stay Awake status unavailable");
		return response.json();
	};
	const publishToggle = (state: AwakeToggleState | null) => {
		const json = JSON.stringify(state);
		if (json === lastToggle) return;
		lastToggle = json;
		options.setToggle?.(state);
	};
	const poll = async () => {
		if (disposed || inFlight) return;
		const base = options.baseURL();
		if (!base) {
			lastActive = null;
			lastMobile = undefined;
			options.setState(null);
			publishToggle(null);
			schedule();
			return;
		}
		inFlight = true;
		const generation = writes;
		// writes is odd while a menu bar write runs: a read that overlapped one may predate it, and the poll after it replaces it.
		const fresh = () => generation === writes && generation % 2 === 0;
		try {
			const [awake, mobile] = await Promise.allSettled([
				read(base, "awake").then((state: AwakeState) => { if (fresh()) publishAwake(state, base); return state; }),
				read(base, "mobile/status") as Promise<MobileStatus>,
			]);
			const states = [awake.status === "fulfilled" ? awake.value.active : undefined, mobile.status === "fulfilled" ? mobile.value.keepAwake?.active : undefined];
			// A failed probe is not evidence that an existing wake hold ended.
			const active = states.some((state) => state === true) ? true : states.every((state) => state === false) ? false : null;
			if (!disposed && base === options.baseURL() && fresh()) {
				lastActive = active;
				if (mobile.status === "fulfilled") lastMobile = { base, status: mobile.value };
				// A phone switches only this hold, which the sidebar rereads on a push.
				if (awake.status === "fulfilled") {
					const hold = mobile.status === "fulfilled" ? JSON.stringify(mobile.value.keepAwake) : (lastHold ?? "unknown");
					if (lastHold !== undefined && hold !== lastHold) {
						lastAwake = undefined;
						publishAwake(awake.value, base);
					}
					lastHold = hold;
				}
				const knownMobile = lastMobile?.base === base ? lastMobile.status : undefined;
				options.setState(active);
				const toggle = awake.status === "fulfilled" && typeof awake.value.active === "boolean" ? {
					supported: awake.value.capabilities?.find((capability) => capability.id === "idle")?.available ?? false,
					on: !!awake.value.sessions?.some((session) => !session.endedAt) || awake.value.active || !!knownMobile?.keepAwake?.enabled || !!knownMobile?.keepAwake?.active,
				} : null;
				// Off needs the phone's hold to be known too; until then the menu keeps what it shows.
				if (toggle?.on !== false || knownMobile) publishToggle(toggle);
			}
		} finally {
			inFlight = false;
			if (pollAgain) {
				pollAgain = false;
				void poll();
			} else schedule();
		}
	};
	// Mirrors the sidebar's switch: off releases every owner; on arms closed-lid wake where it can, then holds the Mac awake.
	const apply = async (on: boolean) => {
		const base = options.baseURL();
		if (disposed || !base) return;
		writes++;
		const current = () => {
			if (disposed || options.baseURL() !== base) throw new AoError("STAY_AWAKE_DAEMON_CHANGED", "Stay Awake daemon changed");
		};
		const post = async (route: string, body?: unknown) => {
			current();
			const response = await options.request(`${base}/api/v1/${route}`, {
				method: "POST",
				...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
				signal: AbortSignal.timeout(10_000),
			});
			if (!response.ok) throw new AoError("STAY_AWAKE_UPDATE_FAILED", `Stay Awake ${route} failed`);
			return response.json();
		};
		const setMobile = async (body: { enabled: boolean; lidClosed: boolean }) => {
			const status = (await post("mobile/keep-awake", body)) as MobileStatus;
			current();
			if (status?.keepAwake) lastMobile = { base, status };
		};
		try {
			if (!on) {
				await Promise.allSettled([post("awake/stop"), setMobile({ enabled: false, lidClosed: false })]);
				return;
			}
			if (lastMobile?.base === base && lastMobile.status.keepAwake?.lidSupported) await setMobile({ enabled: true, lidClosed: true }).catch(() => undefined);
			current();
			let state = (await read(base, "awake")) as AwakeState;
			if (state.paused) state = await post("awake/resume");
			if (!state.sessions?.some((session) => !session.endedAt)) await post("awake/sessions", { scope: "ao", mode: "indefinite", lidClosed: false });
		} catch {
			// The next poll shows what the daemon holds.
		} finally {
			// Republish after every attempt: the menu already flipped, and the sidebar refreshes on a push.
			writes++;
			lastToggle = undefined;
			lastAwake = undefined;
			if (inFlight) pollAgain = true;
			else void poll();
		}
	};
	let queue = Promise.resolve();
	const setOn = (on: boolean) => {
		queue = queue.then(() => apply(on));
		return queue;
	};
	void poll();
	return {
		setOn,
		dispose() {
			disposed = true;
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		},
	};
}
