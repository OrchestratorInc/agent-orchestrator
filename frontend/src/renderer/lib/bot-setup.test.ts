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

const repo = (path: string, addedAt: string, name = path.split("/").pop() ?? path) => ({ id: path, name, path, addedAt, setup: {} });

describe("bot setup steps", () => {
	it("asks only for repos: every bot is an orchestrator", () => {
		expect(setupSteps({})).toEqual(["repos"]);
		expect(openSetupStep({})).toBe("repos");
		const done = answerSetup({}, "repos", { names: ["web"] });
		expect(done.done).toBe(true);
		expect(openSetupStep(done)).toBeUndefined();
	});

	it("counts Add later as an answer, so nothing blocks the bot", () => {
		expect(answerSetup({}, "repos", { later: true }).done).toBe(true);
	});

	it("reopens the repo question on Change", () => {
		const reopened = reopenSetupStep(answerSetup({}, "repos", { names: ["web", "api"] }), "repos");
		expect(reopened).toEqual({ done: false });
		expect(openSetupStep(reopened)).toBe("repos");
	});
});

describe("bot setup storage", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetBotSetupCache();
	});

	it("keeps each bot's record across reloads and forgets a deleted bot's", () => {
		writeBotSetup("b1", { repos: { names: ["web"] }, done: true });
		resetBotSetupCache();
		expect(readBotSetup("b1")).toEqual({ repos: { names: ["web"] }, done: true });
		expect(readBotSetup("b2")).toBeUndefined();
		forgetBotSetup("b1");
		resetBotSetupCache();
		expect(readBotSetup("b1")).toBeUndefined();
	});

	it("drops the role and job answers older records kept", () => {
		window.localStorage.setItem("ao.bots.setup.b1", JSON.stringify({ role: { role: "quick" }, done: false }));
		window.localStorage.setItem("ao.bots.setup.b2", JSON.stringify({ role: { role: "specialist" }, job: { later: true }, repos: { later: true }, done: true }));
		// Its role reopened with the repos answered: nothing is left to ask, so setup is done.
		window.localStorage.setItem("ao.bots.setup.b3", JSON.stringify({ repos: { names: ["web"] }, done: false }));
		expect(readBotSetup("b1")).toEqual({ done: false });
		expect(openSetupStep(readBotSetup("b1")!)).toBe("repos");
		expect(readBotSetup("b2")).toEqual({ repos: { later: true }, done: true });
		expect(readBotSetup("b3")).toEqual({ repos: { names: ["web"] }, done: true });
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
