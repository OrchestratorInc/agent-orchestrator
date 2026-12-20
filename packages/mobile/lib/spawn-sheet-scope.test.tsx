import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnComposerControlsProps } from "./spawn-composer-controls.types";

const CONFIG = { hostId: "host-a" };

const fixtures = vi.hoisted(() => ({
	controls: undefined as unknown,
	projectAgents: {} as Record<string, string>,
	projectModels: {} as Record<string, string>,
	agentModels: {} as Record<string, { id: string; label: string; isDefault?: boolean; efforts?: string[]; defaultEffort?: string }[]>,
	app: {} as Record<string, unknown>,
	spawn: vi.fn(),
	push: vi.fn(),
	cloud: undefined as object | undefined,
	theme: new Proxy({}, { get: () => "#000000" }),
}));

vi.mock("expo-router", () => ({
	useIsFocused: () => true,
	useLocalSearchParams: () => ({}),
	useRouter: () => ({ back: vi.fn(), canGoBack: () => true, push: fixtures.push, replace: vi.fn() }),
	useNavigation: () => ({ addListener: () => () => {}, isFocused: () => true, setOptions: vi.fn() }),
}));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn(), UIImagePickerPreferredAssetRepresentationMode: {} }));
vi.mock("expo-file-system", () => ({ File: class File {} }));
vi.mock("@expo/ui/community/bottom-sheet", () => ({ default: "BottomSheet", BottomSheetView: "BottomSheetView" }));
vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) =>
		React.createElement(name, props, children);
	return {
		AppState: { addEventListener: () => ({ remove: () => {} }) },
		InteractionManager: { runAfterInteractions: vi.fn() },
		Keyboard: { dismiss: vi.fn() },
		Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
		Pressable: host("Pressable"),
		StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
		Text: host("Text"),
		View: host("View"),
	};
});
vi.mock("react-native-reanimated", () => ({
	default: { View: "AnimatedView" },
	useAnimatedStyle: () => ({}),
}));
vi.mock("react-native-keyboard-controller", () => ({
	KeyboardAvoidingView: "KeyboardAvoidingView",
	KeyboardStickyView: "KeyboardStickyView",
	useKeyboardState: (select: (state: { height: number }) => number) => select({ height: 0 }),
	useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
}));
vi.mock("./chat/useChatKeyboard", () => ({
	useChatKeyboard: () => ({ restingInset: 0, dockRiseOverride: undefined, rootStyle: {}, behavior: "padding", keyboardVerticalOffset: 0 }),
}));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("./viewMachine", () => ({ viewMachine: () => ({ machine: undefined }) }));
vi.mock("expo-router/react-navigation", () => ({ usePreventRemove: () => () => {} }));
vi.mock("./experiments/store", () => ({ useExperiment: () => false }));
vi.mock("./incomingShare", () => ({ handOnShare: vi.fn(), onShareHanded: () => () => {}, takeHandedShare: () => null }));
vi.mock("./cloud/useCloudPlanWatch", () => ({ useCloudPlanWatch: () => {} }));
vi.mock("./chat/composerDock", () => ({ useComposerDockRise: () => ({}) }));
vi.mock("./chat/FloatingComposerLayout", () => ({
	FloatingComposerLayout: ({ content, composer }: { content?: unknown; composer?: unknown }) => [content, composer],
}));
vi.mock("./useHeaderOverlap", () => ({ useGlassBarInset: () => 0 }));
vi.mock("./stackScreenOptions", () => ({ SYSTEM_GLASS_HEADER: false }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./icons", () => ({ Feather: "Feather" }));
vi.mock("./api", () => ({
	ApiError: class ApiError extends Error {},
	getAgents: vi.fn(async () => {
		const agents = [
			{ id: "claude-code", label: "Claude Code" },
			{ id: "codex", label: "Codex" },
			{ id: "cursor", label: "Cursor" },
		];
		return { supported: agents, installed: agents, authorized: agents };
	}),
	getSettings: vi.fn(async () => ({ chatHarnesses: ["claude-code", "codex", "cursor"] })),
	getProject: vi.fn(async (_config: unknown, id: string) => ({
		id,
		agent: fixtures.projectAgents[id],
		config: fixtures.projectModels[id] ? { worker: { agent: fixtures.projectAgents[id], agentConfig: { model: fixtures.projectModels[id] } } } : undefined,
	})),
	getAgentModels: vi.fn(async (_config: unknown, agentId: string) => ({
		agentId,
		selectionMode: "catalog",
		allowCustom: false,
		models: fixtures.agentModels[agentId] ?? [{ id: `${agentId}-large`, label: `${agentId} large` }],
	})),
}));
vi.mock("./haptics", () => ({ haptics: { error: vi.fn(), success: vi.fn() } }));
vi.mock("./RouteErrorBoundary", () => ({ SheetErrorBoundary: () => null }));
vi.mock("./spawn-attachment-row", () => ({ SpawnAttachmentRow: () => null }));
vi.mock("./spawn-prompt-input", () => ({ SpawnPromptInput: () => null }));
vi.mock("./spawn-composer-controls", () => ({
	SpawnComposerControls: (props: unknown) => {
		fixtures.controls = props;
		return null;
	},
}));
vi.mock("./store", () => ({ useApp: () => fixtures.app }));
vi.mock("./ThemeProvider", () => ({
	useTheme: () => fixtures.theme,
	useThemedStyles: (make: (theme: unknown) => unknown) => make(fixtures.theme),
}));
vi.mock("./ui", () => ({ Button: "Button" }));
// The header's glass pill and account button load native UI that can't run under node.
vi.mock("./headerPill", () => ({ PillHeaderFrame: ({ children }: { children?: unknown }) => children }));
vi.mock("./SpawnAccountButton", () => ({ SpawnAccountButton: () => null }));
vi.mock("./AccountUsageAvatar", () => ({ AccountUsageAvatar: () => null }));
// Only the suggestion overlay's context is used here; the composer's menus load native UI.
vi.mock("./spawn-composer", async () => ({ SpawnSuggestionHost: (await import("react")).createContext(null) }));
// The tray's image viewer pulls in react-native-gesture-handler, whose Flow
// source vitest doesn't transform; no attachment is added here.
vi.mock("./chat/ComposerAttachmentTray", () => ({ ComposerAttachmentTray: () => null }));
// Each test opens on the machine's active project, not the one a previous
// test started a task in.
vi.mock("./lastProject", () => ({ rememberLastProject: vi.fn(), useLastProject: () => ({ loaded: true, projectId: null }) }));
// Orchestrator Cloud is signed out unless a test signs in with fixtures.cloud.
// One state object, as the provider keeps, so effects keyed on its arrays settle.
const SIGNED_OUT = { org: null, client: {}, projects: [], projectsLoaded: false, connections: [], connectionsLoaded: false, chatHarnesses: [] };
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => fixtures.cloud ?? SIGNED_OUT }));
vi.mock("./voice/useVoiceInput", () => ({ useVoiceInput: () => ({ state: "idle", partial: "", mode: "dictate" }) }));
// No saved New task draft: each test opens on a fresh sheet. The draft's
// account and machine reads reach native stores that can't load under node.
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} } }));
vi.mock("./account", () => ({ loadAccount: async () => null }));
vi.mock("./hosts", () => ({ loadHosts: async () => [{ id: "host-a" }] }));

