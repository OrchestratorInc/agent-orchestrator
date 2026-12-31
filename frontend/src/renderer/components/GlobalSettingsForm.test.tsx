import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import { GlobalSettingsForm, type GlobalSettingsSection } from "./GlobalSettingsForm";
import { apiClient } from "../lib/api-client";
import { newChatDraftScope, readChatSessionDraft } from "../lib/chat-drafts";
import { buildSettingsCommands } from "../lib/palette-registry";
import { REPORT_PROBLEM_PROMPT } from "../lib/report-problem";
import { findSettingsTarget } from "../lib/settings-focus";
import { useLocaleStore } from "../stores/locale-store";
import { useSoundNotificationsStore } from "../stores/sound-notifications-store";
import { useTerminalShellStore } from "../stores/terminal-shell-store";
import { useUiStore } from "../stores/ui-store";
import { useTelemetryPolicyStore } from "../stores/telemetry-policy-store";
import { useAnalyticsOptOutStore } from "../stores/analytics-opt-out-store";
import { TooltipProvider } from "./ui/tooltip";

const { harnessSettingsSectionMock, triageLaunch, captureRendererEventMock } = vi.hoisted(() => ({
	harnessSettingsSectionMock: vi.fn(),
	triageLaunch: vi.fn(),
	captureRendererEventMock: vi.fn().mockResolvedValue(true),
}));

vi.mock("../lib/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/telemetry")>()),
	captureRendererEvent: captureRendererEventMock,
}));
vi.mock("../lib/shell-context", () => ({ useShell: () => ({ daemonStatus: { state: "ready" } }), useShellMaybe: () => null }));

vi.mock("./settings/HarnessSettingsSection", () => ({
	HarnessSettingsSection: (props: { focusAgentId?: string; hostId?: string; titleHidden?: boolean }) => {
		harnessSettingsSectionMock(props);
		return <div data-testid="harness-settings-section" />;
	},
}));

// The real section reads the cloud gate and /me; here it only marks where the
// General page places it.
vi.mock("./settings/DefaultCloudSandboxRow", () => ({
	DefaultCloudSandboxSection: () => <div data-testid="default-cloud-sandbox-section" />,
}));

vi.mock("./settings/DictationSection", () => ({ DictationSection: () => <div data-testid="dictation-section" /> }));

// The real section polls the daemon's /computer-use routes; ComputerUseSection.test covers it.
vi.mock("./settings/ComputerUseSection", () => ({
	ComputerUseSection: () => <div data-testid="computer-use-section" />,
}));

const {
	getUpdate,
	setUpdate,
	getUiSettings,
	setUiSettings,
	updGetStatus,
	updCheck,
	updReturnHome,
	updDownload,
	updInstall,
	updOnStatus,
	getVersion,
	getDaemonStatus,
	navigateMock,
	writeText,
	openExternal,
	featListBuilds,
	featGetActive,
	getKeybindings,
	setKeybindings,
	setKeybindingRecording,
	setMacDifferentialUpdates,
	getTelemetryPolicy,
	setTelemetryEvents,
	onTelemetryPolicy,
	getAnalyticsOptOut,
	setAnalyticsOptOut,
	isMacPlatform,
	isWindowsPlatform,
	getEditors,
	setPreferredEditor,
} = vi.hoisted(() => ({
	getUpdate: vi.fn(),
	setUpdate: vi.fn(),
	getUiSettings: vi.fn(),
	setUiSettings: vi.fn(),
	updGetStatus: vi.fn(),
	updReturnHome: vi.fn(),
	updCheck: vi.fn(),
	updDownload: vi.fn(),
	updInstall: vi.fn(),
	updOnStatus: vi.fn(),
	getVersion: vi.fn(),
	getDaemonStatus: vi.fn(),
	navigateMock: vi.fn(),
	writeText: vi.fn(),
	openExternal: vi.fn(),
	featListBuilds: vi.fn(),
	featGetActive: vi.fn(),
	getKeybindings: vi.fn(),
	setKeybindings: vi.fn(),
	setKeybindingRecording: vi.fn(),
	setMacDifferentialUpdates: vi.fn().mockResolvedValue(undefined),
	// install the per-test policy response. Preserve the bridge's Promise
	// contract for that initial read as well.
	getTelemetryPolicy: vi.fn().mockResolvedValue(undefined),
	setTelemetryEvents: vi.fn(),
	onTelemetryPolicy: vi.fn(),
	getAnalyticsOptOut: vi.fn(),
	setAnalyticsOptOut: vi.fn(),
	isMacPlatform: vi.fn(() => false),
	isWindowsPlatform: vi.fn(() => true),
	getEditors: vi.fn(),
	setPreferredEditor: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return {
		...actual,
		useNavigate: () => navigateMock,
	};
});

vi.mock("../lib/platform", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/platform")>();
	return { ...actual, isMacPlatform, isWindowsPlatform };
});

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: { getVersion, openExternal },
		triage: { launch: triageLaunch },
		clipboard: { writeText },
		daemon: { getStatus: getDaemonStatus },
		remotes: { list: vi.fn(async () => []), setLend: vi.fn(), onLendChanged: () => () => undefined },
		cliLink: {
			inspect: vi.fn(async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" })),
			link: vi.fn(async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" })),
			unlink: vi.fn(async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" })),
			addToPath: vi.fn(async () => ({ ok: false as const, code: "unsupported" as const, message: "unavailable" })),
		},
		updateSettings: {
			get: getUpdate,
			set: setUpdate,
			setMacDifferentialUpdates,
		},
		uiSettings: { get: getUiSettings, set: setUiSettings },
		keybindings: {
			get: getKeybindings,
			set: setKeybindings,
			setRecording: setKeybindingRecording,
		},
		updates: {
			getStatus: updGetStatus,
			check: updCheck,
			returnHome: updReturnHome,
			download: updDownload,
			install: updInstall,
			onStatus: updOnStatus,
		},
		featureBuilds: { list: featListBuilds, getActive: featGetActive },
		editorHandoff: { getEditors, setPreferredEditor },
		telemetry: { getPolicy: getTelemetryPolicy, setEventsEnabled: setTelemetryEvents, onPolicy: onTelemetryPolicy, getBootstrap: vi.fn(), capture: vi.fn(), getAnalyticsOptOut, setAnalyticsOptOut },
	},
}));

vi.mock("../lib/cloud-session", () => ({
	useCloudSession: () => ({ status: "authenticated", session: { user: { id: "test-user" } } }),
}));

function renderForm(section: GlobalSettingsSection = "all", focusAgentId?: string, hostId?: string) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={qc}>
			<TooltipProvider>
				<GlobalSettingsForm focusAgentId={focusAgentId} hostId={hostId} section={section} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return qc;
}

