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
		expect(workingPhrase({ kind: "mcp_tool", icon: "web" }, "x")).toBe("web");
		expect(workingPhrase({ kind: "command", icon: "wait" }, "x")).toBe("waiting");
		expect(workingPhrase({ kind: "command", icon: "run" }, "x")).toBe("working");
	});
});

describe("BotWorkingBubble", () => {
	it("says the phrase beside the dots, in a bubble beside the face", () => {
		render(<BotWorkingBubble face={<i data-testid="face" />} phrase="reading" />);
		expect(screen.getByRole("status")).toHaveTextContent("Reading the code");
		expect(screen.getByTestId("bot-working-dots")).toBeInTheDocument();
		expect(screen.getByTestId("face")).toBeInTheDocument();
	});

	it("says it is thinking beside the dots", () => {
		render(<BotWorkingBubble face={null} phrase="thinking" />);
		expect(screen.getByRole("status")).toHaveTextContent("Thinking");
		expect(screen.getByTestId("bot-working-dots")).toBeInTheDocument();
	});

	it("keeps the same dots when the words change", () => {
		const { rerender } = render(<BotWorkingBubble face={null} />);
		const dots = screen.getByTestId("bot-working-dots");
		rerender(<BotWorkingBubble face={null} phrase="thinking" />);
		rerender(<BotWorkingBubble face={null} phrase="reading" />);
		expect(screen.getByTestId("bot-working-dots")).toBe(dots);
	});

	it("keeps the words it left with while it is away", () => {
		const { rerender } = render(<BotWorkingBubble face={null} phrase="thinking" />);
		rerender(<BotWorkingBubble away face={null} />);
		expect(screen.getByRole("status")).toHaveTextContent("Thinking");
		rerender(<BotWorkingBubble face={null} phrase="reading" />);
		expect(screen.getByRole("status")).toHaveTextContent("Reading the code");
	});

	it("shows only dots, with a name for screen readers, when there is nothing to say", () => {
		render(<BotWorkingBubble face={null} />);
		const bubble = screen.getByRole("status");
		expect(bubble).toHaveAttribute("data-working", "quiet");
		expect(bubble).toHaveAccessibleName("Working on it");
		expect(bubble).toHaveTextContent("");
	});
});
