// The order people move through the app's screens (`mobile.journeys.step_taken`),
// so PostHog can draw paths and funnels. `mobile.surfaces.viewed` is sent once a
// day per screen and the usage summary holds totals: neither has an order.
//
// Sent from a fixed share of phones, since screen changes far outnumber every
// other event. A step is a screen's fixed name and the one before it. Which
// session was open stays on the phone.
//
// Pure: the clock and the send are injected, and uiUsage.ts feeds it.

import { SURFACES, type Surface } from "./surfaces";

// The session route is named by what it shows, whichever screen draws it.
// `session` stays for one that never loaded, or whose kind is not known.
const SESSION_FORMS = ["session_chat", "session_tui", "session_cloud"] as const;
export type JourneyScreen = Exclude<Surface, (typeof SESSION_FORMS)[number]> | "orchestrator" | "worker";
export const JOURNEY_SCREENS: readonly JourneyScreen[] = [
	...SURFACES.filter((surface): surface is Exclude<Surface, (typeof SESSION_FORMS)[number]> => !(SESSION_FORMS as readonly string[]).includes(surface)),
	"orchestrator",
	"worker",
];

/** A screen left sooner than this was passed through, not visited. */
export const JOURNEY_DWELL_MS = 1_000;
export const JOURNEY_SAMPLE_PERCENT = 25;

/** Whether this phone is one of those that send journeys: always the same answer for an install. */
export function inJourneySample(installId: string | null): boolean {
	if (!installId) return false;
	// FNV-1a with a final mix, so ids made moments apart still spread evenly.
	let hash = 0x811c9dc5;
	for (let i = 0; i < installId.length; i++) hash = Math.imul(hash ^ installId.charCodeAt(i), 0x01000193);
	hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
	hash ^= hash >>> 16;
	return (hash >>> 0) % 100 < JOURNEY_SAMPLE_PERCENT;
}

type Place = { screen: JourneyScreen; key?: string };

export type Journeys = {
	/** `screen` is showing; `key` tells one session from another and is never sent. */
	show(screen: JourneyScreen, key?: string): void;
	/** The app came to the front: a new visit, from step 1. */
	enter(): void;
	/** The app went to the background, which ends the visit. */
	leave(): void;
	/** Forgets the visit so far. */
	reset(): void;
};

const samePlace = (a: Place | null, b: Place) => a?.screen === b.screen && a.key === b.key;
const isSession = (screen: JourneyScreen) => screen === "session" || screen === "orchestrator" || screen === "worker";

export function createJourneys(deps: { now: () => number; send: (properties: Record<string, unknown>, at: number) => void }): Journeys {
	let current: (Place & { at: number }) | null = null;
	let previous: Place | null = null;
	let step = 0;
	let inFront = true;

	// Sent as the screen is left, once it is known to have been visited, with the
	// time it came up, so it sorts before what was done on it.
	const settle = (now: number) => {
		if (!inFront || !current || now - current.at < JOURNEY_DWELL_MS || samePlace(previous, current)) return;
		step += 1;
		deps.send({ screen: current.screen, ...(previous ? { previous_screen: previous.screen } : {}), step_number: step }, current.at);
		previous = { screen: current.screen, key: current.key };
	};
	const startVisit = () => {
		previous = null;
		step = 0;
		if (current) current.at = deps.now();
	};

	return {
		show(screen, key) {
			if (current && isSession(current.screen) && isSession(screen)) {
				// The bare route says nothing new about the session already named.
				if (screen === "session" && (key === undefined || key === current.key)) return;
				// The same session, now loaded or its kind now known: one step.
				if (current.key === undefined || current.key === key) {
					current = { screen, key, at: current.at };
					return;
				}
			}
			const next: Place = { screen, key };
			if (samePlace(current, next)) return;
			const now = deps.now();
			settle(now);
			current = { ...next, at: now };
		},
		enter() {
			inFront = true;
			startVisit();
		},
		leave() {
			settle(deps.now());
			inFront = false;
		},
		reset: startVisit,
	};
}
