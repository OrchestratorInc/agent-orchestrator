import { useMemo } from "react";
import { csvPreviewRows, tabularDelimiter } from "../lib/csv-preview";
import { languageForPath } from "../lib/diff-highlight";
import { HighlightedCode } from "./chat/HighlightedCode";

const MARKDOWN_CHARS = 1_500;
const CODE_LINES = 16;
const CODE_LINE_CHARS = 200;
const TABLE_ROWS = 8;
const TABLE_COLUMNS = 8;

/** The start of a Markdown body, cut at a line break: a card draws a few hundred pixels of what may be a long document. */
export function markdownExcerpt(body: string): string {
	if (body.length <= MARKDOWN_CHARS) return body;
	const cut = body.lastIndexOf("\n", MARKDOWN_CHARS);
	return body.slice(0, cut > 0 ? cut : MARKDOWN_CHARS);
}

/** The first lines of a text file, coloured as the file viewer colours them. */
export function CodeExcerpt({ content, path }: { content: string; path: string }) {
	const code = useMemo(() => content.split("\n", CODE_LINES).map((line) => line.slice(0, CODE_LINE_CHARS)).join("\n"), [content]);
	return (
		<pre className="markdown-code m-0 h-full overflow-hidden px-3 py-2 font-mono text-caption leading-4 text-foreground">
			<code><HighlightedCode code={code} language={languageForPath(path)} /></code>
		</pre>
	);
}

/** The first rows of a CSV or TSV file, one line each. */
export function TableExcerpt({ content, path }: { content: string; path: string }) {
	const [header = [], ...rows] = useMemo(() => csvPreviewRows(content, tabularDelimiter(path) ?? ",", TABLE_ROWS, TABLE_COLUMNS), [content, path]);
	return (
		<div className="h-full overflow-hidden">
			<table className="w-full text-xs tabular-nums">
				<thead>
					<tr className="border-b border-border">
						{header.map((cell, column) => <th key={column} className="h-table-head max-w-40 truncate pr-5 text-left font-medium first:pl-3">{cell}</th>)}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, index) => (
						<tr key={index} className="border-b border-border">
							{header.map((_, column) => <td key={column} className="h-8 max-w-40 truncate pr-5 first:pl-3">{row[column] ?? ""}</td>)}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
