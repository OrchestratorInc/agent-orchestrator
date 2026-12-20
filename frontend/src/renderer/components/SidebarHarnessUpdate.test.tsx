import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { harnessUpdateStrip, SidebarHarnessUpdateBadge, SidebarHarnessUpdateRail } from "./SidebarHarnessUpdate";
import type { InstallJob } from "../hooks/useHarnessUpdates";
import { installJobsQueryKey } from "../hooks/useHarnessUpdates";
import { appI18n } from "../i18n";
import { apiClient } from "../lib/api-client";
import type { AgentId } from "../lib/agent-options";
import { HARNESS_UPDATE_DONE_MS, useHarnessUpdateActivityStore, type HarnessUpdateOutcome } from "../stores/harness-update-activity-store";
import { useUiStore } from "../stores/ui-store";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { TooltipProvider } from "./ui/tooltip";

const installed = new Set<AgentId>(["claude-code", "codex"]);
const job = (target: string, status: InstallJob["status"], extra: Partial<InstallJob> = {}) => ({ target, status, ...extra }) as InstallJob;
const outcome = (agentId: AgentId, status: HarnessUpdateOutcome["status"], seq: number, extra: Partial<InstallJob> = {}): HarnessUpdateOutcome => ({ agentId, status, seq, fresh: false, job: job(agentId, status, extra) });

describe("harnessUpdateStrip", () => {
	it("is empty while no agent is updating", () => {
		expect(harnessUpdateStrip(undefined, {}, installed)).toBeNull();
		expect(harnessUpdateStrip([job("claude-code", "succeeded"), job("tmux", "installing")], {}, installed)).toBeNull();
	});

	it("follows the job doing work, not one waiting for idle sessions", () => {
		const strip = harnessUpdateStrip([
			job("codex", "waiting_for_idle", { startedAt: "2026-12-18T10:00:00Z" }),
			job("claude-code", "installing", { startedAt: "2026-12-18T10:01:00Z", progress: { phase: "downloading", percent: 45 } }),
		], {}, installed);
		expect(strip).toMatchObject({ kind: "active", agents: ["codex", "claude-code"], current: { target: "claude-code" }, percent: 45, waiting: false, installing: false });
	});

	it("reads a lone waiting job as waiting, and a first install as installing", () => {
		expect(harnessUpdateStrip([job("codex", "waiting_for_idle")], {}, installed)).toMatchObject({ kind: "active", waiting: true });
		expect(harnessUpdateStrip([job("cursor", "running")], {}, installed)).toMatchObject({ kind: "active", installing: true, percent: undefined });
	});

	it("puts running work ahead of a failure, and a failure ahead of a finished update", () => {
		const outcomes = { codex: outcome("codex", "failed", 1), "claude-code": outcome("claude-code", "succeeded", 2) };
		expect(harnessUpdateStrip([job("cursor", "installing")], outcomes, installed)?.kind).toBe("active");
		expect(harnessUpdateStrip([], outcomes, installed)).toMatchObject({ kind: "failed", outcome: { agentId: "codex" } });
		expect(harnessUpdateStrip([], { "claude-code": outcomes["claude-code"] }, installed)).toMatchObject({ kind: "done", outcome: { agentId: "claude-code" } });
	});
});