beforeEach(async () => {
	harnessSettingsSectionMock.mockReset();
	for (const m of [
		getUpdate,
		setUpdate,
		getUiSettings,
		setUiSettings,
		updGetStatus,
		updCheck,
		updReturnHome,
		updDownload,
		updInstall,
		updOnStatus,
		navigateMock,
		writeText,
		openExternal,
		getVersion,
		getDaemonStatus,
		featListBuilds,
		featGetActive,
		getKeybindings,
		setKeybindings,
		setKeybindingRecording,
		setMacDifferentialUpdates,
		getTelemetryPolicy,
		setTelemetryEvents,
		onTelemetryPolicy,
		getAnalyticsOptOut,
		setAnalyticsOptOut,
		isMacPlatform,
		isWindowsPlatform,
		getEditors,
		setPreferredEditor,
	]) {
		m.mockReset();
	}
	isWindowsPlatform.mockReturnValue(true);
	getUpdate.mockResolvedValue({ enabled: true, channel: "latest", nightlyAck: false, feature: null });
	setUpdate.mockResolvedValue(undefined);
	getUiSettings.mockResolvedValue({ locale: "en", soundNotificationsEnabled: true, terminalShell: { kind: "auto" } });
	setUiSettings.mockImplementation(async (settings: { locale?: string; soundNotificationsEnabled?: boolean; terminalShell?: { kind: string; path?: string } }) => ({
		locale: "en",
		soundNotificationsEnabled: true,
		terminalShell: { kind: "auto" },
		...settings,
	}));
	updGetStatus.mockResolvedValue({ state: "idle" });
	updCheck.mockResolvedValue(undefined);
	updReturnHome.mockResolvedValue(undefined);
	updDownload.mockResolvedValue(undefined);
	updInstall.mockResolvedValue(undefined);
	updOnStatus.mockReturnValue(() => undefined);
	getVersion.mockResolvedValue("1.4.0");
	getDaemonStatus.mockResolvedValue({ state: "ready" });
	triageLaunch.mockResolvedValue({ ok: true });
	useUiStore.setState({ newTaskRequest: null });
	writeText.mockResolvedValue(undefined);
	openExternal.mockResolvedValue(undefined);
	featListBuilds.mockResolvedValue([]);
	featGetActive.mockResolvedValue(null);
	getKeybindings.mockResolvedValue({});
	setKeybindings.mockImplementation(async (overrides) => overrides);
	setKeybindingRecording.mockResolvedValue(undefined);
	setMacDifferentialUpdates.mockResolvedValue(undefined);
	getTelemetryPolicy.mockResolvedValue({ eventsEnabled: false, consentGeneration: "generation-off", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: true, state: "applied", environmentVeto: false, durabilitySupported: true });
	setTelemetryEvents.mockResolvedValue({ eventsEnabled: true, consentGeneration: "generation-on", updatedAt: "2026-08-28T10:15:31.000Z", acknowledged: true, state: "applied", environmentVeto: false, durabilitySupported: true });
	onTelemetryPolicy.mockReturnValue(() => undefined);
	getAnalyticsOptOut.mockResolvedValue(false);
	setAnalyticsOptOut.mockImplementation(async (optedOut: boolean) => optedOut);
	getEditors.mockResolvedValue({
		editors: [
			{ id: "cursor", name: "Cursor", kind: "editor" },
			{ id: "vscode", name: "VS Code", kind: "editor" },
		],
		preferredEditorId: "cursor",
	});
	setPreferredEditor.mockImplementation(async (editorId: string) => editorId);
	// Locale defaults to English so existing copy assertions stay green.
	await appI18n.changeLanguage("en");
	useLocaleStore.setState({ locale: "en", loaded: false, saving: false, saveError: false });
	useSoundNotificationsStore.setState({ enabled: true, loaded: false, saving: false, saveError: false });
	useTerminalShellStore.setState({
		preference: { kind: "auto" },
		loaded: false,
		saving: false,
		saveError: false,
	});
	useUiStore.setState({ developerMode: false, remoteHosts: false, diagnostics: false, dictation: false, windowTranslucency: false, chatSendKeyMode: "enter", chatFollowUpMode: "queue", navigationGestures: false, openOrchestratorOnProjectClick: true });
	useTelemetryPolicyStore.setState({ view: { eventsEnabled: false, consentGeneration: "generation-off", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: true, state: "applied", environmentVeto: false, durabilitySupported: true }, loaded: true, saving: false, saveError: false, saveErrorView: null, loadError: false });
	useAnalyticsOptOutStore.setState({ optedOut: false, loaded: false, saving: false, loadError: false, saveError: false });
	document.documentElement.lang = "en";
});