import SpawnModal from "../app/spawn";
import { NEW_CLOUD_PROJECT } from "./cloud/spawnSource";
import { STANDALONE_PROJECT } from "./projectFilter";

let renderer: ReactTestRenderer | undefined;

const controls = () => fixtures.controls as SpawnComposerControlsProps;
const listed = (...ids: string[]) => ids.map((id) => ({ id, name: id }));

function appWith(projects: { id: string; name: string }[]) {
	return {
		hostStates: [{ hostId: "host-a", name: "Alpha", connection: "open", config: CONFIG, projects, projectsKnown: true, loading: false }],
		activeProjectId: "ao",
		currentHostId: "host-a",
		configForHost: () => CONFIG,
		switchHost: vi.fn(),
		setActiveProject: vi.fn(),
		spawn: fixtures.spawn,
		configResolved: true,
		phoneNetwork: { connected: true, internet: true },
		refreshHost: vi.fn(),
	};
}

async function settled(change: () => void = () => {}) {
	await act(async () => {
		change();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function openSheet(projects = listed("ao", "scratch")) {
	fixtures.app = appWith(projects);
	await settled(() => {
		renderer = create(<SpawnModal />);
	});
}

async function startTask() {
	await settled(() => controls().onSpawn("Fix the build"));
	return fixtures.spawn.mock.calls.at(-1)?.[0] as { projectId?: string; harness?: string; model?: string; effort?: string };
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
	fixtures.projectAgents = {};
	fixtures.projectModels = {};
	fixtures.agentModels = {};
	fixtures.spawn.mockReset();
	fixtures.push.mockReset();
	fixtures.cloud = undefined;
	fixtures.spawn.mockResolvedValue({ id: "session-1", projectId: "ao" });
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("spawn sheet scope", () => {
	it("keeps the picked agent when Standalone is chosen", async () => {
		await openSheet();
		expect(controls().harness).toBe("claude-code");

		await settled(() => controls().onSelectHarness("codex"));
		await settled(() => controls().onSelectProject(STANDALONE_PROJECT));

		expect(controls().projectId).toBe(STANDALONE_PROJECT);
		expect(controls().harness).toBe("codex");
	});

	it("starts the task with the picked agent and model after toggling Standalone off and on", async () => {
		await openSheet();
		await settled(() => controls().onSelectHarness("codex"));
		await settled(() => controls().onSelectModel("codex-large"));

		await settled(() => controls().onSelectProject(STANDALONE_PROJECT));
		expect(controls().modelSelection).toBe("codex-large");
		await settled(() => controls().onSelectProject("scratch"));
		await settled(() => controls().onSelectProject(STANDALONE_PROJECT));

		expect(await startTask()).toMatchObject({ projectId: STANDALONE_PROJECT, harness: "codex", model: "codex-large" });
	});

	it("keeps a picked agent over the default of the project chosen next", async () => {
		fixtures.projectAgents = { scratch: "cursor" };
		await openSheet();
		await settled(() => controls().onSelectHarness("codex"));

		await settled(() => controls().onSelectProject("scratch"));

		expect(controls().harness).toBe("codex");
	});

	// The default agent can differ between scopes, and a model is only valid for
	// the agent it was picked under, so the pick holds that agent as well.
	it("keeps the agent a model was picked under when only the model was picked", async () => {
		fixtures.projectAgents = { ao: "codex" };
		await openSheet();
		expect(controls().harness).toBe("codex");
		await settled(() => controls().onSelectModel("codex-large"));

		await settled(() => controls().onSelectProject(STANDALONE_PROJECT));

		expect(await startTask()).toMatchObject({ harness: "codex", model: "codex-large" });
	});

	it("still follows each scope's default when nothing was picked", async () => {
		fixtures.projectAgents = { ao: "codex", scratch: "cursor" };
		await openSheet();
		expect(controls().harness).toBe("codex");

		await settled(() => controls().onSelectProject(STANDALONE_PROJECT));
		expect(controls().harness).toBe("claude-code");

		await settled(() => controls().onSelectProject("scratch"));
		expect(controls().harness).toBe("cursor");
		expect(await startTask()).toMatchObject({ projectId: "scratch", harness: "cursor", model: undefined });
	});

	// The agent menu picks an agent with one of its models, its default included,
	// so choosing the shown agent's default model still picks that agent.
	it("keeps an agent picked through its default model in the agent menu", async () => {
		fixtures.projectAgents = { ao: "codex" };
		await openSheet();
		expect(controls().harness).toBe("codex");
		await settled(() => controls().onSelectAgentModel("codex", "codex-large"));
		await settled(() => controls().onSelectAgentModel("codex", "__auto__"));

		await settled(() => controls().onSelectProject(STANDALONE_PROJECT));

		expect(controls().harness).toBe("codex");
		expect(await startTask()).toMatchObject({ projectId: STANDALONE_PROJECT, harness: "codex", model: undefined });
	});

	// A level belongs to the model it was picked for. With no model picked, the
	// next scope can run another default model, which starts at its own level.
	it("leaves Start enabled when the sheet returns to a project before the next one's models load", async () => {
		await openSheet();
		await settled(() => controls().onSelectHarness("codex"));
		expect(controls().disabled).toBe(false);
		const { getAgentModels } = await import("./api");
		vi.mocked(getAgentModels).mockImplementationOnce(() => new Promise(() => {}));

		await settled(() => controls().onSelectProject("scratch"));
		expect(controls().disabled).toBe(true);
		await settled(() => controls().onSelectProject("ao"));

		expect(controls().disabled).toBe(false);
		expect(await startTask()).toMatchObject({ projectId: "ao", harness: "codex" });
	});

	it("drops an effort picked for the old scope's default model", async () => {
		fixtures.projectAgents = { scratch: "codex" };
		fixtures.projectModels = { scratch: "codex-mini" };
		fixtures.agentModels = { codex: [
			{ id: "codex-large", label: "codex large", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
			{ id: "codex-mini", label: "codex mini", efforts: ["low", "medium", "high"], defaultEffort: "low" },
		] };
		await openSheet();
		await settled(() => controls().onSelectHarness("codex"));
		await settled(() => controls().onSelectEffort("high"));
		expect(controls().effortChoices.find((choice) => choice.selected)?.value).toBe("high");

		await settled(() => controls().onSelectProject("scratch"));

		expect(controls().harness).toBe("codex");
		expect(controls().effortChoices.find((choice) => choice.selected)?.value).toBe("low");
		expect(await startTask()).toMatchObject({ projectId: "scratch", harness: "codex", model: undefined, effort: undefined });
	});

	it("keeps an effort picked for a picked model, which moves with it", async () => {
		fixtures.projectAgents = { scratch: "codex" };
		fixtures.projectModels = { scratch: "codex-mini" };
		fixtures.agentModels = { codex: [
			{ id: "codex-large", label: "codex large", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
			{ id: "codex-mini", label: "codex mini", efforts: ["low", "medium", "high"], defaultEffort: "low" },
		] };
		await openSheet();
		await settled(() => controls().onSelectAgentModel("codex", "codex-large"));
		await settled(() => controls().onSelectEffort("high"));

		await settled(() => controls().onSelectProject("scratch"));

		expect(await startTask()).toMatchObject({ projectId: "scratch", harness: "codex", model: "codex-large", effort: "high" });
	});

	// The sheet moved itself here, onto a project nothing was picked for (#5058).
	it("does not carry picks onto the project the sheet re-seeds to after a delete", async () => {
		fixtures.projectAgents = { scratch: "cursor" };
		await openSheet();
		expect(controls().projectId).toBe("ao");
		await settled(() => controls().onSelectHarness("codex"));
		await settled(() => controls().onSelectModel("codex-large"));

		fixtures.app = appWith(listed("scratch"));
		await settled(() => renderer?.update(<SpawnModal />));

		expect(controls().projectId).toBe("scratch");
		expect(await startTask()).toMatchObject({ projectId: "scratch", harness: "cursor", model: undefined });
	});

	it("opens the new cloud project sheet from the project menu and stays on its project", async () => {
		// Signed in to Cloud with no machine connected, so the sheet opens on Cloud.
		const projects = [{ id: "web", name: "web", displayName: "web", config: {} }];
		fixtures.cloud = { ...SIGNED_OUT, projects, projectsLoaded: true, connectionsLoaded: true };
		fixtures.app = { ...appWith([]), hostStates: [], cloud: { projects } };
		await settled(() => {
			renderer = create(<SpawnModal />);
		});
		expect(controls().projectId).toBe("web");

		await settled(() => controls().onSelectProject(NEW_CLOUD_PROJECT));

		expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/cloud/new-project", params: { placement: "cloud" } });
		expect(controls().projectId).toBe("web");
	});
});
