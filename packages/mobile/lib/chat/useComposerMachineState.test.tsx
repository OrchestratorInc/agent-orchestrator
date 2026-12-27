import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../otherHosts";

const fixtures = vi.hoisted(() => ({ app: {} as Record<string, unknown> }));

vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) } }));
vi.mock("../store", () => ({
	useApp: () => fixtures.app,
	useAppSnapshot: () => () => fixtures.app,
	useAppSelector: <T,>(selector: (state: Record<string, unknown>) => T) => selector(fixtures.app),
}));

import { EMPTY_LINK_TRACKER, recordPoll, UNREACHABLE_AFTER_FAILURES, UNREACHABLE_AFTER_MS, type LinkTracker } from "../linkHealth";
import type { ComposerMachineState } from "../machineFreshness";
import { FRESHNESS_TICK_MS } from "../useMachineFreshness";
import { readComposerMachineState, useComposerMachineState } from "./useComposerMachineState";

const NOW = 50_000_000;
const online = { connected: true, internet: true };

function snapshot(id: string, patch: Partial<HostSnapshot> = {}): HostSnapshot {
	return {
		hostId: id, name: id === "mac" ? "Studio" : id, appearance: { symbol: "laptop" }, endpoints: [], config: null, reach: { phase: "connected", attempting: false }, connection: "open", loading: false,
		error: null, errorStatus: null, projects: [], projectsKnown: true, sessions: [], orchestrators: [], orchestratorId: null,
		stats: {}, notificationsUnread: 0, lastSyncAt: NOW - 1_000, linkTracker: EMPTY_LINK_TRACKER, ...patch,
	};
}
function failing(count: number, span: number): LinkTracker {
	return Array.from({ length: count }, (_, i) => NOW - span + (i * span) / Math.max(1, count - 1))
		.reduce((tracker, at) => recordPoll(tracker, "no-answer", at), recordPoll(EMPTY_LINK_TRACKER, "ok", NOW - span - 8_000));
}
const down = () => snapshot("mac", { connection: "closed", linkTracker: failing(UNREACHABLE_AFTER_FAILURES, UNREACHABLE_AFTER_MS) });

beforeEach(() => {
	fixtures.app = {
		hostStates: [snapshot("mac")],
		phoneNetwork: online,
		phoneOffline: false,
		linkHealth: "ok",
		getPrimaryLastSyncAt: (id: string) => (id === "mac" ? NOW - 1_000 : undefined),
	};
});

describe("readComposerMachineState", () => {
	const read = () => readComposerMachineState(fixtures.app as never, "mac", NOW);

	it("says nothing while the machine answers", () => {
		expect(read()).toBeNull();
	});

	it("reconnects after a single unanswered poll", () => {
		fixtures.app.hostStates = [snapshot("mac", { linkTracker: recordPoll(EMPTY_LINK_TRACKER, "no-answer", NOW - 2_000) })];
		expect(read()).toEqual({ kind: "reconnecting", text: "Reconnecting to Studio…" });
	});

	it("is down once the machine can't be reached, aged by the live sync time", () => {
		fixtures.app.hostStates = [down()];
		fixtures.app.getPrimaryLastSyncAt = (id: string) => (id === "mac" ? NOW - 180_000 : undefined);
		expect(read()).toEqual({ kind: "unreachable", text: "Can't reach Studio · updated 3m ago" });
	});

	it("says the phone is offline, even for a chat on no paired machine", () => {
		fixtures.app.phoneOffline = true;
		expect(readComposerMachineState(fixtures.app as never, undefined, NOW)?.kind).toBe("offline");
		expect(read()?.kind).toBe("offline");
	});

	it("says nothing for a chat on no paired machine while the phone is online", () => {
		expect(readComposerMachineState(fixtures.app as never, "cloud-host", NOW)).toBeNull();
	});
});

describe("useComposerMachineState", () => {
	let renderer: ReactTestRenderer | undefined;
	const seen: (ComposerMachineState | null)[] = [];
	function Probe() {
		seen.push(useComposerMachineState("mac"));
		return null;
	}
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		seen.length = 0;
	});
	afterEach(() => {
		act(() => renderer?.unmount());
		renderer = undefined;
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	// The chat screen is large and its composer memoised: a tick that changes
	// nothing must not redraw them.
	it("re-renders only when the state changes, keeping the value's identity", () => {
		fixtures.app.hostStates = [down()];
		act(() => { renderer = create(<Probe />); });
		expect(seen).toHaveLength(1);
		const first = seen[0];
		act(() => { vi.advanceTimersByTime(FRESHNESS_TICK_MS * 2); });
		expect(seen).toHaveLength(1);

		// Back: answering again, as of the clock's now.
		const back = Date.now() + FRESHNESS_TICK_MS;
		fixtures.app.hostStates = [snapshot("mac", { lastSyncAt: back, linkTracker: recordPoll(EMPTY_LINK_TRACKER, "ok", back) })];
		fixtures.app.getPrimaryLastSyncAt = () => back;
		act(() => { vi.advanceTimersByTime(FRESHNESS_TICK_MS); });
		expect(seen.length).toBeGreaterThan(1);
		expect(seen.at(-1)).toBeNull();
		expect(first?.kind).toBe("unreachable");
	});
});
