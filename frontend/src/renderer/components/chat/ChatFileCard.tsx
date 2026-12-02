/**
 * A file the agent read, drawn as the file itself: the file's icon and workspace path
 * on top, the lines it returned under it in one column of line numbers.
 *
 * Numbers are shown only where the source gives them.
 */

import { useMemo, useState, type ReactNode } from "react";
import { highlightSync } from "../../lib/code-highlight";
import { languageForPath, splitHastByLine, type LineToken } from "../../lib/diff-highlight";
import { ChangeCounts, WorkspacePathSegments } from "../ChangedFilesList";
import { CHAT_BOX_CLASS, ChatBoxHeader } from "./ChatBox";
import { ChatFileIcon } from "./ChatFileIcon";
import "./code-theme.css";

/** Where a file sits in the workspace, for the card header. */
export function fileCardPath(path: string, hints: { cwd?: string; summary?: string } = {}): string {
	const normalized = path.replace(/\\/g, "/");
	if (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) return normalized.replace(/^\.\//, "");
	const root = hints.cwd?.replace(/\\/g, "/").replace(/\/$/, "");
	if (root && normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
	// The provider's own title already names the file from the workspace root
	// ("Edit src/lib/money.ts"): the longest tail of the path it ends with.
	// A ranged read adds its lines after the name: "Read README.md (1 - 40)".
	const summary = hints.summary?.trim().replace(/\s+\([^()]*\)$/, "");
	if (summary) {
		const segments = normalized.split("/").filter(Boolean);
		for (let start = 0; start < segments.length; start += 1) {
			const tail = segments.slice(start).join("/");
			if (summary === tail || summary.endsWith(` ${tail}`)) return tail;
		}
	}
	// An Orchestrator worktree: ~/.ao/…/worktrees/<project>/<session>/<path>.
	const worktree = /\/\.ao\/(?:[^/]+\/)*worktrees\/[^/]+\/[^/]+\/(.+)$/.exec(normalized);
	if (worktree) return worktree[1]!;
	return normalized.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function FileCard({
	kind,
	path,
	label,
	additions,
	deletions,
	copyText,
	copyLabel,
	children,
	footer,
}: {
	kind: "read" | "edit";
	/** The path the icon is resolved from. */
	path: string;
	/** The path as shown. */
	label: string;
	additions?: number;
	deletions?: number;
	copyText: string | (() => string);
	copyLabel: string;
	children: ReactNode;
	footer?: ReactNode;
}) {
	return (
		<div data-chat-file-card={kind} className={CHAT_BOX_CLASS}>
			<ChatBoxHeader
				icon={<ChatFileIcon path={path} className="size-4" />}
				label={<span data-chat-file-card-name="" className="flex min-w-0"><WorkspacePathSegments path={label} nameClassName="text-foreground/90" /></span>}
				title={label}
				extra={additions !== undefined && deletions !== undefined ? (
					<ChangeCounts additions={additions} deletions={deletions} className="text-xs" />
				) : null}
				copyText={copyText}
				copyLabel={copyLabel}
			/>
			<div data-no-swipe-nav="" className="scrollbar-none max-h-80 overflow-auto pt-1 pb-3 font-mono text-xs leading-normal">
				<div className="w-max min-w-full">{children}</div>
			</div>
			{footer}
		</div>
	);
}

function gutterWidth(largest: number): string {
	return `${Math.max(2, String(largest).length)}ch`;
}

/* -------------------------------------------------------------------------- */
/* read                                                                       */
/* -------------------------------------------------------------------------- */

export type FileLines = { lines: { no?: number; text: string }[] };

const NUMBERED_LINE = /^\s*(\d+)(?:\t|→|\| )(.*)$/;
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/**
 * The lines of a read. A source that numbers its own lines (`cat -n`, `nl`, a read
 * tool) passes `numbered`, and its numbers are taken as given; any other copy is
 * counted from `start`, or left unnumbered without one, so a TSV or log whose lines
 * begin with a number and a tab keeps that column. Undefined when there is no text.
 */
export function readFileLines(output: string, { numbered = false, start }: { numbered?: boolean; start?: number } = {}): FileLines | undefined {
	const text = output.replace(/\r\n?/g, "\n").replace(SYSTEM_REMINDER, "").replace(/\n+$/, "");
	if (!text.trim()) return undefined;
	const raw = text.split("\n");
	if (numbered
		&& raw.every((line) => NUMBERED_LINE.test(line) || line.trim() === "")
		&& raw.some((line) => NUMBERED_LINE.test(line))) {
		return {
			lines: raw.map((line) => {
				const match = NUMBERED_LINE.exec(line);
				return match ? { no: Number(match[1]), text: match[2]! } : { text: "" };
			}),
		};
	}
	return { lines: raw.map((line, index) => ({ no: start === undefined ? undefined : start + index, text: line })) };
}

/**
 * How many lines an opened read draws before "Show all". A scroll container still
 * lays out every row it holds, so a 2,000-line read would mount 2,000 rows and their
 * token spans behind a 20rem window. Same bound as a command's output.
 */
const READ_PREVIEW_LINES = 400;
/** Past this much text the lines are drawn plain: highlighting is the slow part. */
const READ_HIGHLIGHT_MAX_CHARS = 64 * 1024;

function linesText(lines: FileLines["lines"]): string {
	return lines.map((line) => line.text).join("\n");
}

export function FileReadCard({ path, label, file }: { path: string; label: string; file: FileLines }) {
	const [showAll, setShowAll] = useState(false);
	const language = useMemo(() => languageForPath(path), [path]);
	const shown = useMemo(
		() => (showAll ? file.lines : file.lines.slice(0, READ_PREVIEW_LINES)),
		[file, showAll],
	);
	const code = useMemo(() => linesText(shown), [shown]);
	const tokens = useMemo<LineToken[][] | undefined>(() => {
		if (!language || code.length > READ_HIGHLIGHT_MAX_CHARS) return undefined;
		const tree = highlightSync(code, language);
		return tree ? splitHastByLine(tree, shown.length) : undefined;
	}, [code, language, shown]);
	const largest = shown.reduce((max, line) => Math.max(max, line.no ?? 0), 0);
	const numbered = largest > 0;
	const hidden = file.lines.length - shown.length;

	return (
		<FileCard
			kind="read"
			path={path}
			label={label}
			copyText={() => linesText(file.lines)}
			copyLabel="Copy file"
			footer={hidden > 0 ? (
				<button
					type="button"
					onClick={() => setShowAll(true)}
					className="self-start px-3 pb-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
				>
					{`Show all ${file.lines.length.toLocaleString()} lines`}
				</button>
			) : undefined}
		>
			{shown.map((line, index) => (
				<div key={index} className="flex">
					{numbered ? (
						<span
							aria-hidden="true"
							className="shrink-0 select-none pr-4 pl-3 text-right tabular-nums text-passive"
							style={{ minWidth: `calc(${gutterWidth(largest)} + 1.75rem)` }}
						>
							{line.no ?? ""}
						</span>
					) : (
						<span aria-hidden="true" className="w-3 shrink-0" />
					)}
					<span className="whitespace-pre pr-4 text-foreground/90">
						{tokens?.[index] ? renderTokens(tokens[index]!) : line.text || " "}
					</span>
				</div>
			))}
		</FileCard>
	);
}

function renderTokens(tokens: LineToken[]): ReactNode {
	if (tokens.length === 0) return " ";
	return tokens.map((token, index) =>
		token.className ? <span key={index} className={token.className}>{token.text}</span> : token.text,
	);
}
