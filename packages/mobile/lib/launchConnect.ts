import type { ServerConfig } from "./config";
import type { Host } from "./hosts";
import { lastVerifiedRoute } from "./launchRoute";
import { sameServerConfig } from "./sameConfig";

/**
 * How long a sessions answer read ahead of the app stays usable. A launch in
 * front takes it within a second or two; one that sat in the background (a
 * notification woke the app) asks again instead of showing an old list as live.
 */
export const LAUNCH_SESSIONS_FRESH_MS = 5_000;

export type LaunchConnectDeps<Sessions> = {
	activeHost: () => Promise<Host | null>;
	storedConfig: () => Promise<Pick<ServerConfig, "host" | "httpPort" | "secure" | "hostId"> | null>;
	/** Asks the route who it is; true only for the machine it names. */
	answers: (route: ServerConfig) => Promise<boolean>;
	/** The first sessions read; `signal` aborts once the app leaves the front. */
	sessions: (route: ServerConfig, signal: AbortSignal) => Promise<Sessions>;
	now: () => number;
};

export type LaunchConnect<Sessions> = {
	start(): void;
	route(host: Host): Promise<ServerConfig | null>;
	takeSessions(config: ServerConfig): Promise<Sessions> | null;
	leftFront(): void;
};

/**
 * The launch's first look for the selected machine, started when the bundle
 * loads rather than after the app's first render.
 *
 * The store connects from an effect, which runs once the whole app has
 * rendered: several hundred milliseconds in which nothing was asked. This
 * starts the same steps at once, and the store takes their results when it gets
 * there:
 *
 * 1. the route the last launch stored is rebuilt from the machine as it is
 *    paired now (`lastVerifiedRoute`) and asked who it is, with no credential;
 * 2. only once it answers as that machine, the first sessions read goes to it,
 *    the same request the store's first poll would make.
 *
 * Nothing here decides anything: the endpoint race still runs and its result
 * still replaces this route, and a read that fails is the store's to handle
 * exactly as its own would be.
 *
 * The read belongs to the stay in front it started in. Every request it makes
 * marks the phone live on the machine (see `shouldPoll`), so `leftFront` stops
 * it, sent or not, taken by the store or not.
 */
export function createLaunchConnect<Sessions>(deps: LaunchConnectDeps<Sessions>): LaunchConnect<Sessions> {
	let verified: Promise<ServerConfig | null> | undefined;
	let read: { route: ServerConfig; startedAt: number; answer: Promise<Sessions> } | undefined;
	const front = new AbortController();

	const verify = async (host: Host | null): Promise<ServerConfig | null> => {
		if (!host) return null;
		const candidate = lastVerifiedRoute(host, await deps.storedConfig());
		if (!candidate || !(await deps.answers(candidate))) return null;
		return candidate;
	};

	return {
		/** Called once, when the bundle loads with the app in front. */
		start() {
			verified ??= (async () => {
				const route = await verify(await deps.activeHost());
				// The app may have left the front while the route was being asked.
				if (route && !front.signal.aborted) {
					const answer = deps.sessions(route, front.signal);
					// Taken by the store or dropped; never an unhandled rejection.
					answer.catch(() => {});
					read = { route, startedAt: deps.now(), answer };
				}
				return route;
			})().catch(() => null);
		},
		/**
		 * The stored route once it has answered as `host`, or null. A launch that
		 * did not start ahead (the app was in the background) checks it now.
		 */
		route(host: Host): Promise<ServerConfig | null> {
			const started = verified ?? verify(host).catch(() => null);
			// Paired again or re-keyed since the bundle loaded: not this machine's.
			return started.then((route) => route && route.hostId === host.id && route.password === host.token ? route : null);
		},
		/** The sessions read made ahead for `config`, once, while it is fresh. */
		takeSessions(config: ServerConfig): Promise<Sessions> | null {
			const ahead = read;
			if (!ahead) return null;
			read = undefined;
			if (!sameServerConfig(ahead.route, config) || deps.now() - ahead.startedAt > LAUNCH_SESSIONS_FRESH_MS) return null;
			return ahead.answer;
		},
		/**
		 * The app went to the background. A read still waiting is dropped, so the
		 * store asks again on return rather than taking one that was cut short.
		 * So is the route's answer: an address can be another machine's by the
		 * time the phone wakes, so it is asked again before the credential goes.
		 */
		leftFront() {
			read = undefined;
			verified = undefined;
			front.abort();
		},
	};
}
