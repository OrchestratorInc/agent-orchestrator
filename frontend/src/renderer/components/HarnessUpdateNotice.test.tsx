import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { friendlyVersion, HarnessUpdateNotice, noticeCoversLiveBrowser } from "./HarnessUpdateNotice";
import { useHarnessUpdateNoticeRect } from "../hooks/useHarnessUpdateNoticeClearance";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { appI18n } from "../i18n";
import { updateAdvisoryQueryKey, installJobsQueryKey, installerQueryKey, trackInstallRequest } from "../hooks/useHarnessUpdates";
import { TooltipProvider } from "./ui/tooltip";
import { useUiStore } from "../stores/ui-store";
import { autoAttemptedReleases, autoDeferredReleases, refusedHarnessStarts, useHarnessAutoUpdateStore } from "../stores/harness-auto-update-store";
import { useHarnessUpdateActivityStore } from "../stores/harness-update-activity-store";
import { publishSavedRemoteHosts } from "../lib/saved-remote-hosts";
import type { AgentReadiness } from "../hooks/useAgentReadinessQuery";
import type { AgentId } from "../lib/agent-options";

function mountNotice(enabled = true, client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })) {
	const view = render(<QueryClientProvider client={client}><TooltipProvider><HarnessUpdateNotice enabled={enabled} /></TooltipProvider></QueryClientProvider>);
	return { client, ...view };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

function mockStack() {
	const readiness = { agents: [
		agentReadiness("claude-code", "Claude Code", { usageCount: 5 }),
		agentReadiness("codex", "Codex", { usageCount: 30, lastUsedAt: "2026-10-06T12:00:00Z" }),
		agentReadiness("cursor", "Cursor", { usageCount: 30, lastUsedAt: "2026-10-07T12:00:00Z" }),
	] };
	const original = vi.mocked(apiClient.GET).getMockImplementation()!;
	vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
		if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
		if (path === "/api/v1/agents/installers") return { data: { agents: readiness.agents.map(({ id: agentId }) => ({ agentId, methods: [{ id: "official-installer", available: true, updateAvailable: true }] })) } } as never;
		if (path === "/api/v1/agents/{agent}/update-advisory") return { data: { status: "behind_latest", currentVersion: "1.0.0", latestVersion: "2.0.0", maintenanceMethod: "official-installer" } } as never;
		return (original as (path: string, options: unknown) => Promise<never>)(path, options);
	});
	vi.mocked(apiClient.POST).mockResolvedValue({ data: readiness } as never);
}

function mockUpdatableStack() {
	mockStack();
	const original = vi.mocked(apiClient.GET).getMockImplementation()!;
	vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
		if (path === "/api/v1/agents/installers") return { data: { agents: ["claude-code", "codex", "cursor"].map((agentId) => ({
			agentId, methods: [{ id: "official-installer", available: true, updateAvailable: true }],
		})) } } as never;
		if (path === "/api/v1/agents/auth-plans") return { data: { plans: ["claude-code", "codex", "cursor"].map((agentId) => ({ agentId, action: "login", available: true })) } } as never;
		if (path === "/api/v1/agents/{agent}/update-advisory") return { data: {
			status: "behind_latest", currentVersion: "1.0.0", latestVersion: "2.0.0", maintenanceMethod: "official-installer",
		} } as never;
		return (original as (path: string, options: unknown) => Promise<never>)(path, options);
	});
}

