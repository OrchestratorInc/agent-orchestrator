import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { ShellProvider } from "../lib/shell-context";
import { useUiStore } from "../stores/ui-store";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { ArchiveOnMergeNotice } from "./ArchiveOnMergeNotice";
import { HarnessUpdateNotice } from "./HarnessUpdateNotice";
import { ProjectClickOrchestratorNotice } from "./ProjectClickOrchestratorNotice";
import { TooltipProvider } from "./ui/tooltip";

vi.mock("../lib/preview-mode", () => ({ usesPreviewWorkspaceData: false }));

const { workspaceData, captureRendererEventMock } = vi.hoisted(() => ({
	workspaceData: { current: [{ id: "proj-1", name: "Project One", path: "/repo/one", sessions: [] }] as Array<Record<string, unknown>> },
	captureRendererEventMock: vi.fn().mockResolvedValue(true),
}));

vi.mock("../lib/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/telemetry")>()),
	captureRendererEvent: captureRendererEventMock,
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: workspaceData.current, isSuccess: true }),
}));

function renderNotice(options?: { withHarnessNotice?: boolean; daemonState?: "ready" | "starting" }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
	return render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<ShellProvider
					value={{
						daemonStatus: { state: options?.daemonState ?? "ready" },
						workspaceStartupState: "ready",
						cloneProject: vi.fn(),
						createProject: vi.fn(),
						initializeProjectRepository: vi.fn(),
						openRemoteProjectSettings: vi.fn(),
						remoteHosts: [],
						removeProject: vi.fn(),
						retryRemoteHosts: vi.fn(),
						validateImport: vi.fn(),
					}}
				>
					<ProjectClickOrchestratorNotice />
					{options?.withHarnessNotice ? <HarnessUpdateNotice enabled /> : null}
				</ShellProvider>
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("ProjectClickOrchestratorNotice", () => {
	beforeEach(async () => {
		captureRendererEventMock.mockClear();
		await appI18n.changeLanguage("en");
		window.localStorage.clear();
		workspaceData.current = [{ id: "proj-1", name: "Project One", path: "/repo/one", sessions: [] }];
		useUiStore.setState({
			openOrchestratorOnProjectClick: true,
			projectClickOrchestratorNoticeSeen: false,
			projectClickOrchestratorNoticeOpen: false,
			archiveOnMergeNoticeSeen: true,
			archiveOnMergeNoticeOpen: false,
			firstRunOnboardingOpen: false,
			settingsModal: null,
		});
		vi.spyOn(aoBridge.appState, "getFirstRunProjectPrompt").mockResolvedValue("seen");
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("shows on first run after the update and ignores backdrop clicks and Escape", async () => {
		const user = userEvent.setup();
		renderNotice();

		const dialog = await screen.findByRole("dialog", { name: "Projects now open their orchestrator" });
		expect(dialog).toBeInTheDocument();
		expect(screen.getByRole("img", { name: /clicking a project in the sidebar/i })).toBeInTheDocument();
		expect(useUiStore.getState().projectClickOrchestratorNoticeOpen).toBe(true);

		// Clicking the backdrop overlay must not dismiss the modal.
		const overlay = document.querySelector('[data-slot="dialog-overlay"]');
		expect(overlay).toBeTruthy();
		fireEvent.pointerDown(overlay!);
		fireEvent.click(overlay!);
		expect(screen.getByRole("dialog", { name: "Projects now open their orchestrator" })).toBeInTheDocument();
		expect(useUiStore.getState().projectClickOrchestratorNoticeSeen).toBe(false);

		// Pressing Escape must not dismiss the modal either.
		await user.keyboard("{Escape}");
		expect(screen.getByRole("dialog", { name: "Projects now open their orchestrator" })).toBeInTheDocument();
		expect(useUiStore.getState().projectClickOrchestratorNoticeSeen).toBe(false);
	});

	it("keeps the setting on and never shows again after agreeing", async () => {
		const user = userEvent.setup();
		const first = renderNotice();

		await screen.findByRole("dialog", { name: "Projects now open their orchestrator" });
		await user.click(screen.getByRole("button", { name: "Got it" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(useUiStore.getState().openOrchestratorOnProjectClick).toBe(true);
		expect(useUiStore.getState().projectClickOrchestratorNoticeSeen).toBe(true);
		expect(useUiStore.getState().projectClickOrchestratorNoticeOpen).toBe(false);
		expect(window.localStorage.getItem("ao.openOrchestratorOnProjectClick")).toBe("true");
		expect(window.localStorage.getItem("ao.projectClickOrchestratorNoticeSeen")).toBe("true");
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.projects.click_target_changed", {
			opens_orchestrator: true,
			source: "notice_modal",
		});

		first.unmount();
		renderNotice();
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("turns the setting off when the user opts out and never shows again", async () => {
		const user = userEvent.setup();
		const first = renderNotice();

		await screen.findByRole("dialog", { name: "Projects now open their orchestrator" });
		await user.click(screen.getByRole("button", { name: "Keep opening board" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(useUiStore.getState().openOrchestratorOnProjectClick).toBe(false);
		expect(useUiStore.getState().projectClickOrchestratorNoticeSeen).toBe(true);
		expect(useUiStore.getState().projectClickOrchestratorNoticeOpen).toBe(false);
		expect(window.localStorage.getItem("ao.openOrchestratorOnProjectClick")).toBe("false");
		expect(window.localStorage.getItem("ao.projectClickOrchestratorNoticeSeen")).toBe("true");
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.projects.click_target_changed", {
			opens_orchestrator: false,
			source: "notice_modal",
		});

		first.unmount();
		renderNotice();
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("skips the change notice for brand-new installs and keeps the setting on by default", async () => {
		workspaceData.current = [];
		vi.spyOn(aoBridge.appState, "getFirstRunProjectPrompt").mockResolvedValue("pending");
		useUiStore.setState({ firstRunOnboardingOpen: true });

		renderNotice();
		await waitFor(() => expect(useUiStore.getState().projectClickOrchestratorNoticeSeen).toBe(true));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(useUiStore.getState().openOrchestratorOnProjectClick).toBe(true);
		expect(window.localStorage.getItem("ao.projectClickOrchestratorNoticeSeen")).toBe("true");

		// Even after first-run onboarding finishes, a brand-new user never sees the migration notice.
		act(() => useUiStore.setState({ firstRunOnboardingOpen: false }));
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("waits while onboarding is open for an existing user before showing the notice", async () => {
		useUiStore.setState({ firstRunOnboardingOpen: true });

		renderNotice();
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(useUiStore.getState().projectClickOrchestratorNoticeOpen).toBe(false);

		act(() => useUiStore.setState({ firstRunOnboardingOpen: false }));
		expect(await screen.findByRole("dialog", { name: "Projects now open their orchestrator" })).toBeInTheDocument();
	});

	it("keeps the harness update notice hidden while open and releases it once resolved", async () => {
		const user = userEvent.setup();
		const readiness = { agents: [agentReadiness("claude-code", "Claude Code")] };
		vi.spyOn(apiClient, "GET").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [{ agentId: "claude-code", methods: [{ id: "official-installer", available: true, updateAvailable: true }] }] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "claude-code", action: "login", available: true }] } } as never;
			if (path === "/api/v1/agents/{agent}/update-advisory") return { data: { agentId: "claude-code", status: "behind_latest", currentVersion: "1.0.0", latestVersion: "2.0.0", maintenanceMethod: "official-installer", source: "official-release", checkedAt: "2026-10-07T00:00:00Z" } } as never;
			return { data: undefined } as never;
		});
		vi.spyOn(apiClient, "POST").mockResolvedValue({ data: readiness } as never);

		renderNotice({ withHarnessNotice: true });

		await screen.findByRole("dialog", { name: "Projects now open their orchestrator" });
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/update-advisory", expect.anything()));
		expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull();

		await user.click(screen.getByRole("button", { name: "Got it" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(await screen.findByRole("region", { name: "Agent updates available" })).toBeInTheDocument();
	});

	it("dismisses and restores focus even when localStorage.setItem throws", async () => {
		const user = userEvent.setup();
		const trigger = document.createElement("button");
		trigger.textContent = "Prior focus";
		document.body.appendChild(trigger);
		trigger.focus();

		const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("QuotaExceededError");
		});

		try {
			renderNotice();
			await screen.findByRole("dialog", { name: "Projects now open their orchestrator" });
			await user.click(screen.getByRole("button", { name: "Keep opening board" }));

			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
			expect(useUiStore.getState().openOrchestratorOnProjectClick).toBe(false);
			expect(useUiStore.getState().projectClickOrchestratorNoticeSeen).toBe(true);
			await waitFor(() => expect(document.activeElement).toBe(trigger));
		} finally {
			setItemSpy.mockRestore();
			trigger.remove();
		}
	});
});

function renderArchiveNotice(options?: { withHarnessNotice?: boolean; withProjectClickNotice?: boolean; daemonState?: "ready" | "starting" }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
	return render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<ShellProvider
					value={{
						daemonStatus: { state: options?.daemonState ?? "ready" },
						workspaceStartupState: "ready",
						cloneProject: vi.fn(),
						createProject: vi.fn(),
						initializeProjectRepository: vi.fn(),
						openRemoteProjectSettings: vi.fn(),
						remoteHosts: [],
						removeProject: vi.fn(),
						retryRemoteHosts: vi.fn(),
						validateImport: vi.fn(),
					}}
				>
					{options?.withProjectClickNotice ? <ProjectClickOrchestratorNotice /> : null}
					<ArchiveOnMergeNotice />
					{options?.withHarnessNotice ? <HarnessUpdateNotice enabled /> : null}
				</ShellProvider>
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("ArchiveOnMergeNotice", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		window.localStorage.clear();
		workspaceData.current = [{ id: "proj-1", name: "Project One", path: "/repo/one", sessions: [] }];
		useUiStore.setState({
			openOrchestratorOnProjectClick: true,
			projectClickOrchestratorNoticeSeen: true,
			projectClickOrchestratorNoticeOpen: false,
			archiveOnMergeNoticeSeen: false,
			archiveOnMergeNoticeOpen: false,
			firstRunOnboardingOpen: false,
			settingsModal: null,
		});
		vi.spyOn(aoBridge.appState, "getFirstRunProjectPrompt").mockResolvedValue("seen");
		captureRendererEventMock.mockClear();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("shows on first run after the update and ignores backdrop clicks and Escape", async () => {
		const user = userEvent.setup();
		renderArchiveNotice();

		const dialog = await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" });
		expect(dialog).toBeInTheDocument();
		expect(screen.getByRole("img", { name: /archiving automatically after all of its pull requests merge/i })).toBeInTheDocument();
		expect(useUiStore.getState().archiveOnMergeNoticeOpen).toBe(true);

		const overlay = document.querySelector('[data-slot="dialog-overlay"]');
		expect(overlay).toBeTruthy();
		fireEvent.pointerDown(overlay!);
		fireEvent.click(overlay!);
		expect(screen.getByRole("dialog", { name: "Worker sessions now archive on merge" })).toBeInTheDocument();
		expect(useUiStore.getState().archiveOnMergeNoticeSeen).toBe(false);

		await user.keyboard("{Escape}");
		expect(screen.getByRole("dialog", { name: "Worker sessions now archive on merge" })).toBeInTheDocument();
		expect(useUiStore.getState().archiveOnMergeNoticeSeen).toBe(false);
	});

	// The daemon's setting as the notice reads it.
	const mockArchiveOnMerge = (archiveOnMerge: boolean) =>
		vi.spyOn(apiClient, "GET").mockImplementation(async (path) =>
			(path === "/api/v1/settings" ? { data: { archiveOnMerge } } : { data: undefined }) as never,
		);

	it("marks seen and never shows again after confirming", async () => {
		const user = userEvent.setup();
		mockArchiveOnMerge(true);
		const first = renderArchiveNotice();

		await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" });
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/settings", expect.anything()));
		await act(async () => {
			await Promise.resolve();
		});
		await user.click(screen.getByRole("button", { name: "Got it" }));
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.sessions.archive_on_merge_changed", { enabled: true, source: "notice_modal" });

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(useUiStore.getState().archiveOnMergeNoticeSeen).toBe(true);
		expect(useUiStore.getState().archiveOnMergeNoticeOpen).toBe(false);
		expect(window.localStorage.getItem("ao.archiveOnMergeNoticeSeen")).toBe("true");

		first.unmount();
		renderArchiveNotice();
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("skips the change notice for brand-new installs", async () => {
		workspaceData.current = [];
		vi.spyOn(aoBridge.appState, "getFirstRunProjectPrompt").mockResolvedValue("pending");
		useUiStore.setState({ firstRunOnboardingOpen: true });

		renderArchiveNotice();
		await waitFor(() => expect(useUiStore.getState().archiveOnMergeNoticeSeen).toBe(true));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(window.localStorage.getItem("ao.archiveOnMergeNoticeSeen")).toBe("true");

		act(() => useUiStore.setState({ firstRunOnboardingOpen: false }));
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("waits until the project-click notice is dismissed before opening", async () => {
		const user = userEvent.setup();
		useUiStore.setState({ projectClickOrchestratorNoticeSeen: false, projectClickOrchestratorNoticeOpen: false });

		renderArchiveNotice({ withProjectClickNotice: true });

		expect(await screen.findByRole("dialog", { name: "Projects now open their orchestrator" })).toBeInTheDocument();
		expect(screen.queryByRole("dialog", { name: "Worker sessions now archive on merge" })).toBeNull();

		await user.click(screen.getByRole("button", { name: "Got it" }));
		expect(await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" })).toBeInTheDocument();
	});

	it("keeps the harness update notice hidden while open and releases it once resolved", async () => {
		const user = userEvent.setup();
		const readiness = { agents: [agentReadiness("claude-code", "Claude Code")] };
		vi.spyOn(apiClient, "GET").mockImplementation(async (path) => {
			if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
			if (path === "/api/v1/agents/installers") return { data: { agents: [{ agentId: "claude-code", methods: [{ id: "official-installer", available: true, updateAvailable: true }] }] } } as never;
			if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
			if (path === "/api/v1/agents/auth-plans") return { data: { plans: [{ agentId: "claude-code", action: "login", available: true }] } } as never;
			if (path === "/api/v1/agents/{agent}/update-advisory") return { data: { agentId: "claude-code", status: "behind_latest", currentVersion: "1.0.0", latestVersion: "2.0.0", maintenanceMethod: "official-installer", source: "official-release", checkedAt: "2026-10-07T00:00:00Z" } } as never;
			return { data: undefined } as never;
		});
		vi.spyOn(apiClient, "POST").mockResolvedValue({ data: readiness } as never);

		renderArchiveNotice({ withHarnessNotice: true });

		await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" });
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/agents/{agent}/update-advisory", expect.anything()));
		expect(screen.queryByRole("region", { name: "Agent updates available" })).toBeNull();

		await user.click(screen.getByRole("button", { name: "Got it" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(await screen.findByRole("region", { name: "Agent updates available" })).toBeInTheDocument();
	});

	it("leaves the setting off and reports nothing when Got it follows an earlier keep-open", async () => {
		const user = userEvent.setup();
		mockArchiveOnMerge(false);
		const patch = vi.spyOn(apiClient, "PATCH");
		renderArchiveNotice();

		await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" });
		await waitFor(() => expect(apiClient.GET).toHaveBeenCalledWith("/api/v1/settings", expect.anything()));
		await act(async () => {
			await Promise.resolve();
		});
		await user.click(screen.getByRole("button", { name: "Got it" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(patch).not.toHaveBeenCalled();
		expect(captureRendererEventMock).not.toHaveBeenCalledWith("ao.sessions.archive_on_merge_changed", expect.anything());
	});

	it("keeps sessions open: saves the setting off before closing", async () => {
		const user = userEvent.setup();
		const patch = vi.spyOn(apiClient, "PATCH").mockResolvedValue({ data: { archiveOnMerge: false } } as never);
		renderArchiveNotice();

		await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" });
		await user.click(screen.getByRole("button", { name: "Keep sessions open" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(patch).toHaveBeenCalledWith("/api/v1/settings/archive-on-merge", { body: { enabled: false } });
		expect(useUiStore.getState().archiveOnMergeNoticeSeen).toBe(true);
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.sessions.archive_on_merge_changed", { enabled: false, source: "notice_modal" });
	});

	it("stays open with an error when keeping sessions open cannot be saved", async () => {
		const user = userEvent.setup();
		vi.spyOn(apiClient, "PATCH").mockResolvedValue({ error: { error: { message: "daemon unavailable" } } } as never);
		renderArchiveNotice();

		await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" });
		await user.click(screen.getByRole("button", { name: "Keep sessions open" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save. Try again.");
		expect(screen.getByRole("dialog", { name: "Worker sessions now archive on merge" })).toBeInTheDocument();
		expect(useUiStore.getState().archiveOnMergeNoticeSeen).toBe(false);
		expect(captureRendererEventMock).not.toHaveBeenCalledWith("ao.sessions.archive_on_merge_changed", expect.anything());
	});

	it("dismisses and restores focus even when localStorage.setItem throws", async () => {
		const user = userEvent.setup();
		const trigger = document.createElement("button");
		trigger.textContent = "Prior focus";
		document.body.appendChild(trigger);
		trigger.focus();

		const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("QuotaExceededError");
		});

		try {
			renderArchiveNotice();
			await screen.findByRole("dialog", { name: "Worker sessions now archive on merge" });
			await user.click(screen.getByRole("button", { name: "Got it" }));

			await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
			expect(useUiStore.getState().archiveOnMergeNoticeSeen).toBe(true);
			await waitFor(() => expect(document.activeElement).toBe(trigger));
		} finally {
			setItemSpy.mockRestore();
			trigger.remove();
		}
	});
});
