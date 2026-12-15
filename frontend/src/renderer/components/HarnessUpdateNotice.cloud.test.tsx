import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudHarnessVersions } from "../hooks/useCloudHarnessVersions";
import { appI18n } from "../i18n";
import { apiClient } from "../lib/api-client";
import { useUiStore } from "../stores/ui-store";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { cloudHarnessEntry, cloudHarnessVersions } from "../test/cloud-harness-fixtures";
import { HarnessUpdateNotice } from "./HarnessUpdateNotice";
import { TooltipProvider } from "./ui/tooltip";

const cloud = vi.hoisted(() => ({ value: undefined as CloudHarnessVersions | undefined }));
vi.mock("../hooks/useCloudHarnessVersions", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useCloudHarnessVersions")>()),
	useCloudHarnessVersions: () => cloud.value!,
}));

function mountNotice() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
	return render(<QueryClientProvider client={client}><TooltipProvider><HarnessUpdateNotice enabled /></TooltipProvider></QueryClientProvider>);
}

/** Claude Code on this computer, behind or current. */
function mockLocal(behind: boolean, agentIds: string[] = ["claude-code"]) {
	const readiness = { agents: agentIds.map((agentId) => agentReadiness(agentId, agentId === "claude-code" ? "Claude Code" : "Codex")) };
	vi.spyOn(apiClient, "GET").mockImplementation(async (path, options) => {
		if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
		if (path === "/api/v1/agents/installers") return { data: { agents: agentIds.map((agentId) => ({ agentId, documentationUrl: "https://code.claude.com/docs/en/setup", methods: [{ id: "official-installer", available: true, updateAvailable: true }] })) } } as never;
		if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
		if (path === "/api/v1/agents/auth-plans") return { data: { plans: agentIds.map((agentId) => ({ agentId, action: "login", available: true })) } } as never;
		if (path === "/api/v1/agents/{agent}/update-advisory") {
			const agentId = (options as { params: { path: { agent: string } } }).params.path.agent;
			return { data: {
				agentId, status: behind ? "behind_latest" : "current", currentVersion: behind ? "2.1.291" : "2.1.322", latestVersion: "2.1.322",
				maintenanceMethod: "official-installer", source: "official-release", checkedAt: "2026-11-10T00:00:00Z",
			} } as never;
		}
		return { data: undefined } as never;
	});
	vi.spyOn(apiClient, "POST").mockImplementation(async (path) => {
		if (path === "/api/v1/agents/{agent}/install") return { data: { target: "claude-code", status: "installing", startedAt: "2026-11-10T12:00:00Z" } } as never;
		return { data: readiness } as never;
	});
}

const cloudClaude = (editable: boolean) => cloudHarnessVersions({ editable, agents: [
	cloudHarnessEntry("claude-code", { current: "2.1.287", latest: "2.1.322", editable }),
	cloudHarnessEntry("codex", { current: "0.165.0", editable }),
] });

