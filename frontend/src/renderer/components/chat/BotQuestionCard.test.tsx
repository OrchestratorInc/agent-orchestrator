import { act, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { readChatElicitationDraft, writeChatElicitationDraft } from "../../lib/chat-drafts";
import type { ConversationActivity } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";
import { AnsweredQuestions, BotQuestionCard, cardQuestions } from "./BotQuestionCard";
import { ElicitationDock } from "./ElicitationDock";
import { forgetQuestionDraft, keepQuestionDraft, questionDraft } from "./questionDrafts";

/** The card's time and Copy carry tooltips, which the app provides once for every chat. */
function render(ui: ReactElement) {
	const result = rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
	return { ...result, rerender: (next: ReactElement) => result.rerender(<TooltipProvider>{next}</TooltipProvider>) };
}

const custom = (questionId: string) => ({ _askUserQuestionCustomAnswer: { questionId, isCustomAnswer: true } });

function asked(properties: Record<string, Record<string, unknown>>, required: string[] = []): ConversationActivity {
	return {
		kind: "activity", id: "q", sequence: 1, revision: 1, requestId: "req-1",
		activityKind: "user_input", status: "pending", summary: "Question", createdAt: "2026-12-17T00:00:00Z",
		detail: { inputMode: "form", message: "Which repo first?", schema: { type: "object", properties, required } },
	};
}

const repo = {
	type: "string", title: "Repo", description: "Which repo first?",
	oneOf: [{ const: "alpha", title: "alpha", description: "The alpha repo" }, { const: "landing", title: "ao-landing" }],
};

describe("BotQuestionCard", () => {
	it("lists each option as a row, then offers Something else", () => {
		render(<BotQuestionCard activity={asked({ question_0: repo, question_0_custom: { type: "string", title: "Other", _meta: custom("question_0") } })} onResolve={vi.fn()} />);
		const options = screen.getAllByRole("radio");
		expect(options.map((option) => option.textContent)).toEqual(["alpha" + "The alpha repo", "ao-landing"]);
		expect(screen.getByText("Something else")).toBeInTheDocument();
	});

	it("leaves a form to the dock when the field beside a question is an answer of its own", () => {
		const note = { type: "string", title: "Note" };
		expect(cardQuestions(asked({ question_0: repo, question_0_custom: note }, ["question_0", "question_0_custom"]))).toBeUndefined();
		expect(cardQuestions(asked({ question_0: repo, question_0_custom: { ...note, _meta: custom("question_0") } }))).toHaveLength(1);
		// Shown once answered, a written field reads on the card; any other kind keeps the dock's history.
		expect(cardQuestions(asked({ question_0: repo, question_0_custom: note }), undefined, "show")).toHaveLength(1);
		expect(cardQuestions(asked({ question_0: repo, question_0_custom: { type: "boolean", title: "Notify" } }), undefined, "show")).toBeUndefined();
	});

	it("answers as soon as an option is picked, and shows it picked", () => {
		const onResolve = vi.fn(() => new Promise(() => {}));
		render(<BotQuestionCard activity={asked({ question_0: repo })} onResolve={onResolve} />);
		fireEvent.click(screen.getByRole("radio", { name: /ao-landing/ }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "accept", { question_0: "landing" });
		expect(screen.getByRole("radio", { name: /ao-landing/ })).toHaveAttribute("aria-checked", "true");
		// One choice reads by its tint alone: no box and no tick.
		expect(screen.getByRole("radio", { name: /ao-landing/ }).querySelector("[data-pick-box]")).toBeNull();
		expect(screen.getByRole("radio", { name: /alpha/ }).querySelector("[data-pick-box]")).toBeNull();
	});

	it("asks one question at a time, in one card that moves on in place", () => {
		const onResolve = vi.fn();
		render(<BotQuestionCard activity={asked({ question_0: repo, question_1: { ...repo, description: "And then?" } })} onResolve={onResolve} />);
		expect(screen.getByText("1 of 2")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("radio", { name: /alpha/ }));
		expect(onResolve).not.toHaveBeenCalled();
		// The first question is not left behind as a card above: one card, now on the second question.
		expect(screen.queryByTestId("bot-question-answered")).toBeNull();
		expect(screen.getAllByTestId("bot-question-card")).toHaveLength(1);
		expect(screen.getByText("And then?")).toBeInTheDocument();
		expect(screen.getByText("2 of 2")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("radio", { name: /ao-landing/ }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "accept", { question_0: "alpha", question_1: "landing" });
	});

	it("sends a written answer in the question's Other field", () => {
		const onResolve = vi.fn();
		render(<BotQuestionCard activity={asked({ question_0: repo, question_0_custom: { type: "string", title: "Other", _meta: custom("question_0") } })} onResolve={onResolve} />);
		fireEvent.click(screen.getByText("Something else"));
		fireEvent.change(screen.getByRole("textbox", { name: "Something else" }), { target: { value: "  both  " } });
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "accept", { question_0_custom: "both" });
	});

	it("keeps a written answer whose send failed, to try again", async () => {
		const onResolve = vi.fn(() => Promise.reject(new Error("Offline")));
		render(<BotQuestionCard activity={asked({ question_0: repo, question_0_custom: { type: "string", title: "Other", _meta: custom("question_0") } })} onResolve={onResolve} />);
		fireEvent.click(screen.getByText("Something else"));
		fireEvent.change(screen.getByRole("textbox", { name: "Something else" }), { target: { value: "both" } });
		await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send answer" })); });
		expect(screen.getByRole("alert")).toHaveTextContent("Offline");
		expect(screen.getByRole("textbox", { name: "Something else" })).toHaveValue("both");
	});

	it("comes back with the answers given so far", () => {
		const form = asked({ question_0: repo, question_1: { ...repo, description: "And then?" } });
		const first = render(<BotQuestionCard activity={form} onResolve={vi.fn()} />);
		fireEvent.click(screen.getByRole("radio", { name: /alpha/ }));
		first.unmount();
		render(<BotQuestionCard activity={form} onResolve={vi.fn()} />);
		expect(screen.getByText("And then?")).toBeInTheDocument();
		// The first answer comes back with it: Back opens that question with its pick.
		fireEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("radio", { name: /alpha/ })).toHaveAttribute("aria-checked", "true");
	});

	it("opens a question with its written answer when going Back", () => {
		const other = { type: "string", title: "Other", _meta: custom("question_0") };
		render(<BotQuestionCard activity={asked({ question_0: repo, question_0_custom: other, question_1: { ...repo, description: "And then?" } }, ["question_0"])} onResolve={vi.fn()} />);
		fireEvent.click(screen.getByText("Something else"));
		fireEvent.change(screen.getByRole("textbox", { name: "Something else" }), { target: { value: "both" } });
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
		expect(screen.getByText("And then?")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("textbox", { name: "Something else" })).toHaveValue("both");
	});

	it.each(["Continue", "Send answer"])("sends a multi-choice question's picks and written answer together from %s", (button) => {
		const onResolve = vi.fn();
		const multi = { type: "array", description: "Which repos?", items: { anyOf: repo.oneOf } };
		const other = { type: "string", title: "Other", _meta: custom("question_0") };
		render(<BotQuestionCard activity={asked({ question_0: multi, question_0_custom: other })} onResolve={onResolve} />);
		fireEvent.click(screen.getByRole("checkbox", { name: /alpha/ }));
		fireEvent.click(screen.getByText("Something else"));
		fireEvent.change(screen.getByRole("textbox", { name: "Something else" }), { target: { value: "both" } });
		fireEvent.click(screen.getByRole("button", { name: button }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "accept", { question_0: ["alpha"], question_0_custom: "both" });
	});

	it("keeps a written answer on its own question when the dock moved on", () => {
		const second = { ...repo, description: "And then?" };
		const activity = asked({ question_0: repo, question_0_custom: { type: "string", title: "Other", _meta: custom("question_0") }, question_1: second, question_1_custom: { type: "string", title: "Other", _meta: custom("question_1") } });
		keepQuestionDraft("q", { values: { question_0: "alpha" }, step: 1, written: { field: "question_0_custom", text: "half typed" } });
		render(<BotQuestionCard activity={activity} onResolve={vi.fn()} />);
		expect(screen.getByText("And then?")).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Something else" })).toBeNull();
	});

	it("keeps text still being typed when going Back and returning", () => {
		const other = (id: string) => ({ type: "string", title: "Other", _meta: custom(id) });
		render(<BotQuestionCard activity={asked({ question_0: repo, question_0_custom: other("question_0"), question_1: { ...repo, description: "And then?" }, question_1_custom: other("question_1") })} onResolve={vi.fn()} />);
		fireEvent.click(screen.getByRole("radio", { name: /alpha/ }));
		fireEvent.click(screen.getByText("Something else"));
		fireEvent.change(screen.getByRole("textbox", { name: "Something else" }), { target: { value: "half typed" } });
		fireEvent.click(screen.getByRole("button", { name: "Back" }));
		fireEvent.click(screen.getByRole("radio", { name: /alpha/ }));
		expect(screen.getByRole("textbox", { name: "Something else" })).toHaveValue("half typed");
	});

	it("keeps the question's own line breaks", () => {
		render(<BotQuestionCard activity={asked({ question_0: { ...repo, description: "Pick one:\nA) keep\nB) drop" } })} onResolve={vi.fn()} />);
		expect(screen.getByTestId("bot-question-card").querySelector(".whitespace-pre-wrap")).toHaveTextContent("Pick one:");
	});

	it("dismisses a required question from Skip", () => {
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(<BotQuestionCard activity={asked({ question_0: repo }, ["question_0"])} onResolve={onResolve} />);
		fireEvent.click(screen.getByRole("button", { name: "Skip" }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "cancel", undefined);
	});

	it("picks by number, opens Something else on 0 and keeps focus in the card on the next question", () => {
		const onResolve = vi.fn();
		const other = (id: string) => ({ type: "string", title: "Other", _meta: custom(id) });
		render(<BotQuestionCard activity={asked({ question_0: repo, question_1: { ...repo, description: "And then?" }, question_1_custom: other("question_1") })} onResolve={onResolve} />);
		const first = screen.getByRole("radio", { name: /alpha/ });
		first.focus();
		fireEvent.keyDown(first, { key: "2" });
		expect(screen.getByText("And then?")).toBeInTheDocument();
		expect(screen.getByTestId("bot-question-card")).toContainElement(document.activeElement as HTMLElement);
		fireEvent.keyDown(document.activeElement!, { key: "0" });
		expect(screen.getByRole("textbox", { name: "Something else" })).toBeInTheDocument();
		fireEvent.keyDown(screen.getByRole("textbox", { name: "Something else" }), { key: "1" });
		expect(onResolve).not.toHaveBeenCalled();
	});

	it("lets the dock's own answer replace text left unsent on the card", () => {
		const activity = asked({ question_0: repo, question_0_custom: { type: "string", title: "Other", _meta: custom("question_0") } });
		const card = render(<BotQuestionCard activity={activity} onResolve={vi.fn()} />);
		fireEvent.click(screen.getByText("Something else"));
		fireEvent.change(screen.getByRole("textbox", { name: "Something else" }), { target: { value: "foo" } });
		card.unmount();
		const dock = render(<ElicitationDock activity={activity} onResolve={vi.fn()} />);
		fireEvent.click(screen.getByRole("radio", { name: /alpha/ }));
		dock.unmount();
		render(<BotQuestionCard activity={activity} onResolve={vi.fn()} />);
		expect(screen.queryByRole("textbox", { name: "Something else" })).toBeNull();
		expect(screen.getByRole("radio", { name: /alpha/ })).toHaveAttribute("aria-checked", "true");
	});

	it("keeps text left unsent on the card when the dock only showed the question", () => {
		const activity = asked({ question_0: repo, question_0_custom: { type: "string", title: "Other", _meta: custom("question_0") } });
		const card = render(<BotQuestionCard activity={activity} onResolve={vi.fn()} />);
		fireEvent.click(screen.getByText("Something else"));
		fireEvent.change(screen.getByRole("textbox", { name: "Something else" }), { target: { value: "foo" } });
		card.unmount();
		render(<ElicitationDock activity={activity} onResolve={vi.fn()} />).unmount();
		render(<BotQuestionCard activity={activity} onResolve={vi.fn()} />);
		expect(screen.getByRole("textbox", { name: "Something else" })).toHaveValue("foo");
	});

	it("forgets the question's draft once it is answered", async () => {
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(<BotQuestionCard activity={asked({ question_0: repo })} onResolve={onResolve} />);
		await act(async () => fireEvent.click(screen.getByRole("radio", { name: /alpha/ })));
		expect(questionDraft("q")).toBeUndefined();
	});

	it("takes several picks before Continue on a multi-choice question", () => {
		const onResolve = vi.fn();
		const multi = { type: "array", description: "Which repos?", items: { anyOf: repo.oneOf } };
		render(<BotQuestionCard activity={asked({ question_0: multi }, ["question_0"])} onResolve={onResolve} />);
		fireEvent.click(screen.getByRole("checkbox", { name: /alpha/ }));
		fireEvent.click(screen.getByRole("checkbox", { name: /ao-landing/ }));
		expect(onResolve).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "accept", { question_0: ["alpha", "landing"] });
	});

	it("draws a box on every option of a multi-choice question, ticked once picked", () => {
		const multi = { type: "array", description: "Which repos?", items: { anyOf: repo.oneOf } };
		render(<BotQuestionCard activity={asked({ question_0: multi }, ["question_0"])} onResolve={vi.fn()} />);
		const boxes = () => screen.getAllByRole("checkbox").map((row) => row.querySelector("[data-pick-box]"));
		expect(boxes().every((box) => box !== null)).toBe(true);
		expect(boxes().map((box) => box?.hasAttribute("data-picked-mark"))).toEqual([false, false]);
		fireEvent.click(screen.getByRole("checkbox", { name: /alpha/ }));
		expect(boxes().map((box) => box?.hasAttribute("data-picked-mark"))).toEqual([true, false]);
	});

	it("ticks a picked (Recommended) option in place, with no row of its own", () => {
		const recommended = { ...repo, oneOf: [{ const: "alpha", title: "alpha (Recommended)" }, { const: "landing", title: "ao-landing" }] };
		render(<AnsweredQuestions activity={asked({ question_0: recommended })} content={{ question_0: "alpha" }} ending="Cancelled" />);
		const rows = [...document.querySelectorAll("[data-history-question] .chat-question-option")];
		expect(rows.map((row) => [row.firstElementChild?.textContent, row.hasAttribute("data-checked")])).toEqual([["alpha", true], ["ao-landing", false]]);
		// One choice reads by its tint, and "Picked" for a screen reader: no box or tick.
		expect(rows.map((row) => Boolean(row.querySelector("[data-pick-box]")))).toEqual([false, false]);
		expect(rows[0]).toHaveTextContent("Picked");
	});

	it("has no close button, and shows where it stands as dots with Back, Skip and the next step on the right", () => {
		const onResolve = vi.fn();
		const optional = { ...repo, description: "And then?" };
		render(<BotQuestionCard activity={asked({ question_0: repo, question_1: optional }, ["question_0"])} onResolve={onResolve} />);
		expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
		const pager = document.querySelector("[data-question-pager]");
		expect(pager?.querySelectorAll("span[aria-hidden]")).toHaveLength(2);
		expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
		fireEvent.click(screen.getByRole("radio", { name: /alpha/ }));
		expect(screen.getByText("And then?")).toBeInTheDocument();
		// Back returns to the first question; its answer is kept.
		fireEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("group", { name: /Which|repo/i })).toBeInTheDocument();
		expect(onResolve).not.toHaveBeenCalled();
	});

	it("leaves a form it cannot draw to the dock", () => {
		expect(cardQuestions(asked({ name: { type: "string", title: "Name" } }))).toBeUndefined();
		expect(cardQuestions({ ...asked({ question_0: repo }), detail: { inputMode: "url", url: "https://example.com" } })).toBeUndefined();
	});
});

describe("BotQuestionCard once a message was sent after it", () => {
	it("lists every option greyed out, takes no pick and offers only Back and Next", () => {
		const onResolve = vi.fn();
		const second = { ...repo, description: "And then?" };
		render(<BotQuestionCard activity={asked({ question_0: repo, question_1: second })} onResolve={onResolve} superseded />);
		expect(screen.queryByRole("radio")).toBeNull();
		expect(screen.queryByRole("checkbox")).toBeNull();
		expect(screen.getByText("alpha")).toBeInTheDocument();
		expect(screen.getByText("ao-landing")).toBeInTheDocument();
		expect(screen.queryByText("Skipped")).toBeNull();
		expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
		expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
		fireEvent.click(screen.getByText("alpha"));
		expect(onResolve).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Next" }));
		expect(screen.getByText("And then?")).toBeInTheDocument();
	});

	it("still lets the person skip a question the bot waits on, as when its cancel failed", async () => {
		const onResolve = vi.fn().mockRejectedValueOnce(new Error("Daemon unreachable")).mockResolvedValue(undefined);
		render(<BotQuestionCard activity={asked({ question_0: repo })} onResolve={onResolve} superseded />);
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Skip" })));
		expect(onResolve).toHaveBeenLastCalledWith("req-1", "cancel", undefined);
		expect(screen.getByRole("alert")).toHaveTextContent("Daemon unreachable");
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Skip" })));
		expect(onResolve).toHaveBeenCalledTimes(2);
	});
});

describe("AnsweredQuestions", () => {
	const second = { ...repo, description: "And then?" };
	it("steps through several questions in one card, every option listed and the pick marked", () => {
		const { container } = render(<AnsweredQuestions activity={asked({ question_0: repo, question_1: second })} content={{ question_0: "alpha", question_1: "landing" }} ending="Cancelled" />);
		expect(container.querySelectorAll("[data-testid=bot-question-answered]")).toHaveLength(1);
		expect(screen.getByText("Which repo first?")).toBeInTheDocument();
		// The other option stays listed beside the pick.
		expect(screen.getByText("ao-landing")).toBeInTheDocument();
		expect(screen.getByText("alpha").closest("[data-checked]")).not.toBeNull();
		expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Next" }));
		expect(screen.getByText("And then?")).toBeInTheDocument();
		expect(screen.getByText("ao-landing").closest("[data-checked]")).not.toBeNull();
		expect(screen.getByText("alpha")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByText("Which repo first?")).toBeInTheDocument();
	});

	it("has no Back or Next for a single question", () => {
		render(<AnsweredQuestions activity={asked({ question_0: repo })} content={{ question_0: "alpha" }} ending="Cancelled" />);
		expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
	});
});

describe("BotQuestionCard draft preservation with ElicitationDock", () => {
	it("preserves a saved draft when an untouched card mounts before switching to the dock", async () => {
		localStorage.clear();
		forgetQuestionDraft("q-saved");
		const scope = { sessionId: "s-saved", incarnation: "inc-saved" };
		const form = {
			...asked({ question_0: repo, question_1: { ...repo, description: "And then?" } }),
			id: "q-saved",
			requestId: "req-saved",
		};
		writeChatElicitationDraft(scope, {
			requestId: "req-saved",
			values: { question_0: "alpha" },
			activeQuestion: 1,
		});

		const card = render(<BotQuestionCard activity={form} draftScope={scope} onResolve={vi.fn()} />);
		expect(screen.getByText("And then?")).toBeInTheDocument();
		card.unmount();

		render(<ElicitationDock activity={form} draftScope={scope} onResolve={vi.fn()} />);
		expect(screen.getByText("And then?")).toBeInTheDocument();
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 200));
		});
		expect(readChatElicitationDraft(scope, "req-saved")).toMatchObject({
			values: { question_0: "alpha" },
			activeQuestion: 1,
		});
	});

	it("keeps schema defaults when an untouched card mounts before switching to the dock", () => {
		localStorage.clear();
		forgetQuestionDraft("q-default");
		const scope = { sessionId: "s-default", incarnation: "inc-default" };
		const form = {
			...asked({ question_0: { ...repo, default: "landing" } }),
			id: "q-default",
			requestId: "req-default",
		};

		const card = render(<BotQuestionCard activity={form} draftScope={scope} onResolve={vi.fn()} />);
		card.unmount();

		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(<ElicitationDock activity={form} draftScope={scope} onResolve={onResolve} />);
		expect(screen.getByRole("radio", { name: "ao-landing" })).toBeChecked();
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledWith("req-default", "accept", { question_0: "landing" });
	});
});
