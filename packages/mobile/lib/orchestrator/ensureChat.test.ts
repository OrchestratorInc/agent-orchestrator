import { describe, expect, it } from "vitest";
import { ensureChatStep, parseEnsureChat } from "./ensureChat";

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
		expect(ensureChatStep(parseEnsureChat({ state: "failed", reasonCode: "HANDOFF_FAILED", reason: "The agent stopped." }))).toEqual({ kind: "fail", message: "The agent stopped." });
		expect(ensureChatStep(parseEnsureChat({ state: "failed" }))).toEqual({ kind: "fail", message: "The orchestrator couldn't open in Chat." });
	});
});
