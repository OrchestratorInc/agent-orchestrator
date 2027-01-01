// @vitest-environment node
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
	View: "View", Text: "Text", TextInput: "TextInput", Pressable: "Pressable", Platform: { OS: "ios" },
	StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}));
const { stored, storage } = vi.hoisted(() => ({ stored: new Map<string, string>(), storage: { fails: false } }));
vi.mock("../syncStorage", () => ({ getSyncItem: (key: string) => stored.get(key) ?? null, setSyncItem: (key: string, value: string) => { if (!storage.fails) stored.set(key, value); return !storage.fails; }, removeSyncItem: (key: string) => { if (storage.fails) throw new Error("Storage failed"); return stored.delete(key); } }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("../icons", () => ({ Feather: "Feather" }));
vi.mock("../Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("../haptics", () => ({ haptics: { select: vi.fn(), error: vi.fn(), success: vi.fn() } }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({}) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../connectionError", () => ({ userFacingError: (cause: Error) => cause.message }));
vi.mock("./ChatMarkdown", () => ({ ChatMarkdown: ({ text }: { text: string }) => text, ChatMarkdownLine: ({ text }: { text: string }) => text }));
const { wheel } = vi.hoisted(() => ({ wheel: { props: undefined as undefined | { picked: unknown; onPick(picked: unknown): void } } }));
vi.mock("./ReviewerWheel", () => ({ openReviewerWheel: async (slider: { setOpen(open: boolean): void }) => slider.setOpen(true), ReviewerWheel: (props: NonNullable<typeof wheel.props>) => { wheel.props = props; return null; } }));
vi.mock("./ReplyBubbles", () => ({ ReplyBubble: ({ children }: { children: unknown }) => children }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});

import { OrchestratorQuestionCard, OrchestratorQuestionRecord } from "./OrchestratorQuestionCard";
import { CardPickerStage } from "./cardPicker";
import { cardQuestions, forgetQuestionDraft, questionInChat } from "./orchestratorQuestion";
import { answerReviewOnce, forgetReviewDraft, forgetStartedReviews, forgetStartedReviewsOf, reviewAnswer, ReviewQuestionContext, startOfferedReviews, type PickedReviewer, type ReviewOffer, type ReviewQuestionActions } from "./reviewQuestion";
import { AnsweredReview, ReviewQuestionCard } from "./ReviewQuestionCard";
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
const open = (activity: ConversationActivity) => act(async () => { tree = create(<OrchestratorQuestionCard activity={activity} harness="claude-code" onResolve={resolve} />); });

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

	it("skips an optional question, and dismisses a required one", async () => {
		await open(ask({ question_0: two.question_0 }));
		await press("Skip");
		expect(resolve).toHaveBeenLastCalledWith("r1", "decline", undefined);
		await act(async () => tree.unmount());
		await open(ask({ question_0: two.question_0 }, {}, ["question_0"]));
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

describe("a review question", () => {
	const pr = (number: number) => ({ sessionId: `s${number}`, url: `u${number}`, number, title: `Change ${number}`, additions: 10 * number, deletions: number });
	const offer: ReviewOffer = { projectId: "app", harness: "codex", reviewerHarness: "claude-code", reviewerConfig: { model: "claude-opus-5-6", effort: "high" }, prs: [pr(1), pr(2), pr(3)] };
	const start = vi.fn(async (..._args: Parameters<ReviewQuestionActions["start"]>) => {});
	const projectConfig = vi.fn(async (): Promise<object> => ({}));
	const actions: ReviewQuestionActions = { hostId: "a", projectConfig, modelName: async () => "Opus 5.6", reviewers: async () => [], models: async () => { throw new Error("unread"); }, start };
	const draw = (shownOffer: ReviewOffer = offer) => act(async () => { tree = create(<ReviewQuestionContext.Provider value={actions}><CardPickerStage raising={{ headerBottom: 0, raise: () => {} }}><ReviewQuestionCard activity={ask({}, { requestId: "r11" })} offer={shownOffer} onResolve={resolve} /></CardPickerStage></ReviewQuestionContext.Provider>); });
	const reviewer = { harness: "claude-code", agentConfig: { model: "claude-opus-5-6", effort: "high" } };
	const box = (number: number) => host((props) => props.accessibilityRole === "checkbox" && String(props.accessibilityLabel).includes(`#${number}`));
	const tick = (number: number) => act(async () => { box(number).props.onPress(); });

	beforeEach(() => { vi.clearAllMocks(); start.mockImplementation(async () => {}); projectConfig.mockResolvedValue({}); forgetStartedReviews("r11"); forgetReviewDraft("r11"); });

	it("offers another try when the reviewer cannot be read, instead of starting on a different one", async () => {
		projectConfig.mockRejectedValueOnce(new Error("Offline"));
		await draw({ projectId: "app", harness: "codex", prs: [pr(1)] });
		expect(shown()).toContain("Offline");
		await press("Try again");
		expect(row("Review").props.disabled).toBe(false);
		expect(shown()).not.toContain("Offline");
	});

	it("reviews only the ticked pull requests, and answers with the names on its row", async () => {
		await draw();
		expect(row("Review all 3").props.disabled).toBe(false);
		await tick(2);
		await act(async () => tree.unmount());
		await draw();
		expect(box(2).props.accessibilityState.checked).toBe(false);
		await press("Review 2");
		expect(start.mock.calls.map(([started, by]) => [started.number, by])).toEqual([[1, reviewer], [3, reviewer]]);
		expect(resolve).toHaveBeenCalledWith("r11", "accept", { question_0: "Review started with Claude · Opus 5.6 · High for #1, #3", prs: ["u1", "u3"], offered: ["u1", "u2", "u3"], reviewer });
	});

	it("has nothing to start when none is ticked", async () => {
		await draw();
		for (const number of [1, 2, 3]) await tick(number);
		expect(row("Review").props.disabled).toBe(true);
	});

	it("keeps what started when another fails: same reviewer, no second start, and the failed one can be left out", async () => {
		start.mockImplementation(async ({ number }) => { if (number === 2) throw new Error("Busy"); });
		await draw();
		await press("Review all 3");
		expect(shown()).toContain("#2: Busy");
		expect(resolve).not.toHaveBeenCalled();
		expect(box(1).props.disabled).toBe(true);
		expect(host((props) => props.testID === "review-reviewer-button").props.disabled).toBe(true);
		await tick(2);
		await press("Review 2");
		expect(start.mock.calls.map(([started]) => started.number)).toEqual([1, 2, 3]);
		expect(resolve).toHaveBeenCalledWith("r11", "accept", expect.objectContaining({ prs: ["u1", "u3"], offered: ["u1", "u2", "u3"], reviewer }));
	});

	it("starts on the reviewer picked, still picked when the chat is opened again", async () => {
		await draw();
		await press("Reviewer, Claude, Opus 5.6, High");
		expect(row("Reviewer, Claude, Opus 5.6, High").props.accessibilityState.expanded).toBe(true);
		expect(wheel.props!.picked).toEqual({ harness: "claude-code", config: offer.reviewerConfig });
		const next: PickedReviewer = { harness: "", config: { effort: "low" } };
		await act(async () => wheel.props!.onPick(next));
		expect(row("Reviewer, Codex, Low").props.disabled).toBe(false);
		await act(async () => tree.unmount());
		projectConfig.mockResolvedValue({ reviewers: [{ harness: "codex", agentConfig: { model: "gpt-5.5", effort: "high" } }] });
		await draw();
		await press("Review all 3");
		expect(start.mock.calls[0][1]).toEqual({ harness: "codex", agentConfig: { model: "gpt-5.5", effort: "low" } });
	});

	it("once answered shows only what was started and by whom, or how it ended", async () => {
		const record = (rest: Partial<ConversationActivity>) => act(async () => { tree = create(<AnsweredReview activity={ask({}, rest)} offer={offer} />); });
		await record({ status: "resolved", inputResponse: { action: "accept", content: { question_0: "Review started with Claude for #1, #3", prs: ["u1", "u3"], offered: ["u1", "u2", "u3"], reviewer } } });
		expect(shown()).toContain("Review started with Claude for #1, #3");
		expect(shown()).toContain("Change 3");
		expect(shown()).not.toContain("Change 2");
		await record({ status: "failed" });
		expect(shown()).toContain("Question expired");
		expect(shown()).toContain("Change 2");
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

	it("starts each offered review once, and never answers no to one that started", async () => {
		const offer: ReviewOffer = { projectId: "app", harness: "codex", prs: [{ sessionId: "s1", url: "u1", number: 1 }, { sessionId: "s2", url: "u2", number: 2 }] };
		const reviewer = { harness: "claude-code", agentConfig: {} };
		const start = vi.fn(async (_pr: { number: number }) => {});
		const review = () => startOfferedReviews("r9", offer, offer.prs, reviewer, { hostId: "a", start }, (cause) => (cause as Error).message);
		start.mockImplementation(async (pr) => { if (pr.number === 2) throw new Error("Offline"); });
		await expect(review()).rejects.toThrow("#2: Offline");
		expect(reviewAnswer("r9", offer, "Claude")).toMatchObject({ question_0: "Review started with Claude for #1", prs: ["u1"], offered: ["u1", "u2"], reviewer });
		vi.resetModules();
		const reopened = await import("./reviewQuestion");
		expect(reopened.reviewAnswer("r9", offer, "Claude")).toMatchObject({ prs: ["u1"], reviewer });
		start.mockImplementation(async () => {});
		await review();
		expect(start.mock.calls.map(([pr]) => pr.number)).toEqual([1, 2, 2]);
		expect(reviewAnswer("r9", offer, "Claude")).toMatchObject({ question_0: "Review started with Claude for #1, #2", prs: ["u1", "u2"] });
		forgetStartedReviews("r9");
	});

	it("forgets only a forgotten machine's started reviews, failing while they are still kept, and answers nothing for a start that lands later", async () => {
		const offer: ReviewOffer = { projectId: "app", harness: "codex", prs: [{ sessionId: "s1", url: "u1", number: 1 }] };
		const review = (requestId: string, hostId: string, start: () => Promise<void>) => startOfferedReviews(requestId, offer, offer.prs, { harness: "claude-code", agentConfig: {} }, { hostId, start }, String);
		await review("kept", "a", async () => {});
		await review("gone", "b", async () => {});
		let land!: () => void;
		const late = review("late", "b", () => new Promise<void>((done) => { land = done; }));
		storage.fails = true;
		expect(() => forgetStartedReviewsOf("b")).toThrow("Storage failed");
		storage.fails = false;
		forgetStartedReviewsOf("b");
		land();
		await expect(late).rejects.toThrow("removed from the phone");
		expect([...stored.values()].join()).toContain("kept");
		expect([...stored.values()].join()).not.toMatch(/gone|late/);
		forgetStartedReviews("kept");
	});

	it("sends one answer at a time, so a card drawn again cannot answer no while a review starts", async () => {
		let finish!: () => void;
		const no = vi.fn(async () => {});
		const yes = answerReviewOnce("r10", "yes", () => new Promise<void>((done) => { finish = done; }));
		expect(answerReviewOnce("r10", "no", no)).toBe(yes);
		expect(no).not.toHaveBeenCalled();
		finish();
		await yes.done;
		await answerReviewOnce("r10", "no", no).done;
		expect(no).toHaveBeenCalledOnce();
	});

	it("asks the newest of several open questions, and a turn's before one asked between turns", () => {
		const at = (id: string, sequence: number, turnId?: string) => ask({ question_0: two.question_0 }, { id, sequence, turnId });
		const asked = (...items: ConversationItem[]) => questionInChat({ items, harness: "claude-code" } as ConversationSnapshot, true)?.id;
		expect(asked(at("old", 1, "t"), at("new", 2, "t"), at("between", 3))).toBe("new");
		expect(asked(at("between", 1), at("turn", 2, "t"))).toBe("turn");
	});
});
