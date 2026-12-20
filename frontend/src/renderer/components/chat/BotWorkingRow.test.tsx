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

function live(props: { task?: string; step?: ConversationActivity }) {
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

	it("keeps its line while the reply is written, with the face resting", () => {
		const view = render(live({ task: "Thinking" }));
		const first = row(view.container);
		expect(face(view.container)).toBe("working");
		// Nothing under way to name: the reply is being written above.
		view.rerender(live({}));
		expect(row(view.container)).toBe(first);
		expect(first.querySelector(".bot-working-label")).not.toBeNull();
		expect(face(view.container)).toBe("paused");
		view.rerender(live({ task: "Thinking" }));
		expect(face(view.container)).toBe("working");
	});

	it("rests with an empty line while the bot only waits", () => {
		const view = render(live({ task: "Thinking" }));
		const first = row(view.container);
		view.rerender(live({ task: "Waiting 10s", step: step("w", "Waiting 10s", "sleep 10") }));
		expect(row(view.container)).toBe(first);
		expect(first).toHaveAttribute("data-working", "quiet");
		expect(first.querySelector(".bot-working-label")).toHaveTextContent("");
		expect(face(view.container)).toBe("paused");
	});
});
