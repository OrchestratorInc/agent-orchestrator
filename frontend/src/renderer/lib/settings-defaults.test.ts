// @vitest-environment node
import { describe, expect, it } from "vitest";
import { pickStandaloneAgent, settingsDefaultModel } from "./settings-defaults";

describe("settingsDefaultModel", () => {
	const settings = {
		harnessDefaults: { codex: { defaultModel: "gpt-agent", defaultEffort: "high" }, aider: { disabledModels: ["x"] } },
		standaloneDefault: { agent: "codex", model: "gpt-standalone", effort: "low" },
	};

	it("uses the standalone default for a session without a project on its agent", () => {
		expect(settingsDefaultModel(settings, "codex", true)).toEqual({ model: "gpt-standalone", effort: "low" });
	});

	it("uses the agent default for a project session", () => {
		expect(settingsDefaultModel(settings, "codex", false)).toEqual({ model: "gpt-agent", effort: "high" });
	});

	it("falls back to the agent default when the standalone default is for another agent or names no model", () => {
		expect(settingsDefaultModel({ ...settings, standaloneDefault: { agent: "claude-code", model: "opus" } }, "codex", true).model).toBe("gpt-agent");
		expect(settingsDefaultModel({ ...settings, standaloneDefault: { agent: "codex" } }, "codex", true).model).toBe("gpt-agent");
		expect(settingsDefaultModel({ ...settings, standaloneDefault: { agent: "codex", effort: "max" } }, "codex", true)).toEqual({ model: "gpt-agent", effort: "max" });
	});

	it("names nothing when no default is saved", () => {
		expect(settingsDefaultModel(settings, "aider", true)).toEqual({ model: "", effort: "" });
		expect(settingsDefaultModel(undefined, "codex", true)).toEqual({ model: "", effort: "" });
	});
});

describe("pickStandaloneAgent", () => {
	const ready = new Set(["codex", "claude-code"]);
	const available = (agent: string) => ready.has(agent);

	it("prefers the Settings default over the last agent used", () => {
		expect(pickStandaloneAgent({ settingsAgent: "codex", lastAgent: "claude-code", available, fallback: "aider" })).toBe("codex");
	});

	it("falls back to the last agent used when the default cannot run", () => {
		expect(pickStandaloneAgent({ settingsAgent: "gemini", lastAgent: "claude-code", available, fallback: "aider" })).toBe("claude-code");
	});

	it("falls back to the ranked agent when neither can run", () => {
		expect(pickStandaloneAgent({ settingsAgent: "", lastAgent: "gemini", available, fallback: "aider" })).toBe("aider");
	});
});
