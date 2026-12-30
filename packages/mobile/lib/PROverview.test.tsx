/**
 * The description is the PR author's text, so these draw it through the real
 * GitHubComment and ChatMarkdown and check what reaches the screen.
 */
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: (_target, key) => key === "fontMono" ? "Mono" : "#000000" }),
	app: { sessions: [], config: { host: "127.0.0.1", hostId: "h1" } },
}));
vi.mock("react-native", () => ({
	NativeModules: {},
	findNodeHandle: (view: unknown) => view,
	Image: "Image",
	Platform: { OS: "ios" },
	Pressable: "Pressable",
	ScrollView: "ScrollView",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
	Text: "Text",
	View: "View",
	useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock("expo-image", () => ({ Image: "ExpoImage" }));
vi.mock("./orchestrator/useWorkerOwners", () => ({ useOrchestratorSessions: () => () => undefined }));
vi.mock("./chat/OrchestratorBubble", () => ({ OrchestratorBubble: "OrchestratorBubble" }));
vi.mock("./ImageViewer", () => ({ ImageGallery: "ImageGallery" }));
vi.mock("./useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("@bsky.app/react-native-uitextview", () => ({ UITextView: "UITextView" }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("./AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./api", () => ({ getSession: vi.fn() }));
vi.mock("./store", () => ({
	useApp: () => fixtures.app,
	useAppSelector: <T,>(selector: (state: typeof fixtures.app) => T) => selector(fixtures.app),
}));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn() } }));
vi.mock("./icons", () => ({ Feather: "Feather" }));
vi.mock("./openGitHub", () => ({ openGitHub: vi.fn() }));
vi.mock("./files/navigation", () => ({ useFilesNavigation: () => null }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ pressed: {}, android_ripple: undefined }) }));
vi.mock("./review-action-button", () => ({ ReviewActionButton: "ReviewActionButton" }));
vi.mock("./ui", () => ({ Dot: "Dot", ListSectionHeader: "ListSectionHeader" }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (factory: (theme: object) => unknown) => factory(fixtures.theme) }));

import type { SessionPRSummary } from "./api";
import { openGitHub } from "./openGitHub";
import { PROverview } from "./PROverview";

const pr = (description: string, descriptionTruncated = false) => ({
	url: "https://github.com/acme/repo/pull/12", htmlUrl: "https://github.com/acme/repo/pull/12", number: 12, title: "t", state: "open", provider: "github",
	repo: "acme/repo", author: "ana", sourceBranch: "a", targetBranch: "main", additions: 1, deletions: 0, changedFiles: 1, detailsObservedAt: "2026-11-08T21:00:00Z",
	ci: { state: "passing", failingChecks: [], checks: [] }, review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
	mergeability: { state: "mergeable", reasons: [] }, description, descriptionTruncated,
}) as unknown as SessionPRSummary;

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const textOf = (node: { children: unknown[] }): string => node.children.map((child) => typeof child === "string" ? child : textOf(child as { children: unknown[] })).join("");
function draw(description: string, truncated = false) {
	act(() => { renderer = create(<PROverview pr={pr(description, truncated)} details="loaded" />); });
	return {
		text: textOf(renderer!.root),
		images: renderer!.root.findAll((node) => ["Image", "ExpoImage"].includes(node.type as unknown as string)),
		headings: renderer!.root.findAll((node) => (node.type as unknown) === "ListSectionHeader").map((node) => node.props.label),
	};
}

const RAW = "https://raw.githubusercontent.com/acme/shots/abc";
const all = (type: string) => renderer!.root.findAll((node) => (node.type as unknown) === type);
const loading = () => all("ExpoImage").map((node) => node.props.source.uri);
const gallery = () => all("ImageGallery")[0].props as { images: Array<{ uri: string; title: string }>; index?: number; onClose(): void };
const button = (label: string) => renderer!.root.find((node) => node.props.accessibilityLabel === label && typeof node.props.onPress === "function");
const press = (label: string) => act(() => button(label).props.onPress());
const load = (uri: string) => act(() => all("ExpoImage").find((node) => node.props.source.uri === uri)!.props.onLoad({ source: { width: 600, height: 1200 } }));

it("draws a description's HTML as its words, and loads no image from another host until asked", () => {
	const { text, images } = draw([
		"Fixes the page.",
		"",
		"<!-- coderabbit: release notes -->",
		"<table><tr><td><img src=\"https://evil.example/before.png\" alt=\"Before shot\" width=\"400\"></td></tr></table>",
		"",
		"![pixel](https://evil.example/pixel.png)",
	].join("\n"));
	expect(text).toContain("Fixes the page.");
	expect(text).toContain("Before shot");
	// The card names the host, never the address.
	expect(text).toContain("evil.example");
	expect(text).not.toMatch(/<!--|coderabbit|<img|<table|before\.png/);
	expect(images).toEqual([]);

	press("Show Before shot from evil.example");
	expect(loading()).toEqual(["https://evil.example/before.png"]);
});

