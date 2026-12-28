// @vitest-environment node
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
	View: "View", Text: "Text", TextInput: "TextInput", Pressable: "Pressable", Platform: { OS: "ios" },
	StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("../haptics", () => ({ haptics: { select: vi.fn(), error: vi.fn(), success: vi.fn() } }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({}) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../connectionError", () => ({ userFacingError: (cause: Error) => cause.message }));
vi.mock("./ChatMarkdown", () => ({ ChatMarkdown: ({ text }: { text: string }) => text }));
vi.mock("./ReplyBubbles", () => ({ ReplyBubble: ({ children }: { children: unknown }) => children }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});

import { OrchestratorQuestionCard, OrchestratorQuestionRecord } from "./OrchestratorQuestionCard";
import { OrchestratorChatContext } from "./orchestratorChatContext";
import { cardQuestions, forgetQuestionDraft, questionInChat, questionSuperseded } from "./orchestratorQuestion";
import type { ConversationActivity, ConversationItem, ConversationSnapshot, InputProperty } from "./types";

const choice = (...labels: string[]) => labels.map((label) => ({ const: label.toLowerCase(), title: label }));
const other = (questionId: string): InputProperty => ({ type: "string", _meta: { _askUserQuestionCustomAnswer: { isCustomAnswer: true, questionId } } });
const ask = (properties: Record<string, InputProperty>, rest: Partial<ConversationActivity> = {}, required: string[] = []): ConversationActivity => ({
	kind: "activity", id: "q", sequence: 5, revision: 1, activityKind: "user_input", status: "pending", summary: "Question", requestId: "r1", createdAt: "",
	detail: { inputMode: "form", message: "Which branch?", schema: { type: "object", properties, required } }, ...rest,
});
const two = { question_0: { type: "string", description: "Which branch?", oneOf: choice("Main (Recommended)", "Dev") }, question_0_custom: other("question_0"), question_1: { type: "array", description: "Which checks?", items: { anyOf: choice("Lint", "Tests") } }, question_1_custom: other("question_1") } satisfies Record<string, InputProperty>;

let tree: ReactTestRenderer;
const resolve = vi.fn(async (..._answer: unknown[]) => {});
const host = (match: (props: Record<string, unknown>) => boolean) => tree.root.find((node) => typeof node.type === "string" && match(node.props));
const row = (label: string) => host((props) => props.accessibilityLabel === label && typeof props.onPress === "function");
const press = (label: string) => act(async () => { row(label).props.onPress(); });
const shown = () => JSON.stringify(tree.toJSON());
const open = (activity: ConversationActivity, superseded = false) => act(async () => { tree = create(<OrchestratorQuestionCard activity={activity} harness="claude-code" superseded={superseded} onResolve={resolve} />); });

describe("an orchestrator's question in its chat", () => {
	beforeEach(() => { vi.clearAllMocks(); forgetQuestionDraft("q"); });

	it("asks one question at a time and sends every answer with the last", async () => {
		await open(ask(two));
		await press("Main (Recommended)");
		expect(shown()).toContain("Which checks?");
		await press("Lint");
		await press("Tests");
		await press("Something else");
		await act(async () => { host((props) => props.testID === "orchestrator-question-other").props.onChangeText(" Types "); });
		await press("Continue");
		expect(resolve).toHaveBeenCalledWith("r1", "accept", { question_0: "main (recommended)", question_1: ["lint", "tests"], question_1_custom: "Types" });
	});

	it("keeps the answer to send again when it fails, and brings it back with the card", async () => {
		resolve.mockRejectedValueOnce(new Error("No connection"));
		await open(ask({ question_0: two.question_0 }));
		await press("Dev");
		expect(shown()).toContain("No connection");
		await act(async () => tree.unmount());
		await open(ask({ question_0: two.question_0 }));
		expect(row("Dev").props.accessibilityState.checked).toBe(true);
	});

	it("takes no answer while its machine can't, and leaves saying why to the message box", async () => {
		const card = (blocked: boolean) => <OrchestratorChatContext.Provider value={{ on: true, v2: true, blocked }}><OrchestratorQuestionCard activity={activity} harness="claude-code" superseded={false} onResolve={resolve} /></OrchestratorChatContext.Provider>;
		const activity = ask({ question_0: two.question_0 });
		resolve.mockRejectedValueOnce(new Error("No connection"));
		await act(async () => { tree = create(card(false)); });
		await press("Dev");
		await act(async () => tree.update(card(true)));
		expect(shown()).not.toContain("No connection");
		for (const label of ["Dev", "Skip"]) expect(row(label).props.disabled).toBe(true);
		await act(async () => tree.update(card(false)));
		expect(row("Dev").props.disabled).toBe(false);
		expect(shown()).not.toContain("No connection");
	});

	it("skips an optional question, and dismisses a required one", async () => {
		await open(ask({ question_0: two.question_0 }));
		await press("Skip");
		expect(resolve).toHaveBeenLastCalledWith("r1", "decline", undefined);
		await act(async () => tree.unmount());
		await open(ask({ question_0: two.question_0 }, {}, ["question_0"]));
		await press("Skip");
		expect(resolve).toHaveBeenLastCalledWith("r1", "cancel", undefined);
	});

	it("takes no answer once the person wrote something else, only Skip", async () => {
		await open(ask({ question_0: two.question_0 }), true);
		expect(tree.root.findAll((node) => typeof node.type === "string" && typeof node.props.onPress === "function").map((node) => node.props.accessibilityLabel)).toEqual(["Skip"]);
		await press("Skip");
		expect(resolve).toHaveBeenLastCalledWith("r1", "cancel", undefined);
	});

	it("leaves a record with the pick marked, or how it ended", async () => {
		const record = (rest: Partial<ConversationActivity>) => act(async () => { tree = create(<OrchestratorQuestionRecord activity={ask({ question_0: two.question_0, question_0_custom: two.question_0_custom }, rest)} />); });
		await record({ status: "resolved", inputResponse: { action: "accept", content: { question_0: "main (recommended)" } } });
		expect(host((props) => props.accessibilityLabel === "Main, picked")).toBeTruthy();
		await record({ status: "resolved", inputResponse: { action: "accept", content: { question_0_custom: "release" } } });
		expect(host((props) => props.accessibilityLabel === "release, picked")).toBeTruthy();
		await record({ status: "resolved", inputResponse: { action: "decline" } });
		expect(shown()).toContain("Skipped");
		await record({ status: "cancelled" });
		expect(shown()).toContain("Cancelled");
	});
});

describe("which questions the chat asks itself", () => {
	it("draws choices only: links, plain forms and unmarked text fields stay with the request card", () => {
		expect(cardQuestions(ask(two))).toHaveLength(2);
		expect(cardQuestions(ask({ question_0: two.question_0 }, { detail: { inputMode: "url", url: "https://x" } }))).toBeUndefined();
		expect(cardQuestions(ask({ name: { type: "string" } }))).toBeUndefined();
		expect(cardQuestions(ask({ question_0: { type: "string" } }))).toBeUndefined();
		const unmarked = ask({ question_0: two.question_0, question_0_custom: { type: "string" } });
		expect(cardQuestions(unmarked)).toBeUndefined();
		expect(cardQuestions(unmarked, undefined, "show")).toHaveLength(1);
		const antigravity = ask({ q1: { type: "string", title: "Which one?", oneOf: choice("A") } });
		expect(cardQuestions(antigravity, "codex")).toBeUndefined();
		expect(cardQuestions(antigravity, "agy")?.[0].prompt).toBe("Which one?");
	});

	it("asks in an orchestrator's chat only", () => {
		const snapshot = { harness: "claude-code", items: [ask(two)] } as unknown as ConversationSnapshot;
		expect(questionInChat(snapshot, true)?.id).toBe("q");
		expect(questionInChat(snapshot, false)).toBeUndefined();
	});

	it("asks the newest of several open questions, and a turn's before one asked between turns", () => {
		const at = (id: string, sequence: number, turnId?: string) => ask({ question_0: two.question_0 }, { id, sequence, turnId });
		const asked = (...items: ConversationItem[]) => questionInChat({ items, harness: "claude-code" } as ConversationSnapshot, true)?.id;
		expect(asked(at("old", 1, "t"), at("new", 2, "t"), at("between", 3))).toBe("new");
		expect(asked(at("between", 1), at("turn", 2, "t"))).toBe("turn");
	});

	it("counts only the person's own words after a question as leaving it", () => {
		const message = (origin: string) => ({ kind: "message", id: origin, role: "user", origin }) as ConversationItem;
		const steer = (detail: object) => ({ kind: "activity", id: "s", activityKind: "system", detail: { event: "steer", ...detail } }) as ConversationItem;
		const after = (...items: ConversationItem[]) => questionSuperseded([message("human"), ask(two), ...items], "q");
		expect(after()).toBe(false);
		expect(after(message("automation"), steer({ senderSessionId: "worker" }))).toBe(false);
		expect(after(message("human"))).toBe(true);
		expect(after(steer({}))).toBe(true);
	});
});
