import { beforeEach, describe, expect, it } from "vitest";
import { boundHistory, emptyHistory, historyScope, historyStorageKey, loadHistory, loadUserEnabled, LOCAL_SCOPE, parseHistory, saveHistory, USER_ENABLED_KEY } from "../history";
import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG } from "../config";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../store";
import { NOW, suggestion } from "./fixtures";

const DAY = 24 * 60 * 60_000;

beforeEach(() => {
	window.localStorage.clear();
	resetCloudSuggestionsStore();
});

describe("history persistence", () => {
	it("is scoped per signed-in account, and local while signed out", () => {
		expect(historyScope("https://cp.example", "u1")).toBe("https://cp.example|u1");
		expect(historyScope("https://cp.example", "")).toBe(LOCAL_SCOPE);
		const history = { ...emptyHistory(), snoozedUntil: NOW };
		saveHistory("https://cp.example|u1", history);
		expect(loadHistory("https://cp.example|u1").snoozedUntil).toBe(NOW);
		expect(loadHistory("https://cp.example|u2")).toEqual(emptyHistory());
		expect(window.localStorage.getItem(historyStorageKey("https://cp.example|u1"))).toContain("snoozedUntil");
	});

	it("reads back malformed records field by field", () => {
		expect(parseHistory(null)).toEqual(emptyHistory());
		expect(parseHistory({ snoozedUntil: "soon", shown: { a: 2, b: "x", c: -1 }, handledRequests: ["r1", 3], open: { k: { openedAt: 1 }, ok: { openedAt: 2, suggestion: suggestion() } } })).toEqual({
			shown: { a: 2 },
			handledRequests: ["r1"],
			open: { ok: { openedAt: 2, suggestion: suggestion() } },
		});
		window.localStorage.setItem(historyStorageKey("x"), "{not json");
		expect(loadHistory("x")).toEqual(emptyHistory());
	});

	it("keeps the record small", () => {
		const big = emptyHistory();
		for (let i = 0; i < 600; i++) big.shown[`session:s${i}`] = 1;
		big.handledRequests = Array.from({ length: 300 }, (_, i) => `r${i}`);
		for (let i = 0; i < 30; i++) big.open[`k${i}`] = { suggestion: suggestion(), openedAt: i };
		const bounded = boundHistory(big);
		expect(Object.keys(bounded.shown)).toHaveLength(500);
		expect(bounded.handledRequests).toHaveLength(200);
		expect(bounded.handledRequests.at(-1)).toBe("r299");
		expect(Object.keys(bounded.open)).toEqual(Array.from({ length: 20 }, (_, i) => `k${i + 10}`));
	});

	it("keeps the switch for the install, on by default", () => {
		expect(loadUserEnabled()).toBe(true);
		window.localStorage.setItem(USER_ENABLED_KEY, "false");
		expect(loadUserEnabled()).toBe(false);
	});
});

