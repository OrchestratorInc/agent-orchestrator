import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";

const { get, patch, post, clientForSessionHost } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), post: vi.fn(), clientForSessionHost: vi.fn() }));
vi.mock("./host-clients", () => ({ clientForSessionHost }));
import { applyOrchestratorSelection, OrchestratorBusyError } from "./apply-orchestrator-selection";

const session = { id: "orchestrator-1", provider: "codex", mode: "chat" } as WorkspaceSession;
beforeEach(() => {
	vi.resetAllMocks();
	clientForSessionHost.mockReturnValue({ GET: get, POST: post, PATCH: patch });
	get.mockResolvedValue({ data: { selected: { model: "old-model", reasoningEffort: "high", approvalMode: "auto" } } });
	patch.mockResolvedValue({ data: { model: "picked-model" } });
	post.mockResolvedValue({ data: { status: "ok" } });
});

describe("applyOrchestratorSelection", () => {
	it("switches the same session through the current provider boundary and reads the committed model", async () => {
		await expect(applyOrchestratorSelection(session, { agent: "claude-code", model: "" }, "remote-host")).resolves.toBe("old-model");
		expect(clientForSessionHost).toHaveBeenCalledWith("remote-host");
		expect(post).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/provider-switch", { params: { path: { sessionId: session.id } }, body: { targetHarness: "claude-code", model: undefined, idempotencyKey: expect.any(String) } });
		expect(patch).not.toHaveBeenCalled();
	});
	it("preserves other Chat settings for a model-only change", async () => {
		await expect(applyOrchestratorSelection(session, { agent: "codex", model: "picked-model" })).resolves.toBe("picked-model");
		expect(patch).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation/settings", { params: { path: { sessionId: session.id } }, body: { model: "picked-model", reasoningEffort: "high", approvalMode: "auto" } });
		expect(post).not.toHaveBeenCalled();
	});
	it("surfaces switch failures without writing settings", async () => {
		post.mockResolvedValue({ error: { message: "target start failed" } });
		await expect(applyOrchestratorSelection(session, { agent: "pi", model: "" })).rejects.toThrow("target start failed");
		expect(get).not.toHaveBeenCalled();
		expect(patch).not.toHaveBeenCalled();
	});
	it("reports a busy orchestrator apart from other failures, and forces the switch when asked", async () => {
		post.mockResolvedValueOnce({ error: { code: "PROVIDER_SWITCH_busy", message: "the provider is still working" } });
		await expect(applyOrchestratorSelection(session, { agent: "claude-code", model: "" })).rejects.toBeInstanceOf(OrchestratorBusyError);
		await expect(applyOrchestratorSelection(session, { agent: "claude-code", model: "" }, undefined, true)).resolves.toBe("old-model");
		expect(post).toHaveBeenLastCalledWith("/api/v1/sessions/{sessionId}/provider-switch", { params: { path: { sessionId: session.id } }, body: { targetHarness: "claude-code", model: undefined, idempotencyKey: expect.any(String), force: true } });
	});
	it("fails a forced switch whose running turn did not stop", async () => {
		post.mockResolvedValueOnce({ data: { status: "ok", warnings: ["the running turn did not stop: interrupt refused"] } });
		await expect(applyOrchestratorSelection(session, { agent: "claude-code", model: "" }, undefined, true)).rejects.toThrow("the running turn did not stop: interrupt refused");
		expect(get).not.toHaveBeenCalled();
	});
	it("surfaces model failures", async () => {
		patch.mockResolvedValue({ error: { message: "model refused" } });
		await expect(applyOrchestratorSelection(session, { agent: "codex", model: "invalid" })).rejects.toThrow("model refused");
	});
	it("surfaces the localized fallback when orchestrator settings are unavailable", async () => {
		get.mockResolvedValue({});
		await expect(applyOrchestratorSelection(session, { agent: "codex", model: "picked" })).rejects.toThrow("Unable to read orchestrator settings");
		expect(patch).not.toHaveBeenCalled();
	});
});
