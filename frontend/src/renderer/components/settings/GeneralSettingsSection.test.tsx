import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../hooks/useSettings";
import { useUiStore } from "../../stores/ui-store";

const { settingsMock, updateRetentionMock, updateCommitAttributionMock, updateSkillSharingMock, skillSharingError, updateArchiveOnMergeMock, updateFallbacksMock, readinessMock } = vi.hoisted(() => ({
	updateFallbacksMock: vi.fn(),
	readinessMock: vi.fn(),
	updateSkillSharingMock: vi.fn(),
	updateArchiveOnMergeMock: vi.fn(),
	skillSharingError: { current: undefined as string | undefined },
	settingsMock: vi.fn(),
	updateRetentionMock: vi.fn(),
	updateCommitAttributionMock: vi.fn(),
}));

const idle = { update: vi.fn(), saving: false, error: undefined };
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settingsMock(), isLoading: false, error: null }),
	useUpdateSessionInterface: () => idle,
	useUpdateVersionRefresh: () => idle,
	useUpdateSessionRetention: () => ({ update: updateRetentionMock, saving: false, error: undefined }),
	useUpdateSkillSharing: () => ({ update: updateSkillSharingMock, saving: false, error: skillSharingError.current }),
	useUpdateCommitAttribution: () => ({ update: updateCommitAttributionMock, saving: false, error: undefined }),
	useUpdateCanvas: () => ({ update: vi.fn(), saving: false, error: undefined }),
	useUpdateArchiveOnMerge: () => ({ update: updateArchiveOnMergeMock, saving: false, error: undefined }),
	useUpdateLimitAgentFallback: () => ({ update: updateFallbacksMock, saving: false, error: undefined }),
}));

vi.mock("../../hooks/useAgentReadinessQuery", async (importOriginal) => ({
	...await importOriginal<typeof import("../../hooks/useAgentReadinessQuery")>(),
	useAgentReadinessQuery: () => ({ data: readinessMock() }),
}));

vi.mock("../../hooks/useEditorHandoff", () => ({
	useEditorPreference: () => ({ data: { editors: [] }, isPending: false, isError: false }),
	useSetPreferredEditor: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
}));

// The real rows read the cloud gate and the CLI link; this file covers retention.
vi.mock("./DefaultCloudSandboxRow", () => ({ DefaultCloudSandboxSection: () => null }));
vi.mock("./ProfileSettingsSection", () => ({ ProfileSettingsSection: () => null }));
vi.mock("./CliLinkSettingsRow", () => ({ CliLinkSettings: () => null }));

import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { TooltipProvider } from "../ui/tooltip";

function renderSection() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<TooltipProvider>
				<GeneralSettingsSection />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

function settings(overrides: Partial<Settings>): Settings {
	return {
		defaultSessionMode: "tui",
		harnessDefaults: {},
		chatHarnesses: [],
		client: "",
		localEnabled: true,
		cloudEnabled: false,
		cloudControlPlaneUrl: "",
		trackerIntakeEnabled: false,
		...overrides,
	};
}

beforeEach(() => {
	settingsMock.mockReset();
	updateRetentionMock.mockReset();
});

describe("archived session retention", () => {
	it("saves the chosen number of days", async () => {
		settingsMock.mockReturnValue(settings({ sessionRetentionDays: 0 }));
		renderSection();

		const menu = screen.getByRole("button", { name: "Delete archived sessions" });
		expect(menu).toHaveTextContent("Never");
		await userEvent.click(menu);
		await userEvent.click(await screen.findByRole("menuitem", { name: "After 30 days" }));

		expect(updateRetentionMock).toHaveBeenCalledWith(30);
	});

	it("shows a value set outside the menu as itself", () => {
		settingsMock.mockReturnValue(settings({ sessionRetentionDays: 14 }));
		renderSection();

		expect(screen.getByRole("button", { name: "Delete archived sessions" })).toHaveTextContent("After 14 days");
	});

	it("says kept artifacts stay on the Artifacts page, not editable, their comments not sent", () => {
		settingsMock.mockReturnValue(settings({ sessionRetentionDays: 14 }));
		renderSection();

		expect(screen.getByText(/Their artifacts stay on the Artifacts page, where they can't be edited and comments on them don't go to an agent\./)).toBeInTheDocument();
	});

	it("hides the control on a daemon that cannot apply it", () => {
		settingsMock.mockReturnValue(settings({}));
		renderSection();

		expect(screen.queryByRole("button", { name: "Delete archived sessions" })).not.toBeInTheDocument();
	});
});

describe("Orchestrator attribution beta switch", () => {
	it("only appears in Developer Mode", () => {
		settingsMock.mockReturnValue(settings({}));
		useUiStore.setState({ developerMode: false });
		renderSection();
		expect(screen.queryByRole("switch", { name: "Orchestrator attribution (beta)" })).not.toBeInTheDocument();
	});

	it("reflects the daemon setting and saves a change to it", async () => {
		updateCommitAttributionMock.mockReset();
		settingsMock.mockReturnValue(settings({ commitAttribution: false }));
		useUiStore.setState({ developerMode: true });
		renderSection();
		const toggle = screen.getByRole("switch", { name: "Orchestrator attribution (beta)" });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		expect(updateCommitAttributionMock).toHaveBeenCalledWith(true);
	});
});