describe("GlobalSettingsForm", () => {
	it("offers open orchestrator on project click on by default and saves the switch", async () => {
		const user = userEvent.setup();
		captureRendererEventMock.mockClear();
		renderForm("general");
		const toggle = screen.getByRole("switch", { name: "Open orchestrator on project click" });
		expect(toggle).toHaveAttribute("aria-checked", "true");
		await user.click(toggle);
		expect(toggle).toHaveAttribute("aria-checked", "false");
		expect(useUiStore.getState().openOrchestratorOnProjectClick).toBe(false);
		expect(window.localStorage.getItem("ao.openOrchestratorOnProjectClick")).toBe("false");
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.projects.click_target_changed", {
			opens_orchestrator: false,
			source: "settings",
		});
		await user.click(toggle);
		expect(toggle).toHaveAttribute("aria-checked", "true");
		expect(window.localStorage.getItem("ao.openOrchestratorOnProjectClick")).toBe("true");
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.projects.click_target_changed", {
			opens_orchestrator: true,
			source: "settings",
		});
	});

	it("shows the Dictation page without Developer Mode", () => {
		useUiStore.setState({ developerMode: false, dictation: true });
		renderForm("dictation");
		expect(screen.getByTestId("dictation-section")).toBeInTheDocument();
	});

	it("offers navigation gestures off by default and saves the switch", async () => {
		const user = userEvent.setup();
		renderForm("general");
		const toggle = screen.getByRole("switch", { name: "Navigation gestures" });
		expect(toggle).toHaveAttribute("aria-checked", "false");
		await user.click(toggle);
		expect(toggle).toHaveAttribute("aria-checked", "true");
		expect(useUiStore.getState().navigationGestures).toBe(true);
		expect(window.localStorage.getItem("ao.navigationGestures")).toBe("true");
		await user.click(toggle);
		expect(toggle).toHaveAttribute("aria-checked", "false");
	});

	it("keeps window transparency in Appearance when Developer Mode changes", async () => {
		isMacPlatform.mockReturnValue(true);
		const user = userEvent.setup();
		renderForm("general");
		const appearance = screen.getByRole("heading", { name: "Appearance" }).closest("section")!;
		const transparency = within(appearance).getByRole("switch", { name: "Window transparency" });
		await user.click(transparency);
		expect(window.localStorage.getItem("ao.windowTranslucency")).toBe("true");
		const developerMode = screen.getByRole("switch", { name: "Developer mode" });
		await user.click(developerMode);
		await user.click(developerMode);
		expect(transparency).toHaveAttribute("aria-checked", "true");
		expect(useUiStore.getState().windowTranslucency).toBe(true);
	});

	it("hides window transparency on platforms without native vibrancy", async () => {
		renderForm("general");
		await screen.findByRole("switch", { name: "Developer mode" });
		expect(screen.queryByRole("switch", { name: "Window transparency" })).not.toBeInTheDocument();
	});

	it("has no Interface v2 switch", async () => {
		renderForm("general");
		await screen.findByRole("switch", { name: "Developer mode" });
		expect(screen.queryByRole("switch", { name: "Interface v2" })).not.toBeInTheDocument();
	});

	it("propagates a Harness focus target through the settings catalog", async () => {
		renderForm("harness", "cursor");

		expect(await screen.findByTestId("harness-settings-section")).toBeInTheDocument();
		// Headings that repeat the page title are now hidden by SettingsSection, not this flag.
		expect(harnessSettingsSectionMock).toHaveBeenCalledWith({ focusAgentId: "cursor", titleHidden: false });
	});

	it("keeps Browser in its dedicated settings page", async () => {
		renderForm("general");
		expect(await screen.findByLabelText("Settings")).toBeInTheDocument();
		expect(document.querySelector('[data-section="browserProfiles"]')).not.toBeInTheDocument();
		expect(document.querySelector('[data-section="remoteHosts"]')).not.toBeInTheDocument();
	});

	it("keeps download history inside the Browser settings page", async () => {
		renderForm("browserProfiles");
		expect(await screen.findByLabelText("Settings")).toBeInTheDocument();
		expect(document.querySelector('[data-section="browserProfiles"]')).toBeInTheDocument();
		expect(document.querySelector('[data-section="downloads"]')).toBeInTheDocument();
	});

	it("renders the settings sections", async () => {
		renderForm();
		expect(await screen.findByLabelText("Settings")).toBeInTheDocument();
		expect(screen.getByText("Appearance")).toBeInTheDocument();
		expect(screen.getByText("Language")).toBeInTheDocument();
		// UpdatesSection is lazy-loaded and can take longer than the default async query timeout.
		// Its sections are "Version" and "Preferences" ("Updates" is the page title).
		expect(await screen.findByRole("heading", { name: "Version" }, { timeout: 5_000 })).toBeInTheDocument();
		expect(screen.getByRole("heading", { name: "Preferences" })).toBeInTheDocument();
		expect(screen.getByText("Advanced")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Report a problem" })).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "GitHub" })).toBeInTheDocument();
	});

	it("persists developer mode and reveals feature builds", async () => {
		const user = userEvent.setup();
		renderForm();
		const toggle = await screen.findByRole("switch", { name: "Developer mode" });
		expect(toggle).toHaveAttribute("aria-checked", "false");

		await user.click(toggle);
		expect(window.localStorage.getItem("ao.developerMode")).toBe("true");
		expect(setMacDifferentialUpdates).toHaveBeenCalledWith(true);
		await user.click(await screen.findByLabelText("Updates channel", {}, { timeout: 5_000 }));
		expect(await screen.findByRole("menuitem", { name: "Feature Releases" })).toBeInTheDocument();
	});

	// Admins pick the org's cloud sandbox without turning on Developer Mode or
	// the preview Cloud toggle, which builds that force cloud leave off.
	it("shows the default cloud sandbox outside Developer mode", async () => {
		renderForm("general");
		expect(await screen.findByRole("switch", { name: "Developer mode" })).toHaveAttribute("aria-checked", "false");
		expect(screen.getByTestId("default-cloud-sandbox-section")).toBeInTheDocument();
	});

	it("reveals the Orchestrator attribution beta switch only in Developer mode", async () => {
		const user = userEvent.setup();
		renderForm("general");
		await screen.findByRole("switch", { name: "Developer mode" });
		expect(screen.queryByRole("switch", { name: "Orchestrator attribution (beta)" })).not.toBeInTheDocument();

		await user.click(screen.getByRole("switch", { name: "Developer mode" }));
		const toggle = await screen.findByRole("switch", { name: "Orchestrator attribution (beta)" });
		// Off until the daemon reports the setting.
		expect(toggle).toHaveAttribute("aria-checked", "false");
	});

	it("has no Side chats switch, in or out of Developer mode", async () => {
		const user = userEvent.setup();
		renderForm("general");
		await screen.findByRole("switch", { name: "Developer mode" });
		expect(screen.queryByRole("switch", { name: "Side chats" })).not.toBeInTheDocument();

		await user.click(screen.getByRole("switch", { name: "Developer mode" }));
		await screen.findByRole("switch", { name: "Split panes" });
		expect(screen.queryByRole("switch", { name: "Side chats" })).not.toBeInTheDocument();
	});

	it("offers Chrome mode only in Developer mode, as a link to the Browser settings", async () => {
		const user = userEvent.setup();
		const openGlobalSettings = vi.fn();
		useUiStore.setState({ openGlobalSettings });
		renderForm("general");
		await screen.findByRole("switch", { name: "Developer mode" });
		expect(screen.queryByText("Use agents in my Chrome")).not.toBeInTheDocument();

		await user.click(screen.getByRole("switch", { name: "Developer mode" }));
		expect(await screen.findByText("Use agents in my Chrome")).toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Use agents in my Chrome" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Go to" }));
		expect(openGlobalSettings).toHaveBeenCalledWith("browserProfiles");
	});

	it("reveals the Diagnostics toggle only in Developer mode and persists it", async () => {
		const user = userEvent.setup();
		renderForm("general");
		await screen.findByRole("switch", { name: "Developer mode" });
		expect(screen.queryByRole("switch", { name: "Diagnostics" })).not.toBeInTheDocument();

		await user.click(screen.getByRole("switch", { name: "Developer mode" }));
		const toggle = await screen.findByRole("switch", { name: "Diagnostics" });
		expect(toggle).toHaveAttribute("aria-checked", "false");

		await user.click(toggle);
		expect(window.localStorage.getItem("ao.diagnostics")).toBe("true");
		expect(useUiStore.getState().diagnostics).toBe(true);
	});

	it("keeps Remote hosts in its own page and persists the enable switch", async () => {
		const user = userEvent.setup();
		renderForm("remoteHosts");
		const remoteHosts = await screen.findByRole("switch", { name: "Connect to remote hosts" });
		expect(remoteHosts).toHaveAttribute("aria-checked", "false");
		expect(screen.queryByRole("switch", { name: "Developer mode" })).not.toBeInTheDocument();

		await user.click(remoteHosts);
		expect(window.localStorage.getItem("ao.remoteHosts")).toBe("true");
		expect(useUiStore.getState().remoteHosts).toBe(true);
	});

	it("shows the available feature builds after choosing Feature Releases", async () => {
		const user = userEvent.setup();
		featListBuilds.mockResolvedValue([]);
		useUiStore.getState().setDeveloperMode(true);
		renderForm();

		await user.click(await screen.findByLabelText("Updates channel", {}, { timeout: 5_000 }));
		await user.click(await screen.findByRole("menuitem", { name: "Feature Releases" }));
		expect(await screen.findByText("No live feature releases.")).toBeInTheDocument();
		expect(featListBuilds).toHaveBeenCalled();
	});

	it("switches settings labels to Simplified Chinese and persists locale", async () => {
		const user = userEvent.setup();
		renderForm();
		expect(await screen.findByLabelText("Settings")).toBeInTheDocument();
		expect(screen.getByLabelText("Language")).toBeInTheDocument();

		await user.click(screen.getByLabelText("Language"));
		await user.click(await screen.findByRole("menuitem", { name: "Simplified Chinese" }));

		await waitFor(() => expect(setUiSettings).toHaveBeenCalledWith({ locale: "zh-CN" }));
		await waitFor(() => expect(screen.getByText("语言")).toBeInTheDocument());
		expect(screen.getByText("主题")).toBeInTheDocument();
		expect(document.documentElement.lang).toBe("zh-CN");
		expect(useLocaleStore.getState().locale).toBe("zh-CN");
	});

	it("selects and persists both chat send key modes in General settings", async () => {
		const user = userEvent.setup();
		renderForm("general");
		const preference = await screen.findByLabelText("Chat send key");
		expect(preference).toHaveTextContent("Enter sends; Shift+Enter inserts newline");

		await user.click(preference);
		await user.click(await screen.findByRole("menuitem", { name: "Enter inserts newline; Cmd/Ctrl+Enter sends" }));
		expect(useUiStore.getState().chatSendKeyMode).toBe("mod-enter");
		expect(window.localStorage.getItem("ao.chatSendKeyMode")).toBe("mod-enter");
		expect(preference).toHaveTextContent("Enter inserts newline; Cmd/Ctrl+Enter sends");

		await user.click(preference);
		await user.click(await screen.findByRole("menuitem", { name: "Enter sends; Shift+Enter inserts newline" }));
		expect(useUiStore.getState().chatSendKeyMode).toBe("enter");
		expect(window.localStorage.getItem("ao.chatSendKeyMode")).toBe("enter");
	});

	it("selects and persists both mid-turn follow-up modes in General settings", async () => {
		const user = userEvent.setup();
		renderForm("general");
		const preference = await screen.findByLabelText("While agent is working");
		expect(preference).toHaveTextContent("Queue for next turn");

		await user.click(preference);
		await user.click(await screen.findByRole("menuitem", { name: "Steer running turn" }));
		expect(useUiStore.getState().chatFollowUpMode).toBe("steer");
		expect(window.localStorage.getItem("ao.chatFollowUpMode")).toBe("steer");
		expect(preference).toHaveTextContent("Steer running turn");

		await user.click(preference);
		await user.click(await screen.findByRole("menuitem", { name: "Queue for next turn" }));
		expect(useUiStore.getState().chatFollowUpMode).toBe("queue");
		expect(window.localStorage.getItem("ao.chatFollowUpMode")).toBe("queue");
	});

	it("toggles sound notifications on and persists the change", async () => {
		const user = userEvent.setup();
		renderForm();
		const toggle = await screen.findByRole("switch", { name: "Sound notifications" });
		expect(toggle).toBeChecked();

		await user.click(toggle);

		await waitFor(() => expect(setUiSettings).toHaveBeenCalledWith({ soundNotificationsEnabled: false }));
		expect(toggle).not.toBeChecked();
	});

	it("shows pending daemon cleanup without claiming opt-out completed", async () => {
		setTelemetryEvents.mockResolvedValue({ eventsEnabled: false, consentGeneration: "generation-off-2", updatedAt: "2026-08-28T10:15:31.000Z", acknowledged: false, state: "cleanup_pending", environmentVeto: false, durabilitySupported: true, reason: "cleanup_failed" });
		useTelemetryPolicyStore.setState({ view: { eventsEnabled: true, consentGeneration: "generation-on", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: true, state: "applied", environmentVeto: false, durabilitySupported: true }, loaded: true });
		const user = userEvent.setup(); renderForm();
		await user.click(await screen.findByRole("switch", { name: "Share error events" }));
		expect(await screen.findByText("Telemetry is off locally. Daemon cleanup is still pending.")).toBeInTheDocument();
	});

	it("describes the applied view instead of an earlier failed save once a policy event arrives", async () => {
		const offView = { eventsEnabled: false, consentGeneration: "generation-off", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: true, state: "applied" as const, environmentVeto: false, durabilitySupported: true };
		let publishPolicy!: (view: typeof offView) => void;
		onTelemetryPolicy.mockImplementation((listener) => { publishPolicy = listener; return () => undefined; });
		getTelemetryPolicy.mockResolvedValue(offView);
		useTelemetryPolicyStore.setState({ view: null, loaded: false });
		await useTelemetryPolicyStore.getState().load();
		setTelemetryEvents.mockRejectedValueOnce(new Error("write failed"));
		const user = userEvent.setup(); renderForm();
		const toggle = await screen.findByRole("switch", { name: "Share error events" });
		await user.click(toggle);
		expect(await screen.findByText("Telemetry cleanup failed. Reporting remains disabled while cleanup retries.")).toHaveAttribute("role", "alert");

		act(() => publishPolicy({ ...offView, eventsEnabled: true, consentGeneration: "generation-on" }));

		expect(screen.queryByText("Telemetry cleanup failed. Reporting remains disabled while cleanup retries.")).not.toBeInTheDocument();
		expect(screen.getByText("Share bounded, privacy-filtered error diagnostics to improve reliability.")).not.toHaveAttribute("role", "alert");
		expect(toggle).toBeChecked();
	});

	it("does not report a failed policy read as a telemetry cleanup failure", async () => {
		useTelemetryPolicyStore.setState({ view: null, loaded: true, loadError: true });
		renderForm();
		expect(await screen.findByText("Could not load the error sharing preference.")).toHaveAttribute("role", "alert");
		expect(screen.queryByText("Telemetry cleanup failed. Reporting remains disabled while cleanup retries.")).not.toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Share error events" })).toBeDisabled();
	});

	it("opts out of PostHog usage analytics from the Privacy section, independent of error events", async () => {
		const user = userEvent.setup();
		renderForm();
		const toggle = await screen.findByRole("switch", { name: "Share usage analytics" });
		await waitFor(() => expect(toggle).toBeEnabled());
		expect(toggle).toBeChecked();
		expect(screen.getByText(/your email is used only as a person property/)).toBeInTheDocument();

		await user.click(toggle);

		await waitFor(() => expect(setAnalyticsOptOut).toHaveBeenCalledWith(true));
		await waitFor(() => expect(toggle).not.toBeChecked());
		// The error-event policy is a separate control and was not touched.
		expect(setTelemetryEvents).not.toHaveBeenCalled();
	});

	it("labels an analytics preference load failure as a load failure", async () => {
		getAnalyticsOptOut.mockRejectedValueOnce(new Error("unavailable"));
		renderForm();
		expect(await screen.findByText("Could not load the analytics preference.")).toHaveAttribute("role", "alert");
		expect(screen.queryByText("Could not save the analytics preference.")).not.toBeInTheDocument();
	});

	it("names the platform restriction instead of claiming cleanup keeps retrying", async () => {
		useTelemetryPolicyStore.setState({ view: { eventsEnabled: false, consentGeneration: "generation-off", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: false, state: "cleanup_failed", environmentVeto: false, durabilitySupported: false, reason: "durability_unsupported" }, loaded: true });
		renderForm();
		expect(await screen.findByText("Enabling is unavailable on this platform because durable consent writes are not supported.")).toBeInTheDocument();
		expect(screen.queryByText("Telemetry cleanup failed. Reporting remains disabled while cleanup retries.")).not.toBeInTheDocument();
	});

	it("does not promise retries for the fail-closed view when the controller is unavailable", async () => {
		useTelemetryPolicyStore.setState({ view: { eventsEnabled: false, consentGeneration: "unavailable", updatedAt: new Date(0).toISOString(), acknowledged: false, state: "cleanup_failed", environmentVeto: true, durabilitySupported: false, reason: "invalid_authority" }, loaded: true });
		renderForm();
		expect(await screen.findByText("Enabling is unavailable on this platform because durable consent writes are not supported.")).toBeInTheDocument();
		expect(screen.queryByText("Telemetry cleanup failed. Reporting remains disabled while cleanup retries.")).not.toBeInTheDocument();
	});

	it("names the release gate when a saved opt-in cannot be honoured", async () => {
		useTelemetryPolicyStore.setState({ view: { eventsEnabled: true, consentGeneration: "generation-on", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: true, state: "applied", environmentVeto: false, durabilitySupported: true, reason: "release_blocked" }, loaded: true });
		renderForm();
		expect(await screen.findByText("Error reporting is disabled by this release's safety gate.")).toBeInTheDocument();
		expect(screen.queryByText("Telemetry is off locally. Daemon cleanup is still pending.")).not.toBeInTheDocument();
	});

	it("selects Git Bash as the default Windows terminal", async () => {
		const user = userEvent.setup();
		renderForm();
		const selector = await screen.findByLabelText("Terminal shell");

		await user.click(selector);
		await user.click(await screen.findByRole("menuitem", { name: "Git Bash" }));

		await waitFor(() => expect(setUiSettings).toHaveBeenCalledWith({ terminalShell: { kind: "git-bash" } }));
	});

	it("lists the shells the daemon detected outside Windows and stores the picked path", async () => {
		isWindowsPlatform.mockReturnValue(false);
		const user = userEvent.setup();
		const qc = renderForm();
		qc.setQueryData(["terminal-shells"], {
			default: { id: "auto", name: "zsh", path: "/bin/zsh" },
			shells: [
				{ id: "/opt/homebrew/bin/fish", name: "fish", path: "/opt/homebrew/bin/fish" },
				{ id: "/bin/zsh", name: "zsh", path: "/bin/zsh" },
			],
		});

		expect(await screen.findByText("Applies to new terminals. Open terminals keep their shell.")).toBeInTheDocument();
		await user.click(await screen.findByLabelText("Terminal shell"));
		expect(await screen.findByRole("menuitem", { name: /System default/ })).toHaveTextContent("/bin/zsh");
		expect(screen.queryByRole("menuitem", { name: "Git Bash" })).not.toBeInTheDocument();
		await user.click(await screen.findByRole("menuitem", { name: /fish/ }));

		await waitFor(() =>
			expect(setUiSettings).toHaveBeenCalledWith({ terminalShell: { kind: "custom", path: "/opt/homebrew/bin/fish" } }),
		);
		await waitFor(() => expect(screen.getByLabelText("Terminal shell")).toHaveTextContent("fish"));
	});

	it("picks the default editor from the installed editors and updates every session's cached state", async () => {
		const user = userEvent.setup();
		const qc = renderForm("general");
		qc.setQueryData(["editor-handoff", "sess-1"], { targets: [], preferredEditorId: "cursor", workspaceAvailable: true });
		const selector = await screen.findByLabelText("Default editor");
		await waitFor(() => expect(selector).toHaveTextContent("Cursor"));

		await user.click(selector);
		await user.click(await screen.findByRole("menuitem", { name: "VS Code" }));

		await waitFor(() => expect(setPreferredEditor).toHaveBeenCalledWith("vscode"));
		await waitFor(() => expect(selector).toHaveTextContent("VS Code"));
		expect(qc.getQueryData(["editor-handoff", "sess-1"])).toMatchObject({ preferredEditorId: "vscode" });
	});

	it("says when the stored default editor is not installed instead of showing another one", async () => {
		getEditors.mockResolvedValue({ editors: [{ id: "vscode", name: "VS Code", kind: "editor" }], preferredEditorId: "cursor" });
		renderForm("general");

		expect(await screen.findByText("The default editor is not installed on this computer. Choose another one.")).toBeInTheDocument();
		expect(screen.getByLabelText("Default editor")).toHaveTextContent("Choose editor");
	});

	it("keeps the current default editor and reports a save failure", async () => {
		setPreferredEditor.mockRejectedValue(
			new Error("Error invoking remote method 'editorHandoff:setPreferredEditor': Error: That editor is not installed. Choose another option."),
		);
		const user = userEvent.setup();
		renderForm("general");
		const selector = await screen.findByLabelText("Default editor");
		await waitFor(() => expect(selector).toHaveTextContent("Cursor"));

		await user.click(selector);
		await user.click(await screen.findByRole("menuitem", { name: "VS Code" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the default editor.");
		expect(selector).toHaveTextContent("Cursor");
	});

	it("discards an uncommitted custom shell path when editing is cancelled", async () => {
		const user = userEvent.setup();
		renderForm();

		await user.click(await screen.findByLabelText("Terminal shell"));
		await user.click(await screen.findByRole("menuitem", { name: "Custom…" }));

		await user.click(await screen.findByRole("button", { name: "Edit Shell executable" }));
		const input = screen.getByLabelText("Shell executable");
		await user.type(input, "C:\\Tools\\bash.exe");
		await user.keyboard("{Escape}");

		expect(screen.queryByLabelText("Shell executable")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Edit Shell executable" })).toHaveTextContent("C:\\path\\to\\shell.exe");
		expect(setUiSettings).not.toHaveBeenCalled();
	});

	it("keeps the current sound notifications value and reports a persistence failure", async () => {
		setUiSettings.mockRejectedValue(new Error("disk full"));
		const user = userEvent.setup();
		renderForm();
		const toggle = await screen.findByRole("switch", { name: "Sound notifications" });

		await user.click(toggle);

		expect(await screen.findByText("Could not save the sound notifications preference.")).toHaveAttribute("role", "alert");
		expect(useSoundNotificationsStore.getState().enabled).toBe(true);
		expect(toggle).toBeChecked();
	});

	it("keeps the current language and reports a persistence failure", async () => {
		setUiSettings.mockRejectedValue(new Error("disk full"));
		const user = userEvent.setup();
		renderForm();
		await screen.findByLabelText("Settings");

		await user.click(screen.getByLabelText("Language"));
		await user.click(await screen.findByRole("menuitem", { name: "Simplified Chinese" }));

		expect(await screen.findByText("Could not save the language preference.")).toHaveAttribute("role", "alert");
		expect(useLocaleStore.getState().locale).toBe("en");
		expect(screen.getByText("Appearance")).toBeInTheDocument();
	});

	it("closes settings with Escape", async () => {
		const user = userEvent.setup();
		renderForm();
		await screen.findByLabelText("Settings");

		await user.keyboard("{Escape}");

		// Escape is handled by the wrapping Radix Dialog, not the form itself
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("renders the report action inline without a dialog", async () => {
		renderForm();
		expect(await screen.findByRole("button", { name: "Report a problem" })).toBeInTheDocument();
		expect(screen.queryByRole("dialog", { name: "Report a problem" })).not.toBeInTheDocument();
	});

	it("shows the nightly warning when the nightly channel is loaded", async () => {
		getUpdate.mockResolvedValue({ enabled: true, channel: "nightly", nightlyAck: true, feature: null });
		renderForm();
		expect(await screen.findByText(/Nightly updates daily and may be unstable or cause data loss/i)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();
	});

	it("auto-saves the updates channel while automatic updates are disabled", async () => {
		renderForm();
		await userEvent.click(await screen.findByRole("switch", { name: "Automatic updates" }));
		await waitFor(() =>
			expect(setUpdate).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, channel: "latest" })),
		);
		await screen.findByLabelText("Updates channel");
		await userEvent.click(screen.getByLabelText("Updates channel"));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Nightly (Pre-release)" }));
		await waitFor(() =>
			expect(setUpdate).toHaveBeenCalledWith(
				expect.objectContaining({ channel: "nightly", enabled: false, nightlyAck: true, feature: null }),
			),
		);
		// The installed build stays the stable one: no nightly stamp under the version.
		expect(screen.getByTestId("app-version")).toHaveTextContent("v1.4.0");
		expect(screen.queryByText(/^1\.4\.0-nightly/)).toBeNull();
		expect(await screen.findByText(/Nightly updates daily and may be unstable or cause data loss/i)).toBeInTheDocument();
	});

	it("offers the Release Candidate channel only in Developer Mode", async () => {
		renderForm();
		await userEvent.click(await screen.findByLabelText("Updates channel", {}, { timeout: 5000 }));
		expect(await screen.findByRole("menuitem", { name: "Nightly (Pre-release)" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Release Candidate (Pre-release)" })).toBeNull();
	});

	it("switches to the Release Candidate channel in Developer Mode and checks it", async () => {
		useUiStore.setState({ developerMode: true });
		renderForm();
		await userEvent.click(await screen.findByLabelText("Updates channel", {}, { timeout: 5000 }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Release Candidate (Pre-release)" }));
		await waitFor(() =>
			expect(setUpdate).toHaveBeenCalledWith(expect.objectContaining({ channel: "rc", nightlyAck: false, feature: null })),
		);
		await waitFor(() =>
			expect(updCheck).toHaveBeenCalledWith(expect.objectContaining({ settings: expect.objectContaining({ channel: "rc" }) })),
		);
		expect(await screen.findByText(/Release candidates are the next Stable/i)).toBeInTheDocument();
	});

	it("shows a saved Release Candidate channel as Stable once Developer Mode is off", async () => {
		getUpdate.mockResolvedValue({ enabled: false, channel: "rc", nightlyAck: false, feature: null, macDifferentialUpdates: true });
		renderForm();
		await waitFor(() => expect(getUpdate).toHaveBeenCalled());
		expect(await screen.findByText(/Stable is released and tested/i, {}, { timeout: 5000 })).toBeInTheDocument();
		expect(screen.queryByText(/Release candidates are the next Stable/i)).toBeNull();
		expect(screen.getByLabelText("Updates channel")).toHaveTextContent("Stable");
	});

	it("checks the newly selected channel and explains how to switch after an update", async () => {
		let emit: (s: { state: string; version?: string; requestId?: string }) => void = () => undefined;
		updOnStatus.mockImplementation((cb: (s: unknown) => void) => {
			emit = cb as typeof emit;
			return () => undefined;
		});
		renderForm();
		await userEvent.click(await screen.findByLabelText("Updates channel"));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Nightly (Pre-release)" }));

		await waitFor(() =>
			expect(updCheck).toHaveBeenCalledWith(
				expect.objectContaining({
					settings: expect.objectContaining({ channel: "nightly" }),
					requestId: expect.stringMatching(/^channel-update-/),
				}),
			),
		);
		const requestId = updCheck.mock.calls.at(-1)?.[0]?.requestId;
		expect(requestId).toMatch(/^channel-update-/);
		act(() => emit({ state: "available", version: "1.5.0-nightly.202608271200", requestId }));
		expect(await screen.findByText("Update and restart to switch to Nightly."))
			.toBeInTheDocument();
	});

	it("auto-saves when automatic updates are toggled", async () => {
		renderForm();
		await userEvent.click(await screen.findByRole("switch", { name: "Automatic updates" }));
		await waitFor(() =>
			expect(setUpdate).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, channel: "latest" })),
		);
		expect(screen.getByLabelText("Updates channel")).toBeInTheDocument();
	});

	it("hides the nightly warning on the stable channel", async () => {
		renderForm();
		await screen.findByRole("heading", { name: "Version" });
		expect(screen.queryByText(/Nightly updates daily and may be unstable or cause data loss/i)).not.toBeInTheDocument();
	});

	it("shows the current app version", async () => {
		renderForm();
		await waitFor(() => expect(screen.getByTestId("app-version")).toHaveTextContent("v1.4.0"));
	});

	it("shows the installed Nightly build separately from the selected update feed", async () => {
		getVersion.mockResolvedValue("1.4.0-nightly.202608271030");
		renderForm();
		// The channel badge is gone (it repeated the channel picker); an installed
		// nightly shows its base version, with the full stamp in the label's
		// tooltip and accessible name.
		await waitFor(() => expect(screen.getByTestId("app-version")).toHaveTextContent("v1.4.0"));
		expect(screen.getByTestId("app-version")).toHaveAttribute("title", "1.4.0-nightly.202608271030");
		expect(screen.getByTestId("app-version")).toHaveAttribute("aria-label", "Current version - v1.4.0-nightly.202608271030");
	});

	it("shows a repeated timeout once and keeps manual retry available", async () => {
		const message = "Update check timed out. Check your connection and try again.";
		updGetStatus.mockResolvedValue({ state: "error", message, checkError: message });
		renderForm("updates");
		await screen.findByText(message);
		expect(screen.getAllByText(message)).toHaveLength(1);
		const retry = screen.getByRole("button", { name: "Check for updates" });
		expect(retry).toBeEnabled();
		await userEvent.click(retry);
		expect(updCheck).toHaveBeenCalledTimes(1);
	});

	it("preserves a check failure beside a staged update", async () => {
		const message = "Update check timed out. Check your connection and try again.";
		updGetStatus.mockResolvedValue({ state: "downloaded", version: "2.0.0", checkError: message });
		renderForm("updates");
		expect(await screen.findByText(message)).toBeVisible();
		expect(screen.getAllByText(message)).toHaveLength(1);
		expect(screen.getByRole("button", { name: "Restart & install" })).toBeEnabled();
	});

	it("preserves a different check failure beside an install error", async () => {
		updGetStatus.mockResolvedValue({ state: "error", message: "Installation failed", checkError: "Update check timed out" });
		renderForm("updates");
		expect(await screen.findByText("Installation failed")).toBeVisible();
		expect(screen.getByText("Update check timed out")).toBeVisible();
	});

	it("shows an explicit idle update state and triggers a manual check", async () => {
		renderForm();
		await waitFor(() => expect(screen.getByTestId("app-version")).toHaveTextContent("v1.4.0"));
		expect(screen.getByText("Updates haven't been checked yet.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));
		expect(updCheck).toHaveBeenCalled();
	});

	it("shows immediate animated feedback while a manual check is pending", async () => {
		let finishCheck: () => void = () => undefined;
		updCheck.mockReturnValue(
			new Promise<void>((resolve) => {
				finishCheck = resolve;
			}),
		);
		renderForm();
		const button = await screen.findByRole("button", { name: "Check for updates" });

		await userEvent.click(button);

		expect(button).toBeDisabled();
		expect(button).toHaveTextContent(/^Checking for updates$/);
		expect(button.querySelector(".session-spinner")).toBeInTheDocument();
		const statusLine = screen.getByTestId("update-status-line");
		expect(statusLine).not.toHaveTextContent("Checking for updates…");
		expect(statusLine.querySelector("svg")).toBeNull();
		// The row keeps the updater's last answer while the button owns the feedback.
		expect(statusLine).not.toBeEmptyDOMElement();

		act(() => finishCheck());
		await waitFor(() => expect(button).toBeEnabled(), { timeout: 1_500 });
	});

	it("stops manual loading when the updater completes before the check invocation settles", async () => {
		let emit: (status: { state: string; checkedAt?: number; requestId?: string }) => void = () => undefined;
		updOnStatus.mockImplementation((listener: (status: unknown) => void) => {
			emit = listener as typeof emit;
			return () => undefined;
		});
		updCheck.mockReturnValue(new Promise<void>(() => undefined));
		renderForm();
		const button = await screen.findByRole("button", { name: "Check for updates" });

		await userEvent.click(button);
		const requestId = updCheck.mock.calls[0]?.[0]?.requestId;
		expect(requestId).toMatch(/^manual-update-/);
		act(() => emit({ state: "not-available", checkedAt: Date.now() }));
		expect(screen.getByTestId("update-status-line")).not.toHaveTextContent("Checking for updates…");
		expect(button).toBeDisabled();

		act(() => emit({ state: "not-available", checkedAt: Date.now(), requestId }));

		// The row shows the updater's answer at once; the button is released after
		// the manual check's minimum visible time.
		expect(screen.getByTestId("update-status-line")).toHaveTextContent("You're on the latest version.");
		await waitFor(() => expect(button).toBeEnabled(), { timeout: 1_500 });
	});

	it("stops manual loading when a completed check is immediately followed by the restored staged update", async () => {
		let emit: (status: { state: string; version?: string; requestId?: string }) => void = () => undefined;
		updOnStatus.mockImplementation((listener: (status: unknown) => void) => {
			emit = listener as typeof emit;
			return () => undefined;
		});
		updCheck.mockReturnValue(new Promise<void>(() => undefined));
		renderForm();
		const button = await screen.findByRole("button", { name: "Check for updates" });

		await userEvent.click(button);
		const requestId = updCheck.mock.calls[0]?.[0]?.requestId;
		expect(requestId).toMatch(/^manual-update-/);

		act(() => {
			emit({ state: "error", requestId });
			emit({ state: "downloaded", version: "1.2.3", requestId: "earlier-download" });
		});

		await waitFor(
			() => expect(screen.getByTestId("update-status-line")).toHaveTextContent("Downloaded. Restart to finish updating."),
			{ timeout: 1_500 },
		);
		expect(screen.getByRole("button", { name: "Restart & install" })).toBeInTheDocument();
		// The check control stays available alongside the restart action. Hiding it
		// once something was staged left a user whose staged build would not
		// install with a single dead button and no way to re-check.
		const recheck = await screen.findByRole("button", { name: "Check for updates" }, { timeout: 2_000 });
		expect(recheck).toBeEnabled();
	});

	it("accepts a check click while a background check is already running", async () => {
		// Regression: gating the button on any "checking" status swallowed the
		// first click whenever Settings was opened during a background check --
		// as often as every 15 minutes on nightly -- which is what made the button
		// look like it needed a double-click. The main process serializes updater
		// operations, so a click during a background check simply queues.
		updGetStatus.mockResolvedValue({ state: "checking" });
		updCheck.mockResolvedValue(undefined);
		renderForm();

		const button = await screen.findByRole("button", { name: "Checking for updates…" });
		expect(button).toBeEnabled();
		await userEvent.click(button);

		expect(updCheck).toHaveBeenCalledTimes(1);
		expect(updCheck.mock.calls[0]?.[0]?.requestId).toMatch(/^manual-update-/);
	});

	it("shows when the updater last completed a check", async () => {
		const checkedAt = new Date("2026-08-19T12:51:00.000Z").getTime();
		updGetStatus.mockResolvedValue({ state: "not-available", checkedAt });
		renderForm();

		const formatted = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "medium" }).format(checkedAt);
		// The row says how long ago; the exact time is the tooltip.
		const checked = await screen.findByTestId("update-checked-at");
		expect(checked.querySelector("[title]")).toHaveAttribute("title", formatted);
		expect(screen.getByTestId("update-status-line")).toHaveTextContent("You're on the latest version.");
	});

	it("offers an Update button when an update is available and downloads it", async () => {
		let emit: (s: { state: string; version?: string; requestId?: string }) => void = () => undefined;
		updOnStatus.mockImplementation((cb: (s: unknown) => void) => {
			emit = cb as typeof emit;
			return () => undefined;
		});
		renderForm();
		await screen.findByRole("button", { name: "Check for updates" });
		act(() => emit({ state: "available", version: "1.2.3" }));
		const updateBtn = await screen.findByRole("button", { name: "Update to v1.2.3" });
		await userEvent.click(updateBtn);
		expect(updDownload).toHaveBeenCalled();
	});

	it("offers Restart & install once downloaded and asks before quitting", async () => {
		let emit: (s: { state: string; version?: string; requestId?: string }) => void = () => undefined;
		updOnStatus.mockImplementation((cb: (s: unknown) => void) => {
			emit = cb as typeof emit;
			return () => undefined;
		});
		renderForm();
		await screen.findByRole("button", { name: "Check for updates" });
		act(() => emit({ state: "downloaded", version: "1.2.3" }));
		const installBtn = await screen.findByRole("button", { name: "Restart & install" });
		await userEvent.click(installBtn);

		// Installing quits the app, which costs a turn on any chat session running
		// a daemon-owned driver, so the click opens the confirmation instead of
		// tearing the app down on one click.
		expect(updInstall).not.toHaveBeenCalled();
		expect(useUiStore.getState().updateInstallPromptOpen).toBe(true);
	});

	it("shows a non-error restart nudge when automatic checks keep failing on the network", async () => {
		updGetStatus.mockResolvedValue({ state: "not-available", staleCheckNudge: true });
		renderForm();
		const nudge = await screen.findByText(
			"Updates haven't been able to check for a while — restarting the app usually fixes this.",
		);
		expect(nudge).toBeInTheDocument();
		// The nudge is a warning, not an error, and the normal status still shows.
		expect(screen.getByText("You're on the latest version.")).toBeInTheDocument();
	});

	it("shows localized restart guidance for a net:: error status", async () => {
		updGetStatus.mockResolvedValue({ state: "error", message: "net::ERR_FAILED", netError: true });
		renderForm();
		const guidance = await screen.findByText(
			"Couldn't reach the update server — the app's network connection appears stuck. Restarting the app usually fixes this.",
		);
		expect(guidance).toBeInTheDocument();
	});

	it("opens a standalone agent with the report prompt filled in", async () => {
		renderForm();
		await userEvent.click(await screen.findByRole("button", { name: "Report a problem" }));
		expect(useUiStore.getState().newTaskRequest).toEqual(expect.objectContaining({ projectId: "__standalone__" }));
		expect(readChatSessionDraft(newChatDraftScope()).composer.text).toBe(REPORT_PROBLEM_PROMPT);
		expect(triageLaunch).not.toHaveBeenCalled();
	});

	it("opens secondary support links without requiring a draft", async () => {
		renderForm();
		await waitFor(() => expect(screen.getByRole("link", { name: "GitHub" }).getAttribute("href")).toContain("body="));
		for (const name of ["GitHub", "Discord", "Email"]) {
			await userEvent.click(await screen.findByRole("link", { name }));
		}
		const github = new URL(openExternal.mock.calls[0][0]);
		expect(`${github.origin}${github.pathname}`).toBe("https://github.com/OrchestratorInc/agent-orchestrator/issues/new");
		expect(github.searchParams.get("body")).toContain("Safe diagnostics");
		expect(openExternal).toHaveBeenCalledWith("https://discord.gg/WjKNa7EbB8");
		expect(openExternal).toHaveBeenCalledWith("mailto:prasad@untrivial.ai?cc=prateek@orchestrator.inc");
		expect(writeText).not.toHaveBeenCalled();
	});

	it("surfaces a Return action for a persisted feature pin", async () => {
		// A pin persists in settings but is not yet running; updates are on the stable channel.
		getUpdate.mockResolvedValue({ enabled: true, channel: "latest", nightlyAck: false, feature: { pr: 2270 } });
		featGetActive.mockResolvedValue(null);
		renderForm();
		// The concealed pin is announced even though the channel option/picker are hidden.
		expect(await screen.findByText("PR #2270 is pinned but not yet installed.")).toBeInTheDocument();
		// The fall-home copy must be truthful: automatic updates keep tracking the pin,
		// they do NOT silently return the user home on the next check.
		expect(
			screen.getByText(
			/Automatic updates, if enabled, keep tracking PR #2270 until you return home or the build retires\./i,
			),
		).toBeInTheDocument();
		await userEvent.click(screen.getByLabelText("Updates channel"));
		await userEvent.keyboard("{Escape}");
		// Return delegates to the single updater-serialized returnHome operation.
		await userEvent.click(screen.getByRole("button", { name: "Return to Stable" }));
		await waitFor(() => expect(updReturnHome).toHaveBeenCalledWith(expect.any(String)));
		expect(updCheck).not.toHaveBeenCalled();
	});

	it("returns to Stable, then auto-progresses check -> download -> install", async () => {
		getUpdate.mockResolvedValue({ enabled: true, channel: "latest", nightlyAck: false, feature: { pr: 2270 } });
		featGetActive.mockResolvedValue({ pr: 2270 });
		let emit: (s: { state: string; version?: string; requestId?: string }) => void = () => undefined;
		updOnStatus.mockImplementation((cb: (s: unknown) => void) => {
			emit = cb as typeof emit;
			return () => undefined;
		});
		renderForm();

		const returnBtn = await screen.findByRole("button", { name: "Return to Stable" }, { timeout: 5_000 });
		await userEvent.click(returnBtn);

		await waitFor(() => expect(updReturnHome).toHaveBeenCalledWith(expect.any(String)));
		const requestId = updReturnHome.mock.calls[0]?.[0] as string;

		act(() => emit({ state: "available", version: "1.3.0", requestId }));
		await waitFor(() => expect(updDownload).toHaveBeenCalledWith(requestId));
		act(() => emit({ state: "downloaded", version: "1.3.0", requestId }));
		await waitFor(() => expect(updInstall).toHaveBeenCalled());
	});
});

it("keeps running version separate while live download progress becomes install readiness without remounting", async () => {
	let emit!: (status: import("../../main/update-settings").UpdateStatus) => void;
	updOnStatus.mockImplementation((listener) => { emit = listener; return () => undefined; });
	renderForm("updates");
	await screen.findByTestId("app-version");
	// Assert detailed progress in the status row, independently of the action label.
	const statusLine = within(screen.getByTestId("update-status-line"));
	act(() => emit({ state: "downloading", version: "2.0.0" }));
	expect(statusLine.getByText("Starting download…")).toBeVisible();
	expect(screen.queryByRole("button", { name: "Update to v2.0.0" })).toBeNull();
	act(() => emit({ state: "downloading", version: "2.0.0", percent: 42, transferred: 42_000_000, total: 100_000_000 }));
	expect(statusLine.getByText("Downloading… 42%")).toBeVisible();
	expect(screen.getByText("42.0 / 100.0 MB")).toBeVisible();
	expect(screen.getByText("Updating to v2.0.0")).toBeVisible();
	expect(screen.getByTestId("app-version")).toHaveTextContent("v1.4.0");
	act(() => emit({ state: "preparing", version: "2.0.0", percent: 100, staged: { version: "2.0.0", stagedAt: 10, escalated: false, ready: false } }));
	expect(statusLine.getByText("Preparing update…")).toBeVisible();
	expect(screen.queryByRole("button", { name: "Restart & install" })).toBeNull();
	act(() => emit({ state: "downloaded", version: "2.0.0" }));
	expect(screen.getByRole("button", { name: "Restart & install" })).toBeEnabled();
	expect(screen.getByTestId("app-version")).toHaveTextContent("v1.4.0");
});

// Every state-dependent row is on screen here, so a miss means the palette entry
// names a label its page never shows.
describe("command palette settings entries", () => {
	const rows = buildSettingsCommands(appI18n.t.bind(appI18n), { developerMode: true, diagnostics: true, mac: true })
		.flatMap(({ id, action }) => (action?.kind === "open-settings-section" && action.focus ? [{ id, section: action.section, label: action.focus }] : []));

	it.each([...new Set(rows.map((row) => row.section))])("each land on a row of the %s page", async (section) => {
		isMacPlatform.mockReturnValue(true);
		isWindowsPlatform.mockReturnValue(false);
		useUiStore.setState({ developerMode: true });
		getUpdate.mockResolvedValue({ enabled: true, channel: "latest", nightlyAck: false, feature: { pr: 7, title: "Example" } });
		featListBuilds.mockResolvedValue([{ pr: 7, title: "Example" }]);
		const get = vi.spyOn(apiClient, "GET").mockImplementation(async (path) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "tui", chatHarnesses: [], cloudEnabled: false, localEnabled: true, sessionRetentionDays: 30 } } as never;
			if (path === "/api/v1/mobile/devices") return { data: { devices: [{ id: "phone", kind: "device", deviceName: "Phone", platform: "ios", live: true }] } } as never;
			if (path === "/api/v1/mobile/status") {
				return { data: {
					enabled: true, host: "192.168.1.42", port: 3011, password: "fake-password-for-testing", requireDeviceCredentials: true, hostId: "h_fixture", warning: "",
					endpoints: [{ kind: "lan", host: "192.168.1.42", port: 3011, secure: false }],
					securePairing: { enabled: false, available: false, active: false, host: "", port: 0, reason: "" },
					keepAwake: { supported: true, enabled: false, active: false, hasBattery: true, lidSupported: true },
				} } as never;
			}
			return { error: { message: `Unexpected GET ${path}` } } as never;
		});
		const post = vi.spyOn(apiClient, "POST").mockResolvedValue({ data: { code: "Code1234", expiresAt: new Date(Date.now() + 600_000).toISOString() } } as never);
		try {
			renderForm(section);
			await waitFor(() => {
				const page = screen.getByLabelText("Settings");
				expect(rows.filter((row) => row.section === section && !findSettingsTarget(page, row.label)).map((row) => row.id)).toEqual([]);
			}, { timeout: 3_000 });
		} finally {
			get.mockRestore();
			post.mockRestore();
		}
	});
});
