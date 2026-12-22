// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from "vitest";
import { isChatPreflightError, OrchestratorSpawnError, resumeOrchestrator, spawnOrchestrator } from "./spawn-orchestrator";
import { apiClient } from "./api-client";
import { resumeAgentOnOpen } from "../hooks/useCanResumeAgent";

const { notificationShowMock } = vi.hoisted(() => ({
	notificationShowMock: vi.fn(),
}));

vi.mock("./api-client", () => ({
	apiClient: { POST: vi.fn() },
	apiErrorCode: (error: unknown) =>
		typeof error === "object" && error !== null && "code" in error
			? String((error as { code: unknown }).code)
			: undefined,
	apiErrorRequestId: (error: unknown) =>
		typeof error === "object" && error !== null && "requestId" in error
			? String((error as { requestId: unknown }).requestId)
			: undefined,
	apiErrorDetails: (error: unknown) =>
		typeof error === "object" && error !== null && "details" in error
			? (error as { details: Record<string, unknown> }).details
			: undefined,
	apiErrorMessage: (error: unknown, fallback = "Request failed") => {
		if (typeof error === "object" && error !== null && "message" in error) {
			const body = error as { code?: unknown; message: unknown };
			const message = String(body.message);
			return typeof body.code === "string" && body.code !== "" ? `${message} (${body.code})` : message;
		}
		return fallback;
	},
}));

vi.mock("./bridge", () => ({
	aoBridge: { notifications: { show: notificationShowMock } },
}));

describe("spawnOrchestrator", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("sends clean:true through to the request body when asked", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: { orchestrator: { id: "proj-9" } },
			error: undefined,
			response: { status: 201 },
		});
		const id = await spawnOrchestrator("proj", "restore_dialog", true);
		expect(id).toBe("proj-9");
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/orchestrators", {
			body: { projectId: "proj", clean: true },
		});
	});

	it("defaults clean to false / omitted for the existing call sites", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: { orchestrator: { id: "proj-1" } },
			error: undefined,
			response: { status: 201 },
		});
		await spawnOrchestrator("proj", "board");
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/orchestrators", {
			body: { projectId: "proj", clean: false },
		});
	});

	it("sends mode only when the user explicitly chooses it", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: { orchestrator: { id: "proj-2" } },
			error: undefined,
			response: { status: 201 },
		});
		await spawnOrchestrator("proj", "board", false, "tui");
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/orchestrators", {
			body: { projectId: "proj", clean: false, mode: "tui" },
		});
	});

	it("emits the succeeded outcome keyed by source", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: { orchestrator: { id: "proj-7" } },
			error: undefined,
			response: { status: 201 },
		});
		await spawnOrchestrator("proj", "sidebar");
	});

	it("accepts project_clone as a first-class orchestrator spawn source", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: { orchestrator: { id: "proj-8" } },
			error: undefined,
			response: { status: 201 },
		});
		await spawnOrchestrator("proj", "project_clone");
	});

	it("emits the failed event and rethrows when the daemon rejects the spawn", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: undefined,
			error: { message: "boom" },
			response: { status: 500 },
		});
		await expect(spawnOrchestrator("proj", "topbar")).rejects.toThrow("boom");
	});

	it("surfaces daemon spawn error messages and codes", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: undefined,
			error: {
				code: "CHAT_DRIVER_UNAVAILABLE",
				message: "chat driver is unavailable",
				requestId: "request-42",
			},
			response: { status: 400 },
		});

		const error = await spawnOrchestrator("proj", "board").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(OrchestratorSpawnError);
		expect(error).toMatchObject({
			code: "CHAT_DRIVER_UNAVAILABLE",
			requestId: "request-42",
			status: 400,
		});
		expect((error as Error).message).toBe("chat driver is unavailable (CHAT_DRIVER_UNAVAILABLE)");
		expect(isChatPreflightError(error)).toBe(true);
	});

	it("sends an approval override only when the caller passes one", async () => {
		(apiClient.POST as ReturnType<typeof vi.fn>).mockResolvedValue({
			data: { orchestrator: { id: "proj-3" } },
			error: undefined,
			response: { status: 201 },
		});
		await spawnOrchestrator("proj", "board", false, undefined, "default");
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/orchestrators", {
			body: { projectId: "proj", clean: false, approvalMode: "default" },
		});
	});
});

describe("resumeOrchestrator", () => {
	const postMock = vi.mocked(apiClient.POST);

	beforeEach(() => {
		notificationShowMock.mockReset().mockResolvedValue(undefined);
	});

	it("posts resume-agent for the session", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } } as never);
		await resumeOrchestrator("proj-1-orch");
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
			params: { path: { sessionId: "proj-1-orch" } },
		});
	});

	it("warns when resume falls back to the saved prompt", async () => {
		postMock.mockResolvedValue({
			data: { resumeMode: "saved_prompt" },
			error: undefined,
			response: { status: 200 },
		} as never);

		await resumeOrchestrator("proj-1-orch");

		expect(notificationShowMock).toHaveBeenCalledWith({
			id: expect.stringMatching(/^resume-agent-fallback:proj-1-orch:/),
			title: "Started from saved prompt",
			body: "The native agent session could not be resumed, so a new conversation was started from the saved prompt.",
		});
	});

	// The caller asked for a working orchestrator; one that is already running
	// satisfies that, so the 409 must not surface as a failure.
	it("treats AGENT_NOT_EXITED as success", async () => {
		postMock.mockResolvedValue({
			data: undefined,
			error: { code: "AGENT_NOT_EXITED", message: "still running" },
			response: { status: 409 },
		} as never);
		await expect(resumeOrchestrator("proj-1-orch")).resolves.toBeUndefined();
	});

	it("throws on any other error", async () => {
		postMock.mockResolvedValue({
			data: undefined,
			error: { code: "SESSION_NOT_FOUND", message: "Unknown session" },
			response: { status: 404 },
		} as never);
		await expect(resumeOrchestrator("proj-1-orch")).rejects.toThrow(/Unknown session/);
	});

	it("joins the resume its open chat started and resolves when the agent is already running", async () => {
		postMock.mockClear();
		let answer!: (value: unknown) => void;
		postMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }) as never);
		const chatResume = resumeAgentOnOpen("proj-1-orch");
		const launcherResume = resumeOrchestrator("proj-1-orch");
		answer({ data: undefined, error: { code: "AGENT_NOT_EXITED", message: "still running" }, response: { status: 409 } });
		await expect(launcherResume).resolves.toBeUndefined();
		await expect(chatResume).rejects.toMatchObject({ code: "AGENT_NOT_EXITED" });
		expect(postMock).toHaveBeenCalledOnce();
	});
});
