import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({ cloud: false, create: vi.fn(), refused: vi.fn(), listProjects: vi.fn(), ensureChat: vi.fn(), saveIdentity: vi.fn(), listRepos: vi.fn(), addRepo: vi.fn(), removeRepo: vi.fn(), listRoutines: vi.fn(), setRoutinePaused: vi.fn() }));
const cloneOntoMachine = vi.hoisted(() => vi.fn());
const gitHub = vi.hoisted(() => ({ signedIn: true, loading: false, connected: true, awaiting: [], connecting: false, retry: vi.fn(), connect: vi.fn(), error: undefined, repos: [{ githubRepositoryId: "gh_1", fullName: "acme/api", name: "api", htmlUrl: "https://github.com/acme/api" }] }));
const alert = vi.hoisted(() => vi.fn());
const listDirectories = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({ ApiError: class ApiError extends Error {} }));
vi.mock("./cloneRepo", () => ({ cloneOntoMachine }));
vi.mock("./useGitHubRepoSource", () => ({ useGitHubRepoSource: () => gitHub }));
vi.mock("../cloud/newProject", () => ({}));
vi.mock("../localProject/useGitHubRepositories", () => ({ cloneUrlFor: (repo: { htmlUrl: string }) => `${repo.htmlUrl}.git` }));
vi.mock("../localProject/api", () => ({ listDirectories }));
vi.mock("@expo/ui", () => ({ Switch: "Switch" }));
vi.mock("../native-host", () => ({ InlineHost: "InlineHost" }));
vi.mock("../chat/elicitation-native-controls", () => ({ switchModifiers: [] }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => true }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAwareScrollView: "KeyboardAwareScrollView" }));
vi.mock("react-native", () => ({ Alert: { alert }, Pressable: "Pressable", Text: "Text", View: "View", TextInput: "TextInput", ScrollView: "ScrollView", ActivityIndicator: "ActivityIndicator", StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, flatten: (style: unknown) => style }, Platform: { OS: "ios", select: (o: Record<string, unknown>) => o.ios } }));
vi.mock("react-native-svg", () => ({ default: "Svg", G: "G", Path: "Path", Rect: "Rect", Ellipse: "Ellipse", Circle: "Circle" }));
vi.mock("./LiveOrchestratorFace", () => ({ LiveOrchestratorFace: "LiveOrchestratorFace" }));
vi.mock("../haptics", () => ({ haptics: { select: vi.fn(), error: vi.fn(), tap: vi.fn(), success: vi.fn() } }));
vi.mock("../ui", async () => {
	const { createElement } = await import("react");
	return { Button: ({ title, onPress }: { title: string; onPress(): void }) => createElement("Button", { title, onPress }) };
});
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../connectionError", () => ({ userFacingError: (cause: unknown) => (cause instanceof Error ? cause.message : "failed") }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemeState: () => ({ theme, scheme: "dark" }), useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});
vi.mock("../theme", () => ({ statusVisual: () => ({ label: "Working", color: "#0f0" }) }));

import { OrchestratorDetails } from "./OrchestratorDetails";

async function render(element: React.ReactElement): Promise<ReactTestRenderer> {
	let renderer!: ReactTestRenderer;
	await act(async () => { renderer = create(element); });
	return renderer;
}

const presentation = { kind: "orchestrator" as const, name: "Release Captain", look: "orange.drummer", character: "drummer" as const, objective: "Ship it." };
const props = (extra = {}) => ({
	backend, config: {} as never, projectId: "release", presentation, machineName: "Mac", projects: [{ id: "site", name: "site", path: "/repos/site" }] as never, workers: [{ id: "w-1", displayName: "Fix flaky test", status: "working" }] as never,
	onSaved: vi.fn(), onOpenChat: vi.fn(), onOpenWorker: vi.fn(), ...extra,
});
const texts = (tree: ReactTestRenderer) => tree.root.findAll((node) => node.type === ("Text" as never)).flatMap((node) => node.children).filter((child) => typeof child === "string");

