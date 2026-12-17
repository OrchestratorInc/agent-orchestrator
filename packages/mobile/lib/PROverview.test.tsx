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
}));
vi.mock("@bsky.app/react-native-uitextview", () => ({ UITextView: "UITextView" }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("./AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./api", () => ({ getSession: vi.fn() }));
vi.mock("./store", () => ({ useApp: () => fixtures.app }));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn() } }));
vi.mock("./icons", () => ({ Feather: "Feather" }));
vi.mock("./openGitHub", () => ({ openGitHub: vi.fn() }));
vi.mock("./files/navigation", () => ({ useFilesNavigation: () => null }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ pressed: {}, android_ripple: undefined }) }));
vi.mock("./review-action-button", () => ({ ReviewActionButton: "ReviewActionButton" }));
vi.mock("./ui", () => ({ Dot: "Dot", ListSectionHeader: "ListSectionHeader" }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (factory: (theme: object) => unknown) => factory(fixtures.theme) }));

import type { SessionPRSummary } from "./api";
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
		images: renderer!.root.findAll((node) => (node.type as unknown) === "Image"),
		headings: renderer!.root.findAll((node) => (node.type as unknown) === "ListSectionHeader").map((node) => node.props.label),
	};
}

it("draws a description's HTML as its words, and loads no image from where it points", () => {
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
	expect(text).not.toMatch(/<!--|coderabbit|<img|<table|evil\.example/);
	expect(images).toEqual([]);
});

it("folds a description's <details> section under its summary", () => {
	const { text } = draw("Intro\n\n<details><summary>Walkthrough</summary>\n\nLong text.\n\n</details>");
	expect(text).toContain("Walkthrough");
	expect(text).not.toContain("Long text.");
});

it("leaves the Description out when it holds nothing but hidden markers", () => {
	expect(draw("<!-- template: say what changed -->").headings).not.toContain("Description");
});

it("keeps the link to a shortened description whose cut left only a hidden marker", () => {
	const { text, headings } = draw("<!-- a long marker, cut before it clos", true);
	expect(headings).toContain("Description");
	expect(text).toContain("Open on GitHub");
	expect(text).not.toContain("marker");
});
