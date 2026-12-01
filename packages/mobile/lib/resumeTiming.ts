import type { EndpointKind } from "./endpoints";

/**
 * How long the selected machine takes to be usable again after the app comes
 * back to the foreground (`mobile.resumes.timed`).
 *
 * Leaving the app drops the verified route, so every return re-checks it
 * before a request may go out. Until that check lands, a chat action waits
 * (it used to fail with "Still reconnecting…"). This measures that window per
 * return, and which route ended it: the one in use before leaving, checked
 * again on its own, or the full endpoint race.
 *
 * Free of React Native imports so it can be unit-tested; the store owns one.
 */
export type ResumeOutcome = "connected" | "unreachable" | "backgrounded";
/** "previous": the route in use before leaving answered as the same machine. "raced": the endpoint race found it. */
export type ResumeRoute = "previous" | "raced";

export type ResumeTimedProps = {
	outcome: ResumeOutcome;
	route?: ResumeRoute;
	endpoint_kind?: EndpointKind;
	duration_ms: number;
	away_seconds: number;
	had_previous_route: boolean;
};

const ENDPOINT_KINDS: readonly EndpointKind[] = ["lan", "tailscale", "tunnel", "relay"];

export function createResumeTimer(deps: { now: () => number; capture: (props: ResumeTimedProps) => void }) {
	let current: { hostId: string; startedAt: number; awayMs: number; hadPreviousRoute: boolean } | null = null;
	const finish = (outcome: ResumeOutcome, extra: { route?: ResumeRoute; kind?: EndpointKind } = {}) => {
		if (!current) return;
		const { startedAt, awayMs, hadPreviousRoute } = current;
		current = null;
		deps.capture({
			outcome,
			...(extra.route ? { route: extra.route } : {}),
			...(extra.kind && ENDPOINT_KINDS.includes(extra.kind) ? { endpoint_kind: extra.kind } : {}),
			duration_ms: Math.max(0, Math.round(deps.now() - startedAt)),
			away_seconds: Math.max(0, Math.floor(awayMs / 1000)),
			had_previous_route: hadPreviousRoute,
		});
	};
	return {
		/** The app came back to the foreground with `hostId` selected. */
		start(hostId: string, info: { awayMs: number; hadPreviousRoute: boolean }) {
			current = { hostId, startedAt: deps.now(), awayMs: info.awayMs, hadPreviousRoute: info.hadPreviousRoute };
		},
		/** A route to `hostId` was verified. Only the first one after a return counts. */
		connected(hostId: string, route: ResumeRoute, kind: EndpointKind | undefined) {
			if (current?.hostId === hostId) finish("connected", { route, kind });
		},
		/** The check for `hostId` settled with no route. */
		unreachable(hostId: string) {
			if (current?.hostId === hostId) finish("unreachable");
		},
		/** The app left the foreground again before the check settled. */
		backgrounded() {
			finish("backgrounded");
		},
		/** Another machine was selected: this return is no longer about the one it timed. */
		cancel() {
			current = null;
		},
	};
}

export type ResumeTimer = ReturnType<typeof createResumeTimer>;
