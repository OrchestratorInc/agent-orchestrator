/** Keep the labels of inline links in compact previews, leaving incomplete links alone. */
export function markdownLinkLabels(text: string): string {
	const labels = /\\[\\[]|\[((?:\\[^\r\n]|[^\[\]\\\r\n])+)\]\(/g;
	let result = "";
	let last = 0;
	for (let match = labels.exec(text); match; match = labels.exec(text)) {
		if (match[1] === undefined) continue; // An escaped opener (or backslash).
		const end = linkEnd(text, labels.lastIndex);
		if (end === undefined) continue;
		result += text.slice(last, match.index) + match[1];
		last = labels.lastIndex = end;
	}
	return result + text.slice(last);
}

function linkEnd(text: string, start: number): number | undefined {
	while (text[start] === " " || text[start] === "\t") start++;
	if (text[start] === "<") {
		// Angle-bracket destinations can contain spaces and unmatched parentheses.
		const angle = /<(?:\\[^\r\n]|[^<>\\\r\n])*>/y;
		angle.lastIndex = start;
		if (!angle.test(text)) return undefined;
		start = angle.lastIndex;
	} else {
		let depth = 0;
		for (; start < text.length; start++) {
			const char = text[start];
			if (/\s/.test(char) || (char === ")" && depth === 0)) break;
			if (char === "\\" && /[()\\]/.test(text[start + 1] ?? "")) start++;
			else if (char === "(") depth++;
			else if (char === ")") depth--;
		}
		if (depth !== 0) return undefined;
	}
	// Whitespace after the destination can introduce a quoted or parenthesized title.
	const close = /(?:[ \t]+(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\((?:\\.|[^()\\\r\n])*\)))?[ \t]*\)/y;
	close.lastIndex = start;
	return close.test(text) ? close.lastIndex : undefined;
}
