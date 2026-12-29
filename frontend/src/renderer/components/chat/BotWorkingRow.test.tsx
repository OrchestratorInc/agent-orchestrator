import { act, render } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { WorkingMascot } from "../bots/useMascotPose";
import { BOT_CALL_HOLD_MS, useBotCall } from "./BotWorkingBubble";
import { BubbleReplies, LiveResponseStatus, LiveWorkingMarkOverride, liveTaskLabel } from "./ChatTimelineItems";

const step = (id: string, summary = "Run tests", command?: string) => ({
	id, kind: "activity", sequence: 1, turnId: "t1", createdAt: "2026-08-23T00:00:00Z",
	activityKind: "command", status: "running", summary, ...(command ? { detail: { command } } : {}),
}) as unknown as ConversationActivity;

function Face() {
	return <i data-face={useContext(WorkingMascot) ?? ""} />;
}

function live(props: { task?: string; step?: ConversationActivity; blocked?: boolean; planStep?: string }) {
	return (
		<BubbleReplies.Provider value>
			<LiveWorkingMarkOverride.Provider value={<Face />}>
				<LiveResponseStatus startedAt="2026-08-23T00:00:00Z" {...props} />
			</LiveWorkingMarkOverride.Provider>
		</BubbleReplies.Provider>
	);
}

const row = (root: HTMLElement) => root.querySelector<HTMLElement>("[data-testid=bot-working-bubble]")!;
const face = (root: HTMLElement) => root.querySelector("[data-face]")!.getAttribute("data-face");

describe("a bot's working row", () => {
	it("stays one row for the whole turn, swapping its words in place", () => {
		const view = render(live({ task: "Thinking" }));
		const first = row(view.container);
		const label = first.querySelector(".bot-working-label")!;
		expect(first).toHaveTextContent("Thinking");
		view.rerender(live({ task: "Run tests", step: step("a") }));
		view.rerender(live({ task: "Run tests", step: step("b") }));
		view.rerender(live({ task: "Thinking" }));
		// The same row and line throughout: never remounted, hidden or stepping away.
		expect(row(view.container)).toBe(first);
		expect(first.querySelector(".bot-working-label")).toBe(label);
		expect(view.container.querySelectorAll("[data-testid=bot-working-bubble]")).toHaveLength(1);
		expect(view.container.querySelector("[hidden], [data-away], .chat-live-label")).toBeNull();
		expect(first).toHaveTextContent("Thinking");
	});

	it("says it is working while the reply is written, never showing the face alone", () => {
		const view = render(live({ task: "Thinking" }));
		const first = row(view.container);
		// Nothing under way to name: the reply is being written above.
		view.rerender(live({}));
		expect(row(view.container)).toBe(first);
		expect(first).toHaveTextContent("Working on it");
		expect(face(view.container)).toBe("working");
		view.rerender(live({ task: "Thinking" }));
		expect(first).toHaveTextContent("Thinking");
	});

	it("says it is waiting, with the face resting, while the bot only waits", () => {
		const view = render(live({ task: "Thinking" }));
		const first = row(view.container);
		view.rerender(live({ task: "Waiting 10s", step: step("w", "Waiting 10s", "sleep 10") }));
		expect(row(view.container)).toBe(first);
		expect(first).toHaveAttribute("data-working", "waiting");
		expect(first).toHaveTextContent("Waiting for the worker");
		expect(face(view.container)).toBe("paused");
	});

	it("says the plan step it is on in place of its phrase, and still says when it waits on you", () => {
		const view = render(live({ task: "Thinking", planStep: "Rebase the PR on main" }));
		expect(row(view.container)).toHaveTextContent("Rebase the PR on main");
		expect(view.container.querySelector("[title='Rebase the PR on main']")).not.toBeNull();
		expect(face(view.container)).toBe("working");
		view.rerender(live({ task: "Run tests", step: step("a"), planStep: "Run the test suite" }));
		expect(row(view.container)).toHaveTextContent("Run the test suite");
		view.rerender(live({ blocked: true, planStep: "Run the test suite" }));
		expect(row(view.container)).toHaveTextContent("Waiting on you");
	});

	it("says it is waiting on you, with the face resting, while a question or approval waits", () => {
		const view = render(live({ task: "Thinking" }));
		const first = row(view.container);
		view.rerender(live({ blocked: true }));
		expect(row(view.container)).toBe(first);
		expect(first).toHaveAttribute("data-working", "you");
		expect(first).toHaveTextContent("Waiting on you");
		expect(face(view.container)).toBe("paused");
	});
});

const read = (id: string, file: string, status = "running") =>
	({ ...step(id, `Read ${file}`, `cat ${file}`), status }) as ConversationActivity;
const search = (id: string, status = "running") =>
	({ ...step(id, "Search", "grep -rn workingPhrase src"), status }) as ConversationActivity;
