import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: () => "#000000" }),
	app: { sessions: [] as Array<{ id: string; projectId: string; harness?: string }>, config: { host: "127.0.0.1", hostId: "h1" } as object | null },
	getSession: vi.fn(),
	push: vi.fn(),
	openGitHub: vi.fn(),
	orchestrators: {} as Record<string, { name: string; look: string }>,
}));
vi.mock("react-native", () => ({
	View: "View", Text: "Text", Pressable: "Pressable", ScrollView: "ScrollView", Image: "Image",
	StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}));
vi.mock("expo-router", () => ({ router: { push: fixtures.push } }));
vi.mock("../AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("../api", () => ({ getSession: fixtures.getSession }));
vi.mock("../store", () => ({
	useApp: () => fixtures.app,
	useAppSelector: <T,>(selector: (state: typeof fixtures.app) => T) => selector(fixtures.app),
}));
vi.mock("../orchestrator/useWorkerOwners", () => ({ useOrchestratorSessions: () => (_hostId: string, id: string) => fixtures.orchestrators[id] }));
vi.mock("./OrchestratorBubble", () => ({ OrchestratorBubble: "OrchestratorBubble" }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn() } }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../openGitHub", () => ({ openGitHub: fixtures.openGitHub }));
vi.mock("../files/navigation", () => ({ useFilesNavigation: () => null }));
vi.mock("./ChatMarkdown", () => ({ ChatMarkdown: "ChatMarkdown", ChatLinkProvider: ({ children }: { children: unknown }) => children }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (factory: (theme: object) => object) => factory(fixtures.theme) }));

import { useState } from "react";
import { ConversationHarness, OpeningBrief, PullRequestFeedbackLine, WorkerSessionsProvider, WorkerUpdateRows } from "./AutomationMessage";
import type { WorkerUpdate } from "./automationMessages";
import type { ConversationMessage } from "./types";

const update = (key: string, sessionId: string): WorkerUpdate => ({ key, state: "done", name: sessionId, sessionId, projectId: "p", body: "Done.", createdAt: "2026-10-27T10:00:00Z" });

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.getSession.mockReset();
	fixtures.push.mockReset();
	fixtures.openGitHub.mockReset();
	fixtures.app.sessions = [];
	fixtures.app.config = { host: "127.0.0.1", hostId: "h1" };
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
});

const logos = () => renderer!.root.findAll((node) => (node.type as unknown) === "AgentLogo").map((node) => node.props.harness);

async function draw(updates: WorkerUpdate[]) {
	await act(async () => {
		renderer = create(<WorkerSessionsProvider><ConversationHarness.Provider value="claude-code"><WorkerUpdateRows updates={updates} /></ConversationHarness.Provider></WorkerSessionsProvider>);
	});
}

it("draws a live worker's own harness without asking the daemon", async () => {
	fixtures.app.sessions = [{ id: "w-live", projectId: "p", harness: "codex" }];
	await draw([update("a", "w-live")]);
	expect(logos()).toEqual(["codex"]);
	expect(fixtures.getSession).not.toHaveBeenCalled();
});

it("reads a worker the board leaves out once, and draws its harness", async () => {
	fixtures.getSession.mockResolvedValue({ id: "w-archived", projectId: "p", harness: "opencode" });
	await draw([update("a", "w-archived"), update("b", "w-archived")]);
	expect(logos()).toEqual(["opencode", "opencode"]);
	expect(fixtures.getSession).toHaveBeenCalledTimes(1);
});

it("falls back to the chat's own agent, never a generic glyph, when the worker cannot be read", async () => {
	fixtures.getSession.mockRejectedValue(new Error("not found"));
	await draw([update("a", "w-gone")]);
	expect(logos()).toEqual(["claude-code"]);
	expect(renderer!.root.findAll((node) => (node.type as unknown) === "Feather" && node.props.name === "cpu")).toEqual([]);
});

const textOf = (node: { children: unknown[] }): string => node.children.map((child) => typeof child === "string" ? child : textOf(child as { children: unknown[] })).join("");
const pressables = () => renderer!.root.findAll((node) => (node.type as unknown) === "Pressable");

