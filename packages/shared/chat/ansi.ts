/**
 * Terminal control sequences projected into readable text for AO's desktop and
 * mobile Chat timelines. This deliberately is not a terminal emulator: colour
 * is discarded, while carriage-return and backspace overwrites are applied so
 * progress output resembles the final line a terminal displayed.
 */

import { extendsCluster, graphemeEnd } from "./grapheme";

// Multi-byte escape forms precede the one-character form so CSI/OSC prefixes
// are consumed as a unit. End-of-string is accepted because streamed chunks can
// end halfway through a control sequence.
const ESCAPE =
	/\x1B(?:\[[0-?]*[ -/]*(?:[@-~]|$)|\][\s\S]*?(?:\x07|\x1B\\|$)|[P^_X][\s\S]*?(?:\x1B\\|\x07|$)|[@-Z\\-_]|[ -/]+[0-~])/g;
const LEFTOVER_CONTROLS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

export function stripAnsi(text: string): string {
	if (
		text === "" ||
		(text.indexOf("\x1B") < 0 && text.indexOf("\r") < 0 && text.indexOf("\b") < 0 && text.indexOf("\x07") < 0)
	) {
		return text;
	}
	const withoutEscapes = text.replace(ESCAPE, "");
	if (withoutEscapes.indexOf("\r") < 0 && withoutEscapes.indexOf("\b") < 0) {
		return withoutEscapes.replace(LEFTOVER_CONTROLS, "");
	}
	return withoutEscapes
		.split("\n")
		.map(overwrite)
		.join("\n")
		.replace(LEFTOVER_CONTROLS, "");
}

// Code points a terminal draws two columns wide: East Asian wide and fullwidth
// forms and emoji with emoji presentation.
const WIDE: ReadonlyArray<readonly [number, number]> = [
	[0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0],
	[0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f],
	[0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5],
	[0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5],
	[0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728],
	[0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
	[0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
	[0x2e80, 0x303e], [0x3041, 0x4dbf], [0x4e00, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3],
	[0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6],
	[0x1b000, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a],
	[0x1f1e6, 0x1f1ff], [0x1f200, 0x1f251], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb],
	[0x1f90c, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x2fffd], [0x30000, 0x3fffd],
];

function columns(cluster: string): number {
	const codePoint = cluster.codePointAt(0) ?? 0;
	if (extendsCluster(codePoint)) return 0;
	if (cluster.includes("\uFE0F")) return 2;
	return WIDE.some(([first, last]) => codePoint >= first && codePoint <= last) ? 2 : 1;
}

function overwrite(line: string): string {
	if (line.indexOf("\r") < 0 && line.indexOf("\b") < 0) return line;
	// One entry per column; "" is the right half of a two-column character.
	const cells: string[] = [];
	let column = 0;
	for (const part of line.split(/([\r\b])/)) {
		if (part === "\r") {
			column = 0;
			continue;
		}
		if (part === "\b") {
			column = Math.max(0, column - 1);
			continue;
		}
		for (let start = 0; start < part.length; ) {
			const end = graphemeEnd(part, start + 1);
			const cluster = part.slice(start, end);
			start = end;
			const width = columns(cluster);
			if (width === 0) {
				// A mark with nothing before it in this run joins the cell left of the cursor.
				const previous = cells[column - 1] === "" ? column - 2 : column - 1;
				if (previous >= 0) cells[previous] += cluster;
				continue;
			}
			// Writing over either half of a wide character blanks its other half.
			for (let at = column; at < column + width; at++) {
				if (cells[at] === "") cells[at - 1] = " ";
				if (cells[at + 1] === "") cells[at + 1] = " ";
			}
			cells[column] = cluster;
			if (width === 2) cells[column + 1] = "";
			column += width;
		}
	}
	return cells.join("");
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
