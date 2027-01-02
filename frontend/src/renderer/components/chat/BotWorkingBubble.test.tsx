import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BotWorkingBubble, workingPhrase } from "./BotWorkingBubble";

describe("workingPhrase", () => {
	it("names the kind of work, never the step", () => {
		expect(workingPhrase(undefined, undefined)).toBeUndefined();
		expect(workingPhrase(undefined, "Thinking")).toBe("thinking");
		expect(workingPhrase({ kind: "reasoning" }, "Thinking")).toBe("thinking");
		expect(workingPhrase({ kind: "command", icon: "read" }, "Reading a.ts")).toBe("reading");
		expect(workingPhrase({ kind: "command", icon: "search" }, "x")).toBe("searching");
		expect(workingPhrase({ kind: "file_change" }, "x")).toBe("editing");
		expect(workingPhrase({ kind: "command", icon: "test" }, "x")).toBe("checking");
		expect(workingPhrase({ kind: "command", icon: "install" }, "x")).toBe("installing");
		expect(workingPhrase({ kind: "command", icon: "commit" }, "x")).toBe("saving");
		expect(workingPhrase({ kind: "command", icon: "pr", verb: "Opening a pull request" }, "x")).toBe("openingPr");
		expect(workingPhrase({ kind: "command", icon: "pr", verb: "Reading PR" }, "x")).toBe("working");
		expect(workingPhrase({ kind: "command", icon: "pr", verb: "Opened a pull request" }, "x")).toBe("openingPr");
		expect(workingPhrase({ kind: "command", icon: "commit", verb: "Viewing recent commits" }, "x")).toBe("reading");
		expect(workingPhrase({ kind: "mcp_tool", icon: "web" }, "x")).toBe("web");
		expect(workingPhrase({ kind: "command", icon: "wait" }, "x")).toBe("waiting");
		expect(workingPhrase({ kind: "command", icon: "run" }, "x")).toBe("working");
	});
});

describe("BotWorkingBubble", () => {
	it("says the phrase beside the face, outside any bubble", () => {
		const { container } = render(<BotWorkingBubble face={<i data-testid="face" />} phrase="reading" />);
		expect(screen.getByRole("status")).toHaveTextContent("Reading the code");
		expect(screen.getByTestId("bot-working-face")).toContainElement(screen.getByTestId("face"));
		expect(container.querySelector(".chat-reply-bubble")).toBeNull();
	});

	it("says it is thinking, with the live row's sweep", () => {
		const { container } = render(<BotWorkingBubble face={null} phrase="thinking" />);
		expect(screen.getByRole("status")).toHaveTextContent("Thinking");
		expect(container.querySelector(".chat-working-sweep")).not.toBeNull();
	});

	it("keeps the same face when the words change", () => {
		const { rerender } = render(<BotWorkingBubble face={<i />} phrase="checking" />);
		const face = screen.getByTestId("bot-working-face");
		rerender(<BotWorkingBubble face={<i />} phrase="thinking" />);
		rerender(<BotWorkingBubble face={<i />} phrase="reading" />);
		expect(screen.getByTestId("bot-working-face")).toBe(face);
	});

	it("swaps its words in place at once, on one truncated line", () => {
		const { container, rerender } = render(<BotWorkingBubble face={null} phrase="thinking" />);
		const words = container.querySelector(".chat-working-sweep-host")!;
		expect(words).toHaveClass("truncate");
		rerender(<BotWorkingBubble face={null} phrase="reading" />);
		// The same element, so nothing fades or enters again.
		expect(container.querySelector(".chat-working-sweep-host")).toBe(words);
		expect(words).toHaveTextContent("Reading the code");
		expect(container.querySelector(".chat-live-label, .bot-typing-enter")).toBeNull();
	});

	it("always has words: with nothing more specific it says it is working", () => {
		render(<BotWorkingBubble face={null} />);
		const row = screen.getByRole("status");
		expect(row).toHaveAttribute("data-working", "working");
		expect(row).toHaveAccessibleName("Working on it");
		expect(row).toHaveTextContent("Working on it");
	});
});
