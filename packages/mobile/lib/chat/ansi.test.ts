import { describe, expect, it } from "vitest";
import { caretNotation, commandOutputText, stripAnsi } from "./ansi";

describe("mobile Chat terminal text", () => {
	it("removes ANSI and applies carriage-return redraws", () => {
		expect(stripAnsi("\x1b[32mok\x1b[0m 12%\rready")).toBe("ready%");
	});

	it("reads structured historical output without crashing", () => {
		expect(commandOutputText({ metadata: { text: "done" } })).toBe("done");
		expect(commandOutputText(null)).toBe("");
	});

	it.each(["\f", "\v"])("keeps a later diagnostic when the preferred field only breaks lines (%j)", (separator) => {
		expect(commandOutputText({ output: "\x1b[32m" + separator + "\x1b[0m", error: "\fcommand failed\v" })).toBe(
			"\ncommand failed\n",
		);
	});

	it("preserves the first whitespace-only result when there is no diagnostic", () => {
		expect(commandOutputText({ output: "\n" })).toBe("\n");
		expect(commandOutputText({ output: "\x1b[32m\f\v\x1b[0m", text: " " })).toBe("\n\n");
	});

	it("keeps terminal input meaningful", () => {
		expect(caretNotation("\x03\n")).toBe("^C\n");
	});
});