const thinking = { ...step("r", "Thinking"), activityKind: "reasoning" } as ConversationActivity;

function Bot({ items, live: now, step: shown = now, blocked }: { items: ConversationActivity[]; live?: ConversationActivity; step?: ConversationActivity; blocked?: boolean }) {
	const call = useBotCall(items, now);
	return (
		<BubbleReplies.Provider value>
			<LiveWorkingMarkOverride.Provider value={<Face />}>
				<LiveResponseStatus startedAt="2026-08-23T00:00:00Z" task={now ? liveTaskLabel(now) : "Thinking"} step={shown} call={call} blocked={blocked} />
			</LiveWorkingMarkOverride.Provider>
		</BubbleReplies.Provider>
	);
}

describe("a bot's working row following its tool calls", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("follows the call under way without its file name, keeps it once done, and says Thinking after the hold", () => {
		vi.useFakeTimers();
		const view = render(<Bot items={[read("a", "a.ts")]} live={read("a", "a.ts")} />);
		const first = row(view.container);
		expect(first).toHaveTextContent("Reading the code");
		expect(first).not.toHaveTextContent("a.ts");
		const done = read("a", "a.ts", "completed");
		view.rerender(<Bot items={[done]} />);
		expect(first).toHaveTextContent("Reading the code");
		view.rerender(<Bot items={[done, thinking]} live={thinking} />);
		act(() => vi.advanceTimersByTime(BOT_CALL_HOLD_MS - 1));
		expect(first).toHaveTextContent("Reading the code");
		act(() => vi.advanceTimersByTime(21));
		expect(first).toHaveTextContent("Thinking");
		expect(row(view.container)).toBe(first);
	});

	it("swaps to a new call at once and holds that one for its own full time", () => {
		vi.useFakeTimers();
		const a = read("a", "a.ts", "completed");
		const view = render(<Bot items={[read("a", "a.ts")]} live={read("a", "a.ts")} />);
		view.rerender(<Bot items={[a]} />);
		act(() => vi.advanceTimersByTime(3000));
		view.rerender(<Bot items={[a, search("b")]} live={search("b")} />);
		expect(row(view.container)).toHaveTextContent("Looking for it");
		const b = search("b", "completed");
		view.rerender(<Bot items={[a, b]} />);
		act(() => vi.advanceTimersByTime(BOT_CALL_HOLD_MS - 1000));
		expect(row(view.container)).toHaveTextContent("Looking for it");
		act(() => vi.advanceTimersByTime(1020));
		expect(row(view.container)).toHaveTextContent("Thinking");
	});

	it("keeps the last call until a new shell call has its command line", () => {
		vi.useFakeTimers();
		const a = read("a", "a.ts", "completed");
		const view = render(<Bot items={[read("a", "a.ts")]} live={read("a", "a.ts")} />);
		view.rerender(<Bot items={[a]} />);
		const unnamed = step("c", "grep -rn workingPhrase src");
		view.rerender(<Bot items={[a, unnamed]} live={unnamed} />);
		expect(row(view.container)).toHaveTextContent("Reading the code");
		view.rerender(<Bot items={[a, search("c")]} live={search("c")} />);
		expect(row(view.container)).toHaveTextContent("Looking for it");
	});

	it("does not hold a call that failed", () => {
		vi.useFakeTimers();
		const view = render(<Bot items={[read("a", "a.ts")]} live={read("a", "a.ts")} />);
		view.rerender(<Bot items={[read("a", "a.ts", "failed")]} />);
		expect(row(view.container)).toHaveTextContent("Thinking");
	});

	it("rests its face while a wait is under way, and does not hold a finished wait", () => {
		vi.useFakeTimers();
		const wait = (status: string) => ({ ...step("w", "Waiting 4s", "sleep 4"), status }) as ConversationActivity;
		const view = render(<Bot items={[wait("running")]} live={wait("running")} />);
		expect(row(view.container)).toHaveTextContent("Waiting for the worker");
		expect(face(view.container)).toBe("paused");
		view.rerender(<Bot items={[wait("completed")]} step={wait("completed")} />);
		expect(row(view.container)).toHaveTextContent("Thinking");
		expect(face(view.container)).toBe("working");
		view.rerender(<Bot items={[wait("completed")]} />);
		expect(row(view.container)).toHaveTextContent("Thinking");
	});

	it("says it is waiting on you over a held call, with the face resting", () => {
		vi.useFakeTimers();
		const view = render(<Bot items={[read("a", "a.ts")]} live={read("a", "a.ts")} />);
		view.rerender(<Bot items={[read("a", "a.ts", "completed")]} blocked />);
		expect(row(view.container)).toHaveTextContent("Waiting on you");
		expect(face(view.container)).toBe("paused");
	});
});
