// @vitest-environment node
import { describe, expect, it } from "vitest";
import { caretNotation, stripAnsi } from "./ansi";

// Command output reaches the chat surface as raw PTY bytes: nothing in the daemon
// strips escape sequences. These cover the shapes that were actually rendering as
// garbage, plus the two control characters that carry meaning and are applied rather
// than dropped.

const ESC = "\u001b";

describe("stripAnsi", () => {
	it("returns text with nothing to strip unchanged, by identity", () => {
		const plain = "ok  github.com/aoagents/ao/internal/domain\t0.412s\n";
		// Identity, not equality: this is the common case and it must not allocate.
		expect(stripAnsi(plain)).toBe(plain);
	});

	it("removes SGR colour runs", () => {
		expect(stripAnsi(`${ESC}[32mok${ESC}[0m  pkg/a`)).toBe("ok  pkg/a");
	});

	it("removes a CSI sequence whose final byte is @", () => {
		// The widely copied ansi-regex omits `@` from its final-byte class, and `@` is
		// exactly what codex was observed emitting — so this is the case a borrowed
		// regex would have left on screen.
		expect(stripAnsi(`${ESC}[@${ESC}[2K${ESC}[?25lok`)).toBe("ok");
	});

	it("leaves text that follows a complete CSI sequence, as a terminal would", () => {
		// `ESC [ @` is a complete insert-character sequence; the `p` after it is
		// ordinary text and a real terminal prints it. Documented rather than special
		// cased, so nobody later "fixes" this into swallowing real output.
		expect(stripAnsi(`${ESC}[@p${ESC}[@r`)).toBe("pr");
	});

	it("removes an OSC sequence terminated by BEL", () => {
		expect(stripAnsi(`${ESC}]0;window title\u0007done`)).toBe("done");
	});

	it("removes an OSC sequence terminated by ST", () => {
		expect(stripAnsi(`${ESC}]8;;https://example.com${ESC}\\link`)).toBe("link");
	});

	it("removes a single-character escape", () => {
		expect(stripAnsi(`a${ESC}Mb`)).toBe("ab");
	});

	it("removes a charset selection escape", () => {
		expect(stripAnsi(`${ESC}(Bplain`)).toBe("plain");
	});

	it("collapses a carriage-return progress bar to the frame the user would have seen", () => {
		expect(stripAnsi("downloading  12%\rdownloading  57%\rdownloading 100%")).toBe(
			"downloading 100%",
		);
	});

	it("overwrites in place rather than clearing, which is what a terminal does", () => {
		// The tail of the longer earlier frame survives, because a carriage return moves
		// the cursor and does not erase the line.
		expect(stripAnsi("abcdef\rxy")).toBe("xycdef");
	});

	it("applies backspace as a cursor move", () => {
		expect(stripAnsi("abc\b\bX")).toBe("aXc");
	});

	it("keeps carriage-return handling per line", () => {
		// A carriage return on one line must not reach into the next.
		expect(stripAnsi("one\rtwo\nfour\rfive")).toBe("two\nfive");
	});

	it("drops leftover control characters but keeps tabs and newlines", () => {
		expect(stripAnsi("a\u0007b\u0000c\td\ne")).toBe("abc\td\ne");
	});

	it("turns form feeds and vertical tabs into line breaks", () => {
		expect(stripAnsi("page 1\fpage 2")).toBe("page 1\npage 2");
		expect(stripAnsi("row 1\vrow 2")).toBe("row 1\nrow 2");
	});

	it("turns form feeds and vertical tabs into line breaks after colour is stripped", () => {
		expect(stripAnsi(`${ESC}[32mpage 1${ESC}[0m\fpage 2`)).toBe("page 1\npage 2");
		expect(stripAnsi(`${ESC}[31mrow 1${ESC}[0m\vrow 2`)).toBe("row 1\nrow 2");
	});

	it("keeps each consecutive vertical control as its own line break", () => {
		expect(stripAnsi("a\f\fb")).toBe("a\n\nb");
		expect(stripAnsi("a\v\v\fb")).toBe("a\n\n\nb");
		expect(stripAnsi(`${ESC}[32ma${ESC}[0m\f\v${ESC}[32mb${ESC}[0m`)).toBe("a\n\nb");
	});

	it("turns vertical controls into line breaks alongside carriage-return overwrites", () => {
		expect(stripAnsi("row 1\rrow 2\vrow 3\frow 4")).toBe("row 2\nrow 3\nrow 4");
	});

	it("handles the empty string", () => {
		expect(stripAnsi("")).toBe("");
	});

	// Output arrives in deltas, so a sequence can be cut in half at a chunk boundary.
	// The half that has arrived must not be shown as text for the second before the
	// rest of it does.
	it("does not leak a sequence cut mid-stream", () => {
		expect(stripAnsi(`ok${ESC}`)).toBe("ok");
		expect(stripAnsi(`ok${ESC}[`)).toBe("ok");
		expect(stripAnsi(`ok${ESC}[3`)).toBe("ok");
		expect(stripAnsi(`ok${ESC}]0;partial`)).toBe("ok");
	});

	it("keeps text on later lines when an OSC sequence has no terminator", () => {
		expect(stripAnsi(`${ESC}]0;title\nerror: download failed`)).toBe("\nerror: download failed");
		expect(stripAnsi(`${ESC}]0;title\r\nerror: download failed`)).toBe("\nerror: download failed");
	});

	it("preserves surrogate-pair Unicode on carriage-return lines", () => {
		expect(stripAnsi("🍺 brew failed\r\n")).toBe("🍺 brew failed\n");
		expect(stripAnsi("🍺 old\r✅ new")).toBe("✅ new");
	});

	it("applies erase-line controls during carriage-return redraws", () => {
		expect(stripAnsi(`Downloading 100%\r${ESC}[KDone`)).toBe("Done");
		expect(stripAnsi(`Downloading 100%\r${ESC}[0KDone`)).toBe("Done");
		expect(stripAnsi(`Downloading 100%${ESC}[2K\rDone`)).toBe("Done");
		expect(stripAnsi(`abcdef\rxy${ESC}[K`)).toBe("xy");
	});
});

describe("caretNotation", () => {
	it("spells an abort the way a terminal spells it", () => {
		// An abort IS one unprintable byte, so stripping would leave an empty row where
		// the interesting thing happened.
		expect(caretNotation("\u0003")).toBe("^C");
	});

	it("spells a carriage return as ^M", () => {
		expect(caretNotation("y\r")).toBe("y^M");
	});

	it("spells escape as ^[", () => {
		expect(caretNotation(`${ESC}[A`)).toBe("^[[A");
	});

	it("keeps newlines and tabs literal, so a paste reads as lines", () => {
		expect(caretNotation("one\ntwo\tthree")).toBe("one\ntwo\tthree");
	});

	it("spells delete as ^?", () => {
		expect(caretNotation("\u007f")).toBe("^?");
	});

	it("leaves printable text alone", () => {
		expect(caretNotation("git status")).toBe("git status");
	});
});
