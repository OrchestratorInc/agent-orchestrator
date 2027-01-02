import { describe, expect, it } from "vitest";
import { cloudTurnSettings, withSessionEffort } from "./turnEffort";
import type { CloudChatModel } from "./types";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];
// A woken worker's list: its Claude session runs the default model at Claude
// Code's own level, so only that entry names a defaultEffort.
const woken: CloudChatModel[] = [
	{ id: "default", displayName: "Default (recommended)", default: true, efforts: LEVELS, defaultEffort: "medium" },
	{ id: "opus", displayName: "Opus", default: false, efforts: LEVELS },
	{ id: "haiku", displayName: "Haiku", default: false },
];
const launchedHigh = { model: "opus", currentModel: "opus", currentReasoningEffort: "high" };

describe("the cloud chat's effort", () => {
	it("shows the level the session runs at for its own model", () => {
		const models = withSessionEffort(woken, launchedHigh, {});
		expect(models.find((model) => model.id === "opus")?.defaultEffort).toBe("high");
		expect(models.find((model) => model.id === "default")?.defaultEffort).toBe("medium");
	});

	it("applies to the agent's default model when the session names none", () => {
		const models = withSessionEffort(woken, { model: "", currentModel: "", currentReasoningEffort: "xhigh" }, {});
		expect(models.find((model) => model.id === "default")?.defaultEffort).toBe("xhigh");
	});

	// The default row picked by name is the model the session runs already.
	it("keeps it when the agent's default model is picked by name", () => {
		const session = { model: "", currentModel: "", currentReasoningEffort: "high" };
		const settings = { model: "default" };
		const models = withSessionEffort(woken, session, settings);
		expect(models.find((model) => model.id === "default")?.defaultEffort).toBe("high");
		expect(cloudTurnSettings(models, session, settings)).toEqual({ model: "default", reasoningEffort: "high" });
	});

	it("leaves another model picked in the chat its own levels", () => {
		expect(withSessionEffort(woken, launchedHigh, { model: "default" })).toEqual(woken);
	});

	it("leaves a level the model does not take, and a session at its model's default", () => {
		expect(withSessionEffort(woken, { ...launchedHigh, currentReasoningEffort: "ultra" }, {})).toEqual(woken);
		expect(withSessionEffort(woken, { model: "opus", currentModel: "opus" }, {})).toEqual(woken);
	});
});

describe("a cloud chat turn's model and effort", () => {
	it("stays on Grok's Auto, without another model's level", () => {
		const grok: CloudChatModel[] = [
			{ id: "default", displayName: "Auto", default: false },
			{ id: "grok-4.7", displayName: "Grok 4.7", default: true, efforts: LEVELS, defaultEffort: "high" },
		];
		expect(cloudTurnSettings(grok, { harness: "grok", model: "default", currentModel: "default" }, {})).toEqual({ model: "default" });
	});

	it("carries the session's model and level when nothing is picked", () => {
		expect(cloudTurnSettings(withSessionEffort(woken, launchedHigh, {}), launchedHigh, {})).toEqual({ model: "opus", reasoningEffort: "high" });
	});

	it("carries them before the worker has listed its models", () => {
		expect(cloudTurnSettings([], launchedHigh, {})).toEqual({ model: "opus", reasoningEffort: "high" });
	});

	it("carries a level picked in the chat", () => {
		expect(cloudTurnSettings(withSessionEffort(woken, launchedHigh, {}), launchedHigh, { reasoningEffort: "low" })).toEqual({ model: "opus", reasoningEffort: "low" });
	});

	it("carries the level shown for another picked model", () => {
		const settings = { model: "default" };
		expect(cloudTurnSettings(withSessionEffort(woken, launchedHigh, settings), launchedHigh, settings)).toEqual({ model: "default", reasoningEffort: "medium" });
	});

	it("carries the fallback the gauge shows for a model that names no level", () => {
		const session = { model: "opus", currentModel: "opus" };
		expect(cloudTurnSettings(withSessionEffort(woken, session, {}), session, {})).toEqual({ model: "opus", reasoningEffort: "medium" });
	});

	it("carries no level for a model that takes none", () => {
		const settings = { model: "haiku" };
		expect(cloudTurnSettings(withSessionEffort(woken, launchedHigh, settings), launchedHigh, settings)).toEqual({ model: "haiku" });
	});

	it("carries Persistent only while the model's list offers it, else the level the gauge shows", () => {
		const session = { model: "codex", currentModel: "codex" };
		const codex = (efforts: string[]): CloudChatModel[] => [{ id: "codex", displayName: "Codex", default: true, efforts, defaultEffort: "medium" }];
		const picked = { reasoningEffort: "persistent" };
		expect(cloudTurnSettings(codex([...LEVELS, "persistent"]), session, picked)).toEqual({ model: "codex", reasoningEffort: "persistent" });
		expect(cloudTurnSettings(codex(LEVELS), session, picked)).toEqual({ model: "codex", reasoningEffort: "medium" });
		expect(cloudTurnSettings([], { ...session, currentReasoningEffort: "persistent" }, picked)).toEqual({ model: "codex" });
	});

	it("carries neither for a session on the agent's defaults before its models are listed", () => {
		expect(cloudTurnSettings([], { model: "", currentModel: "" }, {})).toEqual({});
	});
});

describe("a cloud chat turn's Fast mode", () => {
	const fast: CloudChatModel[] = [
		{ id: "opus", displayName: "Opus", default: true, supportsFast: true },
		{ id: "haiku", displayName: "Haiku", default: false },
	];
	const session = { model: "opus", currentModel: "opus" };

	it("is carried only on a model that has it", () => {
		expect(cloudTurnSettings(fast, session, { fastMode: true })).toEqual({ model: "opus", fastMode: true });
		expect(cloudTurnSettings(fast, session, { model: "haiku", fastMode: true })).toEqual({ model: "haiku" });
	});
});