describe("store", () => {
	it("counts a suggestion against its session once, when first shown", () => {
		const s = suggestion();
		const store = useCloudSuggestionsStore.getState();
		expect(store.markShown(s, NOW)).toBe(true);
		expect(useCloudSuggestionsStore.getState().markShown(s, NOW + 1)).toBe(false);
		const { history } = useCloudSuggestionsStore.getState();
		expect(history.shown).toEqual({ "session:o1": 1 });
		expect(Object.keys(history.open)).toEqual(["plan_workers_strain:o1:"]);
		expect(loadHistory(LOCAL_SCOPE).shown).toEqual({ "session:o1": 1 });
	});

	it("prunes an open card past its time, so showing it again counts as a new showing", () => {
		const s = suggestion();
		useCloudSuggestionsStore.getState().markShown(s, NOW);
		const later = NOW + DAY + 1;
		expect(useCloudSuggestionsStore.getState().markShown(s, later)).toBe(true);
		const { history } = useCloudSuggestionsStore.getState();
		expect(history.shown).toEqual({ "session:o1": 2 });
		expect(history.open["plan_workers_strain:o1:"]?.openedAt).toBe(later);
	});

	it("counts suggestions about the Mac per app run, not in storage", () => {
		const s = suggestion({ ruleId: "parallel_sessions", subjectSessionId: undefined, surface: "session_list" });
		useCloudSuggestionsStore.getState().markShown(s, NOW);
		expect(useCloudSuggestionsStore.getState().appShown).toEqual({ "app:parallel_sessions": 1 });
		expect(useCloudSuggestionsStore.getState().history.shown).toEqual({});
	});

	it("keeps the suggestions and signals on screen when an evaluation finds them unchanged", () => {
		const store = useCloudSuggestionsStore.getState();
		store.publish({ visible: [suggestion()], signals: { runningLocalSessions: 3, config: { ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG } }, now: NOW });
		const first = useCloudSuggestionsStore.getState();
		store.publish({ visible: [suggestion()], signals: { runningLocalSessions: 3, config: { ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG } }, now: NOW + 5_000 });
		const second = useCloudSuggestionsStore.getState();
		expect(second.visible).toBe(first.visible);
		expect(second.signals).toBe(first.signals);
		expect(second.evaluatedAt).toBe(NOW + 5_000);
		store.publish({ visible: [suggestion()], signals: { runningLocalSessions: 4, config: { ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG } }, now: NOW + 10_000 });
		const third = useCloudSuggestionsStore.getState();
		expect(third.visible).toBe(first.visible);
		expect(third.signals).not.toBe(first.signals);
		expect(third.signals.runningLocalSessions).toBe(4);
		expect(third.signals.config).toBe(first.signals.config);
	});

	it("answers take the suggestion off screen; a snooze quiets every suggestion", () => {
		const s = suggestion({ requestId: "r1" });
		const store = useCloudSuggestionsStore.getState();
		store.publish({ visible: [s], signals: {}, now: NOW });
		store.markShown(s, NOW);
		useCloudSuggestionsStore.getState().answer(s, "snoozed", NOW, 7);
		const state = useCloudSuggestionsStore.getState();
		expect(state.visible).toEqual([]);
		expect(state.history.open).toEqual({});
		expect(state.history.snoozedUntil).toBe(NOW + 7 * DAY);
		expect(state.history.handledRequests).toEqual(["r1"]);
	});

	it("a dismissal does not snooze, and zero snooze days never snooze", () => {
		const s = suggestion();
		useCloudSuggestionsStore.getState().answer(s, "dismissed", NOW, 7);
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBeUndefined();
		useCloudSuggestionsStore.getState().answer(s, "snoozed", NOW, 0);
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBeUndefined();
	});

	it("keeps a sign-in started signed out when it lands as an account", () => {
		useCloudSuggestionsStore.getState().setSigningIn({ key: "k", surface: "orchestrator_chat", startedAt: 1, sessionIds: ["w1"] });
		useCloudSuggestionsStore.getState().setScope("cp|u1");
		expect(useCloudSuggestionsStore.getState().signingIn).toEqual({ key: "k", surface: "orchestrator_chat", startedAt: 1, sessionIds: ["w1"] });
	});

	it("keeps an open batch move across a sign-in or account change, so moves under way stay in view", () => {
		useCloudSuggestionsStore.getState().openBatchMove({ sessionIds: ["w1", "w2"], surface: "session_list" });
		useCloudSuggestionsStore.getState().setScope("cp|u1");
		expect(useCloudSuggestionsStore.getState().batchMove?.sessionIds).toEqual(["w1", "w2"]);
	});

	it("loads another account's history when the scope changes", () => {
		saveHistory("cp|u2", { ...emptyHistory(), snoozedUntil: 5 });
		useCloudSuggestionsStore.getState().setScope("cp|u1");
		useCloudSuggestionsStore.getState().setSigningIn({ key: "k", surface: "orchestrator_chat", startedAt: 1 });
		useCloudSuggestionsStore.getState().setScope("cp|u2");
		const state = useCloudSuggestionsStore.getState();
		expect(state.history.snoozedUntil).toBe(5);
		expect(state.signingIn).toBeUndefined();
	});

	it("persists the switch", () => {
		useCloudSuggestionsStore.getState().setUserEnabled(false);
		expect(window.localStorage.getItem(USER_ENABLED_KEY)).toBe("false");
		expect(useCloudSuggestionsStore.getState().userEnabled).toBe(false);
	});

	it("marks requests handled once each", () => {
		useCloudSuggestionsStore.getState().markRequestsHandled(["r1", "r2"]);
		useCloudSuggestionsStore.getState().markRequestsHandled(["r2", "r3"]);
		expect(useCloudSuggestionsStore.getState().history.handledRequests).toEqual(["r1", "r2", "r3"]);
	});

	it("reloads history another window saved", () => {
		saveHistory(LOCAL_SCOPE, { ...emptyHistory(), snoozedUntil: 9 });
		useCloudSuggestionsStore.getState().reloadHistory();
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBe(9);
	});
});