it("opens a report anywhere on its row, with its links live and a way into the worker's chat", async () => {
	fixtures.app.sessions = [{ id: "w-1", projectId: "p", harness: "codex" }];
	const report = { ...update("a", "w-1"), body: "PR #7291 open\nAll CI checks pass: https://github.com/o/r/pull/7291\nSee [github.com/o/r/pull/9](https://evil.example/x) and [the PR](https://github.com/o/r/pull/7291)." };
	await draw([report]);
	expect(renderer!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.accessibilityRole === "link")).toEqual([]);
	await act(async () => pressables()[0]!.props.onPress());
	// Only forge pages are live; a label is shown with the host it really goes to.
	const links = renderer!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.accessibilityRole === "link");
	expect(links.map(textOf)).toEqual(["https://github.com/o/r/pull/7291", "the PR"]);
	expect(textOf(renderer!.root)).toContain("the PR (github.com)");
	expect(textOf(renderer!.root)).toContain("See github.com/o/r/pull/9 and");
	const link = links[0]!;
	await act(async () => link.props.onPress());
	expect(fixtures.openGitHub).toHaveBeenCalledWith("https://github.com/o/r/pull/7291");
	const openChat = pressables().find((node) => textOf(node).includes("Open chat"))!;
	await act(async () => openChat.props.onPress());
	expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/session/[id]", params: { id: "w-1", projectId: "p", hostId: "h1" } });
});

it("draws an opening task under the orchestrator that sent it, and keeps the user's bubble for any other sender", async () => {
	fixtures.app.sessions = [{ id: "o-1", projectId: "p" }, { id: "w-2", projectId: "p" }];
	fixtures.orchestrators = { "o-1": { name: "Release Manager", look: "blue" } };
	const brief = async (senderSessionId: string) => {
		await act(async () => {
			renderer = create(<WorkerSessionsProvider><OpeningBrief message={{ senderSessionId, senderProjectId: "p", createdAt: "" } as ConversationMessage} text="Fix the login redirect">user bubble</OpeningBrief></WorkerSessionsProvider>);
		});
		return renderer!.root.findAll((node) => (node.type as unknown) === "OrchestratorBubble").map((node) => node.props.name);
	};
	expect(await brief("o-1")).toEqual(["Release Manager"]);
	expect(renderer!.toJSON()).not.toBe("user bubble");
	expect(await brief("w-2")).toEqual([]);
	expect(renderer!.toJSON()).toBe("user bubble");
});

it("opens an artifact from the worker's artifact folder in the viewer", async () => {
	fixtures.app.sessions = [{ id: "w-1", projectId: "p" }];
	await draw([{ ...update("a", "w-1"), body: "Wrote the audit.\nartifact: /Users/x/.ao/data/artifacts/w-1/audit.md\nartifact: /tmp/elsewhere.md" }]);
	const links = renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityRole === "link");
	expect(links.map((node) => node.props.accessibilityLabel)).toEqual(["Open audit.md"]);
	await act(async () => links[0]!.props.onPress());
	expect(fixtures.push).toHaveBeenCalledWith({ pathname: "/artifact/[sessionId]", params: { sessionId: "w-1", path: "audit.md", hostId: "h1" } });
});

it("shows a report headed by its first sentence once when opened, not twice", async () => {
	fixtures.app.sessions = [{ id: "w-1", projectId: "p" }];
	await draw([{ ...update("a", "w-1"), body: "Fixed the flaky test. All 29 checks pass now." }]);
	await act(async () => pressables()[0]!.props.onPress());
	expect(textOf(renderer!.root).split("Fixed the flaky test").length - 1).toBe(1);
	expect(textOf(renderer!.root)).toContain("All 29 checks pass now.");
});

it("asks again for a worker whose read failed, instead of caching the failure", async () => {
	fixtures.getSession.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ id: "w-retry", projectId: "p", harness: "goose" });
	await draw([update("a", "w-retry")]);
	expect(logos()).toEqual(["claude-code"]);
	act(() => renderer!.unmount());
	await draw([update("b", "w-retry")]);
	expect(logos()).toEqual(["goose"]);
	expect(fixtures.getSession).toHaveBeenCalledTimes(2);
});

