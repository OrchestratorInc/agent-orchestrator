import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import { GlobalSettingsForm, type GlobalSettingsSection } from "./GlobalSettingsForm";
import { newChatDraftScope, readChatSessionDraft } from "../lib/chat-drafts";
import { REPORT_PROBLEM_PROMPT } from "../lib/report-problem";
import { useLocaleStore } from "../stores/locale-store";
import { useSoundNotificationsStore } from "../stores/sound-notifications-store";
import { useTerminalShellStore } from "../stores/terminal-shell-store";
import { useUiStore } from "../stores/ui-store";
import { TooltipProvider } from "./ui/tooltip";

const { harnessSettingsSectionMock, triageLaunch, captureRendererEventMock } = vi.hoisted(() => ({
	harnessSettingsSectionMock: vi.fn(),
	triageLaunch: vi.fn(),
	captureRendererEventMock: vi.fn().mockResolvedValue(true),
}));
vi.mock("../lib/shell-context", () => ({ useShell: () => ({ daemonStatus: { state: "ready" } }) }));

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
		await user.click(toggle);
		expect(toggle).toHaveAttribute("aria-checked", "true");
		expect(window.localStorage.getItem("ao.openOrchestratorOnProjectClick")).toBe("true");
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
		expect(screen.queryByRole("heading", { name: "Version" })).toBeNull();
		expect(screen.queryByLabelText("Updates channel")).toBeNull();
		expect(screen.getByText("Advanced")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Report a problem" })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "GitHub" })).toBeNull();
	});

	it("persists developer mode without enabling updates or feature builds", async () => {
		const user = userEvent.setup();
		renderForm();
		const toggle = await screen.findByRole("switch", { name: "Developer mode" });
		expect(toggle).toHaveAttribute("aria-checked", "false");

		await user.click(toggle);
		expect(window.localStorage.getItem("ao.developerMode")).toBe("true");
		expect(useUiStore.getState().developerMode).toBe(true);
		expect(screen.queryByLabelText("Updates channel")).toBeNull();
		expect(screen.queryByText("Feature Releases")).toBeNull();
		expect(setMacDifferentialUpdates).not.toHaveBeenCalled();
		expect(featListBuilds).not.toHaveBeenCalled();
		await user.click(toggle);
		expect(window.localStorage.getItem("ao.developerMode")).toBe("false");
	});

	it.each([false, true])("hides the retired default cloud sandbox in developer mode %s", async (developerMode) => {
		useUiStore.setState({ developerMode });
		renderForm("general");
		expect(await screen.findByRole("switch", { name: "Developer mode" })).toHaveAttribute("aria-checked", String(developerMode));
		expect(screen.queryByTestId("default-cloud-sandbox-section")).toBeNull();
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

	it.each(["remoteHosts", "mobile", "connectors", "billing", "compute", "teams", "coder", "apiKeys"] as const)(
		"falls back to local settings for a stale %s link even with developer mode and saved remotes",
		async (section) => {
			useUiStore.setState({ developerMode: true, remoteHosts: true });
			renderForm(section);
			expect(await screen.findByRole("switch", { name: "Open orchestrator on project click" })).toBeChecked();
			expect(screen.queryByRole("switch", { name: "Connect to remote hosts" })).toBeNull();
			expect(screen.queryByText(/Connect Mobile|Tailscale|Upgrade plan|Create API key/)).toBeNull();
			expect(openExternal).not.toHaveBeenCalled();
		},
	);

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

	it.each([false, true])("never loads reporting preferences or enables analytics with saved consent %s", async (enabled) => {
		getTelemetryPolicy.mockResolvedValue({ eventsEnabled: enabled, acknowledged: true, durabilitySupported: true });
		getAnalyticsOptOut.mockResolvedValue(!enabled);
		renderForm("general");
		await userEvent.click(await screen.findByRole("switch", { name: "Developer mode" }));
		expect(screen.queryByRole("switch", { name: /analytics|telemetry|error reporting/i })).toBeNull();
		for (const operation of [getTelemetryPolicy, setTelemetryEvents, onTelemetryPolicy, getAnalyticsOptOut, setAnalyticsOptOut]) {
			expect(operation).not.toHaveBeenCalled();
		}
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

	it.each([
		["latest", "idle"], ["nightly", "checking"], ["rc", "available"],
		["feature", "downloading"], ["nightly", "downloaded"], ["latest", "failed"],
	])("ignores a saved %s update channel with %s status and opens local preferences", async (channel, state) => {
		getUpdate.mockResolvedValue({ enabled: true, channel, nightlyAck: true, feature: { prNumber: 42 } });
		updGetStatus.mockResolvedValue({ state, version: "42.0.0" });
		featGetActive.mockResolvedValue({ prNumber: 42 });
		useUiStore.setState({ developerMode: true });
		renderForm("updates");
		expect(await screen.findByRole("switch", { name: "Developer mode" })).toBeChecked();
		expect(screen.queryByLabelText("Updates channel")).toBeNull();
		expect(screen.queryByRole("switch", { name: "Automatic updates" })).toBeNull();
		expect(screen.queryByRole("button", { name: /Check for updates|Update now|Restart.*install|Return to Stable/i })).toBeNull();
		for (const operation of [getUpdate, setUpdate, setMacDifferentialUpdates, updGetStatus, updCheck, updDownload,
			updInstall, updReturnHome, updOnStatus, featListBuilds, featGetActive, openExternal]) {
			expect(operation).not.toHaveBeenCalled();
		}
	});

	it("opens a standalone agent with the report prompt filled in", async () => {
		renderForm();
		await userEvent.click(await screen.findByRole("button", { name: "Report a problem" }));
		expect(useUiStore.getState().newTaskRequest).toEqual(expect.objectContaining({ projectId: "__standalone__" }));
		expect(readChatSessionDraft(newChatDraftScope()).composer.text).toBe(REPORT_PROBLEM_PROMPT);
		expect(triageLaunch).not.toHaveBeenCalled();
	});

	it("offers local reporting without external support links, clipboard writes or a prefilled shared draft", async () => {
		renderForm("help");
		expect(await screen.findByRole("button", { name: "Report a problem" })).toBeEnabled();
		for (const name of ["GitHub", "Discord", "Email"]) expect(screen.queryByRole("link", { name })).toBeNull();
		expect(useUiStore.getState().newTaskRequest).toBeNull();
		expect(openExternal).not.toHaveBeenCalled();
		expect(writeText).not.toHaveBeenCalled();
	});
});
