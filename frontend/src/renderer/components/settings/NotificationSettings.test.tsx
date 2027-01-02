import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../hooks/useSettings";
import { aoBridge } from "../../lib/bridge";
import { publishSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { useNotificationPreferencesStore } from "../../stores/notification-preferences-store";
import { useUiStore } from "../../stores/ui-store";

const { settingsMock, mentionsMock, patchMock } = vi.hoisted(() => ({ settingsMock: vi.fn(), mentionsMock: vi.fn(), patchMock: vi.fn() }));

const idle = { update: vi.fn(), saving: false, error: undefined };
vi.mock("../../lib/api-client", async (original) => {
	const actual = await original<typeof import("../../lib/api-client")>();
	return { ...actual, apiClient: { ...actual.apiClient, PATCH: patchMock } };
});

vi.mock("../../hooks/useSettings", () => ({
	settingsQueryKey: ["settings"],
	useSettings: () => ({ settings: settingsMock(), isLoading: false, error: null }),
	useUpdateSessionInterface: () => idle,
	useUpdateVersionRefresh: () => idle,
	useUpdateSessionRetention: () => idle,
	useUpdateCommitAttribution: () => idle,
	useUpdateMoreArtifacts: () => idle,
	useUpdateTestSuite: () => idle,
	useUpdateSkillSharing: () => idle,
	useUpdateArchiveOnMerge: () => idle,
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
import { NotificationsSection } from "./NotificationsSection";
import { TooltipProvider } from "../ui/tooltip";

function renderPage(page: "general" | "notifications" = "notifications") {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<TooltipProvider>
				{page === "general" ? <GeneralSettingsSection /> : <NotificationsSection titleHidden={false} />}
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
	patchMock.mockReset().mockResolvedValue({ data: {} });
	settingsMock.mockReset().mockReturnValue(settings());
	setUiSettings.mockReset().mockImplementation(async (patch) => ({ ...(await aoBridge.uiSettings.get()), ...patch }));
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true, saving: false, saveError: false });
	publishSavedRemoteHosts([{ hostId: "host-a", label: "Studio Mac", status: "connected" }]);
	mentionsMock.mockReset().mockReturnValue({ available: false, preferences: undefined });
});

describe("Settings › Notifications on this computer", () => {
	it("offers notifications, sound, and Manage notifications only while notifications are on", async () => {
		renderPage();
		expect(screen.getByText("These settings are for this computer only. Your phone keeps its own notification settings.")).toBeInTheDocument();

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

	it("opens Manage notifications in place of the page and comes back to its row", async () => {
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		const back = screen.getByRole("button", { name: "Notifications" });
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
		renderPage();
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

	it("in Orchestrator V2 offers when orchestrators notify, kept by the daemon", async () => {
		settingsMock.mockReturnValue(settings({ orchestratorMode: "v2", orchestratorNotifications: { needsYou: true, routines: false } }));
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		expect(screen.getByRole("switch", { name: "When it needs you" })).toBeChecked();
		const routines = screen.getByRole("switch", { name: "Routines" });
		expect(routines).not.toBeChecked();
		await userEvent.click(routines);
		expect(patchMock).toHaveBeenCalledWith("/api/v1/settings/orchestrator-notifications", { body: { routines: true } });
		expect(setUiSettings).not.toHaveBeenCalled();

		patchMock.mockResolvedValue({ error: { message: "no" } });
		await userEvent.click(screen.getByRole("switch", { name: "When it needs you" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save notification settings.");
	});

	it("in Orchestrator V2 keeps the same choice for Cloud orchestrators", async () => {
		const save = vi.fn().mockResolvedValue({});
		settingsMock.mockReturnValue(settings({ orchestratorMode: "v2", orchestratorNotifications: { needsYou: true, routines: false } }));
		mentionsMock.mockReturnValue({ available: false, preferences: { mentions: true, teamMentions: true, orchestratorNeedsYou: true, orchestratorRoutines: false }, save });
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));
		await userEvent.click(screen.getByRole("switch", { name: "Routines" }));
		expect(save).toHaveBeenCalledWith({ orchestratorNeedsYou: true, orchestratorRoutines: true });
		expect(patchMock).toHaveBeenCalledWith("/api/v1/settings/orchestrator-notifications", { body: { routines: true } });
	});

	it("in Orchestrator V2 shows the Cloud's choice and this computer follows it", async () => {
		settingsMock.mockReturnValue(settings({ orchestratorMode: "v2", orchestratorNotifications: { needsYou: true, routines: false } }));
		mentionsMock.mockReturnValue({ available: false, preferences: { mentions: true, teamMentions: true, orchestratorNeedsYou: false, orchestratorRoutines: true }, save: vi.fn() });
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));
		expect(screen.getByRole("switch", { name: "When it needs you" })).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Routines" })).toBeChecked();
		expect(patchMock).toHaveBeenCalledWith("/api/v1/settings/orchestrator-notifications", { body: { needsYou: false, routines: true } });
	});

	it.each([
		["in V1", { orchestratorMode: "v1" as const, orchestratorNotifications: { needsYou: true, routines: false } }],
		["on a daemon without the setting", { orchestratorMode: "v2" as const }],
	])("offers no orchestrator switches %s", async (_, overrides) => {
		settingsMock.mockReturnValue(settings(overrides));
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));
		expect(screen.queryByRole("switch", { name: "When it needs you" })).not.toBeInTheDocument();
	});

	it("offers the switch for session replies only with the Notifications revamp", async () => {
		useUiStore.setState({ developerMode: true, notificationsRevamp: false });
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));
		expect(screen.queryByRole("switch", { name: "Replies" })).not.toBeInTheDocument();
		cleanup();

		useUiStore.setState({ developerMode: true, notificationsRevamp: true });
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));
		expect(screen.getByRole("switch", { name: "Replies" })).toBeChecked();
		useUiStore.setState({ developerMode: false, notificationsRevamp: false });
	});

	it("holds the switch until the saved preferences have loaded", () => {
		useNotificationPreferencesStore.setState({ loaded: false });
		renderPage();

		expect(screen.getByRole("switch", { name: "Notifications" })).toBeDisabled();
		act(() => useNotificationPreferencesStore.setState({ loaded: true }));
		expect(screen.getByRole("switch", { name: "Notifications" })).toBeEnabled();
	});

	it("takes one change at a time, so a failed one rolls back to what was saved", async () => {
		renderPage();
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

	it("points back to the page's own switches for mentions and comment replies instead of repeating them", async () => {
		mentionsMock.mockReturnValue({ available: true, preferences: { mentions: true, teamMentions: true, asideReplies: true } });
		useUiStore.setState({ settingsModal: { scope: "global", section: "notifications" } });
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		const link = screen.getByRole("button", { name: /Mentions and comments/ });
		expect(link).toHaveTextContent("Their own switches are in Settings › Notifications");
		expect(screen.queryByRole("switch", { name: /mention/i })).not.toBeInTheDocument();
		await userEvent.click(link);
		expect(screen.getByRole("switch", { name: "Someone mentions me" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Someone mentions me" })).toHaveFocus();
		expect(screen.getByRole("switch", { name: "Notifications" })).toBeInTheDocument();
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "notifications" });
	});

	it("shows the mention switches under this computer's once the control plane has them", () => {
		mentionsMock.mockReturnValue({ available: true, preferences: { mentions: true, teamMentions: false } });
		renderPage();

		expect(screen.getByRole("switch", { name: "Sound notifications" })).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Someone mentions me" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Someone mentions a team I'm in" })).not.toBeChecked();
	});

	it("is this computer's alone without mentions", () => {
		renderPage();

		expect(screen.getByRole("switch", { name: "Notifications" })).toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: /mentions/ })).not.toBeInTheDocument();
		expect(screen.queryByText("Mentions")).not.toBeInTheDocument();
	});

	it("leaves General without notification switches", () => {
		renderPage("general");

		expect(screen.queryByRole("switch", { name: "Notifications" })).not.toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Sound notifications" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Manage notifications/ })).not.toBeInTheDocument();
	});

	it("names only mentions on a control plane without comment replies", async () => {
		mentionsMock.mockReturnValue({ available: true, preferences: { mentions: true, teamMentions: false } });
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		expect(screen.getByRole("button", { name: /^Mentions/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Mentions and comments/ })).not.toBeInTheDocument();
	});

	it("leaves Cloud out of the machines without AO Cloud", async () => {
		settingsMock.mockReturnValue(settings({ cloudEnabled: false }));
		renderPage();
		await userEvent.click(screen.getByRole("button", { name: /Manage notifications/ }));

		expect(screen.queryByRole("switch", { name: "Cloud" })).not.toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "This computer" })).toBeInTheDocument();
	});
});
