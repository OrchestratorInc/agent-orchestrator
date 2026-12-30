import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "./ChatWorkspace";
import { chatFixture } from "../../lib/chat-fixture";
import type { ConversationItem, ConversationSnapshot, ConversationTurn, TurnState } from "../../types/conversation";
import { cloudConversationSnapshot } from "../../../../../packages/shared/cloud/conversation";
import type { CloudClientEvent } from "../../../../../packages/shared/cloud/conversation-types";
import { renderChat as render } from "../../test/render-chat";

// A live turn's work sits in the conversation itself, not in a scroll box of its
// own: the transcript is the one thing that scrolls, and whatever the agent shows
// along the way (an image it rendered, say) stays where it is while the next steps
// arrive under it.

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

		rerender(<ChatWorkspace snapshot={snapshot("running", [user, note, command, shown, next])} />);
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});

	it("does not reserve an empty row for Worked for while the turn is running", () => {
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running", [user])} />);
		expect(document.querySelector("[data-turn-worked-gap]")).toBeNull();
		expect(document.querySelector("[data-turn-worked]")).toBeNull();

		const reply: ConversationItem = { kind: "message", id: "reply", turnId: "t", sequence: 2, revision: 0, role: "assistant", origin: "provider", text: "Done.", streaming: false, createdAt: at };
		rerender(<ChatWorkspace snapshot={snapshot("completed", [user, reply])} />);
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
		rerender(<ChatWorkspace snapshot={snapshot("completed", turnItems)} />);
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

describe("pull request feedback the agent ended without a reply", () => {
	const session = { id: "s1", orgId: "o", harness: "codex", runtimeConnected: true };
	const begun = Date.parse("2026-12-30T10:00:00Z");
	const feedbackTurn = (n: number): CloudClientEvent[] => {
		const event = (offset: number, seconds: number, type: string, payload: Record<string, unknown>): CloudClientEvent => ({
			sessionId: "s1", sequence: (n - 1) * 3 + offset, type, payload: { turnId: `t${n}`, ...payload },
			createdAt: new Date(begun + n * 60_000 + seconds * 1000).toISOString(),
		});
		return [
			event(1, 0, "chat.user_message", {
				origin: "automation", senderLabel: "GitHub", text: `Synthetic review comment ${n}`,
				automation: {
					kind: "review_comment",
					pullRequest: { number: 42, repository: "example/demo", url: "https://github.com/example/demo/pull/42" },
					comment: { author: "sample-reviewer", path: "src/sample.ts", line: n, body: `Synthetic finding ${n}` },
				},
			}),
			event(2, 0, "chat.turn_started", { attempt: 1 }),
			event(3, 6, "chat.turn_completed", {}),
		];
	};
	const events = [1, 2, 3, 4, 5, 6].flatMap(feedbackTurn);
	const project = (loaded: readonly CloudClientEvent[]): ConversationSnapshot => {
		const projected = cloudConversationSnapshot(session, loaded);
		return { ...chatFixture, ...projected, controller: { state: projected.turns.some((entry) => entry.state === "running") ? "busy" : "ready" } } as ConversationSnapshot;
	};
	const drawn = () => ({
		feedback: document.querySelectorAll("[data-chat-focus-id]").length,
		withoutReply: [...document.querySelectorAll("[data-turn-without-reply]")].map((row) => row.textContent),
		worked: document.querySelectorAll("[data-turn-worked]").length,
		controls: document.querySelectorAll("[data-turn-without-reply] button").length,
		live: document.querySelectorAll("[data-turn-live-row]").length,
	});
	const six = { feedback: 6, withoutReply: Array(6).fill("Ended without a reply"), worked: 0, controls: 0, live: 0 };

	it("says so the same way as events stream in, after a reconnect and from history", async () => {
		const { rerender, unmount } = render(<ChatWorkspace snapshot={project(events.slice(0, 2))} />);
		expect(drawn()).toEqual({ feedback: 1, withoutReply: [], worked: 0, controls: 0, live: 1 });
		for (let count = 3; count <= events.length; count += 1) {
			rerender(<ChatWorkspace snapshot={project(events.slice(0, count))} />);
			expect(drawn().worked).toBe(0);
			expect(drawn().withoutReply).toHaveLength(Math.floor(count / 3));
		}
		await waitFor(() => expect(drawn()).toEqual(six));
		expect(screen.getAllByRole("status").some((status) => status.textContent === "Ended without a reply")).toBe(true);
		unmount();

		const dropped = render(<ChatWorkspace snapshot={project(events.slice(0, 5))} />);
		expect(drawn()).toMatchObject({ feedback: 2, withoutReply: ["Ended without a reply"], live: 1 });
		dropped.rerender(<ChatWorkspace snapshot={project(events)} />);
		await waitFor(() => expect(drawn()).toEqual(six));
		dropped.unmount();

		render(<ChatWorkspace snapshot={project(events)} />);
		expect(drawn()).toEqual(six);
	});

	const [feedback] = project(events.slice(0, 3)).items;
	const turn: ConversationTurn = { id: "t1", state: "completed", requestedAt: at, startedAt: at, completedAt: "2026-10-17T10:00:06Z" };
	const settled = (items: ConversationItem[], change: Partial<ConversationTurn> = {}): ConversationSnapshot =>
		({ ...snapshot("completed", items), turns: [{ ...turn, ...change }] });
	const own = (item: ConversationItem, sequence: number): ConversationItem => ({ ...item, turnId: "t1", sequence });
	const reply: ConversationItem = { kind: "message", id: "reply", turnId: "t1", sequence: 3, revision: 0, role: "assistant", origin: "provider", text: "Fixed the null check.", streaming: false, createdAt: at };

	it("keeps Worked for over a real reply, real steps and recorded changes", () => {
		const { rerender } = render(<ChatWorkspace snapshot={settled([feedback!, own(command, 2), reply])} />);
		expect(screen.getByRole("button", { name: /Worked for/ })).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByText("Fixed the null check.")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /Worked for/ }));
		expect(document.querySelector("[data-turn-worked]")).toHaveTextContent(/ls -la|Listed/);

		rerender(<ChatWorkspace snapshot={settled([feedback!, own(command, 2)])} />);
		expect(screen.getByRole("button", { name: /Worked for/ })).toBeInTheDocument();

		rerender(<ChatWorkspace snapshot={settled([feedback!, reply])} />);
		expect(drawn()).toMatchObject({ withoutReply: [], worked: 1 });

		rerender(<ChatWorkspace snapshot={settled([feedback!], { diff: { files: [{ path: "src/sample.ts", status: "modified", additions: 1, deletions: 1 }] } })} />);
		expect(drawn()).toMatchObject({ withoutReply: [], worked: 1 });
	});

	it("keeps how a failed or stopped turn ended, and a user's own turn", () => {
		const { rerender } = render(<ChatWorkspace snapshot={settled([feedback!], { state: "failed", errorMessage: "Synthetic failure" })} />);
		expect(screen.getByText(/Synthetic failure/)).toBeInTheDocument();
		expect(drawn().withoutReply).toEqual([]);

		rerender(<ChatWorkspace snapshot={settled([feedback!], { state: "interrupted" })} />);
		expect(screen.getByText("The agent was interrupted by you")).toBeInTheDocument();
		expect(drawn().withoutReply).toEqual([]);

		rerender(<ChatWorkspace snapshot={settled([own(user, 1)])} />);
		expect(drawn()).toMatchObject({ withoutReply: [], worked: 1 });
	});
});
