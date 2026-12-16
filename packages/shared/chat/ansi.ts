/**
 * Terminal control sequences projected into readable text for AO's desktop and
 * mobile Chat timelines. This deliberately is not a terminal emulator: colour
 * is discarded, while carriage-return and backspace overwrites are applied so
 * progress output resembles the final line a terminal displayed.
 */

// Multi-byte escape forms precede the one-character form so CSI/OSC prefixes
// are consumed as a unit. End-of-string is accepted because streamed chunks can
// end halfway through a control sequence.
const ESCAPE =
	/\x1B(?:\[[0-?]*[ -/]*(?:[@-~]|$)|\][^\r\n]*?(?:\x07|\x1B\\|(?=\r|\n)|$)|[P^_X][\s\S]*?(?:\x1B\\|\x07|$)|[@-Z\\-_]|[ -/]+[0-~])/g;
const ERASE_LINE = /\x1B\[[02]?K/;
const LINE_BREAK_CONTROLS = /[\x0B\x0C]/g;
const LEFTOVER_CONTROLS = /[\x00-\x08\x0E-\x1F\x7F]/g;

export function stripAnsi(text: string): string {
	if (
		text === "" ||
		(text.indexOf("\x1B") < 0 &&
			text.indexOf("\r") < 0 &&
			text.indexOf("\b") < 0 &&
			text.indexOf("\x07") < 0 &&
			text.indexOf("\x0B") < 0 &&
			text.indexOf("\x0C") < 0)
	) {
		return text;
	}
	if (text.indexOf("\r") < 0 && text.indexOf("\b") < 0 && !ERASE_LINE.test(text)) {
		return text.replace(ESCAPE, "").replace(LINE_BREAK_CONTROLS, "\n").replace(LEFTOVER_CONTROLS, "");
	}
	return applyControls(text).replace(LEFTOVER_CONTROLS, "");
}

function applyControls(text: string): string {
	const lines: string[] = [];
	const line: string[] = [];
	let column = 0;

	const writeChunk = (chunk: string) => {
		for (const character of chunk) {
			if (character === "\n" || character === "\x0B" || character === "\x0C") {
				lines.push(line.join(""));
				line.length = 0;
				column = 0;
				continue;
			}
			if (character === "\r") {
				column = 0;
				continue;
			}
			if (character === "\b") {
				column = Math.max(0, column - 1);
				continue;
			}
			if (column < line.length) {
				line[column] = character;
			} else {
				line.push(character);
			}
			column += 1;
		}
	};

	let lastIndex = 0;
	for (const match of text.matchAll(ESCAPE)) {
		const index = match.index ?? 0;
		if (index > lastIndex) {
			writeChunk(text.slice(lastIndex, index));
		}
		const sequence = match[0];
		if (sequence === "\x1B[K" || sequence === "\x1B[0K") {
			line.length = column;
		} else if (sequence === "\x1B[2K") {
			line.length = 0;
			column = 0;
		}
		lastIndex = index + sequence.length;
	}
	if (lastIndex < text.length) {
		writeChunk(text.slice(lastIndex));
	}
	lines.push(line.join(""));
	return lines.join("\n");
}

/** Control characters spelled as a terminal displays input: ^C, ^M, ^[, etc. */
export function caretNotation(text: string): string {
	let output = "";
	for (const character of text) {
		const code = character.codePointAt(0) ?? 0;
		if (character === "\n" || character === "\t") {
			output += character;
		} else if (code < 0x20) {
			output += `^${String.fromCharCode(code + 64)}`;
		} else {
			output += code === 0x7f ? "^?" : character;
		}
	}
	return output;
}
