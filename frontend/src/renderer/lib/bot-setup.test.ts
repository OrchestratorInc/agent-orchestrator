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
	it("asks the role, then repos; a specialist is also asked its job", () => {
		expect(setupSteps({})).toEqual(["role", "repos"]);
		expect(openSetupStep({})).toBe("role");
		const specialist = answerSetup({}, "role", { role: "specialist" });
		expect(setupSteps(specialist)).toEqual(["role", "job", "repos"]);
		expect(openSetupStep(specialist)).toBe("job");
		const withJob = answerSetup(specialist, "job", { text: "Review pull requests" });
		expect(openSetupStep(withJob)).toBe("repos");
		const done = answerSetup(withJob, "repos", { names: ["web"] });
		expect(done.done).toBe(true);
		expect(openSetupStep(done)).toBeUndefined();
	});

	it("counts Add later as an answer, so nothing blocks the bot", () => {
		const done = answerSetup(answerSetup({}, "role", { later: true }), "repos", { later: true });
		expect(done.done).toBe(true);
	});

	it("drops the job when the role changes away from specialist", () => {
		const specialist = answerSetup(answerSetup({}, "role", { role: "specialist" }), "job", { text: "x" });
		const reopened = reopenSetupStep(specialist, "role");
		expect(reopened).toMatchObject({ done: false, job: { text: "x" } });
		expect(openSetupStep(reopened)).toBe("role");
		const quick = answerSetup(reopened, "role", { role: "quick" });
		expect(quick.job).toBeUndefined();
		expect(openSetupStep(quick)).toBe("repos");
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
		expect(botRoleOf({ settings: { version: 1, role: "specialist", roleDetail: "  Fix bugs " } })).toEqual({ role: "specialist", detail: "Fix bugs" });
		expect(botRoleOf({ settings: { version: 1, role: "captain" as "custom" } }).role).toBeUndefined();
	});

	it("writes the role into the whole settings, keeping rules and agents, since PATCH replaces them", () => {
		expect(botSettingsWithRole(bot, "specialist", " Review pull requests ")).toEqual({ ...bot.settings, role: "specialist", roleDetail: "Review pull requests" });
		expect(botSettingsWithRole(bot, "orchestrator", "ignored")).toEqual({ ...bot.settings, role: "orchestrator" });
		expect(botSettingsWithRole({ settings: { ...bot.settings, role: "custom", roleDetail: "x" } }, undefined)).toEqual(bot.settings);
		expect(botSettingsWithRole(bot, "specialist", "")).toEqual({ ...bot.settings, role: "specialist" });
	});

	it("gives only an orchestrator several repos, and a detail to specialists and custom roles", () => {
		expect(botRoleWorksInSeveralRepos("orchestrator")).toBe(true);
		expect(botRoleWorksInSeveralRepos("specialist")).toBe(false);
		expect(botRoleWorksInSeveralRepos(undefined)).toBe(false);
		expect(botRoleTakesDetail("specialist")).toBe(true);
		expect(botRoleTakesDetail("custom")).toBe(true);
		expect(botRoleTakesDetail("quick")).toBe(false);
	});
});
