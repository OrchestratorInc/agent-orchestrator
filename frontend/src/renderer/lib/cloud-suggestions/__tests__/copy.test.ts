import { describe, expect, it } from "vitest";
import { appI18n } from "../../../i18n";
import { priceLine, suggestionCopy } from "../copy";
import type { EntitlementSignal } from "../types";
import { suggestion } from "./fixtures";

const t = appI18n.t.bind(appI18n);
const free = (overrides = {}) => ({ enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 0, minutesLeft: 60, exhausted: false, idlePauseMinutes: 5, ...overrides });
const starter = { name: "starter", unitAmount: 2000, currency: "usd", interval: "month", trialDays: 7 };

describe("priceLine", () => {
	it("leads with the free first hour, then the plan", () => {
		expect(priceLine({ entitled: false, freeCloud: free(), planOffer: starter }, t)).toBe("First hour free, then Starter, $20 a month");
		expect(priceLine({ entitled: false, freeCloud: free() }, t)).toBe("First hour free");
	});

	it("says how many free minutes are left once some are used", () => {
		expect(priceLine({ entitled: false, freeCloud: free({ minutesUsed: 19, minutesLeft: 41 }), planOffer: starter }, t)).toBe("41 free minutes left, then Starter, $20 a month");
		expect(priceLine({ entitled: false, freeCloud: free({ minutesTotal: 90, minutesLeft: 90 }) }, t)).toBe("90 free minutes left");
		expect(priceLine({ entitled: false, freeCloud: free({ minutesLeft: 1, minutesUsed: 59 }) }, t)).toBe("1 free minute left");
	});

	it("offers the trial when the free hour is used or not offered", () => {
		for (const freeCloud of [null, free({ exhausted: true, minutesLeft: 0 }), free({ eligible: false })]) {
			expect(priceLine({ entitled: false, freeCloud, planOffer: starter }, t)).toBe("7-day free trial, then Starter, $20 a month");
		}
		expect(priceLine({ entitled: false, freeCloud: null, planOffer: { ...starter, trialDays: undefined } }, t)).toBe("Starter, $20 a month");
		expect(priceLine({ entitled: false, freeCloud: null, planOffer: { ...starter, interval: "year", unitAmount: 20000, trialDays: undefined } }, t)).toBe("Starter, $200 a year");
		expect(priceLine({ entitled: false, freeCloud: null, planOffer: { name: "starter" } }, t)).toBe("Starter");
	});

	it("says nothing to an entitled org, or before billing is known", () => {
		expect(priceLine({ entitled: true, freeCloud: free(), planOffer: starter } as EntitlementSignal, t)).toBe("");
		expect(priceLine(undefined, t)).toBe("");
		expect(priceLine({ entitled: false, freeCloud: null }, t)).toBe("");
	});

});

describe("suggestionCopy", () => {
	const base = { snoozeDays: 7, t, mac: true };

	// The worker card is the question and the price only: no reason line, from
	// the strain or from the agent, whatever the suggestion carries.
	it("words the worker card as the question alone", () => {
		const copy = suggestionCopy(suggestion({ targetSessionIds: ["w1", "w2", "w3", "w4", "w5", "w6"], workers: 6, reason: { memoryUsedPct: 86, onBattery: true } }), base);
		expect(copy).toEqual({
			title: "Run these 6 workers in the cloud?",
			reason: "",
			price: "",
			accept: "Run in cloud",
			dismiss: "Run on this Mac",
			snooze: "",
		});
		expect(suggestionCopy(suggestion({ reason: { onBattery: true } }), base).reason).toBe("");
		expect(suggestionCopy(suggestion(), { ...base, snoozeDays: 0 }).snooze).toBe("");
	});

	it("asks the agent's question without its reason", () => {
		const four = suggestionCopy(suggestion({ ruleId: "agent_requested", workers: 4, targetSessionIds: ["a", "b", "c", "d"], reason: { agentText: "Four heavy builds at once." } }), base);
		expect(four.title).toBe("Run these 4 workers in the cloud?");
		expect(four.reason).toBe("");
		const one = suggestionCopy(suggestion({ ruleId: "agent_requested", workers: 1, targetSessionIds: ["a"], subjectSessionId: undefined, reason: { agentText: "Long syntax check", onBattery: true } }), base);
		expect(one.title).toBe("Run this worker in the cloud?");
		expect(one.reason).toBe("");
	});

	it("words a single task the agent asked to continue", () => {
		const copy = suggestionCopy(suggestion({ ruleId: "agent_requested", subjectSessionId: "w1", targetSessionIds: ["w1"], workers: 1, reason: {} }), base);
		expect(copy.title).toBe("Continue this task in the cloud?");
		expect(copy.reason).toBe("");
		expect(copy.accept).toBe("Continue in cloud");
	});

	it("words the session list banner", () => {
		const copy = suggestionCopy(suggestion({ ruleId: "parallel_sessions", surface: "session_list", subjectSessionId: undefined, targetSessionIds: ["a", "b", "c"], workers: undefined, reason: { runningSessions: 6 } }), base);
		expect(copy.title).toBe("6 agents running on this Mac");
		expect(copy.reason).toBe("Move 3 to the cloud so they keep working when you close the lid.");
		expect(copy.accept).toBe("Move");
		expect(copy.snooze).toBe("Not now");
	});

	it("words the long task banner", () => {
		const copy = suggestionCopy(suggestion({ ruleId: "long_task_low_battery", surface: "session_banner", subjectSessionId: "w1", targetSessionIds: ["w1"], reason: { batteryPct: 18, runMinutes: 42 } }), base);
		expect(copy.reason).toBe("Battery at 18% and this task has run 42 min. Continue it in the cloud so it isn't cut off.");
		expect(copy.accept).toBe("Continue in cloud");
		expect(copy.dismiss).toBe("Not now");
	});

	it("says this computer instead of this Mac off macOS", () => {
		const other = { ...base, mac: false };
		const copy = suggestionCopy(suggestion({ targetSessionIds: ["w1", "w2"], workers: 2, reason: { memoryUsedPct: 91 } }), other);
		expect(copy.dismiss).toBe("Run on this computer");
		expect(suggestionCopy(suggestion({ ruleId: "parallel_sessions", surface: "session_list", subjectSessionId: undefined, targetSessionIds: ["a"], reason: { runningSessions: 5 } }), other).title).toBe("5 agents running on this computer");
	});

	it("words the lid-closed row", () => {
		const copy = suggestionCopy(suggestion({ ruleId: "lid_closed", surface: "lid_setting", subjectSessionId: undefined }), base);
		expect(copy.title).toBe("Or move running agents to the cloud");
		expect(copy.accept).toBe("Move to cloud");
		expect(copy.price).toBe("");
	});
});
