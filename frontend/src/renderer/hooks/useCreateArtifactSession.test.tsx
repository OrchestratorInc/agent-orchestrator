import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { useUiStore } from "../stores/ui-store";
import { useCreateArtifactSession } from "./useCreateArtifactSession";

const cloud = vi.hoisted(() => ({ getProject: vi.fn(), createSession: vi.fn() }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: cloud, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => navigate }));
const readiness = vi.hoisted(() => ({ data: { agents: [] } as { agents: unknown[] } | undefined, refetch: vi.fn() }));
vi.mock("./useAgentReadinessQuery", () => ({ useAgentReadinessQuery: () => readiness }));
const post = vi.hoisted(() => vi.fn());
vi.mock("../lib/api-client", async (original) => ({ ...(await original<typeof import("../lib/api-client")>()), apiClient: { POST: post } }));
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: () => Promise.resolve() }));
const settings = vi.hoisted(() => ({ current: { defaultSessionMode: "chat" } as { defaultSessionMode?: string } }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: settings.current }) }));

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

describe("useCreateArtifactSession for a cloud project", () => {
	beforeEach(() => {
		cloud.getProject.mockReset();
		cloud.createSession.mockReset().mockResolvedValue({ session: { id: "s-1" } });
		navigate.mockReset();
	});

	it("starts an artifact session with the project's worker agent", async () => {
		cloud.getProject.mockResolvedValue({ project: { config: { worker: { agent: "codex" } } } });
		const { result } = renderHook(() => useCreateArtifactSession(), { wrapper });
		await act(() => result.current.create("p-1", "org-1"));
		expect(cloud.createSession).toHaveBeenCalledWith("org-1", expect.objectContaining({
			projectId: "p-1", kind: "worker", harness: "codex", requestedOutput: "artifact", prompt: "",
			defaultInterfaceMode: "chat",
		}));
		expect(navigate).toHaveBeenCalledWith("p-1", "s-1");
	});

	it("falls back to Claude Code when the project names no worker agent", async () => {
		cloud.getProject.mockResolvedValue({ project: { config: {} } });
		const { result } = renderHook(() => useCreateArtifactSession(), { wrapper });
		await act(() => result.current.create("p-1", "org-1"));
		expect(cloud.createSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ harness: "claude-code" }));
	});

	it("shows the control plane's refusal and opens nothing", async () => {
		cloud.getProject.mockResolvedValue({ project: { config: {} } });
		cloud.createSession.mockRejectedValue(new Error("Your plan has no capacity for another session."));
		const toast = vi.spyOn(useUiStore.getState(), "showGlobalToast");
		const { result } = renderHook(() => useCreateArtifactSession(), { wrapper });
		await act(() => result.current.create("p-1", "org-1"));
		expect(toast).toHaveBeenCalledWith("Your plan has no capacity for another session.", undefined, "error");
		expect(navigate).not.toHaveBeenCalled();
		expect(result.current.pending).toBe(false);
	});
});

it("waits for the agent checks before starting an artifact session without a project", async () => {
	readiness.data = undefined;
	readiness.refetch.mockResolvedValue({ data: { agents: [agentReadiness("codex", "Codex")] } });
	post.mockResolvedValue({ data: { session: { id: "s-2" } } });
	const { result } = renderHook(() => useCreateArtifactSession(), { wrapper });
	await act(() => result.current.create());
	expect(post).toHaveBeenCalledWith("/api/v1/sessions", { body: expect.objectContaining({ harness: "codex" }) });
});
