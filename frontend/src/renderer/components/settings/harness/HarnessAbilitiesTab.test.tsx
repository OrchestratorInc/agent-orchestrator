import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../../stores/ui-store";

const apiMocks = vi.hoisted(() => ({ get: vi.fn() }));
const bridgeMocks = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("../../../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : fallback,
}));

vi.mock("../../../lib/bridge", () => ({ aoBridge: { app: bridgeMocks } }));

const settingsMocks = vi.hoisted(() => ({ update: vi.fn(), updateHarness: vi.fn(async () => undefined), updateIsolateHistory: vi.fn(), harnessDefaults: {} as Record<string, unknown>, isolateClaudeHistory: undefined as boolean | undefined }));

vi.mock("../../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { harnessDefaults: settingsMocks.harnessDefaults, isolateClaudeHistory: settingsMocks.isolateClaudeHistory } }),
	useUpdateHarnessDefault: () => ({ update: settingsMocks.updateHarness, saving: false, error: undefined }),
	useUpdateIsolateClaudeHistory: () => ({ update: settingsMocks.updateIsolateHistory, saving: false, error: undefined }),
	useUpdateClaudeInChrome: () => ({ update: settingsMocks.update, saving: false, error: undefined }),
}));

import { HarnessAbilitiesTab } from "./HarnessAbilitiesTab";

type Status = Record<string, unknown>;

const base: Status = {
	mode: "follow",
	claudeSetting: true,
	enabled: true,
	signIn: "claude",
	progress: { open: 2, restarting: 0, restarted: 0 },
	overrides: [],
};

function daemon(status: Status) {
	apiMocks.get.mockImplementation(async (path: string) =>
		path === "/api/v1/settings/claude-in-chrome" ? { data: status, error: undefined } : { data: undefined, error: { message: `unexpected ${path}` } });
}

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<HarnessAbilitiesTab />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	apiMocks.get.mockReset();
	bridgeMocks.openExternal.mockReset();
	settingsMocks.update.mockReset();
	settingsMocks.updateHarness.mockClear();
	settingsMocks.updateIsolateHistory.mockReset();
	settingsMocks.harnessDefaults = {};
	settingsMocks.isolateClaudeHistory = undefined;
	useUiStore.setState({ settingsModal: null });
});

describe("Claude Code › Abilities", () => {
	it("starts on Auto and saves the permissions new sessions start with", async () => {
		daemon(base);
		const view = renderSection();
		const picker = screen.getByRole("button", { name: "Default permissions" });
		expect(picker).toHaveTextContent("Auto");
		await userEvent.click(picker);
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
			"Use Claude permissions", "Accept edits", "Auto", "Bypass permissions",
		]);
		await userEvent.click(screen.getByRole("menuitem", { name: "Bypass permissions" }));
		expect(settingsMocks.updateHarness).toHaveBeenCalledWith({ agentId: "claude-code", permissions: "bypass-permissions" });

		view.unmount();
		settingsMocks.harnessDefaults = { "claude-code": { permissions: "bypass-permissions" } };
		renderSection();
		expect(screen.getByRole("button", { name: "Default permissions" })).toHaveTextContent("Bypass permissions");
	});

	it("says what Follow gives a chat, and links to the extension and each overriding project", async () => {
		daemon({ ...base, progress: { open: 2, restarting: 0, restarted: 2 }, overrides: [{ projectId: "landing", name: "AO landing", on: true }] });
		renderSection();

		expect(await screen.findByText("On: Claude's own setting is on")).toBeInTheDocument();
		expect(screen.getByText("Applied to open chats: 2")).toBeInTheDocument();
		expect(screen.getByText("Claude plan")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Get the extension" }));
		expect(bridgeMocks.openExternal).toHaveBeenCalledWith("https://claude.ai/chrome");

		expect(screen.getByText("AO landing")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "project", projectId: "landing", section: "environment" });
	});

	it("warns about a sign-in that cannot use it and follows restarts in progress", async () => {
		daemon({ ...base, mode: "off", enabled: false, signIn: "api_key", progress: { open: 3, restarting: 2, restarted: 1 } });
		renderSection();

		expect(await screen.findByText("Off for every Claude Code chat")).toBeInTheDocument();
		expect(screen.getByText("Restarting open chats in the background: 2")).toBeInTheDocument();
		expect(screen.getByText("API key: can't use it")).toBeInTheDocument();
		expect(screen.queryByText("Project overrides")).not.toBeInTheDocument();
	});
});