it("drops a worker's previous identity while a replacement pairing reads the same session", async () => {
	const row = { id: "w-repaired", projectId: "p" };
	const next = Promise.withResolvers<object>();
	fixtures.getSession.mockResolvedValueOnce({ ...row, harness: "codex", displayName: "Old task" }).mockReturnValueOnce(next.promise);
	const tree = () => <WorkerSessionsProvider><WorkerUpdateRows updates={[update("a", row.id)]} /></WorkerSessionsProvider>;
	await act(async () => { renderer = create(tree()); });
	expect(textOf(renderer!.root)).toContain("Old task");
	fixtures.app.config = { ...fixtures.app.config, password: "replacement" };
	await act(async () => renderer!.update(tree()));
	expect(textOf(renderer!.root)).not.toContain("Old task");
	expect(logos()).not.toContain("codex");
	await act(async () => next.resolve({ ...row, harness: "goose", displayName: "New task" }));
	expect(textOf(renderer!.root)).toContain("New task");
	expect(logos()).toEqual(["goose"]);
});

it("leaves settled rows alone when the store changes nothing they show", async () => {
	fixtures.app.sessions = [{ id: "w-1", projectId: "p", harness: "codex" }];
	let storeTick!: () => void;
	// Stands in for the store: re-renders the provider, as every poll does, while the rows' element stays the same.
	const rows = <ConversationHarness.Provider value="claude-code"><WorkerUpdateRows updates={[update("a", "w-1"), update("b", "w-1")]} /></ConversationHarness.Provider>;
	function Store() {
		const [, setTick] = useState(0);
		storeTick = () => setTick((tick) => tick + 1);
		return <WorkerSessionsProvider>{rows}</WorkerSessionsProvider>;
	}
	await act(async () => { renderer = create(<Store />); });
	const drawn = () => renderer!.root.findAll((node) => (node.type as unknown) === "AgentLogo");
	const first = drawn().map((node) => node.props);

	// A poll: a new array holding the same sessions.
	fixtures.app.sessions = [{ id: "w-1", projectId: "p", harness: "codex" }];
	await act(async () => storeTick());
	expect(drawn().map((node) => node.props)).toEqual(first);
	expect(drawn().every((node, index) => node.props === first[index])).toBe(true);

	// Something a row shows changed: the rows draw it.
	fixtures.app.sessions = [{ id: "w-1", projectId: "p", harness: "opencode" }];
	await act(async () => storeTick());
	expect(logos()).toEqual(["opencode", "opencode"]);
});

const PR_URL = "https://github.com/o/r/pull/9342";
const nudge = (id: string, author: string, path: string, at: string): ConversationMessage => ({
	kind: "message", id, sequence: 1, revision: 0, role: "user", origin: "automation", streaming: false, createdAt: "2026-11-29T10:00:00.123Z",
	text: [
		`The following 1 unresolved review comment(s) are on PR #9342 "fix(mobile): end bounce" (a → main) as of just now. Newest comment posted at ${at}.`,
		"",
		`1. ${path} (@${author}):`,
		`Comment by ${author}.`,
		"",
		"Address each comment and push fixes.",
		`PR: ${PR_URL}`,
	].join("\n"),
});
const ci: ConversationMessage = {
	...nudge("ci", "x", "a.ts:1", "2026-11-29T09:00:00Z"),
	text: ["CI is failing on PR #9342.", "", "Failed: lint (failed)", "", "Use the included log tail and failure URL first.", `PR: ${PR_URL}`].join("\n"),
};

async function drawLine(messages: ConversationMessage[], queued?: boolean) {
	await act(async () => { renderer = create(<PullRequestFeedbackLine messages={messages} queued={queued} />); });
}
const line = () => renderer!.root.findByProps({ testID: "pull-request-feedback" });

it("draws a PR's queued comments as one line: counts, reviewers people first, and when it goes", async () => {
	await drawLine([
		nudge("1", "coderabbitai[bot]", "b.ts:4", "2026-11-29T09:00:00Z"),
		nudge("2", "Prasad-D-Ware", "a.ts:2", "2026-11-29T09:05:00Z"),
		nudge("3", "coderabbitai[bot]", "a.ts:9", "2026-11-29T09:01:00Z"),
		nudge("4", "coderabbitai[bot]", "c.ts:1", "2026-11-29T09:02:00Z"),
	], true);
	// "PC": the avatars' initials, drawn under the pictures until they load.
	expect(textOf(line())).toBe("4 comments fromPCPrasad-D-Ware and coderabbitaion#9342·after this turn");
	expect(renderer!.root.findAll((node) => (node.type as unknown) === "Image").map((node) => node.props.source.uri)).toEqual([
		"https://github.com/Prasad-D-Ware.png?size=64",
		"https://github.com/coderabbitai.png?size=64",
	]);
	expect(renderer!.root.findAll((node) => node.props.testID === "pull-request-feedback-comment")).toEqual([]);
});

