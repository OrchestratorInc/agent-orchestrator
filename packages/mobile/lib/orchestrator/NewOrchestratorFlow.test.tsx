import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cloneOntoMachine = vi.hoisted(() => vi.fn());
const gitHub = vi.hoisted(() => ({
	signedIn: true, loading: false, pending: false, connected: true, awaiting: [], connecting: false, retry: vi.fn(), connect: vi.fn(), error: undefined,
	repos: ["acme/api", "acme/web", "globex/api", "globex/docs"].map((fullName) => ({ githubRepositoryId: `gh_${fullName}`, fullName, name: fullName.split("/")[1], htmlUrl: `https://github.com/${fullName}` })),
}));
vi.mock("../api", () => ({ ApiError: class ApiError extends Error {} }));
vi.mock("./cloneRepo", () => ({ cloneOntoMachine }));
vi.mock("./useGitHubRepoSource", () => ({ useGitHubRepoSource: () => gitHub }));
vi.mock("../cloud/newProject", () => ({}));
vi.mock("../localProject/api", () => ({ listDirectories: async () => ({ entries: [{ name: "docs", path: "/home/docs", gitRepo: true }] }) }));
vi.mock("../localProject/useGitHubRepositories", () => ({ cloneUrlFor: (repo: { htmlUrl: string }) => `${repo.htmlUrl}.git` }));
vi.mock("../localProject/recentFolders", () => ({ loadProjectPlaces: async () => ({ recent: [] }), parentFolder: (path: string) => path }));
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

import { NewOrchestratorFlow, type OrchestratorPlace } from "./NewOrchestratorFlow";

const fakeBackend = (cloud: boolean) => ({
	cloud, create: vi.fn(async () => "p1"), refused: vi.fn(() => false), listProjects: vi.fn(async () => [] as never[]), saveIdentity: vi.fn(), listRepos: vi.fn(),
	addRepo: vi.fn(async (_projectId: string, _source: string) => {}), removeRepo: vi.fn(), listRoutines: vi.fn(), setRoutinePaused: vi.fn(),
	ensureChat: vi.fn(async () => ({ state: "ready", sessionId: "s1" }) as never),
});

let tree: ReactTestRenderer;
const press = (testID: string) => act(async () => { tree.root.find((node) => typeof node.type === "string" && node.props.testID === testID).props.onPress(); });
const button = (title: string | RegExp) => tree.root.find((node) => (node.type as unknown) === "Button" && (typeof title === "string" ? node.props.title === title : title.test(node.props.title)));
const tap = (title: string | RegExp) => act(async () => { button(title).props.onPress(); });
const texts = () => tree.root.findAll((node) => (node.type as unknown) === "Text").flatMap((node) => node.children).filter((child) => typeof child === "string");

describe("NewOrchestratorFlow", () => {
	const mac = fakeBackend(false);
	const cloud = fakeBackend(true);
	const onCreated = vi.fn();
	const places: OrchestratorPlace[] = [
		{ id: "mac", label: "Mac", backend: mac, config: { host: "mac" } as never, connected: true, projects: [{ id: "x", name: "PR Reviewer" }] as never },
		{ id: "cloud", label: "Cloud", backend: cloud, connected: true, projects: [] },
	];
	const toRepos = async () => {
		await act(async () => { tree = create(<NewOrchestratorFlow places={places} initialPlaceId="mac" onCreated={onCreated} onSetUpFailed={vi.fn()} />); });
		await press("objective-qa-engineer");
		await tap("Next");
	};
	beforeEach(() => {
		vi.clearAllMocks();
		cloneOntoMachine.mockResolvedValue("/ao/api");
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
		await press("new-orchestrator-place-cloud");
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
		expect(onCreated).toHaveBeenCalledWith("cloud", "p1", "s1");
	});

	it("takes Cloud repos from any account but not two of one name, and starts its repos over when the place changes", async () => {
		await toRepos();
		await press("repo-docs");
		await press("new-orchestrator-place-cloud");
		await press("github-repo-acme/api");
		expect(tree.root.find((node) => typeof node.type === "string" && node.props.testID === "github-repo-globex/api").props.disabled).toBe(true);
		expect(tree.root.find((node) => typeof node.type === "string" && node.props.testID === "github-repo-globex/docs").props.disabled).toBe(false);
		await press("new-orchestrator-place-mac");
		await tap("Add repos later");
		expect(mac.addRepo).not.toHaveBeenCalled();
	});
});
