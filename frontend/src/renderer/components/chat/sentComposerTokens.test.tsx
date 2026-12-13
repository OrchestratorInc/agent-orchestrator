import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderedFindBlocks } from "../../lib/chat-find";
import { excerptRenderedText } from "../../lib/chat-excerpt-snapshot";
import { recordSentComposerTokens, sessionTokenScope, useComposerTokenRenderer } from "./sentComposerTokens";

function SentText({ sessionId, text }: { sessionId: string; text: string }) {
	const renderTokens = useComposerTokenRenderer(sessionId, text);
	return <p>{renderTokens ? renderTokens(text) : text}</p>;
}

describe("sent composer tokens", () => {
	it("draws a sent @-file as the composer's chip: its name, with its path on hover", () => {
		recordSentComposerTokens(sessionTokenScope("session-file-chip"), [
			{ kind: "file", value: "src/example.ts", display: "example.ts", wire: "src/example.ts" },
		]);
		const text = "Explain src/example.ts please";
		const { container } = render(<SentText sessionId="session-file-chip" text={text} />);

		const token = container.querySelector('[data-message-token="file"]');
		expect(token?.querySelector("[data-chip-label]")).toHaveTextContent(/^example\.ts$/);
		expect(token).toHaveAttribute("title", "src/example.ts");
		// The sent path covers the whole chip and is selected as one piece, so a drag
		// that ends (or starts) on the chip copies all of it.
		const sent = token?.querySelector("[data-chip-text]");
		expect(sent).toHaveTextContent(/^src\/example\.ts$/);
		expect(sent).toHaveClass("absolute", "inset-0", "select-all");
		expect(token).toHaveClass("bg-interactive-active", "text-foreground");
		expect(token?.querySelector("svg")).not.toBeNull();
		// Find and excerpts read the message as it was sent, so their offsets stay the source's.
		const body = container.querySelector("p")!;
		expect(renderedFindBlocks(body).map((block) => block.text)).toEqual([text]);
		// The paragraph ends in the block newline excerpts put after every block.
		expect(excerptRenderedText(body).text).toBe(`${text}\n`);
	});

	it("draws a sent skill as the composer's skill chip", () => {
		recordSentComposerTokens(sessionTokenScope("session-skill-chip"), [
			{ kind: "skill", value: "review", display: "/review", wire: "/review" },
		]);
		const { container } = render(<SentText sessionId="session-skill-chip" text="/review the diff" />);

		const token = container.querySelector('[data-message-token="skill"]');
		expect(token).toHaveTextContent(/^\/review$/);
		expect(token?.querySelector("[data-chip-label]")).toBeNull();
		expect(token).toHaveClass("bg-interactive-active", "text-logo-accent-text");
		expect(token?.querySelector("svg")).not.toBeNull();
		expect(token).not.toHaveAttribute("title");
	});

	it("draws a sent feature as the chip it was, by name, not the instruction it sent", () => {
		const wire = "Check it in the Orchestrator Browser panel.";
		recordSentComposerTokens(sessionTokenScope("session-feature-chip"), [
			{ kind: "skill", value: "feature:browser", display: "Browser", wire },
		]);
		const { container } = render(<SentText sessionId="session-feature-chip" text={`Open the page. ${wire}`} />);

		const token = container.querySelector('[data-message-token="skill"]');
		expect(token?.querySelector("[data-chip-label]")).toHaveTextContent(/^Browser$/);
		expect(token?.querySelector("svg")).not.toBeNull();
		expect(renderedFindBlocks(container.querySelector("p")!).map((block) => block.text)).toEqual([`Open the page. ${wire}`]);
	});
});
