import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { PILOT_PROJECT } from "../../shared/pilot-tree";
import { agentModelsQueryKey, type AgentModelCatalog } from "../hooks/useAgentModelsQuery";
import { aoBridge } from "../lib/bridge";
import type { WorkspaceSession } from "../types/workspace";
import { agentRowMeta, PilotAgentGroups } from "./PilotAgentGroups";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

type Entry = { session: WorkspaceSession; host?: string };
const session = (id: string, title: string, provider: string, model?: string, effort?: string) =>
	({ id, title, provider, kind: "worker", model, effort }) as unknown as WorkspaceSession;

function catalog(agentId: string, models: { id: string; label: string }[]): AgentModelCatalog {
	return { agentId, models, allowCustom: false, customModelEntry: "none", fetchedAt: "2026-12-22T00:00:00Z", selectionMode: "catalog", source: "test", stale: false };
}

function mount(entries: Entry[]) {
	vi.spyOn(aoBridge.remotes, "queueRoles").mockResolvedValue({ actor: "principal", agents: [], requests: [], presets: [] });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	// The rows read the catalog of the host that runs each agent.
	client.setQueryData([...agentModelsQueryKey("claude-code", ""), "catalog"], catalog("claude-code", [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }]));
	client.setQueryData([...agentModelsQueryKey("codex", "", "paired"), "catalog"], catalog("codex", [{ id: "gpt-5.5", label: "GPT-5.5" }]));
	client.setQueryData([...agentModelsQueryKey("muse", ""), "catalog"], catalog("muse", []));
	const view = (list: Entry[]) => <QueryClientProvider client={client}>
		<PilotAgentGroups projects={[{ id: PILOT_PROJECT, name: "Shared tasks", entries: list }]} activeProject={PILOT_PROJECT} select={vi.fn()} />
	</QueryClientProvider>;
	const result = render(view(entries));
	return { rerender: (list: Entry[]) => result.rerender(view(list)) };
}

it("joins the machine, the model and the effort, and keeps the agent type for the tooltip", () => {
	expect(agentRowMeta("PC", "Claude Code", "Opus 5.5", "High")).toEqual({ short: "PC · Opus 5.5 · High", full: "PC · Claude Code · Opus 5.5 · High" });
	expect(agentRowMeta("the-closet", "Codex", "GPT-5.5")).toEqual({ short: "the-closet · GPT-5.5", full: "the-closet · Codex · GPT-5.5" });
	expect(agentRowMeta("PC", "Muse")).toEqual({ short: "PC · Muse", full: "PC · Muse" });
});

it("shows the model name and the effort of each agent on PC and on the-closet", async () => {
	mount([
		{ session: session("c1", "Claude agent", "claude-code", "claude-opus-5-5", "high") },
		{ session: session("x1", "Codex agent", "codex", "gpt-5.5"), host: "paired" },
		{ session: session("m1", "Muse agent", "muse", "muse-large-2", "low") },
		{ session: session("d1", "Default agent", "codex") },
	]);
	// A row with effort.
	expect(await screen.findByText("PC · Opus 5.5 · High")).toBeTruthy();
	// A row without effort shows the model only.
	expect(screen.getByText("the-closet · GPT-5.5")).toBeTruthy();
	// A model without a catalog name shows its ID.
	expect(screen.getByText("PC · muse-large-2 · Low")).toBeTruthy();
	// Without a model the agent type stays in the row.
	expect(screen.getByText("PC · Codex")).toBeTruthy();
});

it("names the agent type in the tooltip", async () => {
	mount([{ session: session("c1", "Claude agent", "claude-code", "claude-opus-5-5", "high") }]);
	await userEvent.hover(await screen.findByRole("button", { name: /Claude agent/ }));
	expect((await screen.findByRole("tooltip")).textContent).toBe("PC · Claude Code · Opus 5.5 · High");
});

it("updates the row when the model or the effort changes", async () => {
	const { rerender } = mount([{ session: session("c1", "Claude agent", "claude-code", "claude-opus-5-5", "high") }]);
	expect(await screen.findByText("PC · Opus 5.5 · High")).toBeTruthy();
	rerender([{ session: session("c1", "Claude agent", "claude-code", "claude-opus-5-5", "low") }]);
	expect(await screen.findByText("PC · Opus 5.5 · Low")).toBeTruthy();
	rerender([{ session: session("c1", "Claude agent", "claude-code", "claude-sonnet-x") }]);
	expect(await screen.findByText("PC · claude-sonnet-x")).toBeTruthy();
});
