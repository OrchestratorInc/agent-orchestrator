import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({
	platform: { OS: "android", Version: 36 },
	agent: "codex",
	me: {} as Record<string, unknown> | null,
	connections: [] as unknown[],
	chatHarnesses: ["claude-code", "codex", "cursor", "agy"],
	client: { exchangeAgyGoogleSignIn: vi.fn(), putProviderConnection: vi.fn(), deleteProviderConnection: vi.fn() },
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
	Text: "Text",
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
		me: fixtures.me,
		error: null,
		client: fixtures.client,
		account: { id: "account-1" },
		savedConnections: fixtures.connections,
		chatHarnesses: fixtures.chatHarnesses,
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
	startAgyLogin: vi.fn(async (_deps: unknown, redirectUri: string) => ({ state: "state", verifier: "v1", redirectUri, authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth" })),
	CLAUDE_LOOPBACK_PATH: "/callback",
	CODEX_LOOPBACK_PATH: "/auth/callback",
	CODEX_LOOPBACK_PORT: 1455,
	claudeLoopbackRedirect: vi.fn(),
	exchangeClaudeCode: vi.fn(),
	finishClaudeLogin: vi.fn(),
	finishCodexBrowserLogin: vi.fn(),
	finishCodexLogin: vi.fn(),
	startClaudeLogin: vi.fn(async () => ({ state: "state", authorizeUrl: "https://example.com/authorize" })),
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

import { Alert } from "react-native";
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
	afterEach(() => {
		act(() => tree?.unmount());
		fixtures.me = {};
		fixtures.agent = "codex";
		fixtures.connections = [];
	});

	it("waits for Cloud and offers plan sign-in only for an eligible Claude connection", async () => {
		fixtures.agent = "claude-code";
		fixtures.me = null;
		await act(async () => { tree = create(<CloudAgentScreen />); });
		const methods = () => tree.root.findAll((node) => typeof node.type === "string" && node.props.testID?.startsWith("cloud-agent-method-")).map((node) => node.props.label);
		expect(methods()).toEqual([]);
		const refresh = async (me: Record<string, unknown>) => {
			fixtures.me = me;
			await act(async () => tree.update(<CloudAgentScreen />));
			return methods();
		};
		expect(await refresh({})).toContain("Sign in with Claude");
		expect(await refresh({ claudePlanLogin: "existing_only" })).toEqual(["Anthropic API key"]);
		fixtures.connections = [{ provider: "claude-code", label: "default", validationState: "invalid", config: { credentialType: "oauth_token" } }];
		expect(await refresh({ claudePlanLogin: "existing_only" })).toContain("Sign in with Claude");
		expect(await refresh({ claudePlanLogin: "off" })).toEqual(["Anthropic API key"]);
	});

	it("keeps an open API key field across Claude policy changes", async () => {
		fixtures.agent = "claude-code";
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-anthropic-api-key").props.onPress(); });
		await act(async () => { row(tree, "cloud-agent-secret").props.onChangeText("example"); });
		for (const claudePlanLogin of ["off", "allowed"]) {
			fixtures.me = { claudePlanLogin };
			await act(async () => tree.update(<CloudAgentScreen />));
			expect(row(tree, "cloud-agent-secret").props.value).toBe("example");
		}
	});

	it.each(["failure", "success"])("ignores a blocked plan save %s while an API key is saving", async (result) => {
		fixtures.agent = "claude-code";
		let finishPlan!: () => void;
		vi.mocked(Alert.alert).mockClear();
		fixtures.client.putProviderConnection
			.mockImplementationOnce(() => new Promise((resolve, reject) => {
				finishPlan = () => result === "failure"
					? reject(new Error("Plan unavailable"))
					: resolve({ providerConnection: { validationState: "valid" } });
			}))
			.mockImplementationOnce(() => new Promise(() => {}));
		await act(async () => { tree = create(<CloudAgentScreen />); });
		const submit = async (method: string) => {
			await act(async () => { row(tree, "cloud-agent-method-" + method).props.onPress(); });
			await act(async () => { row(tree, "cloud-agent-secret").props.onChangeText("example"); });
			await act(async () => { row(tree, "cloud-agent-secret").props.onSubmitEditing(); });
		};
		await submit("claude-setup-token");
		fixtures.me = { claudePlanLogin: "off" };
		await act(async () => tree.update(<CloudAgentScreen />));
		await submit("anthropic-api-key");
		await act(async () => { finishPlan(); });
		expect(Alert.alert).not.toHaveBeenCalled();
		const field = row(tree, "cloud-agent-secret");
		expect(field.props.error).toBeUndefined();
		expect(field.props.editable).toBe(false);
		expect(field.props.value).toBe("example");
	});

	it("cancels a waiting Claude sign-in when Cloud stops offering it", async () => {
		fixtures.agent = "claude-code";
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-claude-login").props.onPress(); });
		await settle();
		expect(row(tree, "cloud-agent-waiting").props.label).toBe("Waiting for the browser");
		fixtures.me = { claudePlanLogin: "off" };
		await act(async () => tree.update(<CloudAgentScreen />));
		expect(fixtures.cancelled).toHaveBeenCalled();
		expect(row(tree, "cloud-agent-method-anthropic-api-key").props.disabled).toBe(false);
	});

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
		fixtures.client.exchangeAgyGoogleSignIn.mockReset();
		fixtures.client.putProviderConnection.mockReset();
	});
	afterEach(() => {
		act(() => tree?.unmount());
		fixtures.agent = "codex";
		fixtures.connections = [];
		vi.unstubAllEnvs();
	});

	it("signs in with Google on the loopback, with no code to fall back to", async () => {
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(row(tree, "cloud-agent-method-agy-login").props.label).toBe("Sign in with Google");
		await act(async () => { row(tree, "cloud-agent-method-agy-login").props.onPress(); });
		await settle();
		expect(fixtures.prepare).toHaveBeenCalledWith(0, "/oauth-callback");
		expect(row(tree, "cloud-agent-waiting").props.label).toBe("Waiting for the browser");
		expect(tree.root.findAll((node) => node.props.testID === "cloud-agent-use-code")).toEqual([]);
	});

	// As the desktop since #10161: the control plane exchanges Google's code
	// with agy's client secret, which no app holds, and the page saves the
	// sign-in it answers with. A build needs no secret of its own.
	it("has the control plane finish the sign-in, and saves what it answers", async () => {
		vi.stubEnv("EXPO_PUBLIC_AO_AGY_OAUTH_CLIENT_SECRET", "");
		const session = { port: 51234, run: vi.fn(async () => "the-code"), cancel: vi.fn() };
		fixtures.prepare.mockImplementation(async () => session);
		fixtures.client.exchangeAgyGoogleSignIn.mockResolvedValue("{\"token\":{}}");
		fixtures.client.putProviderConnection.mockResolvedValue({ providerConnection: { validationState: "valid" } });
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-agy-login").props.onPress(); });
		await settle();
		expect(fixtures.client.exchangeAgyGoogleSignIn).toHaveBeenCalledWith(
			{ code: "the-code", codeVerifier: "v1", redirectUri: "http://127.0.0.1:51234/oauth-callback" },
			expect.any(AbortSignal),
		);
		expect(fixtures.client.putProviderConnection).toHaveBeenCalledWith("agy", "google_oauth", "{\"token\":{}}");
	});

	it("shows the control plane's refusal and lets the person try again", async () => {
		fixtures.prepare.mockImplementation(async () => ({ port: 51234, run: vi.fn(async () => "the-code"), cancel: vi.fn() }));
		fixtures.client.exchangeAgyGoogleSignIn.mockRejectedValue(new Error("Orchestrator Cloud can't finish AGY sign-in right now."));
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-agy-login").props.onPress(); });
		await settle();
		expect(fixtures.client.putProviderConnection).not.toHaveBeenCalled();
		expect(row(tree, "cloud-agent-status").parent?.props.footer).toContain("Orchestrator Cloud can't finish AGY sign-in right now.");
		expect(row(tree, "cloud-agent-method-agy-login").props.disabled).toBe(false);
	});

	// The listener couldn't start (port taken, say) and agy has no code to fall
	// back to: the page says so and lets the person try again.
	it("re-enables Sign in with Google when the listener can't start", async () => {
		fixtures.prepare.mockImplementation(async () => { throw new BrowserSignInUnavailable("The port is taken.", "port-busy"); });
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-agy-login").props.onPress(); });
		await settle();
		const signIn = row(tree, "cloud-agent-method-agy-login");
		expect(signIn.props.disabled).toBe(false);
		expect(signIn.props.loading).toBe(false);
		expect(row(tree, "cloud-agent-status").parent?.props.footer).toBe("Google sign-in couldn't start on this phone. Try again.");
	});

	it("offers signing in again when a saved Google sign-in stopped working", async () => {
		fixtures.connections = [{ id: "c1", provider: "agy", label: "default", config: { credentialType: "google_oauth" }, validationState: "invalid", createdAt: "", updatedAt: "" }];
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(row(tree, "cloud-agent-status").props.value).toBe("Sign in again");
		expect(row(tree, "cloud-agent-status").parent?.props.footer).toBe("The saved credential stopped working. Connect it again below.");
		expect(row(tree, "cloud-agent-method-agy-login").props.label).toBe("Sign in with Google");
	});
});

describe("Cloud coding agent: Grok", () => {
	let tree: ReactTestRenderer;
	const saved = { id: "c1", provider: "grok", label: "default", config: { credentialType: "api_key" }, validationState: "valid", createdAt: "", updatedAt: "" };
	const has = (testID: string) => tree.root.findAll((node) => node.props.testID === testID).length > 0;

	beforeEach(() => {
		fixtures.agent = "grok";
		fixtures.connections = [];
		fixtures.chatHarnesses = ["codex", "grok"];
		fixtures.client.putProviderConnection.mockReset().mockResolvedValue({ providerConnection: { validationState: "valid" } });
	});
	afterEach(() => {
		act(() => tree?.unmount());
		fixtures.agent = "codex";
		fixtures.connections = [];
		fixtures.chatHarnesses = ["claude-code", "codex", "cursor", "agy"];
	});

	it("saves a pasted Grok Build API key", async () => {
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-grok-api-key").props.onPress(); });
		await act(async () => { row(tree, "cloud-agent-secret").props.onChangeText(" grok_key "); });
		await act(async () => { row(tree, "cloud-agent-secret").props.onSubmitEditing(); });
		await settle();
		expect(fixtures.client.putProviderConnection).toHaveBeenCalledWith("grok", "api_key", "grok_key");
	});

	it("only lets a saved login be removed once Cloud stops offering Grok", async () => {
		fixtures.chatHarnesses = ["codex"];
		fixtures.connections = [saved];
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(row(tree, "cloud-agent-status").props.value).toBe("Unavailable");
		expect(has("cloud-agent-method-grok-api-key")).toBe(false);
		expect(has("cloud-agent-disconnect")).toBe(true);
	});

	it("closes an open key form, saving nothing, when Cloud stops offering Grok", async () => {
		fixtures.connections = [saved];
		await act(async () => { tree = create(<CloudAgentScreen />); });
		await act(async () => { row(tree, "cloud-agent-method-grok-api-key").props.onPress(); });
		await act(async () => { row(tree, "cloud-agent-secret").props.onChangeText("grok_key"); });
		fixtures.chatHarnesses = ["codex"];
		await act(async () => { tree.update(<CloudAgentScreen />); });
		expect(has("cloud-agent-secret")).toBe(false);
		expect(has("cloud-agent-submit")).toBe(false);
		expect(row(tree, "cloud-agent-status").props.value).toBe("Unavailable");
		expect(fixtures.client.putProviderConnection).not.toHaveBeenCalled();
	});

	it("opens no login page for Grok where Cloud doesn't offer it", async () => {
		fixtures.chatHarnesses = ["codex"];
		await act(async () => { tree = create(<CloudAgentScreen />); });
		expect(has("cloud-agent-form")).toBe(false);
	});
});