it("shows GitHub's screenshots in place under their columns, and swipes only through drawn ones", () => {
	draw(`| Before | After |\n| --- | --- |\n| <img src="${RAW}/b.png" alt="Old" width="260"> | ![](${RAW}/a.png) |\n\n![Diagram](https://img.example/d.png)`);
	expect(loading()).toEqual([`${RAW}/b.png`, `${RAW}/a.png`]);
	expect(textOf(renderer!.root)).toMatch(/Before.*After.*Diagram.*img\.example/);
	load(`${RAW}/b.png`);
	load(`${RAW}/a.png`);
	press("Open After");
	expect(gallery().index).toBe(1);
	expect(gallery().images).toMatchObject([{ uri: `${RAW}/b.png`, title: "Before" }, { uri: `${RAW}/a.png`, title: "After" }]);
	act(() => gallery().onClose());
	expect(gallery().index).toBeUndefined();
});

it("keeps the open viewer on its image when an earlier one loads", () => {
	draw(`![One](${RAW}/1.png)\n\n![Two](${RAW}/2.png)`);
	load(`${RAW}/2.png`);
	press("Open Two");
	load(`${RAW}/1.png`);
	// The viewer keeps its place by number, so its list must not change under it.
	expect(gallery()).toMatchObject({ index: 0, images: [{ uri: `${RAW}/2.png` }] });
	expect(gallery().images).toHaveLength(1);
	act(() => gallery().onClose());
	press("Open Two");
	expect(gallery().images).toHaveLength(2);
	expect(gallery().index).toBe(1);
});

it("sizes the same screenshot alike wherever it is drawn", () => {
	draw(`![One](${RAW}/twice.png)\n\nAgain:\n\n![Two](${RAW}/twice.png)`);
	act(() => { for (const node of all("ExpoImage")) node.props.onLoad({ source: { width: 600, height: 1200 } }); });
	const boxes = ["Open One", "Open Two"].map((label) => { const { width, height } = Object.assign({}, ...button(label).props.style({ pressed: false }).filter(Boolean)); return { width, height }; });
	expect(boxes[0]).toEqual({ width: 240, height: 480 });
	expect(boxes[1]).toEqual(boxes[0]);
});

it("turns a screenshot that can't load into a link to the PR", () => {
	draw("![Settings page](https://github.com/user-attachments/assets/0a1b)");
	act(() => all("ExpoImage")[0].props.onError());
	expect(loading()).toEqual([]);
	press("Settings page couldn't load. Open on GitHub");
	expect(openGitHub).toHaveBeenCalledWith("https://github.com/acme/repo/pull/12");
});

it("loads a folded section's screenshots only once it is opened", () => {
	draw(`Intro\n\n<details><summary>Screens</summary>\n\n![](${RAW}/a.png)\n\n</details>`);
	expect(loading()).toEqual([]);
	press("Screens");
	expect(loading()).toEqual([`${RAW}/a.png`]);
});

it("folds a description's <details> section under its summary", () => {
	const { text } = draw("Intro\n\n<details><summary>Walkthrough</summary>\n\nLong text.\n\n</details>");
	expect(text).toContain("Walkthrough");
	expect(text).not.toContain("Long text.");
});

it("leaves the Description out when it holds nothing but hidden markers", () => {
	expect(draw("<!-- template: say what changed -->").headings).not.toContain("Description");
});

it("drops the tag or image a shortened description was cut inside", () => {
	for (const cut of [`<img src="${RAW}/a.png" wid`, `![Before](${RAW}/a`, "![Bef", "</det", "<!-- mark"]) {
		const { text, images } = draw(`Fixes the page when a < b.\n\n${cut}`, true);
		expect(text, cut).toMatch(/Fixes the page when a < b\.\s*Open on GitHub/);
		expect(images, cut).toEqual([]);
		act(() => renderer?.unmount());
	}
	// A whole one ends as its author wrote it.
	expect(draw("Keep a <b").text).toContain("a <b");
});

it("keeps the link to a shortened description whose cut left only a hidden marker", () => {
	const { text, headings } = draw("<!-- a long marker, cut before it clos", true);
	expect(headings).toContain("Description");
	expect(text).toContain("Open on GitHub");
	expect(text).not.toContain("marker");
});
