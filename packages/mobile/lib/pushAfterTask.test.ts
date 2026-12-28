import { beforeEach, describe, expect, it, vi } from "vitest";

type Button = { text: string; onPress?: () => void };
const state = vi.hoisted(() => ({
	stored: new Map<string, string>(),
	alerts: [] as { title: string; buttons: Button[]; options?: { onDismiss?: () => void } }[],
	offer: true,
	granted: true,
	asked: 0,
	captured: [] as unknown[],
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (key: string) => state.stored.get(key) ?? null,
		setItem: async (key: string, value: string) => { state.stored.set(key, value); },
	},
}));
vi.mock("react-native", () => ({
	Alert: { alert: (title: string, _message: string, buttons: Button[], options?: { onDismiss?: () => void }) => state.alerts.push({ title, buttons, options }) },
}));
vi.mock("./push", () => ({
	shouldOfferPushPrompt: async () => state.offer,
	askForPushPermission: async () => { state.asked++; return state.granted; },
}));
vi.mock("./telemetry/runtime", () => ({
	mobileTelemetry: () => ({ capture: (...args: unknown[]) => state.captured.push(args) }),
}));

import { ASKED_AFTER_TASK_KEY, offerPushAfterTask } from "./pushAfterTask";

const now = async () => {};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const tap = (label: string) => state.alerts.at(-1)!.buttons.find((button) => button.text === label)!.onPress!();

beforeEach(() => {
	state.stored.clear();
	state.alerts = [];
	state.offer = true;
	state.granted = true;
	state.asked = 0;
	state.captured = [];
});

describe("offerPushAfterTask", () => {
	it("asks once after the first task and spends the OS prompt on Notify Me", async () => {
		const done = offerPushAfterTask(now);
		await settle();
		expect(state.alerts.map((alert) => alert.title)).toEqual(["Get notified when this finishes?"]);
		tap("Notify Me");
		await done;
		expect(state.asked).toBe(1);
		expect(state.captured).toEqual([["mobile.app.push_prompt_answered", { choice: "allow", granted: true, from: "first_task" }]]);

		await offerPushAfterTask(now);
		expect(state.alerts).toHaveLength(1);
	});

	it("leaves the OS prompt alone on Not Now and never asks again", async () => {
		const done = offerPushAfterTask(now);
		await settle();
		tap("Not Now");
		await done;
		expect(state.asked).toBe(0);
		expect(state.captured).toEqual([["mobile.app.push_prompt_answered", { choice: "not_now", granted: false, from: "first_task" }]]);
		expect(state.stored.get(ASKED_AFTER_TASK_KEY)).toBe("1");

		await offerPushAfterTask(now);
		expect(state.alerts).toHaveLength(1);
	});

	it("counts an Android dismissal as Not Now", async () => {
		const done = offerPushAfterTask(now);
		await settle();
		state.alerts[0].options!.onDismiss!();
		await done;
		expect(state.asked).toBe(0);
		expect(state.captured).toEqual([["mobile.app.push_prompt_answered", { choice: "not_now", granted: false, from: "first_task" }]]);
	});

	it("stays quiet on a phone that already answered the OS prompt, and asks once it hasn't", async () => {
		state.offer = false;
		await offerPushAfterTask(now);
		expect(state.alerts).toHaveLength(0);
		// Not marked: nothing was asked, so it isn't spent.
		expect(state.stored.has(ASKED_AFTER_TASK_KEY)).toBe(false);
	});

	it("doesn't ask when the OS prompt was answered during the wait", async () => {
		await offerPushAfterTask(async () => { state.offer = false; });
		expect(state.alerts).toHaveLength(0);
		expect(state.captured).toEqual([]);
	});

	it("asks only once when two tasks start together", async () => {
		const first = offerPushAfterTask(now);
		const second = offerPushAfterTask(now);
		await settle();
		expect(state.alerts).toHaveLength(1);
		tap("Not Now");
		await Promise.all([first, second]);
	});
});
