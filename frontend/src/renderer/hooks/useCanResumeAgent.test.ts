import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionInterfaceTransition } from "../test/interface-transition-fixtures";
import type { WorkspaceSession } from "../types/workspace";
import { canResumeAgent, resumeAgentError, resumeAgentErrorMessage, resumeOpenElsewhere, warmUpStoppedAgent } from "./useCanResumeAgent";

const { getMock, postMock, clientForSessionHostMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), clientForSessionHostMock: vi.fn() }));
vi.mock("../lib/api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), apiClient: { GET: getMock } }));
vi.mock("../lib/host-clients", async (importOriginal) => ({ ...(await importOriginal<object>()), clientForSessionHost: clientForSessionHostMock }));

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
		["CHAT_USAGE_LIMITED", "usage limit"],
		["CHAT_AUTH_REQUIRED", "sign-in"],
	])("explains %s with a next step", (code, fragment) => {
		expect(resumeAgentErrorMessage({ code, message: "conflict" }, 409)).toContain(fragment);
	});
	it("preserves an unknown server message", () => {
		expect(resumeAgentErrorMessage({ code: "OTHER_CONFLICT", message: "Another operation owns the session" }, 409)).toBe("Another operation owns the session");
	});
});

describe("resumeOpenElsewhere", () => {
	it("reads the error code, not the message text", () => {
		expect(resumeOpenElsewhere(resumeAgentError({ code: "SESSION_OPEN_ELSEWHERE", message: "Reworded" }, 409))).toBe(true);
		expect(resumeOpenElsewhere({ code: "AGENT_RESUME_FAILED", message: "this is open elsewhere" })).toBe(false);
		expect(resumeOpenElsewhere(null)).toBe(false);
	});
});

describe("warmUpStoppedAgent", () => {
	beforeEach(() => {
		getMock.mockReset().mockResolvedValue({ data: { stops: [{ sessionId: "session-1", cause: "out_of_disk", stoppedAt: "2026-12-22T10:00:00Z" }] } });
		postMock.mockReset().mockResolvedValue({ response: { status: 200 } });
		clientForSessionHostMock.mockReset().mockReturnValue({ POST: postMock });
	});

	it("leaves an agent stopped that ran out of disk space on this computer", async () => {
		await warmUpStoppedAgent(new QueryClient(), "session-1");
		expect(postMock).not.toHaveBeenCalled();
	});

	it("starts another agent of this computer", async () => {
		await warmUpStoppedAgent(new QueryClient(), "session-2");
		expect(clientForSessionHostMock).toHaveBeenCalledWith(undefined);
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", { params: { path: { sessionId: "session-2" } } });
	});

	it("starts another machine's agent there, without asking this computer about it", async () => {
		await warmUpStoppedAgent(new QueryClient(), "session-1", "host-1");
		expect(getMock).not.toHaveBeenCalled();
		expect(clientForSessionHostMock).toHaveBeenCalledWith("host-1");
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", { params: { path: { sessionId: "session-1" } } });
	});
});
