import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentWorkerDeps, type AgentWorkerRequest, startAgentWorker } from "./agent-cloud-workers";
import { CloudCpError, type CloudCpProviderConnection } from "./cloud-cp";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";

const connection = (provider: string, over: object = {}) => ({ provider, label: "default", validationState: "valid", ...over }) as unknown as CloudCpProviderConnection;
const createSession = vi.fn();
const onStarted = vi.fn();
const place = vi.fn();
const deps = (over: Partial<AgentWorkerDeps> = {}): AgentWorkerDeps => ({
	client: { createSession },
	orgId: "org",
	full: async () => undefined,
	connections: async () => [connection("claude-code"), connection("codex")],
	place,
	defaultInterfaceMode: "chat",
	onStarted,
	...over,
});
const request = (over: Partial<AgentWorkerRequest> = {}): AgentWorkerRequest => ({
	id: "r1", projectId: "ops", clientRequestId: "key-1", prompt: "Fix the tests", displayName: "Tests", harness: "claude-code", asked: true, ...over,
});

beforeEach(() => {
	for (const mock of [createSession, onStarted, place]) mock.mockReset();
	place.mockResolvedValue("twin");
	createSession.mockResolvedValue({ session: { id: "s1" } });
});

describe("startAgentWorker", () => {
	it("starts one worker in the project's Cloud place, under the agent's own request key", async () => {
		await expect(startAgentWorker(request({ model: "opus", approvalMode: "auto", requestedOutput: "artifact" }), deps())).resolves.toEqual({ sessionId: "s1" });
		expect(createSession).toHaveBeenCalledWith("org", {
			projectId: "twin", kind: "worker", harness: "claude-code", displayName: "Tests", prompt: "Fix the tests",
			defaultInterfaceMode: "chat", forOrchestrator: true, model: "opus", approvalMode: "auto", requestedOutput: "artifact",
		}, { idempotencyKey: "key-1", explainsPlanRefusal: true });
		expect(onStarted).toHaveBeenCalledWith({ id: "s1" });
	});

	it("starts nothing when the plan is full, and says so as full", async () => {
		await expect(startAgentWorker(request(), deps({ full: async () => "slots" }))).resolves.toEqual({
			code: "CLOUD_FULL", full: true, message: "Every worker slot of the Cloud plan is in use.",
		});
		expect(place).not.toHaveBeenCalled();
		createSession.mockRejectedValue(new CloudCpError("No free worker slot", { status: 409, code: "WORKER_SLOTS_FULL" }));
		await expect(startAgentWorker(request(), deps())).resolves.toMatchObject({ code: "WORKER_SLOTS_FULL", full: true });
	});

	it("takes another connected agent only when this one was not asked for", async () => {
		const only = { connections: async () => [connection("codex"), connection("claude-code", { validationState: "invalid" })] };
		await startAgentWorker(request(), deps(only));
		expect(createSession.mock.calls[0][1]).toMatchObject({ harness: "codex" });
		for (const over of [{ harnessAsked: true }, { model: "opus" }]) {
			await expect(startAgentWorker(request(over), deps(only))).resolves.toMatchObject({ code: "CLOUD_AGENT_NOT_CONNECTED" });
		}
		await expect(startAgentWorker(request(), deps({ connections: async () => [] }))).resolves.toMatchObject({ code: "CLOUD_AGENT_NOT_CONNECTED" });
		expect(createSession).toHaveBeenCalledTimes(1);
	});

	it("runs opencode as Cloud names it", async () => {
		await startAgentWorker(request({ harness: "opencode-v2" }), deps({ connections: async () => [connection("opencode")] }));
		expect(createSession.mock.calls[0][1]).toMatchObject({ harness: "opencode" });
	});

	it("says why the project can't go to Cloud", async () => {
		place.mockResolvedValueOnce(undefined);
		await expect(startAgentWorker(request({ asked: false }), deps())).resolves.toMatchObject({ code: "CLOUD_PLACE_MISSING" });
		place.mockRejectedValueOnce(new AoError("CLOUD_REPO_NOT_GRANTED", "Give the Orchestrator GitHub App access to o/ao, then try again."));
		await expect(startAgentWorker(request(), deps())).resolves.toEqual({
			code: "CLOUD_REPO_NOT_GRANTED", message: "Give the Orchestrator GitHub App access to o/ao, then try again.",
		});
	});

	it("answers nothing while it can't know whether the worker started", async () => {
		for (const status of [0, 502]) {
			createSession.mockRejectedValueOnce(new CloudCpError("lost", { status }));
			await expect(startAgentWorker(request(), deps())).resolves.toBeUndefined();
		}
	});
});