describe("AO Cloud in the startup update notice", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		localStorage.clear();
		useUiStore.setState({ settingsModal: null });
		cloud.value = undefined;
	});
	afterEach(() => { cleanup(); vi.restoreAllMocks(); });

	it("gives this computer's and Cloud's updates separate cards, each with its own Update", async () => {
		mockLocal(true);
		cloud.value = cloudClaude(true);
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(within(notice).getAllByRole("article")).toHaveLength(2);
		const localCard = within(notice).getByRole("article", { name: "Claude Code" });
		const cloudCard = within(notice).getByRole("article", { name: "Claude Code update available on Cloud" });
		expect(localCard).toHaveTextContent("v2.1.291");
		expect(localCard).not.toHaveTextContent("Cloud");
		expect(cloudCard).toHaveTextContent("v2.1.287");
		expect(cloudCard).toHaveTextContent("New Cloud sessions start on the new version.");

		await userEvent.click(within(localCard).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.objectContaining({ params: { path: { agent: "claude-code" } } })));
		expect(cloud.value!.startUpdate).not.toHaveBeenCalled();
		await userEvent.click(within(cloudCard).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(cloud.value!.startUpdate).toHaveBeenCalledWith("claude-code"));
	});

	it("shows an admin a Cloud-only update as a Cloud card", async () => {
		mockLocal(false);
		cloud.value = cloudClaude(true);
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(within(notice).getAllByRole("article")).toHaveLength(1);
		const card = within(notice).getByRole("article", { name: "Claude Code update available on Cloud" });
		expect(card).toHaveTextContent("v2.1.287");
		expect(card).toHaveTextContent("v2.1.322");
		await userEvent.click(within(card).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(cloud.value!.startUpdate).toHaveBeenCalledWith("claude-code"));
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("stacks several Cloud updates in their own card, with their own Update all", async () => {
		mockLocal(true);
		cloud.value = cloudHarnessVersions({ editable: true, agents: [
			cloudHarnessEntry("claude-code", { current: "2.1.287", latest: "2.1.322", editable: true }),
			cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true }),
		] });
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(within(notice).getByRole("article", { name: "Claude Code" })).toBeInTheDocument();
		const stack = within(notice).getByRole("group", { name: "2 Cloud agent updates" });
		await userEvent.click(within(stack).getByRole("button", { name: "Update all" }));
		await waitFor(() => expect(cloud.value!.startUpdate).toHaveBeenCalledTimes(2));
		expect(cloud.value!.startUpdate).toHaveBeenCalledWith("claude-code");
		expect(cloud.value!.startUpdate).toHaveBeenCalledWith("codex");
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("shows a failed Cloud update's whole error in the card, beside its retry", async () => {
		mockLocal(false);
		const error = "Cloud couldn't save the version: the organization's harness policy rejected 2.1.322 because it has not been approved for production sessions yet.";
		cloud.value = cloudHarnessVersions(cloudClaude(true).data, { startUpdate: vi.fn(async () => ({ error })) });
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		const card = within(notice).getByRole("article", { name: "Claude Code update available on Cloud" });
		await userEvent.click(within(card).getByRole("button", { name: "Update" }));
		const alert = await within(card).findByRole("alert");
		expect(alert).toHaveTextContent(error);
		expect(alert).not.toHaveClass("line-clamp-3");
		expect(within(card).getByRole("button", { name: "Retry update" })).toBeInTheDocument();
		expect(within(card).queryByRole("button", { name: "View details" })).toBeNull();
	});

	it("opens one stack at a time, so this computer's and Cloud's never outgrow the panel together", async () => {
		mockLocal(true, ["claude-code", "codex"]);
		cloud.value = cloudHarnessVersions({ editable: true, agents: [
			cloudHarnessEntry("claude-code", { current: "2.1.287", latest: "2.1.322", editable: true }),
			cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true }),
		] });
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		const localStack = within(notice).getByRole("group", { name: "Agent updates available" });
		const cloudStack = within(notice).getByRole("group", { name: "2 Cloud agent updates" });
		const localToggle = within(localStack).getByRole("button", { name: /Show all/ });
		const cloudToggle = within(cloudStack).getByRole("button", { name: /Show all/ });
		await userEvent.click(localToggle);
		expect(localToggle).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(cloudToggle);
		expect(cloudToggle).toHaveAttribute("aria-expanded", "true");
		expect(localToggle).toHaveAttribute("aria-expanded", "false");
	});

	it("never shows a Cloud update to someone who cannot make it", async () => {
		mockLocal(false);
		cloud.value = cloudClaude(false);
		mountNotice();
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/update-advisory", expect.anything()));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull();

		cleanup();
		mockLocal(true);
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(within(notice).getAllByRole("article")).toHaveLength(1);
		expect(within(notice).queryByRole("article", { name: /Cloud/ })).toBeNull();
	});

	it("waits for Cloud's answer, so its card never appears after the notice shows", async () => {
		mockLocal(true);
		cloud.value = cloudHarnessVersions(undefined);
		const view = mountNotice();
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/update-advisory", expect.anything()));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull();
		cloud.value = cloudClaude(true);
		view.rerender(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessUpdateNotice enabled /></TooltipProvider></QueryClientProvider>);
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(within(notice).getByRole("article", { name: "Claude Code update available on Cloud" })).toBeInTheDocument();
	});

	it("dismisses each place's update on its own", async () => {
		mockLocal(true);
		cloud.value = cloudClaude(true);
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		const dismissals = () => JSON.parse(localStorage.getItem("ao.harness-update-dismissals.v1") ?? "[]") as string[];
		await userEvent.click(within(notice).getByRole("button", { name: "Dismiss Claude Code update" }));
		await waitFor(() => expect(within(notice).queryByRole("article", { name: "Claude Code" })).toBeNull());
		expect(within(notice).getByRole("article", { name: "Claude Code update available on Cloud" })).toBeInTheDocument();
		expect(dismissals()).toEqual([JSON.stringify(["local", "claude-code", "2.1.322"])]);

		await userEvent.click(within(notice).getByRole("button", { name: "Dismiss Claude Code Cloud update" }));
		await waitFor(() => expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull());
		expect(dismissals()).toEqual(expect.arrayContaining([
			JSON.stringify(["local", "claude-code", "2.1.322"]),
			JSON.stringify(["ao-cloud", "claude-code", "2.1.322"]),
		]));
	});
});
