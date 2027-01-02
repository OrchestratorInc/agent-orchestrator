import { describe, expect, it } from "vitest";
import { spawnTaskEffort } from "../modelEffort";
import { defaultRowModelToSend, menuModels, modelOverride } from "../spawnModel";
import { cloudModelLabel } from "./modelCatalog";
import { cloudModelCatalog, cloudNewTaskCatalog } from "./spawnSource";
import type { CloudChatModel } from "./types";

const cloud = (id: string, displayName: string, description?: string, isDefault = false): CloudChatModel => ({ id, displayName, ...(description ? { description } : {}), default: isDefault });

describe("cloudModelLabel", () => {
	it("names a Claude alias by the model its description says it runs", () => {
		expect(cloudModelLabel("claude-code", cloud("haiku", "Haiku", "Haiku 4.5 · Fastest for quick answers"))).toBe("Haiku 4.5");
		expect(cloudModelLabel("claude-code", cloud("opus", "Opus", "Opus 5.5 · Most capable for complex work"))).toBe("Opus 5.5");
		expect(cloudModelLabel("claude-code", cloud("sonnet[1m]", "Sonnet (1M context)", "Sonnet 4.6 with 1M context · Billed as extra usage"))).toBe("Sonnet 4.6 (1M context)");
		expect(cloudModelLabel("claude-code", cloud("opus", "Claude Opus", "Claude Opus 5 · Best for everyday tasks"))).toBe("Claude Opus 5");
	});

	it("keeps a name that has a version, a placeholder, or no model in its description", () => {
		expect(cloudModelLabel("claude-code", cloud("haiku", "Haiku 4.5", "Haiku 5.5 · Fastest"))).toBe("Haiku 4.5");
		expect(cloudModelLabel("claude-code", cloud("claude-opus-5", "Claude Opus 5"))).toBe("Claude Opus 5");
		expect(cloudModelLabel("claude-code", cloud("default", "Default (recommended)", "Opus 5.5 · Most capable"))).toBe("Default (recommended)");
		expect(cloudModelLabel("claude-code", cloud("haiku", "Haiku", "Fastest for quick answers"))).toBe("Haiku");
		expect(cloudModelLabel("claude-code", cloud("opus", "Opus", "Sonnet 4.6 · Best for everyday tasks"))).toBe("Opus");
	});

	it("leaves other agents' names alone", () => {
		expect(cloudModelLabel("codex", cloud("gpt-6-luna", "Luna", "Haiku 4.5 · not a Claude model"))).toBe("Luna");
	});
});

describe("a cloud New task's model menu", () => {
	it("names Claude's aliases with their versions, as the desktop does", () => {
		const catalog = cloudModelCatalog("claude-code", {
			models: [
				cloud("opus", "Opus", "Opus 5.5 · Most capable for complex work", true),
				cloud("fable", "Fable", "Fable 5.2 · Best for long agentic work"),
				cloud("sonnet", "Sonnet", "Sonnet 5.5 · Best for everyday tasks"),
				cloud("haiku", "Haiku", "Haiku 4.5 · Fastest for quick answers"),
			],
			source: "worker",
		});
		const menu = menuModels(catalog.models, "");
		expect(menu.defaultLabel).toBe("Opus 5.5");
		expect(menu.models.map((model) => model.label)).toEqual(["Fable 5.2", "Sonnet 5.5", "Haiku 4.5"]);
	});

	it("shows the default Cloud applies and sends nothing for it; without one it sends the row it shows", () => {
		const list = { source: "worker", models: [
			{ ...cloud("sonnet", "Sonnet", "Sonnet 5.6 · Everyday tasks", true), efforts: ["medium", "high"] },
			{ ...cloud("opus", "Opus", "Opus 5.6 · Complex work"), efforts: ["medium", "high"] },
		] };
		const announced = (newSessionDefault?: { model: string; reasoningEffort?: string }) => cloudNewTaskCatalog("claude-code", { ...list, newSessionDefault });
		// The menu keeps only each agent's models, so what Cloud applies goes with the row.
		const untouched = ({ models }: Pick<ReturnType<typeof announced>, "models">, level: { picked?: string; projectEffort?: string } = {}) => {
			const row = models.find((model) => model.isDefault);
			const { choices, send } = spawnTaskEffort({ model: row, ...level, cloudStart: row?.cloudStart, leftToCloud: Boolean(row?.cloudStart), standIn: false, cloud: true });
			return [row?.label, choices.find((choice) => choice.selected)?.value, defaultRowModelToSend({ catalog: { selectionMode: "catalog", models } }), send];
		};
		const high = announced({ model: "opus", reasoningEffort: "high" });
		expect(untouched(high)).toEqual(["Opus 5.6", "high", undefined, undefined]);
		for (const level of ["medium", "high"]) {
			expect(untouched(high, { picked: level })).toEqual(["Opus 5.6", level, undefined, level]);
			expect(untouched(high, { projectEffort: level })).toEqual(["Opus 5.6", level, undefined, level]);
		}
		expect(untouched(announced({ model: "opus" }))).toEqual(["Opus 5.6", "medium", undefined, undefined]);
		expect(modelOverride("opus", true, undefined)).toBe("opus");
		expect(untouched(announced())).toEqual(["Sonnet 5.6", "medium", "sonnet", "medium"]);
		expect(announced({ model: "gone" })).toMatchObject({ models: announced().models });

		// Opus pinned by the project keeps its own level; picked here, it opens at Cloud's.
		const opus = high.models.find((model) => model.id === "opus");
		const sent = (cloudStart?: { effort?: string }) => spawnTaskEffort({ model: opus, cloudStart, leftToCloud: false, standIn: false, cloud: true }).send;
		expect(sent()).toBe("medium");
		expect(sent(opus?.cloudStart)).toBe("high");
	});
});
