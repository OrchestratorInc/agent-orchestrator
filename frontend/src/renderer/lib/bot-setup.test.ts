import { beforeEach, describe, expect, it } from "vitest";
import {
	answerSetup,
	botRepoCandidates,
	forgetBotSetup,
	openSetupStep,
	readBotSetup,
	reopenSetupStep,
	resetBotSetupCache,
	setupSteps,
	writeBotSetup,
} from "./bot-setup";
import { botRoleOf, botRoleTakesDetail, botRoleWorksInSeveralRepos, botSettingsWithRole } from "./bot-role";

const repo = (path: string, addedAt: string, name = path.split("/").pop() ?? path) => ({ id: path, name, path, addedAt, setup: {} });

describe("bot setup steps", () => {
	it("asks the role, then repos, whatever the role", () => {
		expect(setupSteps({})).toEqual(["role", "repos"]);
		expect(openSetupStep({})).toBe("role");
		const custom = answerSetup({}, "role", { role: "custom", text: "Docs keeper" });
		expect(setupSteps(custom)).toEqual(["role", "repos"]);
		expect(openSetupStep(custom)).toBe("repos");
		const done = answerSetup(custom, "repos", { names: ["web"] });
		expect(done.done).toBe(true);
		expect(openSetupStep(done)).toBeUndefined();
	});

	it("counts Add later as an answer, so nothing blocks the bot", () => {
		const done = answerSetup(answerSetup({}, "role", { later: true }), "repos", { later: true });
		expect(done.done).toBe(true);
	});

	it("reopens only the question changed", () => {
		const done = answerSetup(answerSetup({}, "role", { role: "quick" }), "repos", { names: ["web"] });
		const reopened = reopenSetupStep(done, "role");
		expect(reopened).toEqual({ done: false, repos: { names: ["web"] } });
		expect(openSetupStep(reopened)).toBe("role");
	});

	it("reopens one answer and keeps the others", () => {
		const done = answerSetup(answerSetup({}, "role", { role: "orchestrator" }), "repos", { names: ["web", "api"] });
		const reopened = reopenSetupStep(done, "repos");
		expect(reopened).toEqual({ role: { role: "orchestrator" }, done: false });
		expect(openSetupStep(reopened)).toBe("repos");
	});
});

describe("bot setup storage", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetBotSetupCache();
	});

	it("keeps each bot's record across reloads and forgets a deleted bot's", () => {
		writeBotSetup("b1", { role: { role: "quick" } });
		resetBotSetupCache();
		expect(readBotSetup("b1")).toEqual({ role: { role: "quick" } });
		expect(readBotSetup("b2")).toBeUndefined();
		forgetBotSetup("b1");
		resetBotSetupCache();
		expect(readBotSetup("b1")).toBeUndefined();
	});

	it("reads a record saved with a Specialist answer as Something else, in the job's words", () => {
		window.localStorage.setItem("ao.bots.setup.b1", JSON.stringify({ role: { role: "specialist" }, job: { text: "Fix bugs" }, done: false }));
		window.localStorage.setItem("ao.bots.setup.b2", JSON.stringify({ role: { role: "specialist" }, job: { later: true }, repos: { later: true }, done: true }));
		expect(readBotSetup("b1")).toEqual({ role: { role: "custom", text: "Fix bugs" }, done: false });
		expect(readBotSetup("b2")).toEqual({ role: { later: true }, repos: { later: true }, done: true });
	});

	it("ignores a record that is not one", () => {
		window.localStorage.setItem("ao.bots.setup.b1", "[1]");
		window.localStorage.setItem("ao.bots.setup.b2", "{oops");
		expect(readBotSetup("b1")).toBeUndefined();
		expect(readBotSetup("b2")).toBeUndefined();
	});
});

describe("repo question candidates", () => {
	it("offers bots' repos newest first, the first marked last used, then projects, three at most", () => {
		const bots = [
			{ repos: [repo("/a", "2026-11-01T00:00:00Z"), repo("/b", "2026-11-03T00:00:00Z")] },
			{ repos: [repo("/c", "2026-11-02T00:00:00Z"), repo("/b", "2026-11-04T00:00:00Z")] },
		];
		expect(botRepoCandidates(bots, [])).toEqual([
			{ path: "/b", name: "b", lastUsed: true },
			{ path: "/c", name: "c", lastUsed: false },
			{ path: "/a", name: "a", lastUsed: false },
		]);
		expect(botRepoCandidates([{ repos: [repo("/a", "2026-11-01T00:00:00Z")] }], [{ path: "/a", name: "A" }, { path: "/p", name: "Proj" }, { path: "", name: "none" }])).toEqual([
			{ path: "/a", name: "a", lastUsed: true },
			{ path: "/p", name: "Proj", lastUsed: false },
		]);
	});

	it("offers projects alone for the first bot, none marked last used", () => {
		expect(botRepoCandidates([], [{ path: "/p", name: "Proj" }])).toEqual([{ path: "/p", name: "Proj", lastUsed: false }]);
	});
});

describe("bot role", () => {
	const bot = { settings: { version: 1, rules: "Be brief", worker: { agent: "codex" } } };

	it("reads the role from the settings, ignoring an unset or unknown one", () => {
		expect(botRoleOf(bot)).toEqual({ role: undefined, detail: "" });
		expect(botRoleOf({ settings: { version: 1, role: "custom", roleDetail: "  Fix bugs " } })).toEqual({ role: "custom", detail: "Fix bugs" });
		expect(botRoleOf({ settings: { version: 1, role: "quick", roleDetail: "stale" } })).toEqual({ role: "quick", detail: "" });
		expect(botRoleOf({ settings: { version: 1, role: "captain" as "custom" } }).role).toBeUndefined();
	});

	it("writes the role into the whole settings, keeping rules and agents, since PATCH replaces them", () => {
		expect(botSettingsWithRole(bot, "custom", " Review pull requests ")).toEqual({ ...bot.settings, role: "custom", roleDetail: "Review pull requests" });
		expect(botSettingsWithRole(bot, "orchestrator", "ignored")).toEqual({ ...bot.settings, role: "orchestrator" });
		expect(botSettingsWithRole({ settings: { ...bot.settings, role: "custom", roleDetail: "x" } }, undefined)).toEqual(bot.settings);
		expect(botSettingsWithRole(bot, "quick", "ignored")).toEqual({ ...bot.settings, role: "quick" });
	});

	it("reads a bot saved as a specialist as a custom role in its job's words, never as Specialist", () => {
		expect(botRoleOf({ settings: { version: 1, role: "specialist" as "custom", roleDetail: " Fix bugs " } })).toEqual({ role: "custom", detail: "Fix bugs" });
		expect(botRoleOf({ settings: { version: 1, role: "specialist" as "custom" } })).toEqual({ detail: "" });
	});

	it("gives only an orchestrator several repos, and a detail only to a custom role", () => {
		expect(botRoleWorksInSeveralRepos("orchestrator")).toBe(true);
		expect(botRoleWorksInSeveralRepos("quick")).toBe(false);
		expect(botRoleWorksInSeveralRepos(undefined)).toBe(false);
		expect(botRoleTakesDetail("orchestrator")).toBe(false);
		expect(botRoleTakesDetail("custom")).toBe(true);
		expect(botRoleTakesDetail("quick")).toBe(false);
	});
});
