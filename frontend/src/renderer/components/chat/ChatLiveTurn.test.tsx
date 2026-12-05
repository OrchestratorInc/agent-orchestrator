import { act, cleanup, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "./ChatWorkspace";
import { chatFixture } from "../../lib/chat-fixture";
import type { ConversationItem, ConversationSnapshot, TurnState } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";

// A live turn's work sits in the conversation itself, not in a scroll box of its
// own: the transcript is the one thing that scrolls, and whatever the agent shows
// along the way (an image it rendered, say) stays where it is while the next steps
// arrive under it.

function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

const at = "2026-10-17T10:00:00Z";
const user: ConversationItem = { kind: "message", id: "u", turnId: "t", sequence: 1, revision: 0, role: "user", origin: "human", text: "Walk the repo", content: [], streaming: false, delivery: "accepted", createdAt: at };
const note: ConversationItem = { kind: "message", id: "note", turnId: "t", sequence: 2, revision: 0, role: "assistant", origin: "provider", text: "Checking the folder layout first.", streaming: false, createdAt: at };
const command: ConversationItem = { kind: "activity", id: "cmd", turnId: "t", sequence: 3, revision: 0, activityKind: "command", status: "completed", summary: "ls -la", detail: { command: "ls -la", exitCode: 0 }, createdAt: at };

function snapshot(state: TurnState, items: ConversationItem[]): ConversationSnapshot {
	return {
		...chatFixture,
		controller: { state: state === "running" ? "busy" : "ready" },
		turns: [{ id: "t", state, providerTurnId: "p", requestedAt: at, startedAt: at, completedAt: state === "running" ? undefined : at }],
		items,
		latestSequence: items.at(-1)!.sequence,
		oldestSequence: 1,
		continueTurnId: "",
	};
}

describe("live turn", () => {
	it("draws the agent's work in the conversation while the turn runs", () => {
		const reply: ConversationItem = { kind: "message", id: "reply", turnId: "t", sequence: 4, revision: 0, role: "assistant", origin: "provider", text: "Here is what I found so far", streaming: true, createdAt: at };
		render(<ChatWorkspace snapshot={snapshot("running", [user, note, command, reply])} />);

		const log = screen.getByRole("log", { name: "Conversation" });
		expect(within(log).getByText("Checking the folder layout first.")).toBeInTheDocument();
		expect(within(log).getByText("Here is what I found so far")).toBeInTheDocument();
	});

	it("keeps an image the agent showed open while its next step arrives", () => {
		const shown: ConversationItem = { kind: "message", id: "frames", turnId: "t", sequence: 4, revision: 0, role: "assistant", origin: "provider", text: "First frame:\n\n![Frame one](https://example.com/one.png)", streaming: false, createdAt: at };
		const next: ConversationItem = { kind: "activity", id: "render", turnId: "t", sequence: 5, revision: 0, activityKind: "command", status: "running", summary: "node render.js", detail: { command: "node render.js" }, createdAt: at };
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", [user, note, command, shown])} />);

		fireEvent.click(screen.getByRole("button", { name: "Open image: Frame one" }));
		expect(screen.getByRole("dialog")).toBeInTheDocument();

		rerender(<TooltipProvider><ChatWorkspace snapshot={snapshot("running", [user, note, command, shown, next])} /></TooltipProvider>);
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});

	it("does not reserve an empty row for Worked for while the turn is running", () => {
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", [user])} />);
		expect(document.querySelector("[data-turn-worked-gap]")).toBeNull();
		expect(document.querySelector("[data-turn-worked]")).toBeNull();

		const reply: ConversationItem = { kind: "message", id: "reply", turnId: "t", sequence: 2, revision: 0, role: "assistant", origin: "provider", text: "Done.", streaming: false, createdAt: at };
		rerender(<TooltipProvider><ChatWorkspace snapshot={snapshot("completed", [user, reply])} /></TooltipProvider>);
		expect(document.querySelector("[data-turn-worked-gap]")).toBeNull();
		expect(document.querySelector("[data-turn-worked]")).toBeInTheDocument();
	});

	it("folds the work under Worked for once the turn has finished", () => {
		const reply: ConversationItem = { kind: "message", id: "reply", turnId: "t", sequence: 4, revision: 0, role: "assistant", origin: "provider", text: "Here is what I found so far", streaming: false, createdAt: at };
		render(<ChatWorkspace snapshot={snapshot("completed", [user, note, command, reply])} />);

		expect(screen.getByRole("button", { name: /Worked for/ })).toBeInTheDocument();
		expect(screen.queryByText("Checking the folder layout first.")).toBeNull();
		expect(screen.getByText("Here is what I found so far")).toBeInTheDocument();
	});
});

// A reader who scrolled up into a running turn, or above it, keeps their place when
// it settles and its steps fold under "Worked for" all at once.
describe("settling under a reader who scrolled up", () => {
	const secondNote: ConversationItem = { kind: "message", id: "note-2", turnId: "t", sequence: 4, revision: 0, role: "assistant", origin: "provider", text: "Now the tests.", streaming: false, createdAt: at };
	const testRun: ConversationItem = { kind: "activity", id: "cmd-2", turnId: "t", sequence: 5, revision: 0, activityKind: "command", status: "completed", summary: "npm test", detail: { command: "npm test", exitCode: 0 }, createdAt: at };
	const reply: ConversationItem = { kind: "message", id: "reply", turnId: "t", sequence: 6, revision: 0, role: "assistant", origin: "provider", text: "All green.", streaming: false, createdAt: at };
	const items = [user, note, command, secondNote, testRun, reply];
	// A terminal switch hands its note over as the turn's prompt, which is not drawn,
	// so the turn opens on a step that folds away.
	const handoff: ConversationItem = { kind: "message", id: "handoff", turnId: "t", sequence: 1, revision: 0, role: "user", origin: "human", text: "<ao-handoff-request>Carry on from the terminal.</ao-handoff-request>", content: [], streaming: false, delivery: "accepted", createdAt: at };
	const handedOff = [handoff, ...items.slice(1)];
	let restoreLayout: (() => void) | undefined;
	afterEach(async () => {
		cleanup();
		// TanStack Virtual's scroll-reset debounce survives unmount in jsdom.
		// Drain it while window still exists, before this file's DOM is torn down.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 200));
		});
		restoreLayout?.();
		restoreLayout = undefined;
	});

	/**
	 * jsdom has no layout: stack the turn's rows 100px apart ("Worked for" is 28px)
	 * from `turnTop` down a scrollable log, as if earlier conversation filled the
	 * space above.
	 */
	function stubTurnLayout(log: HTMLElement, scrollTop: number, turnTop = 20) {
		const bounds = HTMLElement.prototype.getBoundingClientRect;
		const height = (row: Element) => (row.hasAttribute("data-turn-worked") ? 28 : 100);
		const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === log) return { ...bounds.call(this), top: 0, bottom: 800, height: 800 } as DOMRect;
			const turn = this.parentElement;
			if (!turn?.parentElement?.hasAttribute("data-chat-turn")) return bounds.call(this);
			let top = turnTop - log.scrollTop;
			for (const row of turn.children) {
				if (row === this) break;
				top += height(row);
			}
			return { ...bounds.call(this), top, bottom: top + height(this), height: height(this) } as DOMRect;
		});
		Object.defineProperty(log, "scrollHeight", { configurable: true, value: 3000 });
		Object.defineProperty(log, "clientHeight", { configurable: true, value: 800 });
		Object.defineProperty(log, "scrollTop", { configurable: true, writable: true, value: log.scrollHeight });
		restoreLayout = () => spy.mockRestore();
		// Browser wheel intent precedes the viewport movement. Cancelling a recent
		// programmatic scroll must record the old position, not the reader's destination.
		fireEvent.wheel(log, { deltaY: -120 });
		log.scrollTop = scrollTop;
		fireEvent.scroll(log);
	}

	function settle(rerender: (ui: ReactElement) => void, turnItems = items) {
		rerender(<TooltipProvider><ChatWorkspace snapshot={snapshot("completed", turnItems)} /></TooltipProvider>);
	}

	it("lands Worked for at the top of the view when the reader was among the steps", () => {
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", items)} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		// Rows: prompt 20, note 120, ls 220, second note 320, npm test 420, reply 520.
		// At 350 the second note sits across the top edge.
		stubTurnLayout(log, 350);

		settle(rerender);

		// Folded: prompt 20, "Worked for" 120, reply 148.
		expect(screen.getByRole("button", { name: /Worked for/ })).toBeInTheDocument();
		expect(log.scrollTop).toBe(120);
	});

	it("holds the reply still when the reader was already on it", () => {
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", items)} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		// The reply starts at 520, 40px above the top edge.
		stubTurnLayout(log, 560);

		settle(rerender);

		// Folded, the reply starts at 148: still 40px above the top edge.
		expect(log.scrollTop).toBe(188);
	});

	it("holds the view still when the whole turn is below it", () => {
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", handedOff)} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		// The view runs from 100 to 900; the turn starts below it, at 1200.
		stubTurnLayout(log, 100, 1200);

		settle(rerender, handedOff);

		expect(screen.getByRole("button", { name: /Worked for/ })).toBeInTheDocument();
		expect(log.scrollTop).toBe(100);
	});

	it("does not pull the reader to the bottom when a turn settles during an upward wheel hold", () => {
		let now = 0;
		const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", items)} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		const bounds = HTMLElement.prototype.getBoundingClientRect;
		const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === log) return { ...bounds.call(this), top: 0, bottom: 800, height: 800 } as DOMRect;
			return bounds.call(this);
		});
		restoreLayout = () => {
			spy.mockRestore();
			nowSpy.mockRestore();
		};
		Object.defineProperty(log, "scrollHeight", { configurable: true, value: 3000 });
		Object.defineProperty(log, "clientHeight", { configurable: true, value: 800 });
		Object.defineProperty(log, "scrollTop", { configurable: true, writable: true, value: 2100 });

		// Move past the opening snap window so followOrSnapToEnd uses followEnd.
		now = 2000;
		// Upward wheel arms the reader-intent hold before the scroll event clears pinnedRef.
		fireEvent.wheel(log, { deltaY: -120 });
		settle(rerender);

		// Settling must not pull scrollTop to the new end (2200) while the hold is active.
		expect(log.scrollTop).toBe(2100);
	});

	it("holds the view still when the turn starts partway down it", () => {
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", handedOff)} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		// The view runs from 700 to 1500: the turn starts 500px down it.
		stubTurnLayout(log, 700, 1200);

		settle(rerender, handedOff);

		// "Worked for" opens where the first step was, 500px down the view.
		expect(log.scrollTop).toBe(700);
	});
});

