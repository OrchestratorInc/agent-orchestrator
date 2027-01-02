import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../hooks/useSettings";
import { useUiStore } from "../../stores/ui-store";

const { settingsMock, updateRetentionMock, updateCommitAttributionMock, updateSkillSharingMock, skillSharingError, updateArchiveOnMergeMock, updateTestSuiteMock, testSuiteError } = vi.hoisted(() => ({
	updateTestSuiteMock: vi.fn(),
	testSuiteError: { current: undefined as string | undefined },
	updateSkillSharingMock: vi.fn(),
	updateArchiveOnMergeMock: vi.fn(),
	skillSharingError: { current: undefined as string | undefined },
	settingsMock: vi.fn(),
	updateRetentionMock: vi.fn(),
	updateCommitAttributionMock: vi.fn(),
}));

vi.mock("../../hooks/useHostConnection", () => ({ useConnectedHosts: () => ["remote-1", "cloud:org"] }));
const backgroundCI = vi.fn();
const idle = { update: vi.fn(), saving: false, error: undefined };
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settingsMock(), isLoading: false, error: null }),
	useUpdateSessionInterface: () => idle,
	useUpdateVersionRefresh: () => idle,
	useUpdateSessionRetention: () => ({ update: updateRetentionMock, saving: false, error: undefined }),
	useUpdateSkillSharing: () => ({ update: updateSkillSharingMock, saving: false, error: skillSharingError.current }),
	useUpdateCommitAttribution: () => ({ update: updateCommitAttributionMock, saving: false, error: undefined }),
	useUpdateMoreArtifacts: () => ({ update: vi.fn(), saving: false, error: undefined }),
	useUpdateTestSuite: () => ({ update: updateTestSuiteMock, saving: false, error: testSuiteError.current }),
	useUpdateBackgroundCI: (hostId?: string) => ({ ...idle, update: (enabled: boolean) => backgroundCI(hostId, enabled) }),
	useUpdateArchiveOnMerge: () => ({ update: updateArchiveOnMergeMock, saving: false, error: undefined }),
}));

vi.mock("../../hooks/useEditorHandoff", () => ({
	useEditorPreference: () => ({ data: { editors: [] }, isPending: false, isError: false }),
	useSetPreferredEditor: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
}));

// The real rows read the cloud gate and the CLI link; this file covers retention.
vi.mock("./DefaultCloudSandboxRow", () => ({ DefaultCloudSandboxSection: () => null }));
vi.mock("./DataRetentionSection", () => ({ DataRetentionSection: () => null }));
vi.mock("./CliLinkSettingsRow", () => ({ CliLinkSettings: () => null }));

import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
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

it("offers Background CI only for local and connected self-hosted machines in Developer Mode", async () => {
	settingsMock.mockReturnValue(settings({ backgroundCi: false }));
	useUiStore.setState({ developerMode: true });
	renderSection();
	expect(screen.getAllByRole("switch", { name: /Background CI/ })).toHaveLength(2);
	await userEvent.click(screen.getByRole("switch", { name: /Background CI.*remote-1/ }));
	expect(backgroundCI).toHaveBeenCalledWith("remote-1", true);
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

describe("Test suite switch", () => {
	it("only appears in Developer Mode, above Notifications revamp", () => {
		settingsMock.mockReturnValue(settings({ testSuite: true }));
		useUiStore.setState({ developerMode: false });
		renderSection();
		expect(screen.queryByRole("switch", { name: "Test suite" })).not.toBeInTheDocument();
		act(() => useUiStore.setState({ developerMode: true }));
		const names = screen.getAllByRole("switch").map((control) => control.getAttribute("aria-label"));
		expect(names[names.indexOf("Test suite") + 1]).toBe("Notifications revamp");
	});

	it("is off by default, saves a change to the daemon and says when that failed", async () => {
		settingsMock.mockReturnValue(settings({}));
		useUiStore.setState({ developerMode: true });
		testSuiteError.current = "daemon unavailable";
		renderSection();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save. Try again.");
		testSuiteError.current = undefined;
		const toggle = screen.getByRole("switch", { name: "Test suite" });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		expect(updateTestSuiteMock).toHaveBeenCalledWith(true);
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

describe("Local only", () => {
	it("restarts only after the choice is confirmed and saved", async () => {
		settingsMock.mockReturnValue(settings({ localOnly: false, localOnlyForced: false }));
		const relaunch = vi.spyOn(aoBridge.updates, "relaunch").mockResolvedValue(undefined);
		const patch = vi.spyOn(apiClient, "PATCH").mockResolvedValueOnce({ error: { message: "disk full" }, response: new Response(null, { status: 500 }) } as never).mockResolvedValueOnce({ response: new Response(null, { status: 204 }) } as never);
		const user = userEvent.setup();
		renderSection();

		await user.click(screen.getByRole("switch", { name: "Local only" }));
		expect(patch).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Turn on and restart" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
		expect(relaunch).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "Turn on and restart" }));
		await vi.waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
		expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/local-only", { body: { enabled: true } });
	});
});
