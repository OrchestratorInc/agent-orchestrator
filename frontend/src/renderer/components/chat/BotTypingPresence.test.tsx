import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { BubbleReplies, LiveResponseStatus, LiveWorkingMarkOverride } from "./ChatTimelineItems";

const step = (id: string, summary = "Run tests") => ({
	id, kind: "activity", sequence: 1, turnId: "t1", createdAt: "2026-08-23T00:00:00Z",
	activityKind: "command", status: "running", summary,
}) as unknown as ConversationActivity;

function live(props: { task?: string; step?: ConversationActivity; replies?: number }) {
	return (
		<BubbleReplies.Provider value>
			<LiveWorkingMarkOverride.Provider value={<i />}>
				<LiveResponseStatus startedAt="2026-08-23T00:00:00Z" {...props} />
			</LiveWorkingMarkOverride.Provider>
		</BubbleReplies.Provider>
	);
}

const away = (root: HTMLElement) => root.querySelector(".bot-typing-presence")!.hasAttribute("data-away");

describe("a bot's typing bubble", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("is there while the bot thinks or works, and away while its reply is written", () => {
		const view = render(live({ task: "Thinking" }));
		expect(away(view.container)).toBe(false);
		view.rerender(live({ task: "Run tests", step: step("a") }));
		expect(away(view.container)).toBe(false);
		// Nothing under way to name: the reply is being written above.
		view.rerender(live({}));
		expect(away(view.container)).toBe(true);
		view.rerender(live({ task: "Thinking" }));
		expect(away(view.container)).toBe(false);
	});

	it("steps away for a beat when one task ends and the next starts", () => {
		const view = render(live({ task: "Run tests", step: step("a") }));
		act(() => void vi.advanceTimersByTime(2000));
		view.rerender(live({ task: "Run tests", step: step("b") }));
		expect(away(view.container)).toBe(true);
		act(() => void vi.advanceTimersByTime(500));
		expect(away(view.container)).toBe(false);
	});

	it("steps away when a message of the bot's lands, whatever the bubble says", () => {
		const view = render(live({ task: "Run tests", step: step("a"), replies: 0 }));
		view.rerender(live({ task: "Run tests", step: step("a"), replies: 1 }));
		expect(away(view.container)).toBe(true);
		// What it does next does not cut the pause short.
		act(() => void vi.advanceTimersByTime(200));
		view.rerender(live({ task: "Run tests", step: step("b"), replies: 1 }));
		expect(away(view.container)).toBe(true);
		act(() => void vi.advanceTimersByTime(550));
		expect(away(view.container)).toBe(false);
	});

	it("does not flicker through quick tasks in a row", () => {
		const view = render(live({ task: "Run tests", step: step("a") }));
		act(() => void vi.advanceTimersByTime(300));
		view.rerender(live({ task: "Run tests", step: step("b") }));
		expect(away(view.container)).toBe(false);
	});
});
