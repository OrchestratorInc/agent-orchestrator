import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { CloudCpCustomModelConnection } from "../lib/cloud-cp";
import { customConnectionCatalog, customModelSuggestions, endpointReadyHarnesses, usableHarnessConnection, useCloudCustomModels } from "./useCloudCustomModels";

const cp = vi.hoisted(() => ({ client: { listCustomModelConnections: vi.fn(), refreshCustomModelConnection: vi.fn(), updateCustomModelConnection: vi.fn() } }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: cp.client, ready: true, loading: false, baseUrl: "https://cp.example", userId: "user-1" }) }));

const connection = (overrides: Partial<CloudCpCustomModelConnection> = {}): CloudCpCustomModelConnection => ({
	id: "c-1", name: "claude-code", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic", authStyle: "auto", hasApiKey: true,
	listStatus: "unsupported", models: [], manualModels: [{ id: "kimi-k3", displayName: "kimi-k3", check: "ok" }],
	harnesses: ["opencode", "claude-code"], capabilities: { responses: null },
	createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...overrides,
});

describe("custom model sessions", () => {
	it("runs a harness on its own endpoint once it offers a model", () => {
		expect(usableHarnessConnection([connection()], "claude-code")?.id).toBe("c-1");
		// No model yet, blocked, or named after another harness: not usable.
		expect(usableHarnessConnection([connection({ manualModels: [] })], "claude-code")).toBeUndefined();
		expect(usableHarnessConnection([connection({ listStatus: "blocked" })], "claude-code")).toBeUndefined();
		// A key the endpoint refused needs a new one before a session runs on it.
		expect(usableHarnessConnection([connection({ listStatus: "auth_failed" })], "claude-code")).toBeUndefined();
		expect(usableHarnessConnection([connection({ name: "Kimi" })], "claude-code")).toBeUndefined();
		// Codex needs the endpoint to have served the Responses API.
		const openai = connection({ id: "c-2", name: "codex", protocol: "openai", harnesses: ["opencode"] });
		expect(usableHarnessConnection([openai], "codex")).toBeUndefined();
		expect(usableHarnessConnection([{ ...openai, harnesses: ["opencode", "codex"] }], "codex")?.id).toBe("c-2");
	});

	it("counts only harnesses with a usable endpoint as ready", () => {
		expect([...endpointReadyHarnesses([connection()])]).toEqual(["claude-code"]);
		expect(endpointReadyHarnesses(undefined).size).toBe(0);
	});

	it("offers the model IDs the user added with its default first choice, never the endpoint's listed ones", () => {
		const listed = connection({
			listStatus: "ok", defaultModelId: "MiniMax-M3-fast",
			models: [{ id: "MiniMax-M3", displayName: "MiniMax M3", check: "unchecked" }, { id: "MiniMax-Embed", displayName: "", check: "unchecked" }],
			manualModels: [{ id: "MiniMax-M3", displayName: "MiniMax M3", check: "ok" }, { id: "MiniMax-M3-fast", displayName: "", check: "unchecked" }],
		});
		expect(customConnectionCatalog(listed).models).toEqual([
			{ id: "MiniMax-M3", displayName: "MiniMax M3", default: false },
			{ id: "MiniMax-M3-fast", displayName: "MiniMax-M3-fast", default: true },
		]);
		// The listed models only suggest IDs: one not added yet is a suggestion.
		expect(customModelSuggestions(listed).map((model) => model.id)).toEqual(["MiniMax-Embed"]);
		// An endpoint that lists models but has none added offers no session.
		expect(usableHarnessConnection([{ ...listed, manualModels: [] }], "claude-code")).toBeUndefined();
		// Without a default, the first model is the list's.
		expect(customConnectionCatalog(connection()).models).toEqual([{ id: "kimi-k3", displayName: "kimi-k3", default: true }]);
	});
});

describe("useCloudCustomModels", () => {
	it("ignores a refresh answered after a newer edit, or after the endpoint was removed", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
		cp.client.listCustomModelConnections.mockResolvedValue({ connections: [connection()] });
		const { result } = renderHook(() => useCloudCustomModels("org-1"), { wrapper });
		await waitFor(() => expect(result.current.data?.connections).toHaveLength(1));

		const edited = connection({ defaultModelId: "kimi-k3", updatedAt: "2026-12-01T00:00:02Z" });
		cp.client.updateCustomModelConnection.mockResolvedValue({ connection: edited });
		cp.client.refreshCustomModelConnection.mockResolvedValue({ connection: connection({ updatedAt: "2026-12-01T00:00:01Z" }) });
		await act(() => result.current.update("c-1", {}));
		await act(() => result.current.refresh("c-1"));
		await waitFor(() => expect(result.current.data?.connections).toEqual([edited]));

		act(() => queryClient.setQueriesData({}, { connections: [] }));
		await act(() => result.current.refresh("c-1"));
		await waitFor(() => expect(result.current.data?.connections).toEqual([]));
	});
});
