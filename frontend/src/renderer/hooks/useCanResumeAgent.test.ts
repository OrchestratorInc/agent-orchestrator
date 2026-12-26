import { describe, expect, it } from "vitest";
import { sessionInterfaceTransition } from "../test/interface-transition-fixtures";
import type { WorkspaceSession } from "../types/workspace";
import {
	canResumeAgent,
	resumeAgentError,
	resumeAgentErrorMessage,
	resumeAgentRequestBody,
	resumeCanStopHost,
	resumeOpenElsewhere,
} from "./useCanResumeAgent";

const exitedSession: WorkspaceSession = {
	id: "session-1",
	workspaceId: "project-1",
	workspaceName: "Project One",
	title: "Exited agent",
	provider: "codex",
	kind: "worker",
	branch: "ao/session-1",
	status: "exited",
	activity: { state: "exited", lastActivityAt: "2026-09-21T00:00:00Z" },
	updatedAt: "2026-09-21T00:00:00Z",
	prs: [],
};

describe("canResumeAgent", () => {
	it("blocks resume while an interface transition is active", () => {
		expect(canResumeAgent(exitedSession, sessionInterfaceTransition(exitedSession.id))).toBe(false);
	});

	it("allows resume after an interface transition completes", () => {
		expect(canResumeAgent(exitedSession, sessionInterfaceTransition(exitedSession.id, "completed"))).toBe(true);
	});
});

describe("resumeAgentErrorMessage", () => {
	it.each([
		["AGENT_NOT_EXITED", "already running"],
		["AGENT_RESUME_IN_PROGRESS", "already resuming"],
		["CHAT_RESUME_FAILED", "saved conversation"],
		["CHAT_AUTH_REQUIRED", "sign-in"],
	])("explains %s with a next step", (code, fragment) => {
		expect(resumeAgentErrorMessage({ code, message: "conflict" }, 409)).toContain(fragment);
	});
	it("explains an old chat process that accepts no connections, with its PID", () => {
		const error = { code: "CHAT_RECOVERY_INCONCLUSIVE", message: "raw", details: { reason: "host_unreachable", canStopHost: true, hostPid: 32780 } };
		expect(resumeAgentErrorMessage(error, 409)).toBe(
			"The old chat process of this session (PID 32780) still runs, but it does not accept connections. Stop it and resume the agent.",
		);
	});
	it("explains a chat process that recovery cannot confirm as stopped", () => {
		const error = { code: "CHAT_RECOVERY_INCONCLUSIVE", message: "raw", details: { reason: "host_owned", canStopHost: false } };
		expect(resumeAgentErrorMessage(error, 409)).toContain("cannot confirm");
		expect(resumeAgentErrorMessage({ code: "CHAT_HOST_STOP_FAILED", message: "raw" }, 409)).toContain("could not stop");
	});
	it("preserves an unknown server message", () => {
		expect(resumeAgentErrorMessage({ code: "OTHER_CONFLICT", message: "Another operation owns the session" }, 409)).toBe("Another operation owns the session");
	});
});

describe("resumeCanStopHost", () => {
	it("offers to stop the host only when the daemon allows it", () => {
		const unreachable = { code: "CHAT_RECOVERY_INCONCLUSIVE", message: "raw", details: { reason: "host_unreachable", canStopHost: true, hostPid: 7 } };
		expect(resumeCanStopHost(unreachable)).toBe(true);
		expect(resumeCanStopHost(resumeAgentError(unreachable, 409))).toBe(true);
		const owned = { code: "CHAT_RECOVERY_INCONCLUSIVE", message: "raw", details: { reason: "host_owned", canStopHost: false } };
		expect(resumeCanStopHost(resumeAgentError(owned, 409))).toBe(false);
		expect(resumeCanStopHost({ code: "AGENT_RESUME_FAILED", details: { canStopHost: true } })).toBe(false);
		expect(resumeCanStopHost(null)).toBe(false);
	});
	it("keeps the API error as the cause of the thrown error", () => {
		const body = { code: "CHAT_RESUME_FAILED", message: "raw" };
		expect(resumeAgentError(body, 409).cause).toBe(body);
	});
	it("sends a body only for the stop choice", () => {
		expect(resumeAgentRequestBody()).toBeUndefined();
		expect(resumeAgentRequestBody({})).toBeUndefined();
		expect(resumeAgentRequestBody({ stopUnreachableHost: true })).toEqual({ stopUnreachableHost: true });
	});
});

describe("resumeOpenElsewhere", () => {
	it("reads the error code, not the message text", () => {
		expect(resumeOpenElsewhere(resumeAgentError({ code: "SESSION_OPEN_ELSEWHERE", message: "Reworded" }, 409))).toBe(true);
		expect(resumeOpenElsewhere({ code: "AGENT_RESUME_FAILED", message: "this is open elsewhere" })).toBe(false);
		expect(resumeOpenElsewhere(null)).toBe(false);
	});
});