describe("sidebar harness update strip", () => {
	let jobs: InstallJob[];
	let openGlobalSettings: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		jobs = [];
		useHarnessUpdateActivityStore.setState({ running: new Map(), outcomes: {} });
		openGlobalSettings = vi.fn();
		useUiStore.setState({ openGlobalSettings } as never);
		vi.spyOn(apiClient, "GET").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs } } as never;
			if (path === "/api/v1/agents/readiness") return { data: { agents: [agentReadiness("claude-code", "Claude Code"), agentReadiness("codex", "Codex")] } } as never;
			return { data: undefined } as never;
		});
	});
	afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

	async function tooltipFor(button: HTMLElement) {
		act(() => button.focus());
		return (await screen.findAllByText((_, element) => element?.getAttribute("role") === "tooltip"))[0];
	}

	function mount(view: "row" | "rail" | "shared" = "row", enabled = true) {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
		const strip = view === "rail"
			? <SidebarHarnessUpdateRail enabled={enabled} tabIndex={0} />
			: <SidebarHarnessUpdateBadge enabled={enabled} shared={view === "shared"} tabIndex={0} />;
		render(<QueryClientProvider client={client}><TooltipProvider>{strip}</TooltipProvider></QueryClientProvider>);
		return client;
	}

	it("renders nothing while no agent is updating, or before the daemon is ready", async () => {
		jobs = [job("claude-code", "installing")];
		mount("row", false);
		await act(async () => { await Promise.resolve(); });
		expect(screen.queryByRole("button")).toBeNull();
		expect(apiClient.GET).not.toHaveBeenCalledWith("/api/v1/agents/install-jobs", expect.anything());
	});

	it("shows the updating agent and its progress, and opens it on the Agents page", async () => {
		jobs = [job("claude-code", "installing", { progress: { phase: "downloading", percent: 45 } })];
		mount();
		const strip = await screen.findByRole("button", { name: "Open Claude Code in Agents settings" });
		expect(screen.getByText("Updating Claude Code", { selector: "[aria-live]" })).toBeInTheDocument();
		// Alone on the line, it is a full strip that says what is updating.
		expect(strip).toHaveTextContent("Updating45%");
		expect(strip).not.toHaveTextContent("Claude Code");
		expect(await tooltipFor(strip)).toHaveTextContent("Updating Claude Code · 45%");
		await userEvent.click(strip);
		expect(openGlobalSettings).toHaveBeenCalledWith("harness", { focusAgentId: "claude-code", harnessView: "local", preserveProject: true });
	});

	it("is only the badge on AO's shared strip", async () => {
		jobs = [job("claude-code", "installing", { progress: { phase: "downloading", percent: 45 } })];
		mount("shared");
		const strip = await screen.findByTestId("sidebar-harness-update-active");
		expect(strip).not.toHaveTextContent("Updating Claude Code");
	});

	it("counts every updating agent but opens the one doing work", async () => {
		jobs = [
			job("codex", "waiting_for_idle", { startedAt: "2026-12-18T10:00:00Z" }),
			job("claude-code", "running", { startedAt: "2026-12-18T10:01:00Z" }),
		];
		mount();
		const strip = await screen.findByTestId("sidebar-harness-update-active");
		expect(screen.getByText("Updating 2 agents", { selector: "[aria-live]" })).toBeInTheDocument();
		await userEvent.click(strip);
		expect(openGlobalSettings).toHaveBeenCalledWith("harness", expect.objectContaining({ focusAgentId: "claude-code" }));
	});

	it("stacks the first three agents in the queue, counts the rest, and lists each one's progress on hover", async () => {
		jobs = [
			job("codex", "waiting_for_idle", { startedAt: "2026-12-18T10:00:00Z" }),
			job("claude-code", "installing", { startedAt: "2026-12-18T10:01:00Z", progress: { phase: "downloading", percent: 45 } }),
			job("cursor", "running", { startedAt: "2026-12-18T10:02:00Z" }),
			job("opencode-v2", "waiting_for_idle", { startedAt: "2026-12-18T10:03:00Z" }),
			job("aider", "waiting_for_idle", { startedAt: "2026-12-18T10:04:00Z" }),
		];
		mount();
		const strip = await screen.findByTestId("sidebar-harness-update-active");
		expect(strip).toHaveTextContent("+2");
		const tooltip = await tooltipFor(strip);
		expect(tooltip).toHaveTextContent("Updating 5 agents");
		expect(tooltip).toHaveTextContent("CodexWaiting");
		expect(tooltip).toHaveTextContent("Claude Code45%");
		expect(tooltip).toHaveTextContent("CursorInstalling");
		expect(tooltip.textContent?.indexOf("Claude Code")).toBeLessThan(tooltip.textContent!.indexOf("Codex"));
	});

	it("says Waiting while an update waits for idle sessions", async () => {
		jobs = [job("codex", "waiting_for_idle")];
		mount();
		expect(await tooltipFor(await screen.findByTestId("sidebar-harness-update-active"))).toHaveTextContent("Updating Codex · Waiting");
	});

	it("keeps a failure until it is opened, then opens its diagnostics", async () => {
		jobs = [job("claude-code", "installing", { startedAt: "2026-12-18T10:00:00Z" })];
		const client = mount();
		await screen.findByTestId("sidebar-harness-update-active");
		act(() => client.setQueryData(installJobsQueryKey, [job("claude-code", "failed", { startedAt: "2026-12-18T10:00:00Z", error: "Updater failed" })]));
		const strip = await screen.findByRole("button", { name: "Claude Code update failed. Open its diagnostics" });
		expect(screen.getByText("Claude Code update failed", { selector: "[aria-live]" })).toBeInTheDocument();
		await userEvent.click(strip);
		expect(openGlobalSettings).toHaveBeenCalledWith("harness", {
			focusAgentId: "claude-code", harnessView: "local", preserveProject: true,
			showDiagnostics: { jobStartedAt: "2026-12-18T10:00:00Z", error: "Updater failed" },
		});
		await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
	});

	it("says a finished update is done, then clears", async () => {
		jobs = [job("codex", "installing")];
		const client = mount();
		await screen.findByTestId("sidebar-harness-update-active");
		vi.useFakeTimers({ shouldAdvanceTime: true });
		act(() => client.setQueryData(installJobsQueryKey, [job("codex", "succeeded")]));
		await screen.findByTestId("sidebar-harness-update-done");
		expect(screen.getByText("Codex updated", { selector: "[aria-live]" })).toBeInTheDocument();
		act(() => { vi.advanceTimersByTime(HARNESS_UPDATE_DONE_MS); });
		await waitFor(() => expect(screen.queryByTestId("sidebar-harness-update-done")).toBeNull());
	});

	it("says a first install is installed, not updated", async () => {
		jobs = [job("cursor", "installing")];
		const client = mount();
		await screen.findByTestId("sidebar-harness-update-active");
		await waitFor(() => expect(useHarnessUpdateActivityStore.getState().running.get("cursor")?.fresh).toBe(true));
		act(() => client.setQueryData(installJobsQueryKey, [job("cursor", "succeeded")]));
		await screen.findByTestId("sidebar-harness-update-done");
		expect(screen.getByText("Cursor installed", { selector: "[aria-live]" })).toBeInTheDocument();
	});

	it("never reports a job that ended before the app saw it run", async () => {
		jobs = [job("codex", "failed", { error: "old" })];
		const client = mount();
		await waitFor(() => expect(client.getQueryData(installJobsQueryKey)).toBeDefined());
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("ignores an older result the daemon reports after a restart", async () => {
		jobs = [job("codex", "waiting_for_idle", { startedAt: "2026-12-18T10:05:00Z" })];
		const client = mount();
		await screen.findByTestId("sidebar-harness-update-active");
		act(() => client.setQueryData(installJobsQueryKey, [job("codex", "succeeded", { startedAt: "2026-12-17T09:00:00Z" })]));
		await waitFor(() => expect(screen.queryByTestId("sidebar-harness-update-active")).toBeNull());
		expect(screen.queryByTestId("sidebar-harness-update-done")).toBeNull();
	});

	it("shows the updating agent in the collapsed rail", async () => {
		jobs = [job("claude-code", "installing", { progress: { phase: "downloading", percent: 10 } })];
		mount("rail");
		const rail = await screen.findByTestId("sidebar-harness-update-rail-active");
		expect(await tooltipFor(rail)).toHaveTextContent("Updating Claude Code · 10%");
		await userEvent.click(rail);
		expect(openGlobalSettings).toHaveBeenCalledWith("harness", expect.objectContaining({ focusAgentId: "claude-code" }));
	});
});