describe("Project instructions Developer Mode switch", () => {
	it("only appears in Developer Mode", () => {
		settingsMock.mockReturnValue(settings({}));
		useUiStore.setState({ developerMode: false, projectInstructions: false });
		renderSection();
		expect(screen.queryByRole("switch", { name: "Project instructions" })).not.toBeInTheDocument();
	});

	it("toggles the ui-store flag in Developer Mode", async () => {
		settingsMock.mockReturnValue(settings({}));
		useUiStore.setState({ developerMode: true, projectInstructions: false });
		renderSection();
		const toggle = screen.getByRole("switch", { name: "Project instructions" });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		expect(useUiStore.getState().projectInstructions).toBe(true);
		useUiStore.setState({ developerMode: false, projectInstructions: false });
	});
});

describe("Share skills between agents switch", () => {
	const name = "Share skills between agents";

	it("is hidden on a daemon that predates the setting", () => {
		settingsMock.mockReturnValue(settings({}));
		renderSection();
		expect(screen.queryByRole("switch", { name })).not.toBeInTheDocument();
	});

	it("reflects the daemon setting and saves a change to it", async () => {
		updateSkillSharingMock.mockReset();
		settingsMock.mockReturnValue(settings({ skillSharing: false }));
		useUiStore.setState({ developerMode: false });
		renderSection();
		const toggle = screen.getByRole("switch", { name });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		expect(updateSkillSharingMock).toHaveBeenCalledWith(true);
	});

	it("says when the change could not be saved", () => {
		settingsMock.mockReturnValue(settings({ skillSharing: true }));
		skillSharingError.current = "daemon unavailable";
		renderSection();
		expect(screen.getByRole("switch", { name })).toBeChecked();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save. Try again.");
		skillSharingError.current = undefined;
	});
});

describe("Archive on merge switch", () => {
	const name = "Archive on merge";

	it("is hidden on a daemon that predates the setting", () => {
		settingsMock.mockReturnValue(settings({}));
		renderSection();
		expect(screen.queryByRole("switch", { name })).not.toBeInTheDocument();
	});

	it("reflects the daemon setting and saves a change to it", async () => {
		updateArchiveOnMergeMock.mockReset();
		settingsMock.mockReturnValue(settings({ archiveOnMerge: true }));
		renderSection();
		const toggle = screen.getByRole("switch", { name });
		expect(toggle).toBeChecked();
		await userEvent.click(toggle);
		expect(updateArchiveOnMergeMock).toHaveBeenCalledWith(false);
	});
});

describe("Switch agent at a usage limit", () => {
	const agent = (id: string, installation = "installed", authentication = "authorized") =>
		({ id, installation: { state: installation }, authentication: { state: authentication } });

	beforeEach(() => {
		updateFallbacksMock.mockReset();
		readinessMock.mockReturnValue(undefined);
	});

	it("is hidden on a daemon that predates the setting", () => {
		settingsMock.mockReturnValue(settings({ chatHarnesses: ["codex"] }));
		renderSection();
		expect(screen.queryByRole("button", { name: "Add agent" })).not.toBeInTheDocument();
	});

	it("adds an agent to the end of the list", async () => {
		settingsMock.mockReturnValue(settings({ chatHarnesses: ["claude-code", "codex", "cursor"], limitAgentFallbacks: ["codex"] }));
		renderSection();
		await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
		expect(screen.queryByRole("menuitem", { name: "Codex" })).not.toBeInTheDocument();
		await userEvent.click(await screen.findByRole("menuitem", { name: "Cursor" }));
		expect(updateFallbacksMock).toHaveBeenCalledWith(["codex", "cursor"]);
	});

	it("offers OpenCode once, and not again when a version of it is listed", async () => {
		readinessMock.mockReturnValue({ agents: [agent("opencode"), agent("opencode-v2"), agent("codex")] });
		const chatHarnesses = ["codex", "opencode-v2", "opencode"];
		settingsMock.mockReturnValue(settings({ chatHarnesses, limitAgentFallbacks: [] }));
		renderSection();
		await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "OpenCode" }));
		expect(updateFallbacksMock).toHaveBeenCalledWith(["opencode-v2"]);
		cleanup();

		settingsMock.mockReturnValue(settings({ chatHarnesses, limitAgentFallbacks: ["opencode"] }));
		renderSection();
		await userEvent.click(screen.getByRole("button", { name: "Add agent" }));
		expect(await screen.findByRole("menuitem", { name: "Codex" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "OpenCode" })).not.toBeInTheDocument();
	});

	it("lists the agents in order and reorders and removes them", async () => {
		settingsMock.mockReturnValue(settings({ chatHarnesses: ["claude-code", "codex"], limitAgentFallbacks: ["codex", "claude-code"] }));
		renderSection();
		const entries = screen.getAllByTestId("limit-agent-fallback-entry");
		expect(entries.map((entry) => entry.textContent)).toEqual([expect.stringContaining("1. Codex"), expect.stringContaining("2. Claude Code")]);
		expect(screen.getByRole("button", { name: "Move Codex up" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Move Claude Code down" })).toBeDisabled();

		await userEvent.click(screen.getByRole("button", { name: "Move Codex down" }));
		expect(updateFallbacksMock).toHaveBeenLastCalledWith(["claude-code", "codex"]);
		await userEvent.click(screen.getByRole("button", { name: "Remove Codex" }));
		expect(updateFallbacksMock).toHaveBeenLastCalledWith(["claude-code"]);
	});

	it("says which listed agents would be passed over", () => {
		readinessMock.mockReturnValue({ agents: [agent("codex", "not_installed"), agent("claude-code", "installed", "unauthorized")] });
		settingsMock.mockReturnValue(settings({ chatHarnesses: ["claude-code", "codex"], limitAgentFallbacks: ["codex", "claude-code"] }));
		renderSection();
		const [codex, claude] = screen.getAllByTestId("limit-agent-fallback-entry");
		expect(codex).toHaveTextContent("Not installed, so it is passed over");
		expect(claude).toHaveTextContent("Signed out, so it is passed over");
	});
});
