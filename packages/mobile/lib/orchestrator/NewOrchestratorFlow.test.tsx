import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cloneOntoMachine = vi.hoisted(() => vi.fn());
const gitHub = vi.hoisted(() => ({
	signedIn: true, loading: false, pending: false, connected: true, awaiting: [], connecting: false, retry: vi.fn(), connect: vi.fn(), error: undefined,
	repos: ["acme/api", "acme/web", "globex/api", "globex/docs"].map((fullName) => ({ githubRepositoryId: `gh_${fullName}`, fullName, name: fullName.split("/")[1], htmlUrl: `https://github.com/${fullName}` })),
}));
const machineAgents = vi.hoisted(() => ({
	getAgents: vi.fn(async () => {
		const agents = [{ id: "claude-code", label: "Claude Code" }, { id: "codex", label: "Codex" }];
		return { supported: agents, installed: agents, authorized: agents };
	}),
	getSettings: vi.fn(async () => ({ chatHarnesses: ["claude-code", "codex"], standaloneDefault: { agent: "claude-code", model: "opus" } })),
	getChatPermissionModes: vi.fn(async () => new Map()), getAgentModels: vi.fn(async () => ({ models: [] })),
}));
vi.mock("../api", () => ({ ApiError: class ApiError extends Error {}, ...machineAgents }));
vi.mock("../agentError", () => ({ agentErrorCopy: () => "failed" }));
vi.mock("../AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("../effort-slider-host", () => ({ EffortSliderGauge: "EffortSliderGauge", EffortSliderHost: "EffortSliderHost" }));
vi.mock("../sheetResult", () => ({ agentSheetRoute: (opts: object) => opts, modelSheetRoute: (opts: object) => opts }));
vi.mock("./cloneRepo", () => ({ cloneOntoMachine }));
vi.mock("./useGitHubRepoSource", () => ({ useGitHubRepoSource: () => gitHub }));
vi.mock("../cloud/newProject", () => ({}));
vi.mock("../localProject/api", () => ({ listDirectories: async () => ({ entries: [{ name: "docs", path: "/home/docs", gitRepo: true }] }) }));
vi.mock("../localProject/useGitHubRepositories", () => ({ cloneUrlFor: (repo: { htmlUrl: string }) => `${repo.htmlUrl}.git` }));
vi.mock("../localProject/recentFolders", () => ({ loadProjectPlaces: async () => ({ recent: [] }), parentFolder: (path: string) => path }));
const push = vi.hoisted(() => vi.fn());
vi.mock("expo-router", () => ({ useRouter: () => ({ push }) }));
const connected = vi.hoisted(() => (...agents: string[]) => agents.map((provider) => ({ id: provider, provider, label: "default", validationState: "valid" })));
const cloudModels = vi.hoisted(() => ({ source: "worker", models: [{ id: "fast", displayName: "Fast", default: true, efforts: ["low", "high"], defaultEffort: "high" }, { id: "deep", displayName: "Deep", default: false, efforts: ["low", "high"], defaultEffort: "high" }] }));
const account = vi.hoisted(() => ({
	signIn: vi.fn(), refresh: vi.fn(async () => {}), refreshConnections: vi.fn(async () => {}), org: { id: "org" }, connectionsLoaded: true,
	connections: [] as { id: string; provider: string; label: string; validationState: string }[], chatHarnesses: [] as string[],
	client: { listAgentModels: vi.fn(async () => cloudModels) },
}));
vi.mock("../cloud/CloudProvider", () => ({ useCloud: () => account }));
vi.mock("../useSignInAction", () => ({ useSignInAction: (signIn: () => void, title: string) => ({ title, loading: false, onPress: signIn }) }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../segmented-control", () => ({ SegmentedControl: "SegmentedControl" }));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: "MenuView" }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("../chat/SettingUpComposer", () => ({ SettingUpComposer: () => null }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAwareScrollView: "KeyboardAwareScrollView" }));
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", TextInput: "TextInput", ScrollView: "ScrollView", StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Platform: { OS: "ios", select: (o: Record<string, unknown>) => o.ios } }));
vi.mock("./LiveOrchestratorFace", () => ({ LiveOrchestratorFace: "LiveOrchestratorFace" }));
vi.mock("./OrchestratorFace", () => ({ OrchestratorFace: "OrchestratorFace" }));
vi.mock("./WorkingOrchestratorFace", () => ({ WorkingOrchestratorFace: "WorkingOrchestratorFace" }));
vi.mock("./LookPicker", () => ({ LookPicker: "LookPicker" }));
vi.mock("../haptics", () => ({ haptics: { select: vi.fn(), error: vi.fn(), tap: vi.fn(), success: vi.fn() } }));
vi.mock("../ui", async () => {
	const { createElement } = await import("react");
	return { Button: (props: object) => createElement("Button", props) };
});
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../connectionError", () => ({ userFacingError: (cause: unknown) => (cause instanceof Error ? cause.message : "failed") }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemeState: () => ({ theme, scheme: "dark" }), useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});

import { CLOUD_HOST_ID } from "../cloud/mapping";
import type { CloudReadiness } from "./CloudGate";
import { NewOrchestratorFlow, type OrchestratorPlace } from "./NewOrchestratorFlow";

const fakeBackend = (cloud: boolean) => ({
	cloud, objectiveRules: true, create: vi.fn(async () => "p1"), refused: vi.fn(() => false), listProjects: vi.fn(async () => [] as never[]), saveIdentity: vi.fn(), listRepos: vi.fn(),
	addRepo: vi.fn(async (_projectId: string, _source: string) => {}), removeRepo: vi.fn(), listRoutines: vi.fn(), setRoutinePaused: vi.fn(),
	ensureChat: vi.fn(async () => ({ state: "ready", sessionId: "s1" }) as never),
});

let tree: ReactTestRenderer;
const press = (testID: string) => act(async () => { tree.root.find((node) => typeof node.type === "string" && node.props.testID === testID).props.onPress(); });
const pickPlace = (place: string) => act(async () => { tree.root.find((node) => (node.type as unknown) === "SegmentedControl").props.onChange(place); });
const button = (title: string | RegExp) => tree.root.find((node) => (node.type as unknown) === "Button" && (typeof title === "string" ? node.props.title === title : title.test(node.props.title)));
const tap = (title: string | RegExp) => act(async () => { button(title).props.onPress(); });
const row = (setting: "agent" | "model") => tree.root.find((node) => typeof node.type === "string" && node.props.testID === `orchestrator-${setting}`).props.accessibilityLabel;
const texts = () => tree.root.findAll((node) => (node.type as unknown) === "Text").flatMap((node) => node.children).filter((child) => typeof child === "string");

describe("NewOrchestratorFlow", () => {
	const mac = fakeBackend(false);
	const cloud = fakeBackend(true);
	const onCreated = vi.fn();
	const places: OrchestratorPlace[] = [
		{ id: "mac", label: "Mac", backend: mac, config: { host: "mac" } as never, connected: true, projects: [{ id: "x", name: "PR Reviewer" }] as never },
		{ id: CLOUD_HOST_ID, label: "Cloud", backend: cloud, connected: true, projects: [] },
	];
	const flow = (at: readonly OrchestratorPlace[], cloudReadiness: CloudReadiness, offline: { id: string; label: string }[] = []) => (
		<NewOrchestratorFlow places={at} offline={offline} cloudReadiness={cloudReadiness} initialPlaceId="mac" onCreated={onCreated} onSetUpFailed={vi.fn()} />
	);
	const toRepos = async (at = places, cloudReadiness: CloudReadiness = "ready", offline: { id: string; label: string }[] = []) => {
		await act(async () => { tree = create(flow(at, cloudReadiness, offline)); });
		await press("objective-qa-engineer");
		await tap("Next");
	};
	beforeEach(() => {
		vi.clearAllMocks();
		cloneOntoMachine.mockResolvedValue("/ao/api");
		account.connections = connected("claude-code", "codex", "agy");
		account.chatHarnesses = [];
	});

	it("clones what was picked from GitHub, then makes the orchestrator with those and the folders ticked", async () => {
		await toRepos();
		await press("repo-docs");
		await press("repo-from-github");
		await press("github-repo-acme/api");
		expect(texts()).not.toContain("/home/docs");
		await tap(/^Create/);
		expect(mac.create).toHaveBeenCalledWith(expect.objectContaining({ name: "QA Engineer", objectiveTemplate: "qa-engineer" }));
		expect(mac.addRepo.mock.calls).toEqual([["p1", "/home/docs"], ["p1", "/ao/api"]]);
		expect(onCreated).toHaveBeenCalledWith("mac", "p1", "s1");
	});

	it("makes it on the agent picked, each place keeping its own", async () => {
		const mini = fakeBackend(false);
		await toRepos([places[0], { ...places[0], id: "mini", label: "Mini", backend: mini }, places[1]]);
		await press("orchestrator-agent");
		await act(async () => { push.mock.lastCall![0].onSelect("codex"); });
		const menu = () => tree.root.find((node) => (node.type as unknown) === "MenuView").props;
		await act(async () => { menu().onPressAction({ nativeEvent: { event: "mini" } }); });
		await tap(/^Add repos later/);
		expect(mini.create).toHaveBeenCalledWith(expect.objectContaining({ agent: { id: "claude-code", model: "opus" } }));

		await toRepos();
		await press("orchestrator-agent");
		await act(async () => { push.mock.lastCall![0].onSelect("codex"); });
		await pickPlace("cloud");
		await press("orchestrator-agent");
		expect(push.mock.lastCall![0].hostId).toBe(CLOUD_HOST_ID);
		await act(async () => { push.mock.lastCall![0].onSelect("agy"); });
		await pickPlace("machines");
		expect(row("agent")).toBe("Agent: Codex");
		await pickPlace("cloud");
		expect(row("agent")).toBe("Agent: AGY");
		await tap(/^Add repos later/);
		expect(cloud.create).toHaveBeenCalledWith(expect.objectContaining({ agent: { id: "agy" } }));

		await toRepos();
		await press("orchestrator-agent");
		await act(async () => { push.mock.lastCall![0].onSelect("codex"); });
		await tap(/^Add repos later/);
		expect(mac.create).toHaveBeenCalledWith(expect.objectContaining({ agent: { id: "codex" } }));
	});

	it("starts Cloud on the desktop's default agent, and sends the model with the level shown for it", async () => {
		await toRepos();
		await pickPlace("cloud");
		expect([row("agent"), row("model")]).toEqual(["Agent: Codex", "Model: Default model"]);
		expect(texts()).toContain("Default");
		await press("orchestrator-model");
		await act(async () => { push.mock.lastCall![0].onSelect("deep"); });
		expect([row("model"), texts().includes("High")]).toEqual(["Model: Deep", true]);
		await tap(/^Add repos later/);
		expect(cloud.create).toHaveBeenCalledWith(expect.objectContaining({ agent: { id: "codex", model: "deep", effort: "high" } }));
	});

	it("reads Cloud's agents again on every return to it, and makes nothing until they are in", async () => {
		await toRepos();
		await pickPlace("cloud");
		await pickPlace("machines");
		let read = () => {};
		account.refreshConnections.mockImplementationOnce(() => new Promise<void>((resolve) => { read = resolve; }));
		await pickPlace("cloud");
		expect(row("agent")).toBe("Agent: Codex");
		expect(button("Add repos later").props.disabled).toBe(true);
		await act(async () => { read(); });
		expect(button("Add repos later").props.disabled).toBe(false);
	});

	it("sends no level when Cloud names its default model but not the level it starts at", async () => {
		account.connections = connected("claude-code");
		account.client.listAgentModels.mockResolvedValueOnce({ source: "worker", newSessionDefault: { model: "fast" }, models: [{ id: "fast", displayName: "Fast", default: true, efforts: ["low", "high"] }] } as never);
		await toRepos();
		await pickPlace("cloud");
		expect(texts()).toContain("Default");
		await tap(/^Add repos later/);
		expect(cloud.create).toHaveBeenCalledWith(expect.objectContaining({ agent: { id: "claude-code" } }));
	});

	it("reads the models again once one is picked, when the first read failed", async () => {
		account.connections = connected("cursor");
		account.client.listAgentModels.mockRejectedValueOnce(new Error("offline"));
		await toRepos();
		await pickPlace("cloud");
		expect(texts()).not.toContain("Effort");
		await press("orchestrator-model");
		await act(async () => { push.mock.lastCall![0].onSelect("deep"); });
		expect([row("model"), texts().includes("Effort")]).toEqual(["Model: Deep", true]);
	});

	it("leaves the model and level to Cloud when neither is picked", async () => {
		await toRepos();
		await pickPlace("cloud");
		await tap(/^Add repos later/);
		expect(cloud.create).toHaveBeenCalledWith(expect.objectContaining({ agent: { id: "codex" } }));
	});

	it("never swaps an agent that Cloud lost for another: it asks for one", async () => {
		await toRepos();
		await pickPlace("cloud");
		account.connections = connected("claude-code", "agy");
		await act(async () => { tree.update(flow(places, "ready")); });
		expect(row("agent")).toBe("Agent: Choose an agent");
		expect(texts().join(" ")).toContain("Codex isn't available in Cloud any more.");
		expect(button("Add repos later").props.disabled).toBe(true);
		await press("orchestrator-agent");
		await act(async () => { push.mock.lastCall![0].onSelect("claude-code"); });
		await tap("Add repos later");
		expect(cloud.create).toHaveBeenCalledWith(expect.objectContaining({ agent: { id: "claude-code" } }));
	});

	it("waits for Cloud's agents before it can make one, and offers only those with a Chat there", async () => {
		let read = () => {};
		account.refreshConnections.mockImplementationOnce(() => new Promise<void>((resolve) => { read = resolve; }));
		account.chatHarnesses = ["claude-code", "agy"];
		await toRepos();
		await pickPlace("cloud");
		expect(row("agent")).toBe("Agent: Loading…");
		expect(button("Add repos later").props.disabled).toBe(true);
		await act(async () => { read(); });
		expect(row("agent")).toBe("Agent: Claude Code");
		expect(button("Add repos later").props.disabled).toBe(false);
	});

	it("makes nothing when a clone fails", async () => {
		cloneOntoMachine.mockRejectedValue(new Error("No access"));
		await toRepos();
		await press("repo-from-github");
		await press("github-repo-acme/api");
		await tap(/^Create/);
		expect(mac.create).not.toHaveBeenCalled();
		expect(texts()).toContain("No access");
	});

	it("adds only the repos that failed when tried again, to the orchestrator already made", async () => {
		await toRepos();
		await pickPlace("cloud");
		await press("github-repo-acme/api");
		await press("github-repo-acme/web");
		cloud.addRepo.mockRejectedValueOnce(new Error("Not granted"));
		await tap(/^Create/);
		expect(cloud.addRepo).toHaveBeenCalledTimes(2);
		expect(texts()).toContain("api: Not granted");
		expect(button("Back").props.disabled).toBe(true);
		await tap("Try again");
		expect(cloud.create).toHaveBeenCalledTimes(1);
		expect(cloud.addRepo.mock.calls.slice(2)).toEqual([["p1", "gh_acme/api"]]);
		expect(cloneOntoMachine).not.toHaveBeenCalled();
		expect(onCreated).toHaveBeenCalledWith(CLOUD_HOST_ID, "p1", "s1");
	});

	it("takes Cloud repos from any account but not two of one name, and keeps each place's picks to itself", async () => {
		await toRepos();
		await press("repo-docs");
		await pickPlace("cloud");
		await press("github-repo-acme/api");
		expect(tree.root.find((node) => typeof node.type === "string" && node.props.testID === "github-repo-globex/api").props.disabled).toBe(true);
		expect(tree.root.find((node) => typeof node.type === "string" && node.props.testID === "github-repo-globex/docs").props.disabled).toBe(false);
		await pickPlace("machines");
		await tap(/^Create/);
		expect(mac.addRepo.mock.calls).toEqual([["p1", "/home/docs"]]);
	});

	it("offers Cloud while signed out, and picks up with its repos once signed in", async () => {
		await toRepos([places[0]], "signIn");
		await press("repo-docs");
		await pickPlace("cloud");
		expect(button("Add repos later").props.disabled).toBe(true);
		await tap("Sign in to Orchestrator");
		expect(account.signIn).toHaveBeenCalled();
		await act(async () => { tree.update(flow(places, "ready")); });
		await press("github-repo-acme/api");
		await tap(/^Create/);
		expect(cloud.addRepo.mock.calls).toEqual([["p1", "gh_acme/api"]]);
		expect(mac.create).not.toHaveBeenCalled();
	});

	it("says when the plan has no orchestrators, and asks again when Cloud couldn't be reached", async () => {
		await toRepos([places[0]], "plan");
		await pickPlace("cloud");
		expect(texts().join(" ")).toContain("plan doesn't include orchestrators");
		await act(async () => { tree.update(flow([places[0]], "failed")); });
		await tap("Try again");
		expect(account.refresh).toHaveBeenCalled();
	});

	it("asks for a coding agent before Cloud can make one that has none to run on, keeping what was picked", async () => {
		await toRepos(places, "agent");
		await pickPlace("cloud");
		expect(texts().join(" ")).toContain("Connect a coding agent");
		expect(button("Add repos later").props.disabled).toBe(true);
		await tap("Connect an agent");
		expect(push).toHaveBeenCalledWith("/settings/cloud");
		await act(async () => { tree.update(flow(places, "ready")); });
		await tap("Add repos later");
		expect(cloud.create).toHaveBeenCalledTimes(1);
	});

	it("lists every machine under the switch, those out of reach disabled, and goes back to the one picked", async () => {
		const studio = fakeBackend(false);
		await toRepos([places[0], { ...places[0], id: "studio", label: "Studio", backend: studio }, places[1]], "ready", [{ id: "mini", label: "Mini" }]);
		const menu = () => tree.root.find((node) => (node.type as unknown) === "MenuView");
		expect(menu().props.actions.map((item: { title: string; attributes: { disabled: boolean } }) => [item.title, item.attributes.disabled])).toEqual([["Mac", false], ["Studio", false], ["Mini", true]]);
		await act(async () => { menu().props.onPressAction({ nativeEvent: { event: "studio" } }); });
		await pickPlace("cloud");
		await pickPlace("machines");
		await tap("Add repos later");
		expect(studio.create).toHaveBeenCalled();
		expect(mac.create).not.toHaveBeenCalled();
	});
});