// The agent explains the options, asks the reader to pick one with a question card,
// and closes the turn with a short line once answered. The explanation is what the
// question asks about, so it stays beside the answered card instead of folding under
// "Worked for" with the steps.
describe("text that leads into a question", () => {
	const options: ConversationItem = { kind: "message", id: "options", turnId: "t", sequence: 4, revision: 0, role: "assistant", origin: "provider", text: "There are three ways to cache the build output.", streaming: false, createdAt: at };
	const ask: ConversationItem = { kind: "activity", id: "ask", turnId: "t", sequence: 5, revision: 0, activityKind: "mcp_tool", status: "completed", summary: "Which cache should we use?", detail: { providerToolName: "AskUserQuestion" }, createdAt: at };
	const question = (status: "pending" | "resolved"): ConversationItem => ({
		kind: "activity", id: "question", turnId: "t", sequence: 6, revision: status === "resolved" ? 1 : 0, activityKind: "user_input", status,
		summary: "Which cache should we use?", requestId: "question",
		inputResponse: status === "resolved" ? { action: "accept", content: { question_0_custom: "Skip it for now." } } : undefined,
		detail: { inputMode: "form", message: "Which cache should we use?" }, createdAt: at,
	});
	const noted: ConversationItem = { kind: "activity", id: "noted", turnId: "t", sequence: 7, revision: 0, activityKind: "command", status: "completed", summary: "echo skipped >> notes.md", detail: { command: "echo skipped >> notes.md", exitCode: 0 }, createdAt: at };
	const closing: ConversationItem = { kind: "message", id: "closing", turnId: "t", sequence: 8, revision: 0, role: "assistant", origin: "provider", text: "Understood, leaving the cache as it is.", streaming: false, createdAt: at };

	it("shows the text above the waiting question", () => {
		render(<ChatWorkspace snapshot={snapshot("running", [user, { ...options, streaming: true }, { ...ask, status: "pending" }, question("pending")])} onResolveInput={vi.fn()} />);

		expect(within(screen.getByRole("log", { name: "Conversation" })).getByText("There are three ways to cache the build output.")).toBeInTheDocument();
	});

	it("keeps the text readable once the question is answered and the turn has finished", () => {
		render(<ChatWorkspace snapshot={snapshot("completed", [user, note, command, options, ask, question("resolved"), noted, closing])} />);

		const conversation = screen.getByRole("log", { name: "Conversation" });
		const text = within(conversation).getByText("There are three ways to cache the build output.");
		expect(within(conversation).getByText("Understood, leaving the cache as it is.")).toBeInTheDocument();
		// The steps, and the text that did not lead into the question, still fold.
		expect(screen.getByRole("button", { name: /Worked for/ })).toBeInTheDocument();
		expect(within(conversation).queryByText("Checking the folder layout first.")).toBeNull();
		expect(within(conversation).queryByText("echo skipped >> notes.md")).toBeNull();
		// The text reads before the answered question.
		const card = within(conversation).getByText("Which cache should we use?");
		expect(text.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("folds earlier text when the text before the question is the turn's last reply", () => {
		render(<ChatWorkspace snapshot={snapshot("completed", [user, note, command, options, ask, question("resolved"), noted])} />);

		expect(screen.getByText("There are three ways to cache the build output.")).toBeInTheDocument();
		expect(screen.queryByText("Checking the folder layout first.")).toBeNull();
	});

	it("folds text that a reply from the user separates from the question", () => {
		const reply: ConversationItem = { kind: "message", id: "steer", turnId: "t", sequence: 5, revision: 0, role: "user", origin: "human", text: "Ask me which one", content: [], streaming: false, delivery: "accepted", createdAt: at };
		render(<ChatWorkspace snapshot={snapshot("completed", [user, options, reply, { ...ask, sequence: 6 }, { ...question("resolved"), sequence: 7 }, { ...noted, sequence: 8 }, { ...closing, sequence: 9 }])} />);

		expect(screen.queryByText("There are three ways to cache the build output.")).toBeNull();
		expect(screen.getByText("Ask me which one")).toBeInTheDocument();
	});
});