it("opens onto every comment, file by file, then the failing checks", async () => {
	await drawLine([nudge("1", "coderabbitai[bot]", "b.ts:4", "2026-11-29T09:00:00Z"), nudge("2", "Prasad-D-Ware", "a.ts:2", "2026-11-29T09:05:00Z"), ci]);
	const toggle = line().findAll((node) => (node.type as unknown) === "Pressable")[0]!;
	expect(toggle.props.accessibilityLabel).toMatch(/^2 comments from Prasad-D-Ware and coderabbitai and 1 failing check on #9342, \S/);
	await act(async () => toggle.props.onPress());
	expect(renderer!.root.findAll((node) => node.props.testID === "pull-request-feedback-comment" && (node.type as unknown) === "View")).toHaveLength(2);
	const opened = textOf(line());
	expect(opened.indexOf("a.ts:2")).toBeLessThan(opened.indexOf("b.ts:4"));
	expect(opened.indexOf("b.ts:4")).toBeLessThan(opened.indexOf("lint"));
	// With no Files here, a comment's file opens the PR's changed files.
	const where = line().findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === "Open a.ts")[0]!;
	await act(async () => where.props.onPress());
	expect(fixtures.openGitHub).toHaveBeenCalledWith(`${PR_URL}/files`);
});

it("keeps an expanded comment expanded when a new comment sorts in above it", async () => {
	const b = nudge("1", "coderabbitai[bot]", "b.ts:4", "2026-11-29T09:00:00Z");
	await drawLine([b], true);
	await act(async () => line().findAll((node) => (node.type as unknown) === "Pressable")[0]!.props.onPress());
	const row = (file: string) => renderer!.root.findAll((node) => node.props.testID === "pull-request-feedback-comment" && (node.type as unknown) === "View" && textOf(node).includes(file))[0]!;
	// Lay the comment out taller than its fold, then open the fold.
	const [outer, inner] = row("b.ts:4").findAll((node) => (node.type as unknown) === "View" && typeof node.props.onLayout === "function");
	await act(async () => outer!.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 300, height: 100 } } }));
	await act(async () => inner!.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 300, height: 600 } } }));
	const fold = () => row("b.ts:4").findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityState?.expanded !== undefined)[0]!;
	await act(async () => fold().props.onPress());
	expect(textOf(row("b.ts:4"))).toContain("Show less");
	await act(async () => renderer!.update(<PullRequestFeedbackLine messages={[b, nudge("2", "Prasad-D-Ware", "a.ts:2", "2026-11-29T09:05:00Z")]} queued />));
	// a.ts now sorts first; the fold that was opened is still b.ts's.
	expect(textOf(line()).indexOf("a.ts:2")).toBeLessThan(textOf(line()).indexOf("b.ts:4"));
	expect(textOf(row("b.ts:4"))).toContain("Show less");
	expect(textOf(row("a.ts:2"))).not.toContain("Show");
});

it("drops the dot before the time when the time wraps onto its own line", async () => {
	await drawLine([nudge("1", "coderabbitai[bot]", "a.ts:1", "2026-11-29T09:00:00Z")], true);
	const parts = line().findAll((node) => (node.type as unknown) === "View" && typeof node.props.onLayout === "function");
	const [pr, state] = parts;
	const dot = () => state!.findAll((node) => (node.type as unknown) === "Text" && node.props.children === "·")[0]!;
	const faded = () => [dot().props.style].flat(Infinity).some((style: { opacity?: number } | false) => style && style.opacity === 0);
	const place = async (part: typeof pr, y: number) => act(async () => part!.props.onLayout({ nativeEvent: { layout: { x: 0, y, width: 100, height: 17 } } }));
	await place(pr, 0);
	await place(state, 0);
	expect(faded()).toBe(false);
	await place(state, 19);
	expect(faded()).toBe(true);
});

it("names a crowd of reviewers by count", async () => {
	await drawLine(["a", "b", "c", "d"].map((author, index) => nudge(String(index), author, "a.ts:1", "2026-11-29T09:00:00Z")));
	expect(textOf(line())).toContain("4 comments fromABC+14 reviewerson#9342");
});
