import { describe, expect, it } from "vitest";
import { ensureChatStep, parseEnsureChat, waitForOrchestratorChat, type EnsureChatAnswer } from "./ensureChat";

describe("opening a V2 orchestrator", () => {
	it("opens the home session once it is ready", () => {
		const answer = parseEnsureChat({ state: "ready", session: { id: "release-app-1", kind: "orchestrator" } });
		expect(answer).toEqual({ state: "ready", sessionId: "release-app-1" });
		expect(ensureChatStep(answer)).toEqual({ kind: "open", sessionId: "release-app-1" });
	});

	it("waits while it starts, switches over or finishes a turn, and on a reply it cannot read", () => {
		expect(ensureChatStep(parseEnsureChat({ state: "switching", session: { id: "x" } }))).toEqual({ kind: "wait" });
		expect(ensureChatStep(parseEnsureChat({ state: "waiting", reasonCode: "SESSION_BUSY" }))).toEqual({ kind: "wait" });
		expect(ensureChatStep(parseEnsureChat({ state: "ready" }))).toEqual({ kind: "wait" });
		expect(ensureChatStep(parseEnsureChat(null))).toEqual({ kind: "wait" });
	});

	it("opens an orchestrator whose agent cannot chat as its project, and says why any other failure happened", () => {
		expect(ensureChatStep(parseEnsureChat({ state: "failed", reasonCode: "CHAT_UNSUPPORTED", reason: "aider does not support Chat UI" }))).toEqual({ kind: "project" });
		expect(ensureChatStep(parseEnsureChat({ state: "failed", reasonCode: "HANDOFF_FAILED", reason: "The agent stopped." }))).toMatchObject({ kind: "fail", message: "The agent stopped." });
		expect(ensureChatStep(parseEnsureChat({ state: "failed" }))).toMatchObject({ kind: "fail", message: "The orchestrator couldn't open in Chat." });
	});
});

describe("waitForOrchestratorChat", () => {
	const answers = (...list: EnsureChatAnswer[]) => { let i = 0; return async () => list[Math.min(i++, list.length - 1)]; };
	const fast = { sleep: async () => {}, pollMs: 0 };
	it("asks until the chat is ready", async () => {
		await expect(waitForOrchestratorChat(answers({ state: "switching" }, { state: "waiting" }, { state: "ready", sessionId: "p-1" }), fast)).resolves.toEqual({ kind: "open", sessionId: "p-1" });
	});
	it("answers project for an agent that cannot chat, and throws the machine's reason", async () => {
		await expect(waitForOrchestratorChat(answers({ state: "failed", reasonCode: "CHAT_UNSUPPORTED" }), fast)).resolves.toEqual({ kind: "project" });
		await expect(waitForOrchestratorChat(answers({ state: "failed", reason: "No agent" }), fast)).rejects.toThrow("No agent");
	});
	it("gives up after its time", async () => {
		let clock = 0;
		await expect(waitForOrchestratorChat(answers({ state: "switching" }), { ...fast, giveUpMs: 10, now: () => (clock += 6) })).rejects.toThrow("taking a while");
	});
});