describe("OrchestratorDetails", () => {
	beforeEach(() => {
		for (const mock of [...Object.values(backend), alert, listDirectories, cloneOntoMachine]) if (typeof mock === "function") mock.mockReset();
		listDirectories.mockResolvedValue({ entries: [] });
		backend.listRepos.mockResolvedValue([{ name: "release-app", source: "/repos/release-app", fixed: true }]);
		backend.listRoutines.mockResolvedValue([]);
	});

	it("lists its workers and repos", async () => {
		const p = props();
		const tree = await render(<OrchestratorDetails {...p} />);
		expect(texts(tree)).toEqual(expect.arrayContaining(["Fix flaky test", "release-app", "Workers · 1"]));
		expect(texts(tree)).not.toContain("/repos/release-app");
		act(() => tree.root.findByProps({ testID: "details-worker-w-1" }).props.onPress());
		expect(p.onOpenWorker).toHaveBeenCalledWith(expect.objectContaining({ id: "w-1" }));
	});

	it("saves a new look at once, and puts the old one back when the save fails", async () => {
		backend.saveIdentity.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Offline"));
		const p = props();
		const tree = await render(<OrchestratorDetails {...p} />);
		await act(async () => tree.root.findByProps({ testID: "details-face" }).props.onPress());
		await act(async () => tree.root.findByProps({ testID: "look-color-teal" }).props.onPress());
		expect(backend.saveIdentity).toHaveBeenLastCalledWith("release", { color: "teal.drummer" });
		expect(p.onSaved).toHaveBeenCalledOnce();
		await act(async () => tree.root.findByProps({ testID: "look-color-pink" }).props.onPress());
		expect(tree.root.findByProps({ testID: "look-color-teal" }).props.accessibilityState.checked).toBe(true);
		expect(texts(tree)).toContain("Offline");
	});

	it("renames on submit, and keeps the name when the field is cleared", async () => {
		backend.saveIdentity.mockResolvedValue(undefined);
		const tree = await render(<OrchestratorDetails {...props()} />);
		const field = () => tree.root.findByProps({ testID: "details-name" });
		act(() => field().props.onChangeText("  "));
		await act(async () => field().props.onSubmitEditing());
		expect(backend.saveIdentity).not.toHaveBeenCalled();
		expect(field().props.value).toBe("Release Captain");
		act(() => field().props.onChangeText("Ship Captain"));
		await act(async () => field().props.onSubmitEditing());
		expect(backend.saveIdentity).toHaveBeenCalledWith("release", { name: "Ship Captain" });
	});

	it("adds one of the machine's folders, and removes only a repo that was added", async () => {
		listDirectories.mockResolvedValue({ entries: [{ name: "docs", path: "/home/docs", gitRepo: true }, { name: "release-app", path: "/repos/release-app/", gitRepo: true }] });
		backend.addRepo.mockResolvedValue(undefined);
		const tree = await render(<OrchestratorDetails {...props()} />);
		await act(async () => tree.root.findByProps({ testID: "details-repo-add" }).props.onPress());
		expect(tree.root.findAll((node) => typeof node.type === "string" && String(node.props.testID).startsWith("details-repo-pick-")).map((node) => node.props.testID)).toEqual(["details-repo-pick-site", "details-repo-pick-docs"]);
		backend.listRepos.mockResolvedValue([{ name: "release-app", source: "/repos/release-app", fixed: true }, { name: "docs", source: "/home/docs", fixed: false }]);
		await act(async () => tree.root.findByProps({ testID: "details-repo-pick-docs" }).props.onPress());
		expect(backend.addRepo).toHaveBeenCalledWith("release", "/home/docs");
		expect(tree.root.findAllByProps({ testID: "details-repo-remove-release-app" })).toHaveLength(0);
		act(() => tree.root.findByProps({ testID: "details-repo-remove-docs" }).props.onPress());
		expect(backend.removeRepo).not.toHaveBeenCalled();
		await act(async () => alert.mock.calls[0]![2][1].onPress());
		expect(backend.removeRepo).toHaveBeenCalledWith("release", "docs");
	});

	it("clones a GitHub repo onto the machine before adding it", async () => {
		cloneOntoMachine.mockResolvedValue("/home/ao/projects/api");
		const tree = await render(<OrchestratorDetails {...props()} />);
		await act(async () => tree.root.findByProps({ testID: "details-repo-add" }).props.onPress());
		await act(async () => tree.root.findByProps({ testID: "details-repo-github" }).props.onPress());
		await act(async () => tree.root.findAllByProps({ testID: "github-repo-acme/api" }).at(-1)!.props.onPress());
		expect(cloneOntoMachine).toHaveBeenCalledWith({}, "https://github.com/acme/api.git");
		expect(backend.addRepo).toHaveBeenCalledWith("release", "/home/ao/projects/api");
	});

	it("changes nothing for someone who can't manage it", async () => {
		backend.listRepos.mockResolvedValue([{ name: "api", detail: "acme/api", source: "gh_1", fixed: false }]);
		backend.listRoutines.mockResolvedValue([{ id: "rt_1", name: "Morning brief", scheduleText: "Weekdays at 9:00", paused: false }]);
		const tree = await render(<OrchestratorDetails {...props({ readOnly: true, config: undefined })} />);
		expect(texts(tree)).toEqual(expect.arrayContaining(["acme/api", "Morning brief"]));
		expect(tree.root.findByProps({ testID: "details-name" }).props.editable).toBe(false);
		expect(tree.root.findByProps({ testID: "details-objective" }).props.editable).toBe(false);
		for (const testID of ["details-repo-add", "details-repo-remove-api"]) expect(tree.root.findAllByProps({ testID })).toHaveLength(0);
		expect(tree.root.findAllByType("Switch" as never).every((node) => node.props.disabled || node.props.enabled === false)).toBe(true);
	});

	it("pauses a routine at once, and puts it back when the machine refuses", async () => {
		backend.listRoutines.mockResolvedValue([{ id: "rt_1", name: "Morning brief", scheduleText: "Weekdays at 9:00", paused: false }]);
		backend.setRoutinePaused.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Offline"));
		const tree = await render(<OrchestratorDetails {...props()} />);
		const toggle = (on: boolean) => act(async () => tree.root.findByType("Switch" as never).props.onValueChange(on));
		await toggle(false);
		expect(backend.setRoutinePaused).toHaveBeenCalledWith("release", "rt_1", true);
		expect(texts(tree)).toContain("Weekdays at 9:00 · Paused");
		await toggle(true);
		expect(texts(tree)).toEqual(expect.arrayContaining(["Weekdays at 9:00 · Paused", "Offline"]));
	});
});
