import { render as rtlRender, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import type { ConversationActivity, ConversationMessage, ConversationTurn } from "../../types/conversation";
import { BubbleReplies } from "./ChatTimelineItems";
import { ElicitationHistory, QueuedAnswersContext, queuedAnswers } from "./ElicitationDock";

// A bubble's Copy button has a tooltip, which needs its provider.
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider });

function question(overrides: Partial<ConversationActivity> = {}): ConversationActivity {
	return {
		kind: "activity", id: "question-1", sequence: 1, revision: 1,
		activityKind: "user_input", status: "resolved", summary: "Choose worktrees",
		createdAt: "2026-10-19T00:00:00Z",
		detail: {
			inputMode: "form", message: "Which worktrees should I delete?",
			schema: {
				type: "object",
				properties: {
					question_0: {
						type: "array", title: "Delete",
						items: { anyOf: [
							{ const: "a", title: "fix/login", description: "Merged with no local changes" },
							{ const: "b", title: "fix/settings" },
						] },
					},
					question_0_custom: { type: "string", title: "Other" },
				},
			},
		},
		inputResponse: { action: "accept", content: { question_0: ["a", "b"], question_0_custom: "Keep fix/settings until I check it.\nShow me the names first." } },
		...overrides,
	};
}

describe("ElicitationHistory", () => {
	it("shows a queued answer as queued only until it is sent, steered or deleted", () => {
		const answer = (turnId: string, clientMessageId: string): ConversationMessage => ({
			kind: "message", id: `${turnId}-message`, turnId, sequence: 2, revision: 0, role: "user", origin: "human",
			text: "fix/login, fix/settings", streaming: false, createdAt: "2026-10-19T00:00:01Z", clientMessageId,
		});
		const queuedFor = (state: ConversationTurn["state"]) => queuedAnswers(
			[answer("t-answer", "input-answer:question-1"), answer("t-typed", "typed-follow-up")],
			[{ id: "t-answer", state }, { id: "t-typed", state: "queued" }],
		);
		expect([...queuedAnswers([answer("t-retry", "input-answer:retry:2:question-1")], [{ id: "t-retry", state: "queued" }])]).toEqual(["question-1"]);
		const card = (queued: ReadonlySet<string>, activity = question({ requestId: "question-1" })) => (
			<QueuedAnswersContext.Provider value={queued}><ElicitationHistory activity={activity} /></QueuedAnswersContext.Provider>
		);

		const { rerender } = render(card(queuedFor("queued")));
		expect(screen.getByText("Which worktrees should I delete?")).toBeVisible();
		expect(screen.getByText("Answer queued")).toBeVisible();
		expect(screen.queryByText("fix/login, fix/settings")).not.toBeInTheDocument();

		for (const state of ["running", "completed"] as const) {
			rerender(card(queuedFor(state)));
			expect(screen.getByText("fix/login, fix/settings")).toBeVisible();
			expect(screen.queryByText("Answer queued")).not.toBeInTheDocument();
		}

		rerender(card(queuedFor("cancelled"), question({ requestId: "question-1", inputResponse: { action: "cancel" } })));
		expect(screen.getByText("Cancelled")).toBeVisible();
		expect(screen.queryByText("fix/login, fix/settings")).not.toBeInTheDocument();
	});

	it("keeps the line breaks in a question's text", () => {
		const { container } = render(<ElicitationHistory activity={question({
			detail: { inputMode: "url", message: "Pick one:\nA) keep\nB) delete", url: "https://example.com" },
			inputResponse: { action: "accept" },
		})} />);
		const text = [...container.querySelectorAll(".whitespace-pre-wrap")].find((node) => node.textContent?.includes("A) keep"));
		expect(text?.textContent).toContain("Pick one:\nA) keep\nB) delete");
	});

	it("retains the full prompt, selected option labels, and verbatim feedback", () => {
		render(<ElicitationHistory activity={question()} />);
		expect(screen.getByText("Which worktrees should I delete?")).toBeVisible();
		expect(screen.getByText("fix/login, fix/settings")).toBeVisible();
		expect(screen.getByText("Keep fix/settings until I check it.\nShow me the names first.", { normalizer: (value) => value })).toBeVisible();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});

	it("shows only the question and the picked answer once answered", () => {
		render(<ElicitationHistory activity={question({
			detail: { inputMode: "form", message: "What should the new agent work on?", schema: { properties: {
				question_0: { type: "string", title: "Agent task", oneOf: [
					{ const: "review", title: "Review PR #10 (Recommended)", description: "Run AO's native reviewer on the PR." },
					{ const: "fix", title: "Fix the failing check" },
				] },
				question_0_custom: { type: "string", title: "Other" },
			} } },
			inputResponse: { action: "accept", content: { question_0: "review" } },
		})} />);
		expect(screen.getByText("What should the new agent work on?")).toBeVisible();
		expect(screen.getByText("Review PR #10")).toBeVisible();
		expect(screen.queryByText("Answered")).not.toBeInTheDocument();
		expect(screen.queryByText("Agent task")).not.toBeInTheDocument();
		expect(screen.queryByText(/Recommended/)).not.toBeInTheDocument();
		expect(screen.queryByText(/native reviewer/)).not.toBeInTheDocument();
	});

	it("associates each answer with its full prompt in a multi-question form", () => {
		render(<ElicitationHistory activity={question({
			detail: { schema: { properties: {
				question_0: { title: "Delete", description: "Which worktrees should I delete?" },
				question_1: { title: "Keep", description: "Which worktrees should I keep?" },
			} } },
			inputResponse: { action: "accept", content: { question_0: "fix/login", question_1: "fix/settings" } },
		})} />);
		expect(screen.getByText("Which worktrees should I delete?").closest("[data-history-question]")).toHaveTextContent("fix/login");
		expect(screen.getByText("Which worktrees should I keep?").closest("[data-history-question]")).toHaveTextContent("fix/settings");
	});

	it("pairs each Antigravity answer with the prompt from its field title", () => {
		render(<ElicitationHistory activity={question({
			detail: { message: "The agent has a question.", schema: { properties: {
				q1: { type: "string", title: "Which color?", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] },
				q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which color?" },
			} } },
			inputResponse: { action: "accept", content: { q1: "2" } },
		})} harness="agy" />);
		expect(screen.getByText("Which color?").closest("[data-history-question]")).toHaveTextContent("Blue");
		expect(screen.queryByText("The agent has a question.")).not.toBeInTheDocument();
	});

	it("keeps another agent's q1 form under its message", () => {
		render(<ElicitationHistory activity={question({
			detail: { message: "Pick a color.", schema: { properties: {
				q1: { type: "string", title: "Color", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] },
			} } },
			inputResponse: { action: "accept", content: { q1: "2" } },
		})} harness="claude-code" />);
		expect(screen.getByText("Pick a color.")).toBeVisible();
		expect(screen.getByText("Color").parentElement).toHaveTextContent("Blue");
	});

	it.each([
		{ action: "decline", label: "Skipped" },
		{ action: "cancel", label: "Cancelled" },
	] satisfies Array<{ action: "decline" | "cancel"; label: string }>)("shows $label without claiming an answer", ({ action, label }) => {
		render(<ElicitationHistory activity={question({ inputResponse: { action } })} />);
		expect(screen.getByText(label)).toBeVisible();
		expect(screen.getByText("Which worktrees should I delete?")).toBeVisible();
		expect(screen.queryByText("Answered")).not.toBeInTheDocument();
		expect(screen.queryByText("Answer unavailable")).not.toBeInTheDocument();
	});

	it("preserves an expired question without presenting a stale answer as accepted", () => {
		render(<ElicitationHistory activity={question({ status: "failed" })} />);
		expect(screen.getByText("Question expired")).toBeVisible();
		expect(screen.queryByText("Answered")).not.toBeInTheDocument();
		expect(screen.queryByText(/Keep fix\/settings until/)).not.toBeInTheDocument();
	});

	it("keeps generic false and zero answers and omits empty optional fields", () => {
		render(<ElicitationHistory activity={question({
			detail: { message: "Confirm cleanup", schema: { properties: {
				removeBranches: { type: "boolean", title: "Remove local branches" },
				keepDays: { type: "integer", title: "Days to keep" },
				note: { type: "string", title: "Note" },
			} } },
			inputResponse: { action: "accept", content: { removeBranches: false, keepDays: 0, note: "" } },
		})} />);
		expect(screen.getByText("Remove local branches")).toBeVisible();
		expect(screen.getByText("No")).toBeVisible();
		expect(screen.getByText("0")).toBeVisible();
		expect(screen.queryByText("Note")).not.toBeInTheDocument();
	});

	it("retains URL consent as a read-only record", () => {
		render(<ElicitationHistory activity={question({
			detail: { inputMode: "url", message: "Connect the account", url: "https://example.com/connect" },
			inputResponse: { action: "accept" },
		})} />);
		expect(screen.getByText("Connect the account")).toBeVisible();
		expect(screen.getByText("https://example.com/connect")).toBeVisible();
		expect(screen.queryByText("Answer unavailable")).not.toBeInTheDocument();
	});

	it("draws a bot's answered question as one card, the pick ticked and the other options dimmed", () => {
		const { container } = render(
			<BubbleReplies.Provider value>
				<ElicitationHistory harness="claude-code" activity={question({
					detail: { inputMode: "form", message: "How should I proceed?", schema: { properties: {
						question_0: { type: "string", title: "Next step", oneOf: [{ const: "skip", title: "Skip the review for now" }, { const: "fix", title: "Fix origin" }] },
					} } },
					inputResponse: { action: "accept", content: { question_0: "skip" } },
				})} />
			</BubbleReplies.Provider>,
		);
		expect(container.querySelectorAll("[data-testid=bot-question-answered]")).toHaveLength(1);
		expect(container.querySelector("[data-history-question]")).toHaveTextContent("How should I proceed?");
		expect(container.querySelector("[data-history-answer]")).toHaveTextContent("Skip the review for now");
		// The option not picked stays listed, dimmed, as the card showed it.
		expect(screen.getByText("Fix origin")).toHaveClass("text-passive");
		expect(container.querySelectorAll("[data-history-answer]")).toHaveLength(1);
		expect(container.querySelector(".cursor-chat-human-message")).toBeNull();
	});

	it("keeps every pick and a written answer on the card", () => {
		const { container } = render(
			<BubbleReplies.Provider value>
				<ElicitationHistory activity={question()} />
			</BubbleReplies.Provider>,
		);
		expect([...container.querySelectorAll("[data-history-answer]")].map((row) => row.querySelector(".flex-1")?.textContent)).toEqual([
			"fix/login", "fix/settings", "Keep fix/settings until I check it.\nShow me the names first.",
		]);
	});

	it("says on the card how a question ended without an answer", () => {
		const { rerender } = render(
			<BubbleReplies.Provider value>
				<ElicitationHistory activity={question({ inputResponse: { action: "decline" } })} />
			</BubbleReplies.Provider>,
		);
		expect(screen.getByText("Skipped")).toHaveAttribute("data-history-ending");
		expect(document.querySelector("[data-history-answer]")).toBeNull();
		rerender(
			<BubbleReplies.Provider value>
				<ElicitationHistory activity={question({ inputResponse: undefined })} />
			</BubbleReplies.Provider>,
		);
		expect(screen.queryByText("Question closed")).toBeNull();
		expect(screen.getByText("This question was not answered.")).toHaveAttribute("data-history-ending");
	});
});
