import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../hooks/useSettings";
import { aoBridge } from "../../lib/bridge";
import { publishSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { useNotificationPreferencesStore } from "../../stores/notification-preferences-store";
import { useUiStore } from "../../stores/ui-store";

const { settingsMock, mentionsMock } = vi.hoisted(() => ({ settingsMock: vi.fn(), mentionsMock: vi.fn() }));

const idle = { update: vi.fn(), saving: false, error: undefined };
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settingsMock(), isLoading: false, error: null }),
	useUpdateSessionInterface: () => idle,
	useUpdateVersionRefresh: () => idle,
	useUpdateSessionRetention: () => idle,
	useUpdateCommitAttribution: () => idle,
	useUpdateSkillSharing: () => idle,
}));

// Settings > Notifications (mentions and comment replies, kept by AO Cloud).
vi.mock("../../hooks/useNotificationPreferences", () => ({ useNotificationPreferences: () => mentionsMock() }));

vi.mock("../../hooks/useEditorHandoff", () => ({
	useEditorPreference: () => ({ data: { editors: [] }, isPending: false, isError: false }),
	useSetPreferredEditor: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
}));

vi.mock("./DefaultCloudSandboxRow", () => ({ DefaultCloudSandboxSection: () => null }));
vi.mock("./CliLinkSettingsRow", () => ({ CliLinkSettings: () => null }));

import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { TooltipProvider } from "../ui/tooltip";

function renderGeneral() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<TooltipProvider>
				<GeneralSettingsSection />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

function settings(overrides: Partial<Settings> = {}): Settings {
	return {
		defaultSessionMode: "tui",
		harnessDefaults: {},
		chatHarnesses: [],
		client: "",
		localEnabled: true,
		cloudEnabled: true,
		cloudControlPlaneUrl: "",
		trackerIntakeEnabled: false,
		...overrides,
	};
}

const setUiSettings = vi.spyOn(aoBridge.uiSettings, "set");

beforeEach(() => {
	settingsMock.mockReset().mockReturnValue(settings());
	setUiSettings.mockReset().mockImplementation(async (patch) => ({ ...(await aoBridge.uiSettings.get()), ...patch }));
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true, saving: false, saveError: false });
	publishSavedRemoteHosts([{ hostId: "host-a", label: "Studio Mac", status: "connected" }]);
	mentionsMock.mockReset().mockReturnValue({ available: false, preferences: undefined });
});

describe("General › Notifications", () => {
	it("offers notifications, sound, and Manage notifications only while notifications are on", async () => {
		renderGeneral();

		expect(screen.getByRole("switch", { name: "Notifications" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Sound notifications" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Manage notifications/ })).toBeInTheDocument();

		await userEvent.click(screen.getByRole("switch", { name: "Notifications" }));
		expect(setUiSettings).toHaveBeenCalledWith({
			notificationsEnabled: false,
			notificationFilters: { mutedKinds: [], mutedSources: [] },
		});
		expect(screen.queryByRole("button", { name: /Manage notifications/ })).not.toBeInTheDocument();
		// Sounds come with notifications: the switch keeps its value but rests.
		expect(screen.getByRole("switch", { name: "Sound notifications" })).toBeDisabled();
		expect(screen.getByRole("switch", { name: "Sound notifications" })).toBeChecked();
	});

	it("opens Manage notifications in place of General and comes back to its row", async () => {
		renderGeneral();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		const back = screen.getByRole("button", { name: "General" });
		expect(back).toHaveFocus();
		expect(screen.getByRole("heading", { name: "Manage notifications" })).toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Sound notifications" })).not.toBeInTheDocument();
		for (const kind of ["Agent needs you", "Pull request opened", "Review complete", "Pull request merged", "Automations", "Everything else"]) {
			expect(screen.getByRole("switch", { name: kind })).toBeChecked();
		}
		// Nothing sends a CI failed notification, so there is no switch for one.
		expect(screen.queryByRole("switch", { name: "CI failed" })).not.toBeInTheDocument();
		// Without mentions on this control plane, there is nothing to point to.
		expect(screen.queryByRole("button", { name: /Mentions/ })).not.toBeInTheDocument();
		for (const machine of ["This computer", "Studio Mac", "Cloud"]) {
			expect(screen.getByRole("switch", { name: machine })).toBeChecked();
		}

		await userEvent.click(back);
		expect(screen.getByRole("button", { name: /Manage notifications/ })).toHaveFocus();
	});

	it("saves the kinds and machines that are turned off", async () => {
		renderGeneral();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		await userEvent.click(screen.getByRole("switch", { name: "Pull request merged" }));
		await userEvent.click(screen.getByRole("switch", { name: "Studio Mac" }));
		expect(setUiSettings).toHaveBeenLastCalledWith({
			notificationsEnabled: true,
			notificationFilters: { mutedKinds: ["pr_merged"], mutedSources: ["remote:host-a"] },
		});
		expect(screen.getByRole("switch", { name: "Pull request merged" })).not.toBeChecked();

		const row = screen.getByRole("switch", { name: "Pull request merged" }).closest<HTMLElement>("[data-notification-kind]")!;
		expect(within(row).getByText("A pull request was merged.")).toBeInTheDocument();
	});

	it("holds the switch until the saved preferences have loaded", () => {
		useNotificationPreferencesStore.setState({ loaded: false });
		renderGeneral();

		expect(screen.getByRole("switch", { name: "Notifications" })).toBeDisabled();
		act(() => useNotificationPreferencesStore.setState({ loaded: true }));
		expect(screen.getByRole("switch", { name: "Notifications" })).toBeEnabled();
	});

	it("takes one change at a time, so a failed one rolls back to what was saved", async () => {
		renderGeneral();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));
		let reject!: (error: Error) => void;
		setUiSettings.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));

		await userEvent.click(screen.getByRole("switch", { name: "Pull request merged" }));
		expect(screen.getByRole("switch", { name: "Pull request merged" })).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Studio Mac" })).toBeDisabled();
		expect(screen.getByRole("switch", { name: "Ready to merge" })).toBeDisabled();

		await act(async () => reject(new Error("disk full")));
		expect(screen.getByRole("switch", { name: "Pull request merged" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Studio Mac" })).toBeEnabled();
		expect(screen.getByRole("alert")).toBeInTheDocument();
	});

	it("points to Settings > Notifications for mentions and comment replies instead of repeating their switches", async () => {
		mentionsMock.mockReturnValue({ available: true, preferences: { mentions: true, teamMentions: true, asideReplies: true } });
		useUiStore.setState({ settingsModal: { scope: "global", section: "general" } });
		renderGeneral();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		const link = screen.getByRole("button", { name: /Mentions and comments/ });
		expect(link).toHaveTextContent("Their own switches are in Settings › Notifications");
		expect(screen.queryByRole("switch", { name: /mention/i })).not.toBeInTheDocument();
		await userEvent.click(link);
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "notifications" });
	});

	it("names only mentions on a control plane without comment replies", async () => {
		mentionsMock.mockReturnValue({ available: true, preferences: { mentions: true, teamMentions: false } });
		renderGeneral();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		expect(screen.getByRole("button", { name: /^Mentions/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Mentions and comments/ })).not.toBeInTheDocument();
	});

	it("leaves Cloud out of the machines without AO Cloud", async () => {
		settingsMock.mockReturnValue(settings({ cloudEnabled: false }));
		renderGeneral();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		expect(screen.queryByRole("switch", { name: "Cloud" })).not.toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "This computer" })).toBeInTheDocument();
	});
});
