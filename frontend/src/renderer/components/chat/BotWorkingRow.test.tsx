import { render } from "@testing-library/react";
import { useContext } from "react";
import { describe, expect, it } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { WorkingMascot } from "../bots/useMascotPose";
import { BubbleReplies, LiveResponseStatus, LiveWorkingMarkOverride } from "./ChatTimelineItems";

const step = (id: string, summary = "Run tests", command?: string) => ({
	id, kind: "activity", sequence: 1, turnId: "t1", createdAt: "2026-08-23T00:00:00Z",
	activityKind: "command", status: "running", summary, ...(command ? { detail: { command } } : {}),
}) as unknown as ConversationActivity;

function Face() {
	return <i data-face={useContext(WorkingMascot) ?? ""} />;
}

function live(props: { task?: string; step?: ConversationActivity; blocked?: boolean }) {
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
		expect(first).toHaveTextContent("Waiting for the session");
		expect(face(view.container)).toBe("paused");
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
