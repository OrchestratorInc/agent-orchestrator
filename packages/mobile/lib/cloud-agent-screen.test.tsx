import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({
	platform: { OS: "android", Version: 36 },
	agent: "codex",
	connections: [] as unknown[],
	prepare: vi.fn(),
	cancelled: vi.fn(),
	theme: new Proxy({}, { get: () => "#000000" }),
}));

vi.mock("./headerPill", async () => {
	const React = await import("react");
	return {
		PillHeaderRight: ({ children }: { children?: React.ReactNode }) => children ?? null,
		HeaderPillButton: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("HeaderPillButton", props, children),
	};
});
vi.mock("expo-router", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Stack: Object.assign(host("StackScreenHost"), {
			Screen: host("StackScreen"),
			Toolbar: Object.assign(host("StackToolbar"), { Button: host("StackToolbarButton"), View: host("StackToolbarView") }),
		}),
		useLocalSearchParams: () => ({ agent: fixtures.agent }),
		useNavigation: () => ({ isFocused: () => true }),
		useRouter: () => ({ back: vi.fn(), canGoBack: () => true }),
	};
});
vi.mock("react-native", () => ({
	Alert: { alert: vi.fn() },
	Platform: fixtures.platform,
	StyleSheet: { create: (styles: object) => styles },
	View: "View",
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAvoidingView: "KeyboardAvoidingView" }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-crypto", () => ({ getRandomBytes: vi.fn(), digestStringAsync: vi.fn(), CryptoDigestAlgorithm: {}, CryptoEncoding: {} }));
// The rows stay hosts so the page's wiring can be read off their props.
vi.mock("./SettingsForm", () => ({
	SettingsForm: "SettingsForm",
	SettingsSection: "SettingsSection",
	SettingsButtonRow: "SettingsButtonRow",
	SettingsValueRow: "SettingsValueRow",
}));
vi.mock("./cloud/CloudProvider", () => ({
	useCloud: () => ({
		status: "ready",
		error: null,
		client: {},
		account: { id: "account-1" },
		connections: fixtures.connections,
		connectionsLoaded: true,
		refresh: vi.fn(async () => {}),
		refreshConnections: vi.fn(async () => {}),
	}),
}));
vi.mock("./cloud/browserSignIn", () => ({
	BrowserSignInUnavailable: class extends Error {},
	canSignInWithBrowser: () => true,
	openSignedInBrowser: vi.fn(),
	prepareBrowserSignIn: fixtures.prepare,
}));
vi.mock("./cloud/agentLogin", () => ({
	AGY_LOOPBACK_PATH: "/oauth-callback",
	agyLoopbackRedirect: (port: number) => `http://127.0.0.1:${port}/oauth-callback`,
	finishAgyLogin: vi.fn(),
	startAgyLogin: vi.fn(async () => ({ state: "state", authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth" })),
	CLAUDE_LOOPBACK_PATH: "/callback",
	CODEX_LOOPBACK_PATH: "/auth/callback",
	CODEX_LOOPBACK_PORT: 1455,
	claudeLoopbackRedirect: vi.fn(),
	exchangeClaudeCode: vi.fn(),
	finishClaudeLogin: vi.fn(),
	finishCodexBrowserLogin: vi.fn(),
	finishCodexLogin: vi.fn(),
	startClaudeLogin: vi.fn(),
	startCodexBrowserLogin: vi.fn(async () => ({ state: "state", authorizeUrl: "https://auth.openai.com/authorize" })),
	startCodexLogin: vi.fn(async () => ({ deviceAuthId: "device-1", userCode: "ABCD-1234", intervalMs: 5000, verificationUrl: "https://auth.openai.com/codex/device" })),
	// Approval never arrives in these tests: the page keeps waiting.
	waitForCodexApproval: vi.fn(() => new Promise(() => {})),
}));
vi.mock("./cloud/components", () => ({ CloudSignIn: "CloudSignIn" }));
vi.mock("./cloud/CredentialFieldSection", () => ({ CredentialFieldSection: "CredentialFieldSection" }));
vi.mock("./cloud/errors", () => ({ cloudErrorMessage: (cause: unknown) => String(cause) }));
vi.mock("./formFields", () => ({ FormPasswordField: "FormPasswordField", FormTextField: "FormTextField" }));
vi.mock("./haptics", () => ({ haptics: { error: vi.fn(), select: vi.fn(), success: vi.fn(), tap: vi.fn(), warning: vi.fn() } }));
vi.mock("./Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme }));
vi.mock("./Toast", () => ({ ToastHost: "ToastHost" }));
vi.mock("./toolbarIcon", () => ({ toolbarIcon: (name: string) => name }));
vi.mock("./ui", () => ({ Button: "Button", EmptyState: "EmptyState" }));
vi.mock("./useHeaderOverlap", () => ({ useGlassBarInset: () => 0 }));
vi.mock("./useToast", () => ({ useToast: () => ({ show: vi.fn() }) }));
vi.mock("./backNavigation", () => ({ backOr: vi.fn() }));
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));

import CloudAgentScreen from "../app/settings/cloud/agent/[agent]";
import { BrowserSignInUnavailable } from "./cloud/browserSignIn";

/** A listener whose run() waits for the browser until cancel() aborts it, as the real one does. */
function browserSession() {
	let abort: (() => void) | undefined;
	return {
		port: 1455,
		run: vi.fn(() => new Promise<string>((_resolve, reject) => {
			abort = () => reject(Object.assign(new Error("Sign-in cancelled."), { name: "AbortError" }));
		})),
		cancel: vi.fn(() => {
			fixtures.cancelled();
			abort?.();
		}),
	};
}

const row = (tree: ReactTestRenderer, testID: string): ReactTestInstance => tree.root.find((node) => node.props.testID === testID && typeof node.type === "string");
const settle = async () => {
	for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};

describe("Cloud coding agent: browser sign-in", () => {
	let tree: ReactTestRenderer;

	beforeEach(() => {
		fixtures.prepare.mockReset();
		fixtures.prepare.mockImplementation(async () => browserSession());
		fixtures.cancelled.mockReset();
	});
	afterEach(() => { act(() => tree?.unmount()); });

	it("offers every way to connect again after a cancelled sign-in", async () => {
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-codex-login").props.onPress(); });
		await settle();
		expect(row(tree, "cloud-agent-waiting").props.label).toBe("Waiting for the browser");

		await act(async () => { row(tree, "cloud-agent-cancel").props.onPress(); });
		await settle();

		expect(fixtures.cancelled).toHaveBeenCalled();
		for (const id of ["cloud-agent-method-codex-login", "cloud-agent-method-openai-api-key", "cloud-agent-method-codex-auth-json"]) {
			expect(row(tree, id).props.disabled).toBe(false);
		}

		// A second sign-in starts a listener of its own.
		await act(async () => { row(tree, "cloud-agent-method-codex-login").props.onPress(); });
		await settle();
		expect(fixtures.prepare).toHaveBeenCalledTimes(2);
		expect(row(tree, "cloud-agent-waiting").props.label).toBe("Waiting for the browser");
	});

	it("switches a waiting browser sign-in to a device code", async () => {
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-codex-login").props.onPress(); });
		await settle();

		await act(async () => { row(tree, "cloud-agent-use-code").props.onPress(); });
		await settle();

		expect(fixtures.cancelled).toHaveBeenCalled();
		expect(row(tree, "cloud-agent-device-code").props.value).toBe("ABCD-1234");
		expect(row(tree, "cloud-agent-waiting").props.label).toBe("Waiting for approval");
		// Cancelling the code brings back the choices, all enabled.
		await act(async () => { row(tree, "cloud-agent-cancel").props.onPress(); });
		await settle();
		expect(row(tree, "cloud-agent-method-codex-login").props.disabled).toBe(false);
	});

	// The Settings stack has Android's clear pill bar: the paste form's check
	// sits on a pill of its own, as the machine editor's Save does.
	it("sends a pasted key from a pill over Android's clear bar", async () => {
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-openai-api-key").props.onPress(); });
		await settle();
		const pill = () => tree.root.findByType("HeaderPillButton" as never);
		expect(pill().props).toMatchObject({ icon: "checkmark", label: "Save Codex credential", disabled: true });
		expect(tree.root.findAllByType("StackToolbarButton" as never)).toHaveLength(0);
	});
});

describe("Cloud coding agent: AGY", () => {
	let tree: ReactTestRenderer;

	beforeEach(() => {
		fixtures.agent = "agy";
		fixtures.prepare.mockReset();
		fixtures.prepare.mockImplementation(async () => browserSession());
	});
	afterEach(() => {
		act(() => tree?.unmount());
		fixtures.agent = "codex";
		fixtures.connections = [];
		vi.unstubAllEnvs();
	});

	it("signs in with Google on the loopback, with no code to fall back to", async () => {
		vi.stubEnv("EXPO_PUBLIC_AO_AGY_OAUTH_CLIENT_SECRET", "s3cret");
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(row(tree, "cloud-agent-method-agy-login").props.label).toBe("Sign in with Google");
		await act(async () => { row(tree, "cloud-agent-method-agy-login").props.onPress(); });
		await settle();
		expect(fixtures.prepare).toHaveBeenCalledWith(0, "/oauth-callback");
		expect(row(tree, "cloud-agent-waiting").props.label).toBe("Waiting for the browser");
		expect(tree.root.findAll((node) => node.props.testID === "cloud-agent-use-code")).toEqual([]);
	});

	// The listener couldn't start (port taken, say) and agy has no code to fall
	// back to: the page says so and lets the person try again.
	it("re-enables Sign in with Google when the listener can't start", async () => {
		vi.stubEnv("EXPO_PUBLIC_AO_AGY_OAUTH_CLIENT_SECRET", "s3cret");
		fixtures.prepare.mockImplementation(async () => { throw new BrowserSignInUnavailable("The port is taken.", "port-busy"); });
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-agy-login").props.onPress(); });
		await settle();
		const signIn = row(tree, "cloud-agent-method-agy-login");
		expect(signIn.props.disabled).toBe(false);
		expect(signIn.props.loading).toBe(false);
		expect(row(tree, "cloud-agent-status").parent?.props.footer).toBe("This phone can't finish Google sign-in. Connect AGY from Orchestrator on your computer.");
	});

	// A saved Google sign-in stopped working, on a build that can't sign in
	// again: nothing below to connect with, so the page points to the desktop.
	it("sends an AGY sign-in that stopped working to the desktop when this build can't sign in", async () => {
		const invalid = { id: "c1", provider: "agy", label: "default", config: { credentialType: "google_oauth" }, validationState: "invalid", createdAt: "", updatedAt: "" };
		fixtures.connections = [invalid];
		vi.stubEnv("EXPO_PUBLIC_AO_AGY_OAUTH_CLIENT_SECRET", "");
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(row(tree, "cloud-agent-status").props.value).toBe("Sign in again");
		expect(row(tree, "cloud-agent-status").parent?.props.footer).toBe("The saved credential stopped working. Connect AGY again from Orchestrator on your computer.");
		act(() => tree.unmount());

		// A build that can sign in keeps the usual note, with the way to connect below it.
		vi.stubEnv("EXPO_PUBLIC_AO_AGY_OAUTH_CLIENT_SECRET", "s3cret");
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(row(tree, "cloud-agent-status").parent?.props.footer).toBe("The saved credential stopped working. Connect it again below.");
		expect(row(tree, "cloud-agent-method-agy-login").props.label).toBe("Sign in with Google");
	});

	it("sends a build without agy's Google client to the desktop", async () => {
		vi.stubEnv("EXPO_PUBLIC_AO_AGY_OAUTH_CLIENT_SECRET", "");
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(tree.root.findAll((node) => String(node.props.testID ?? "").startsWith("cloud-agent-method-"))).toEqual([]);
		const status = row(tree, "cloud-agent-status");
		expect(status.parent?.props.footer).toBe("Connect AGY from Orchestrator on your computer. Cloud sessions here can run it once it's connected.");
	});
});
