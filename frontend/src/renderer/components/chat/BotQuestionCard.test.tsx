import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { BotQuestionCard, cardQuestions } from "./BotQuestionCard";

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

	it("answers as soon as an option is picked, and shows it picked", () => {
		const onResolve = vi.fn(() => new Promise(() => {}));
		render(<BotQuestionCard activity={asked({ question_0: repo })} onResolve={onResolve} />);
		fireEvent.click(screen.getByRole("radio", { name: /ao-landing/ }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "accept", { question_0: "landing" });
		expect(screen.getByRole("radio", { name: /ao-landing/ })).toHaveAttribute("aria-checked", "true");
	});

	it("asks one question at a time and keeps an answered one as a card above", () => {
		const onResolve = vi.fn();
		render(<BotQuestionCard activity={asked({ question_0: repo, question_1: { ...repo, description: "And then?" } })} onResolve={onResolve} />);
		expect(screen.getByText("1 of 2")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("radio", { name: /alpha/ }));
		expect(onResolve).not.toHaveBeenCalled();
		expect(screen.getByTestId("bot-question-answered")).toHaveTextContent("alpha");
		expect(screen.getByText("And then?")).toBeInTheDocument();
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

	it("cancels from its close button", () => {
		const onResolve = vi.fn();
		render(<BotQuestionCard activity={asked({ question_0: repo })} onResolve={onResolve} />);
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(onResolve).toHaveBeenCalledWith("req-1", "cancel", undefined);
	});

	it("leaves a form it cannot draw to the dock", () => {
		expect(cardQuestions(asked({ name: { type: "string", title: "Name" } }))).toBeUndefined();
		expect(cardQuestions({ ...asked({ question_0: repo }), detail: { inputMode: "url", url: "https://example.com" } })).toBeUndefined();
	});
});