describe("startup harness update notice", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		localStorage.clear();
		useUiStore.setState({ settingsModal: null, archiveOnMergeNoticeOpen: false });
		useHarnessAutoUpdateStore.setState({ enabled: false });
		autoAttemptedReleases.clear();
		autoDeferredReleases.clear();
		refusedHarnessStarts.clear();
		useHarnessUpdateActivityStore.setState({ running: new Map(), outcomes: {} });
		const readiness = { agents: [agentReadiness("claude-code", "Claude Code")] };
		vi.spyOn(apiClient, "GET").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [{ agentId: "claude-code", documentationUrl: "https://code.claude.com/docs/en/setup", methods: [{ id: "official-installer", available: true, updateAvailable: true }] }] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "claude-code", action: "login", available: true }] } } as never;
			if (path === "/api/v1/agents/{agent}/update-advisory") return { data: { agentId: "claude-code", status: "behind_latest", currentVersion: "2.1.291", latestVersion: "2.1.292", maintenanceMethod: "official-installer", source: "official-release", checkedAt: "2026-10-07T00:00:00Z" } } as never;
			return { data: undefined } as never;
		});
		vi.spyOn(apiClient, "POST").mockResolvedValue({ data: readiness } as never);
	});
	afterEach(() => { cleanup(); vi.restoreAllMocks(); });

	it("never raises the native shell, which would block the live browser page", async () => {
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(notice).not.toHaveAttribute("data-browser-native-overlay");
		expect(notice).toHaveClass("absolute", "top-3", "right-3");
	});

	it("stays hidden while the one-time archive-on-merge notice modal is open and appears after it closes", async () => {
		useUiStore.setState({ archiveOnMergeNoticeOpen: true });
		mountNotice();
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/update-advisory", expect.anything()));
		expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull();

		act(() => useUiStore.setState({ archiveOnMergeNoticeOpen: false }));
		expect(await screen.findByRole("region", { name: "Agent updates available" })).toBeInTheDocument();
	});

	it("publishes the corner it covers while shown, so session content can keep clear of it", async () => {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return this.classList.contains("harness-update-notice") ? new DOMRect(1004, 72, 300, 68) : new DOMRect();
		});
		function Probe() {
			const rect = useHarnessUpdateNoticeRect();
			return <output aria-label="notice rect">{rect ? `${rect.left},${rect.top},${rect.right},${rect.bottom}` : "none"}</output>;
		}
		render(<Probe />);
		expect(screen.getByLabelText("notice rect")).toHaveTextContent("none");
		const { unmount } = mountNotice();
		await screen.findByRole("region", { name: "Agent updates available" });
		await waitFor(() => expect(screen.getByLabelText("notice rect")).toHaveTextContent("1004,72,1304,140"));
		unmount();
		expect(screen.getByLabelText("notice rect")).toHaveTextContent("none");
	});

	it("stays in the top-right corner, hides for browser overlap, and returns after the inspector closes", async () => {
		vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280);
		vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
		let browserRect = new DOMRect();
		const originalRect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.classList.contains("harness-update-notice")) return new DOMRect(948, 60, 320, 100);
			if (this.classList.contains("browser-panel__viewport")) return browserRect;
			return originalRect.call(this);
		});
		mountNotice();
		await screen.findByRole("region", { name: "Agent updates available" });
		const browser = document.createElement("div");
		browser.className = "browser-panel";
		browser.dataset.browserNativePage = "live";
		const viewport = document.createElement("div");
		viewport.className = "browser-panel__viewport";
		browser.append(viewport);
		try {
			for (const [rect, visible] of [
				[new DOMRect(820, 200, 460, 600), true],
				[new DOMRect(820, 40, 460, 760), false],
				[new DOMRect(0, 40, 600, 760), true],
				[new DOMRect(0, 40, 1280, 760), false],
			] as const) {
				browserRect = rect;
				await act(async () => {
					document.body.append(browser);
					window.dispatchEvent(new Event("resize"));
					await new Promise((resolve) => requestAnimationFrame(resolve));
				});
				await waitFor(() => {
					const notice = screen.queryByRole("region", { name: "Agent updates available" });
					if (!visible) { expect(notice).toBeNull(); return; }
					expect(notice, `browser ${rect.left},${rect.top},${rect.right},${rect.bottom}`).toHaveClass("absolute", "top-3", "right-3");
					expect(notice).not.toHaveAttribute("data-browser-native-overlay");
				});
			}
			await act(async () => { browser.remove(); });
			await waitFor(() => expect(screen.getByRole("region", { name: "Agent updates available" })).toHaveClass("absolute", "top-3", "right-3"));
		} finally {
			browser.remove();
		}
	});

	it("slides below a top bar laid across the panel's top edge, and back up when it goes", async () => {
		const originalRect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.classList.contains("center-panel-surface")) return new DOMRect(260, 6, 1054, 848);
			if (this.classList.contains("workspace-topbar-container")) return new DOMRect(260, 6, 1054, 38);
			return originalRect.call(this);
		});
		const panel = document.createElement("div");
		panel.className = "center-panel-surface";
		const bar = document.createElement("div");
		bar.className = "workspace-topbar-container";
		document.body.append(panel);
		try {
			mountNotice();
			const notice = await screen.findByRole("region", { name: "Agent updates available" });
			await waitFor(() => expect(notice.style.translate).toBe("0 0px"));
			await act(async () => { panel.append(bar); });
			await waitFor(() => expect(notice.style.translate).toBe("0 38px"));
			await act(async () => { bar.remove(); });
			await waitFor(() => expect(notice.style.translate).toBe("0 0px"));
		} finally {
			panel.remove();
		}
	});

	it("dismisses the release when swiped right with two fingers", async () => {
		mountNotice();
		const card = await screen.findByRole("article", { name: "Claude Code" });
		for (const deltaX of [-20, -40, -60]) card.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaMode: WheelEvent.DOM_DELTA_PIXEL }));
		await waitFor(() => expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull());
		expect(JSON.parse(localStorage.getItem("ao.harness-update-dismissals.v1") ?? "[]")).toHaveLength(1);
	});

	it("keeps the release when a swipe is mostly vertical", async () => {
		mountNotice();
		const card = await screen.findByRole("article", { name: "Claude Code" });
		for (const deltaY of [20, 40, 60]) card.dispatchEvent(new WheelEvent("wheel", { deltaX: -5, deltaY, deltaMode: WheelEvent.DOM_DELTA_PIXEL }));
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(screen.getByRole("region", { name: "Agent updates available" })).toBeInTheDocument();
	});

	it("shows build dates for timestamped versions, which read as neighbouring releases when cut short", () => {
		expect(friendlyVersion("0.0.1778087986-g7acd91", "en")).toMatch(/^May 6/);
		expect(friendlyVersion("2.1.292", "en")).toBe("v2.1.292");
	});

	it("finds updates without mounting Harness settings and starts no installation automatically", async () => {
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(within(notice).getByText("v2.1.291")).toBeInTheDocument();
		expect(within(notice).getByText("v2.1.292")).toBeInTheDocument();
		expect(within(notice).getByRole("button", { name: "Update" })).toBeEnabled();
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("updates in place from the notice without opening Settings", async () => {
		const before = useUiStore.getState().settingsModal;
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		await userEvent.click(within(notice).getByRole("button", { name: "Update" }));
		// The click re-checks the release, then installs exactly that one here.
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", {
			params: { path: { agent: "claude-code" } },
			body: { method: "official-installer", operation: "update", expectedVersion: "2.1.292" },
		}));
		expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/update-advisory", expect.objectContaining({ params: expect.objectContaining({ query: { refresh: true } }) }));
		expect(useUiStore.getState().settingsModal).toBe(before);
	});

	it("says per saved host what the sync did, and syncs nothing with the switch off", async () => {
		publishSavedRemoteHosts([{ hostId: "h-tryy", label: "tryy", status: "offline" }]);
		useUiStore.setState({ syncHarnessUpdates: false });
		const first = mountNotice();
		await userEvent.click(within(await screen.findByRole("region", { name: "Agent updates available" })).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything()));
		expect(screen.queryByText("Claude Code on your other hosts")).toBeNull();
		first.unmount();
		useUiStore.setState({ syncHarnessUpdates: true });
		mountNotice();
		await userEvent.click(within(await screen.findByRole("region", { name: "Agent updates available" })).getByRole("button", { name: "Update" }));
		expect(await screen.findByText("Claude Code on your other hosts")).toBeTruthy();
		expect(screen.getByText("tryy: not updated, not connected")).toBeTruthy();
		publishSavedRemoteHosts([]);
		useUiStore.setState({ syncHarnessUpdates: false });
	});

	it("hands an update another machine started here to the sidebar, without a click", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			let jobs: unknown[] = [];
			const get = vi.mocked(apiClient.GET).getMockImplementation()!;
			vi.mocked(apiClient.GET).mockImplementation(async (path, options) => path === "/api/v1/agents/install-jobs"
				? { data: { jobs } } as never
				: (get as (path: string, options: unknown) => Promise<never>)(path, options));
			mountNotice();
			const notice = await screen.findByRole("region", { name: "Agent updates available" });
			expect(within(notice).getByRole("button", { name: "Update" })).toBeTruthy();
			// The idle check is timed from the first jobs read, which can land after the notice shows.
			await waitFor(() => expect(vi.mocked(apiClient.GET).mock.calls.some((call) => (call as unknown[])[0] === "/api/v1/agents/install-jobs")).toBe(true));
			await act(async () => { await vi.advanceTimersByTimeAsync(0); });
			jobs = [{ target: "claude-code", status: "installing", method: "official-installer", startedAt: "2026-12-19T10:00:00Z", updatedAt: "2026-12-19T10:00:00Z" }];
			await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
			await waitFor(() => expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull());
		} finally {
			vi.useRealTimers();
		}
	});

	it("updates the collapsed notification stack once and continues after a failed start", async () => {
		mockUpdatableStack();
		const pending = deferred<never>();
		const original = vi.mocked(apiClient.POST).getMockImplementation()!;
		const started: string[] = [];
		vi.mocked(apiClient.POST).mockImplementation(async (path, options) => {
			if (path !== "/api/v1/agents/{agent}/install") return (original as (path: string, options: unknown) => Promise<never>)(path, options);
			const agentId = (options as { params: { path: { agent: string } } }).params.path.agent;
			started.push(agentId);
			if (agentId === "cursor") return pending.promise;
			return { data: { target: agentId, status: "installing" } } as never;
		});
		const before = useUiStore.getState().settingsModal;
		mountNotice();
		await screen.findByRole("button", { name: "Update all" });
		// Collapsed, several updates read as one summary card.
		expect(screen.queryAllByRole("article")).toHaveLength(0);
		expect(screen.getByRole("group", { name: "Agent updates available" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Show all (3)" }));
		await userEvent.dblClick(screen.getByRole("button", { name: "Update all" }));
		await waitFor(() => expect(started).toEqual(["cursor"]));
		expect(screen.getByRole("button", { name: "Starting updates", busy: true })).toBeDisabled();
		expect(within(screen.getByRole("article", { name: "Codex" })).getByRole("button", { name: "Update" })).toBeDisabled();
		await act(async () => pending.resolve({ error: { message: "Cursor update refused" } } as never));
		await waitFor(() => expect(started).toEqual(["cursor", "codex", "claude-code"]));
		expect(await screen.findByRole("alert")).toHaveTextContent("Cursor update refused");
		expect(useUiStore.getState().settingsModal).toBe(before);
	});

	it("keeps Update all's text in the primary button colour, like Update", async () => {
		mockUpdatableStack();
		mountNotice();
		const updateAll = await screen.findByRole("button", { name: "Update all" });
		// tailwind-merge drops text-primary-foreground when given a bare custom size such as text-caption.
		expect(updateAll.className).toContain("text-primary-foreground");
		await userEvent.click(screen.getByRole("button", { name: "Show all (3)" }));
		expect(screen.getByRole("button", { name: "Update all" }).className).toContain("text-primary-foreground");
	});

	it("excludes busy, login-required and unsupported harnesses from notification Update all", async () => {
		mockUpdatableStack();
		const { client } = mountNotice();
		expect(await screen.findByRole("button", { name: "Update all" })).toBeEnabled();
		act(() => {
			client.setQueryData(["agent-readiness"], { agents: [
				agentReadiness("claude-code", "Claude Code"),
				agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
				agentReadiness("cursor", "Cursor"),
			] });
			client.setQueryData(installJobsQueryKey, [{ target: "cursor", status: "installing" }]);
		});
		// Claude Code is still eligible.
		expect(screen.getByRole("button", { name: "Update all" })).toBeEnabled();
		act(() => client.setQueryData(installerQueryKey, []));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("explains a refused update in the notice and offers a retry", async () => {
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.POST).mockImplementation(async (path) => path === "/api/v1/agents/{agent}/install"
			? { error: { code: "INSTALL_ACTIVE", message: "An install job is already active for claude-code" } } as never
			: { data: { agents: [agentReadiness("claude-code", "Claude Code")] } } as never);
		vi.mocked(apiClient.GET).mockImplementation(get);
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		await userEvent.click(within(notice).getByRole("button", { name: "Update" }));
		expect(await within(notice).findByRole("alert")).toHaveTextContent("An install job is already active");
		expect(within(notice).getByRole("button", { name: "Retry update" })).toBeEnabled();
	});

	it("hands a failed update to the sidebar even after a refresh reports the harness current", async () => {
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		let replaced = false;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			// The updater replaced the binary before it exited with an error.
			if (path === "/api/v1/agents/{agent}/update-advisory" && replaced) return { data: { agentId: "claude-code", status: "current", currentVersion: "2.1.292", latestVersion: "2.1.292", maintenanceMethod: "official-installer" } } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => {
			if (path !== "/api/v1/agents/{agent}/install") return { data: { agents: [agentReadiness("claude-code", "Claude Code")] } } as never;
			replaced = true;
			return { data: { target: "claude-code", status: "installing" } } as never;
		});
		const { client } = mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		await userEvent.click(within(notice).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
		act(() => client.setQueryData(installJobsQueryKey, [{ target: "claude-code", status: "failed", error: "Post-install verification failed" }]));
		await waitFor(() => expect(useHarnessUpdateActivityStore.getState().outcomes["claude-code"]).toMatchObject({ status: "failed", job: { error: "Post-install verification failed" } }));
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("claude-code"))).toMatchObject({ status: "current" }));
		expect(screen.queryByRole("region")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("offers a failed update again once its sidebar report is opened", async () => {
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			// A release published after the card was checked.
			if (path === "/api/v1/agents/{agent}/update-advisory" && (options as { params?: { query?: { refresh?: boolean } } })?.params?.query?.refresh) return { data: { agentId: "claude-code", status: "behind_latest", currentVersion: "2.1.291", latestVersion: "2.1.293", maintenanceMethod: "official-installer" } } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		vi.mocked(apiClient.POST).mockImplementation(async (path) => path === "/api/v1/agents/{agent}/install"
			? { data: { target: "claude-code", status: "installing" } } as never
			: { data: { agents: [agentReadiness("claude-code", "Claude Code")] } } as never);
		const { client } = mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		await userEvent.click(within(notice).getByRole("button", { name: "Update" }));
		expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", { params: { path: { agent: "claude-code" } }, body: { method: "official-installer", operation: "update", expectedVersion: "2.1.293" } });
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
		act(() => client.setQueryData(installJobsQueryKey, [{ target: "claude-code", status: "failed", error: "Updater failed" }]));
		await waitFor(() => expect(useHarnessUpdateActivityStore.getState().outcomes["claude-code"]?.status).toBe("failed"));
		expect(screen.queryByRole("region")).toBeNull();
		act(() => useHarnessUpdateActivityStore.getState().clear("claude-code"));
		expect(await screen.findByRole("region", { name: "Agent updates available" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Update" })).toBeEnabled();
	});

	it("stays out of the way while Settings is open", async () => {
		mountNotice();
		await screen.findByRole("region", { name: "Agent updates available" });
		act(() => useUiStore.getState().openGlobalSettings("general"));
		expect(screen.queryByRole("region")).toBeNull();
		act(() => useUiStore.getState().closeSettings());
		expect(await screen.findByRole("region", { name: "Agent updates available" })).toBeInTheDocument();
	});

	it("refreshes a harness whose update finished before the start request returned", async () => {
		const readiness = { agents: [agentReadiness("claude-code", "Claude Code")] };
		vi.mocked(apiClient.POST).mockImplementation(async (path) => path === "/api/v1/agents/{agent}/install"
			? { data: { target: "claude-code", status: "succeeded" } } as never
			: { data: readiness } as never);
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		vi.mocked(apiClient.POST).mockClear();
		await userEvent.click(within(notice).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/readiness/ensure", { body: { agentIds: ["claude-code"], purpose: "display" } }));
	});

	it("reloads installer methods when the advisory confirms an owner they lacked", async () => {
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		let installerLoads = 0;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/installers") {
				installerLoads += 1;
				const methods = installerLoads === 1 ? [] : [{ id: "homebrew", available: true, updateAvailable: true }];
				return { data: { agents: [{ agentId: "claude-code", methods }] } } as never;
			}
			if (path === "/api/v1/agents/{agent}/update-advisory") return { data: { agentId: "claude-code", status: "behind_latest", currentVersion: "2.1.291", latestVersion: "2.1.292", maintenanceMethod: "homebrew", source: "homebrew", checkedAt: "2026-10-07T00:00:00Z" } } as never;
			return (get as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		mountNotice();
		const notice = await screen.findByRole("region", { name: "Agent updates available" });
		expect(await within(notice).findByRole("button", { name: "Update" })).toBeEnabled();
		expect(installerLoads).toBeGreaterThan(1);
	});

	it("waits for the daemon before starting background requests", () => {
		mountNotice(false);
		expect(apiClient.GET).not.toHaveBeenCalled();
		expect(apiClient.POST).not.toHaveBeenCalled();
	});

	it("waits for ensure completion even with cached installation and update evidence", async () => {
		const pending = deferred<{ data: AgentReadiness }>();
		vi.mocked(apiClient.POST).mockReturnValueOnce(pending.promise as never);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const readiness = { agents: [agentReadiness("claude-code", "Claude Code")] };
		client.setQueryData(["agent-readiness"], readiness);
		client.setQueryData(updateAdvisoryQueryKey("claude-code"), { status: "behind_latest", currentVersion: "2.1.291", latestVersion: "2.1.292", maintenanceMethod: "official-installer" });
		mountNotice(true, client);
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalled());
		expect(screen.queryByRole("region")).toBeNull();
		expect((vi.mocked(apiClient.GET).mock.calls as unknown[][]).some(([path]) => path === "/api/v1/agents/{agent}/update-advisory")).toBe(false);
		await act(async () => pending.resolve({ data: readiness }));
		expect(await screen.findByRole("article", { name: "Claude Code" })).toBeInTheDocument();
	});

	it("does not open the gate when ensure fails", async () => {
		vi.mocked(apiClient.POST).mockRejectedValue(new Error("readiness unavailable"));
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(["agent-readiness"])).toBeDefined());
		expect(screen.queryByRole("region")).toBeNull();
		expect((vi.mocked(apiClient.GET).mock.calls as unknown[][]).some(([path]) => path === "/api/v1/agents/{agent}/update-advisory")).toBe(false);
	});

	it.each(["unknown", "configured"] as const)("does not mistake %s authentication for a required login", async (authentication) => {
		const { client } = mountNotice();
		await screen.findByRole("region");
		act(() => client.setQueryData(["agent-readiness"], { agents: [agentReadiness("claude-code", "Claude Code", { authentication })] }));
		expect(screen.queryByRole("button", { name: "Login" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything()));
	});

	it("ranks by usage then recency, and dismissing one release keeps the others", async () => {
		mockStack();
		mountNotice();
		expect(await screen.findByRole("group", { name: "Agent updates available" })).toBeInTheDocument();
		expect(screen.queryAllByRole("article")).toHaveLength(0);
		await userEvent.click(screen.getByRole("button", { name: "Show all (3)" }));
		expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual(["Cursor", "Codex", "Claude Code"]);
		await userEvent.click(screen.getByRole("button", { name: "Dismiss Cursor update" }));
		await waitFor(() => expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual(["Codex", "Claude Code"]));
		expect(JSON.parse(localStorage.getItem("ao.harness-update-dismissals.v1")!)).toEqual([JSON.stringify(["local", "cursor", "2.0.0"])]);
		await userEvent.click(screen.getByRole("button", { name: "Dismiss Codex update" }));
		await waitFor(() => expect(screen.queryByRole("article", { name: "Codex" })).toBeNull());
		expect(screen.getByRole("article", { name: "Claude Code" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Dismiss Claude Code update" }));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
	});

	it("expands and collapses the stack, with independent dismissal of expanded cards", async () => {
		mockStack();
		mountNotice();
		const summary = await screen.findByRole("group", { name: "Agent updates available" });
		expect(screen.queryByRole("article", { name: "Cursor" })).toBeNull();
		await userEvent.click(within(summary).getByRole("button", { name: "Show all (3)" }));
		expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual(["Cursor", "Codex", "Claude Code"]);
		expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(screen.getByRole("button", { name: "Dismiss Codex update" }));
		await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
		await userEvent.click(screen.getByRole("button", { name: "Show less" }));
		// Closed, the rows stay mounted but leave the accessibility tree.
		await waitFor(() => expect(screen.queryAllByRole("article")).toHaveLength(0));
		expect(screen.getByRole("button", { name: "Show all (2)" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Dismiss all updates" }));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
	});

	it("waits for slower advisories before choosing the top harness", async () => {
		mockStack();
		const pending = deferred<never>();
		const original = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation((path, options) => {
			const agentId = (options as { params?: { path?: { agent?: string } } } | undefined)?.params?.path?.agent;
			if (path === "/api/v1/agents/{agent}/update-advisory" && agentId === "cursor") return pending.promise;
			return (original as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("codex"))).toBeDefined());
		expect(screen.queryByRole("region")).toBeNull();
		await act(async () => pending.resolve({ data: { status: "behind_latest", currentVersion: "1.0.0", latestVersion: "2.0.0", maintenanceMethod: "official-installer" } } as never));
		await userEvent.click(await screen.findByRole("button", { name: "Show all (3)" }));
		expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))[0]).toBe("Cursor");
	});

	it("keeps other update notices when one harness lookup fails", async () => {
		mockStack();
		const original = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation((path, options) => {
			const agentId = (options as { params?: { path?: { agent?: string } } } | undefined)?.params?.path?.agent;
			if (path === "/api/v1/agents/{agent}/update-advisory" && agentId === "cursor") return Promise.reject(new Error("lookup timed out"));
			return (original as (path: string, options: unknown) => Promise<never>)(path, options);
		});
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Show all (2)" }));
		expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual(["Codex", "Claude Code"]);
	});

	it("preserves only the individually dismissed releases on remount", async () => {
		mockStack();
		const view = mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Show all (3)" }));
		await userEvent.click(screen.getByRole("button", { name: "Dismiss Cursor update" }));
		await waitFor(() => expect(screen.queryByRole("article", { name: "Cursor" })).toBeNull());
		view.unmount();
		mountNotice();
		expect(await screen.findByRole("group", { name: "Agent updates available" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Show all (2)" }));
		expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual(["Codex", "Claude Code"]);
	});

	it("hides an update while login is required and shows it after login", async () => {
		const { client } = mountNotice();
		await screen.findByRole("region", { name: "Agent updates available" });
		act(() => client.setQueryData(["agent-readiness"], { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] }));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
		expect(useUiStore.getState().settingsModal).toBeNull();
		act(() => client.setQueryData(["agent-readiness"], { agents: [agentReadiness("claude-code", "Claude Code")] }));
		expect(await screen.findByRole("button", { name: "Update" })).toBeEnabled();
	});

	it.each([
		{ id: "official-installer", available: true, updateAvailable: false },
		{ id: "official-installer", available: false, updateAvailable: true },
		{ id: "npm", available: true, updateAvailable: true },
	])("hides updates that require manual maintenance (%j)", async (method) => {
		const { client } = mountNotice();
		await screen.findByRole("region");
		act(() => client.setQueryData(installerQueryKey, [{
			agentId: "claude-code", documentationUrl: "https://code.claude.com/docs/en/setup", methods: [method],
		}]));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
	});

	it("excludes hidden harnesses from the stack count and Update all", async () => {
		mockUpdatableStack();
		const { client } = mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Show all (3)" }));
		act(() => {
			client.setQueryData(["agent-readiness"], { agents: [
				agentReadiness("claude-code", "Claude Code"),
				agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
				agentReadiness("cursor", "Cursor"),
			] });
			client.setQueryData(installerQueryKey, [
				{ agentId: "claude-code", methods: [{ id: "official-installer", available: true, updateAvailable: true }] },
				{ agentId: "codex", methods: [{ id: "official-installer", available: true, updateAvailable: true }] },
				{ agentId: "cursor", methods: [{ id: "official-installer", available: true, updateAvailable: false }] },
			]);
		});
		await waitFor(() => expect(screen.getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual(["Claude Code"]));
		expect(screen.queryByRole("button", { name: /Show all|Update all/ })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Update" }));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.objectContaining({ params: { path: { agent: "claude-code" } } })));
	});

	it.each(["/api/v1/agents/installers", "/api/v1/agents/auth-plans"] as const)("waits for %s before showing update notices", async (endpoint) => {
		const pending = deferred<never>();
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation((path, options) => path === endpoint
			? pending.promise : (get as (path: string, options: unknown) => Promise<never>)(path, options));
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("claude-code"))).toBeDefined());
		expect(screen.queryByRole("region")).toBeNull();
		await act(async () => pending.resolve(await (get as (path: string) => Promise<never>)(endpoint)));
		expect(await screen.findByRole("button", { name: "Update" })).toBeEnabled();
	});

	it("keeps the stack when an installer refresh fails after it rendered", async () => {
		const { client } = mountNotice();
		await screen.findByRole("article", { name: "Claude Code" });
		const get = vi.mocked(apiClient.GET).getMockImplementation()!;
		vi.mocked(apiClient.GET).mockImplementation((path, options) => path === "/api/v1/agents/installers"
			? Promise.resolve({ error: { message: "installers unavailable" } } as never)
			: (get as (path: string, options: unknown) => Promise<never>)(path, options));
		await act(async () => { await client.invalidateQueries({ queryKey: installerQueryKey, exact: true }); });
		await waitFor(() => expect(client.getQueryState(installerQueryKey)?.status).toBe("error"));
		expect(screen.getByRole("article", { name: "Claude Code" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
		expect(screen.getByRole("button", { name: "View details" })).toBeEnabled();
	});

	it("dismisses the shown release across remounts but shows a newer target", async () => {
		const view = mountNotice();
		await screen.findByRole("region", { name: "Agent updates available" });
		await userEvent.click(screen.getByRole("button", { name: "Dismiss Claude Code update" }));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
		view.unmount();
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("claude-code"))).toBeDefined());
		expect(screen.queryByRole("region")).toBeNull();
		act(() => client.setQueryData(updateAdvisoryQueryKey("claude-code"), { agentId: "claude-code", status: "behind_latest", currentVersion: "2.1.291", latestVersion: "2.1.293", maintenanceMethod: "official-installer" }));
		expect(await screen.findByText("v2.1.293")).toBeInTheDocument();
	});

	it.each(["unknown", "current"])("does not notify for %s results", async (status) => {
		const { client } = mountNotice();
		await screen.findByRole("region");
		act(() => client.setQueryData(updateAdvisoryQueryKey("claude-code"), { agentId: "claude-code", status, currentVersion: "2.1.291", latestVersion: "2.1.292" }));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
	});
});

describe("harness updates while sessions run", () => {
	const claudeAdvisory = { agentId: "claude-code", status: "behind_latest", currentVersion: "2.1.291", latestVersion: "2.1.292", maintenanceMethod: "official-installer", source: "official-release", checkedAt: "2026-10-07T00:00:00Z" };
	let advisories: Record<string, Record<string, unknown>>;
	let installs: Array<{ agent: string; body: Record<string, unknown> }>;
	let installResponse: (agent: string, body: Record<string, unknown>) => unknown;
	let jobs: Array<Record<string, unknown>>;

	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		localStorage.clear();
		useUiStore.setState({ settingsModal: null, archiveOnMergeNoticeOpen: false });
		useHarnessAutoUpdateStore.setState({ enabled: false });
		autoAttemptedReleases.clear();
		autoDeferredReleases.clear();
		refusedHarnessStarts.clear();
		useHarnessUpdateActivityStore.setState({ running: new Map(), outcomes: {} });
		advisories = { "claude-code": claudeAdvisory };
		installs = [];
		installResponse = (agent) => ({ data: { target: agent, status: "installing" } });
		jobs = [];
		const agents = () => Object.keys(advisories);
		const readiness = () => ({ agents: agents().map((id) => agentReadiness(id as never, id)) });
		vi.spyOn(apiClient, "GET").mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness() } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: agents().map((agentId) => ({ agentId, methods: [{ id: "official-installer", available: true, updateAvailable: true }] })) } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: agents().map((agentId) => ({ agentId, action: "login", available: true })) } } as never;
			if (path === "/api/v1/agents/{agent}/update-advisory") {
				const agent = (options as { params: { path: { agent: string } } }).params.path.agent;
				return { data: advisories[agent] } as never;
			}
			return { data: undefined } as never;
		});
		vi.spyOn(apiClient, "POST").mockImplementation(async (path, options) => {
			if (path !== "/api/v1/agents/{agent}/install" && path !== "/api/v1/agents/{agent}/install/cancel") return { data: readiness() } as never;
			const request = options as { params: { path: { agent: string } }; body: Record<string, unknown> };
			if (path === "/api/v1/agents/{agent}/install/cancel") {
				jobs = [{ target: request.params.path.agent, status: "interrupted", error: "Update cancelled; sessions were left as they were." }];
				return { data: jobs[0] } as never;
			}
			installs.push({ agent: request.params.path.agent, body: request.body });
			return installResponse(request.params.path.agent, request.body) as never;
		});
	});
	afterEach(() => { cleanup(); vi.restoreAllMocks(); });

	it("updates right away when no session uses the harness", async () => {
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(installs).toHaveLength(1));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("leaves the card once the update starts and lets the sidebar report it finished", async () => {
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
		expect(useHarnessUpdateActivityStore.getState().running.has("claude-code")).toBe(true);
		advisories["claude-code"] = { ...claudeAdvisory, status: "current", currentVersion: "2.1.292" };
		jobs = [{ target: "claude-code", status: "succeeded" }];
		await waitFor(() => expect(useHarnessUpdateActivityStore.getState().outcomes["claude-code"]?.status).toBe("succeeded"), { timeout: 3000 });
		expect(screen.queryByRole("region")).toBeNull();
	});

	it("updates a harness open sessions use without asking when it keeps their release", async () => {
		advisories["claude-code"] = { ...claudeAdvisory, inUse: { liveSessions: 2, sessionIds: ["s1", "s2"], level: "safe" } };
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(installs).toHaveLength(1));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(installs[0].body).toEqual({ method: "official-installer", operation: "update", expectedVersion: "2.1.292" });
	});

	it("updates even when the installer replaces the release open sessions run", async () => {
		advisories["claude-code"] = { ...claudeAdvisory, inUse: { liveSessions: 1, sessionIds: ["s1"], level: "warn" } };
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(installs).toHaveLength(1));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(installs[0].body).toEqual({ method: "official-installer", operation: "update", expectedVersion: "2.1.292" });
	});

	it("only offers Update, never the sessions, even when they block the update", async () => {
		advisories["claude-code"] = { ...claudeAdvisory, inUse: { liveSessions: 2, sessionIds: ["s1", "s2"], level: "blocked" } };
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(installs).toHaveLength(1));
		expect(screen.queryByRole("button", { name: /View sessions/ })).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("explains a refusal for open sessions without listing them", async () => {
		installResponse = () => ({ error: { error: "conflict", code: "HARNESS_ACTIVE", message: "end active sessions", requestId: "r1", details: { count: 1, sessionIds: ["s1"], reviewerSessionIds: [], level: "blocked", starting: false } } });
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("1 open session is using Claude Code.");
		expect(screen.queryByRole("button", { name: /View sessions/ })).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("retries an update the daemon refused only because the harness was starting", async () => {
		let starting = true;
		installResponse = (agent) => starting
			? { error: { error: "conflict", code: "HARNESS_ACTIVE", message: "starting", requestId: "r1", details: { count: 0, sessionIds: [], reviewerSessionIds: [], level: "blocked", starting: true } } }
			: { data: { target: agent, status: "installing" } };
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(installs).toHaveLength(1));
		starting = false;
		await userEvent.click(await screen.findByRole("button", { name: "Retry update" }));
		await waitFor(() => expect(installs).toHaveLength(2));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("updates all without asking, skips harnesses whose sessions must end, and summarizes", async () => {
		advisories = {
			"claude-code": { ...claudeAdvisory, inUse: { liveSessions: 2, sessionIds: ["s1", "s2"], level: "warn" } },
			codex: { ...claudeAdvisory, agentId: "codex", inUse: { liveSessions: 2, sessionIds: ["s3", "s4"], level: "blocked" } },
			cursor: { ...claudeAdvisory, agentId: "cursor", inUse: { liveSessions: 1, sessionIds: ["s5"], level: "idle" } },
		};
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update all" }));
		await waitFor(() => expect(installs.map((install) => install.agent).sort()).toEqual(["claude-code", "cursor"]));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(await screen.findByText("Updating 2 · Skipped Codex (2)")).toBeInTheDocument();
	});

	it("leaves an update waiting for idle sessions to the sidebar", async () => {
		jobs = [{ target: "claude-code", status: "waiting_for_idle", startedAt: new Date(Date.now() - 10 * 60_000).toISOString(), waitingOn: [{ sessionId: "s1", reason: "command" }] }];
		mountNotice();
		await waitFor(() => expect(useHarnessUpdateActivityStore.getState().running.has("claude-code")).toBe(true));
		expect(screen.queryByRole("region")).toBeNull();
		expect(screen.queryByText(/Waiting for s1/)).toBeNull();
	});

	it("keeps a finished update off the card until its advisory has refreshed", async () => {
		const refresh = deferred<void>();
		const post = vi.mocked(apiClient.POST);
		const original = post.getMockImplementation() as unknown as (path: unknown, options: unknown) => Promise<never>;
		jobs = [{ target: "claude-code", status: "installing" }];
		mountNotice();
		await waitFor(() => expect(useHarnessUpdateActivityStore.getState().running.has("claude-code")).toBe(true));
		expect(screen.queryByRole("region")).toBeNull();
		post.mockClear();
		post.mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/readiness/ensure") await refresh.promise;
			return original(path, options);
		});
		jobs = [{ target: "claude-code", status: "succeeded" }];
		await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/agents/readiness/ensure", expect.anything()), { timeout: 3000 });
		// The cached advisory still says behind; the card must not offer Update again.
		expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
		advisories["claude-code"] = { ...claudeAdvisory, status: "current", currentVersion: "2.1.292" };
		refresh.resolve();
		await act(async () => { await Promise.resolve(); });
		expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
	});

	it("updates on its own when automatic updates are on", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		mountNotice();
		await waitFor(() => expect(installs).toEqual([{ agent: "claude-code", body: { method: "official-installer", operation: "update", expectedVersion: "2.1.292" } }]));
		expect(screen.queryByRole("region")).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("keeps automatic updates and updates that failed here off the other hosts", async () => {
		publishSavedRemoteHosts([{ hostId: "h-tryy", label: "tryy", status: "offline" }]);
		useUiStore.setState({ syncHarnessUpdates: true });
		const log = vi.spyOn(aoBridge.remotes, "logHarnessSync");
		try {
			useHarnessAutoUpdateStore.setState({ enabled: true });
			const first = mountNotice();
			await waitFor(() => expect(installs).toHaveLength(1));
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
			expect(log).not.toHaveBeenCalled();
			first.unmount();
			useHarnessAutoUpdateStore.setState({ enabled: false });
			autoAttemptedReleases.clear();
			installs.length = 0;
			installResponse = (agent) => ({ data: { target: agent, status: "unsupported", error: "The npm prefix that owns Claude Code is not writable." } });
			mountNotice();
			await userEvent.click(within(await screen.findByRole("region", { name: "Agent updates available" })).getByRole("button", { name: "Update" }));
			await waitFor(() => expect(installs).toHaveLength(1));
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
			expect(log).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
			publishSavedRemoteHosts([]);
			useUiStore.setState({ syncHarnessUpdates: false });
		}
	});

	it("shows no card and starts nothing for an automatic update whose sessions must end first", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		advisories["claude-code"] = { ...claudeAdvisory, inUse: { liveSessions: 1, sessionIds: ["s1"], level: "blocked" } };
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("claude-code"))).toBeDefined());
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(screen.queryByRole("region")).toBeNull();
		expect(installs).toHaveLength(0);
	});

	it("runs automatic updates one at a time and stops when they are turned off", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		advisories = { "claude-code": claudeAdvisory, codex: { ...claudeAdvisory, agentId: "codex" }, cursor: { ...claudeAdvisory, agentId: "cursor" } };
		installResponse = (agent) => {
			jobs = [{ target: agent, status: "installing", startedAt: "2026-12-18T10:00:00Z" }];
			return { data: jobs[0] };
		};
		mountNotice();
		await waitFor(() => expect(installs).toHaveLength(1));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });
		expect(installs).toHaveLength(1);
		const first = installs[0].agent;
		advisories[first] = { ...advisories[first], status: "current", currentVersion: "2.1.292" };
		jobs = [{ target: first, status: "succeeded", startedAt: "2026-12-18T10:00:00Z" }];
		await waitFor(() => expect(installs).toHaveLength(2), { timeout: 3000 });
		const second = installs[1].agent;
		expect(second).not.toBe(first);
		act(() => useHarnessAutoUpdateStore.getState().setEnabled(false));
		advisories[second] = { ...advisories[second], status: "current", currentVersion: "2.1.292" };
		jobs = [{ target: second, status: "succeeded", startedAt: "2026-12-18T10:00:00Z" }];
		await waitFor(() => expect(useHarnessUpdateActivityStore.getState().outcomes[second as AgentId]?.status).toBe("succeeded"), { timeout: 3000 });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(installs).toHaveLength(2);
	});

	it("shows no card for an automatic update whose release has been tried", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		autoAttemptedReleases.add(JSON.stringify(["local", "claude-code", "2.1.292"]));
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("claude-code"))).toBeDefined());
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(screen.queryByRole("region")).toBeNull();
		expect(installs).toHaveLength(0);
	});

	it("waits for an install request sent from elsewhere before starting an automatic update", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		const other = deferred<void>();
		const pending = trackInstallRequest(other.promise);
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(installJobsQueryKey)).toBeDefined());
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(installs).toHaveLength(0);
		other.resolve();
		await pending;
		act(() => client.setQueryData(installJobsQueryKey, [{ target: "gh", status: "succeeded" }]));
		await waitFor(() => expect(installs).toHaveLength(1));
	});

	it("does not try a refused automatic update again after the notice remounts", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		installResponse = (agent) => ({ data: { target: agent, status: "unsupported", error: "The npm prefix that owns Claude Code is not writable." } });
		const first = mountNotice();
		await waitFor(() => expect(installs).toHaveLength(1));
		expect(screen.queryByRole("alert")).toBeNull();
		first.unmount();
		mountNotice();
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(screen.queryByRole("region")).toBeNull();
		expect(installs).toHaveLength(1);
	});

	it("keeps an automatic update eligible when its click-time check sends nothing", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		let lookupFails = true;
		const get = vi.mocked(apiClient.GET).getMockImplementation() as unknown as (path: unknown, options: unknown) => Promise<never>;
		vi.mocked(apiClient.GET).mockImplementation(async (path, options) => {
			if (path === "/api/v1/agents/{agent}/update-advisory" && lookupFails && (options as { params?: { query?: { refresh?: boolean } } })?.params?.query?.refresh) {
				lookupFails = false;
				return { data: { ...claudeAdvisory, status: "unknown" } } as never;
			}
			return get(path, options);
		});
		const { client } = mountNotice();
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("claude-code"))).toMatchObject({ status: "unknown" }));
		await waitFor(() => expect(autoAttemptedReleases.size).toBe(0));
		expect(installs).toHaveLength(0);
		act(() => client.setQueryData(updateAdvisoryQueryKey("claude-code"), claudeAdvisory));
		await waitFor(() => expect(installs).toHaveLength(1));
	});

	it("explains on the card an update the daemon turned down without running it", async () => {
		installResponse = (agent) => ({ data: { target: agent, status: "unsupported", error: "The npm prefix that owns Claude Code is not writable." } });
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("The npm prefix that owns Claude Code is not writable.");
	});

	it("shows no card for an automatic update the daemon refused", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		installResponse = () => ({ error: { error: "conflict", code: "HARNESS_ACTIVE", message: "end active sessions", requestId: "r1", details: { count: 1, sessionIds: ["s1"], reviewerSessionIds: [], level: "blocked", starting: false } } });
		mountNotice();
		await waitFor(() => expect(installs).toHaveLength(1));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(screen.queryByRole("region")).toBeNull();
	});

	it("tries an automatic update a session turned away again once a later advisory shows the session gone", async () => {
		useHarnessAutoUpdateStore.setState({ enabled: true });
		installResponse = () => ({ error: { error: "conflict", code: "HARNESS_ACTIVE", message: "end active sessions", requestId: "r1", details: { count: 1, sessionIds: ["s1"], reviewerSessionIds: [], level: "blocked", starting: true } } });
		const { client } = mountNotice();
		await waitFor(() => expect(installs).toHaveLength(1));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(installs).toHaveLength(1);
		expect(autoAttemptedReleases.size).toBe(0);
		act(() => client.setQueryData(updateAdvisoryQueryKey("claude-code"), { ...claudeAdvisory, inUse: { liveSessions: 1, sessionIds: ["s1"], level: "blocked" } }));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(installs).toHaveLength(1);
		// An advisory read before the refusal can land after it.
		advisories["claude-code"] = { ...claudeAdvisory, inUse: { liveSessions: 1, sessionIds: ["s1"], level: "blocked" } };
		act(() => client.setQueryData(updateAdvisoryQueryKey("claude-code"), claudeAdvisory));
		await waitFor(() => expect(client.getQueryData(updateAdvisoryQueryKey("claude-code"))).toMatchObject({ inUse: { level: "blocked" } }));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
		expect(installs).toHaveLength(1);
		advisories["claude-code"] = claudeAdvisory;
		installResponse = (agent) => ({ data: { target: agent, status: "installing" } });
		act(() => client.setQueryData(updateAdvisoryQueryKey("claude-code"), claudeAdvisory));
		await waitFor(() => expect(installs).toHaveLength(2));
		expect(installs[1].body).toMatchObject({ operation: "update", expectedVersion: "2.1.292" });
		expect(autoAttemptedReleases.has(JSON.stringify(["local", "claude-code", "2.1.292"]))).toBe(true);
		expect(autoDeferredReleases.size).toBe(0);
	});

	it("starts an update that waits for idle sessions without asking", async () => {
		advisories["claude-code"] = { ...claudeAdvisory, inUse: { liveSessions: 1, sessionIds: ["s1"], level: "idle" } };
		mountNotice();
		await userEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(installs).toHaveLength(1));
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("noticeCoversLiveBrowser", () => {
	const notice = { left: 948, top: 60, right: 1268, bottom: 160 };

	it("returns false without a live page or a measured notice", () => {
		expect(noticeCoversLiveBrowser(null, notice)).toBe(false);
		expect(noticeCoversLiveBrowser({ left: 0, top: 0, right: 1280, bottom: 800 }, null)).toBe(false);
	});

	it.each([
		["the page fills the window", { left: 0, top: 40, right: 1280, bottom: 800 }],
		["the page fills the inspector", { left: 820, top: 40, right: 1280, bottom: 800 }],
		["the page clips the notice's corner", { left: 1200, top: 150, right: 1280, bottom: 800 }],
	])("returns true when %s", (_, browser) => {
		expect(noticeCoversLiveBrowser(browser, notice)).toBe(true);
	});

	it("returns false when the page only touches or sits beside the notice", () => {
		expect(noticeCoversLiveBrowser({ left: 0, top: 40, right: 948, bottom: 800 }, notice)).toBe(false);
		expect(noticeCoversLiveBrowser({ left: 820, top: 160, right: 1280, bottom: 800 }, notice)).toBe(false);
	});

	it("returns false when the notice sits above the page", () => {
		expect(noticeCoversLiveBrowser({ left: 820, top: 200, right: 1280, bottom: 800 }, notice)).toBe(false);
	});
});
