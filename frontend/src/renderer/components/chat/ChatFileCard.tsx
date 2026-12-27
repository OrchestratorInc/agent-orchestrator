/**
 * A file the agent read or edited, drawn as the file itself.
 *
 * One card for both: the file's icon and workspace path on top, the code under it
 * with one column of line numbers. A read shows the lines it returned; an edit shows
 * its patch in a single column, a removed line under its old number and an added
 * line under its new one, marked by a bar on the card's edge as well as by tint.
 *
 * Numbers are shown only where the source gives them. A Claude Code edit carries the
 * old and new text with no hunk range, so it has no gutter rather than a guessed one.
 */

import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { highlightSync } from "../../lib/code-highlight";
import { languageForPath, splitHastByLine, type DiffRun, type LineToken } from "../../lib/diff-highlight";
import { parseUnifiedDiff, type DiffRow } from "../../lib/diff-parser";
import { useDiffHighlight } from "../../hooks/useDiffHighlight";
import { ChangeCounts, WorkspacePathSegments } from "../ChangedFilesList";
import { CHAT_BOX_CLASS, ChatBoxHeader } from "./ChatBox";
import { ChatFileIcon } from "./ChatFileIcon";
import { ChatImage } from "./ChatImage";
import { useChatArtifactFiles, useChatRemoteHost, useChatWorkspaceFileImageSrc, useCloudWorkspaceImageSrc, useLocalFileImageSrc } from "./chat-image-source";
import { formatAttachmentSize } from "./messageAttachments";
import "./code-theme.css";
import { Pressable } from "../ui/pressable";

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
				icon={<ChatFileIcon path={path} className="size-icon-md" />}
				label={<span data-chat-file-card-name="" className="flex min-w-0"><WorkspacePathSegments path={label} nameClassName="text-foreground" /></span>}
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

/**
 * The lines of a read. A source that numbers its own lines (`cat -n`, `nl`, a read
 * tool) passes `numbered`, and its numbers are taken as given; any other copy is
 * counted from `start`, or left unnumbered without one, so a TSV or log whose lines
 * begin with a number and a tab keeps that column. Undefined when there is no text.
 */
export function readFileLines(output: string, { numbered = false, start }: { numbered?: boolean; start?: number } = {}): FileLines | undefined {
	const text = output.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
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
				<Pressable
					type="button"
					onClick={() => setShowAll(true)}
					className="text-center self-start px-3 pb-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
				>
					{`Show all ${file.lines.length.toLocaleString()} lines`}
				</Pressable>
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
					<span className="whitespace-pre pr-4 text-foreground">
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

type ImageReadCardProps = {
	path: string;
	label: string;
	name: string;
	workspacePath?: string;
	bytes?: number;
};

/** An image file the agent read, drawn inside the same card frame as a text read. */
export function ImageReadCard(props: ImageReadCardProps) {
	if (useChatArtifactFiles()?.cloud) {
		return props.workspacePath
			? <CloudImageReadCard {...props} workspacePath={props.workspacePath} />
			: <ImageReadCardView {...props} src={undefined} pending={false} />;
	}
	return <LocalImageReadCard {...props} />;
}

function LocalImageReadCard(props: ImageReadCardProps) {
	const workspaceSrc = useChatWorkspaceFileImageSrc(props.workspacePath);
	const local = useLocalFileImageSrc(props.workspacePath ? undefined : props.path);
	return <ImageReadCardView {...props} src={workspaceSrc ?? local.src} pending={props.workspacePath ? false : local.pending} />;
}

function CloudImageReadCard(props: ImageReadCardProps & { workspacePath: string }) {
	return <ImageReadCardView {...props} src={useCloudWorkspaceImageSrc(props.workspacePath)} pending={false} />;
}

function ImageReadCardView({ path, label, name, src, pending, bytes }: ImageReadCardProps & { src: string | undefined; pending: boolean }) {
	const { t } = useTranslation();
	const remote = useChatRemoteHost();
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const details = bytes && bytes > 0 ? formatAttachmentSize(bytes) : undefined;
	return (
		<div data-chat-file-card="read" data-chat-image-read="" className={CHAT_BOX_CLASS}>
			<ChatBoxHeader
				icon={<ChatFileIcon path={path} className="size-icon-md" />}
				label={<span data-chat-file-card-name="" className="flex min-w-0"><WorkspacePathSegments path={label} nameClassName="text-foreground" /></span>}
				title={path}
				extra={details ? <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{details}</span> : null}
			/>
			<div className="px-3 pt-1 pb-3">
				{src && failedSrc !== src ? (
					<ChatImage src={src} alt={name} onError={() => setFailedSrc(src)} />
				) : pending ? null : (
					<p className="text-xs text-muted-foreground">{remote && !src ? t("chat.media.remoteHost") : t("chat.media.loadError")}</p>
				)}
			</div>
		</div>
	);
}

/* -------------------------------------------------------------------------- */
/* edit                                                                       */
/* -------------------------------------------------------------------------- */

const HUNK_RANGE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,\d+)? @@/;

export type ChatDiff = { rows: DiffRow[]; numbered: boolean };

/**
 * A patch as rows for the card. A patch with real hunk ranges keeps its numbers.
 * One without (an editor's old/new text, an `apply_patch` hunk that names a function
 * instead of a range) is parsed as one unnumbered hunk per `@@`, except a new file,
 * whose lines are numbered from 1 because there is nothing else they could be.
 */
export function chatDiff(patch: string, status?: string, wholeFile = false): ChatDiff {
	const lines = patch.replace(/\r\n?/g, "\n").split("\n");
	// A tool that sends a new or deleted file whole (Codex) sends its plain text, which
	// can hold lines that look like a patch (`--- x`, `@@` in a .patch file or notes about
	// diffs). It is a patch only when it opens as one: a `diff --git` line, or a ranged
	// hunk header (after a `---`/`+++` pair, if any); a later line that looks like one is
	// the file's own. Else it is shown whole, unless every line already carries the marker.
	const whole = status === "added" ? "+" : status === "deleted" ? "-" : undefined;
	const opening = lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ") ? 2 : 0;
	const opensAsPatch = Boolean(lines[0]?.startsWith("diff --git ") || HUNK_RANGE.test(lines[opening] ?? ""));
	// A producer that says the text is the file's own (Codex) is never read as a patch.
	if (whole && wholeFile) return wholeFileDiff(lines, whole);
	if (whole && !opensAsPatch) {
		const text = lines.at(-1) === "" ? lines.slice(0, -1) : lines;
		// An editor's whole-file change comes as a `--- x` / `+++ y` pair, then every line
		// marked; a deletion's empty new text ends it with a bare `+`. Without that pair it
		// is the file's own text, even when each line starts with the marker (`+value`).
		const headed = text[0]?.startsWith("--- ") && text[1]?.startsWith("+++ ");
		const body = text.slice(2);
		const marked = headed && body.every((line, index) =>
			line === "" || line.startsWith(whole) || (whole === "-" && line === "+" && index === body.length - 1));
		if (!marked) return wholeFileDiff(lines, whole);
	}
	// The envelope only: git's own header lines, then one `---`/`+++` pair. A removed line
	// after it can read `--- comment` (an old `-- comment`); it is the file's own.
	let header = 0;
	while (header < lines.length && /^(?:diff --git |index |(?:new|deleted) file mode |old mode |new mode |similarity index |rename (?:from|to) )/.test(lines[header]!)) header += 1;
	if (lines[header]?.startsWith("--- ") && lines[header + 1]?.startsWith("+++ ")) header += 2;
	const body = lines.slice(header);
	const hunks = body.filter((line) => line.startsWith("@@"));
	if (hunks.length > 0 && hunks.every((line) => HUNK_RANGE.test(line))) {
		return { rows: parseUnifiedDiff(body.join("\n")), numbered: true };
	}
	// Every line here is the change's own, a bare `-` or `+` too: an edit's texts are
	// split before they get here (each text's own newline is not a line), and a capped
	// patch keeps its sides' first lines, blank ones included.
	// A bare `@@ @@` marks a hunk with no range: the parser does not count its lines.
	const ranged = body.map((line) => (line.startsWith("@@") ? "@@ @@" : line));
	if (!ranged[0]?.startsWith("@@")) ranged.unshift("@@ @@");
	// The envelope is already off, so a `--- x` / `+++ y` pair here is a removed and an
	// added line, never a second file's header.
	const rows = parseUnifiedDiff(ranged.join("\n"), { bodyOnly: true });
	const added = status === "added" && rows.every((row) => row.kind === "add" || row.kind === "hunk");
	if (added && hunks.length === 0) return { rows, numbered: true };
	return { rows: rows.map((row) => ({ ...row, oldNo: null, newNo: null })), numbered: false };
}

/** A file sent whole, numbered from 1, each line marked as added or removed. */
function wholeFileDiff(lines: string[], whole: "+" | "-"): ChatDiff {
	const text = lines.at(-1) === "" ? lines.slice(0, -1) : lines;
	const range = whole === "+" ? `@@ -0,0 +1,${text.length} @@` : `@@ -1,${text.length} +0,0 @@`;
	return { rows: parseUnifiedDiff([range, ...text.map((line) => whole + line)].join("\n")), numbered: true };
}

export function FileDiffCard({
	path,
	oldPath,
	label,
	patch,
	status,
	additions,
	deletions,
	truncated,
	wholeFile,
}: {
	path: string;
	oldPath?: string;
	label: string;
	patch: string;
	status?: string;
	additions: number;
	deletions: number;
	truncated?: boolean;
	wholeFile?: boolean;
}) {
	const { t } = useTranslation();
	const diff = useMemo(() => chatDiff(patch, status, wholeFile), [patch, status, wholeFile]);
	const highlight = useDiffHighlight(diff.rows, path, oldPath);
	const largest = diff.rows.reduce((max, row) => Math.max(max, row.oldNo ?? 0, row.newNo ?? 0), 0);
	const gutter = diff.numbered ? `calc(${gutterWidth(largest)} + 1.75rem)` : undefined;
	const rows: ReactNode[] = [];
	let lastOld: number | undefined;
	let seenHunk = false;
	diff.rows.forEach((row, index) => {
		if (row.kind === "hunk") {
			const start = HUNK_RANGE.exec(row.text);
			// The first hunk opens the card; each later one stands for the lines between.
			if (seenHunk) {
				// An insert-only hunk (`-10,0`) starts after its old line, not on it.
				const oldStart = start ? Number(start[1]) + (start[2] === "0" ? 1 : 0) : undefined;
				const skipped = oldStart !== undefined && lastOld !== undefined ? oldStart - lastOld - 1 : undefined;
				rows.push(
					<div key={index} className="flex text-passive" data-chat-diff-gap="">
						<span aria-hidden="true" className="shrink-0 select-none pr-4 pl-3 text-right" style={{ minWidth: gutter }}>
							⋯
						</span>
						<span className="whitespace-pre pr-4 font-sans text-caption">
							{skipped && skipped > 0 ? t("chat.fileCard.unchangedLines", { count: skipped }) : ""}
						</span>
					</div>,
				);
			}
			seenHunk = true;
			// An insert-only hunk has no old rows to move the old side on: it ends at its start.
			if (start?.[2] === "0") lastOld = Number(start[1]);
			return;
		}
		if (row.oldNo !== null) lastOld = row.oldNo;
		const runs = row.kind === "del" ? highlight.oldSide[index] : highlight.newSide[index];
		const number = row.kind === "del" ? row.oldNo : row.newNo;
		rows.push(
			<div
				key={index}
				data-tool-diff-row=""
				data-kind={row.kind}
				className={cn(
					"relative flex",
					row.kind === "add" && "bg-success/10",
					row.kind === "del" && "bg-error/10",
				)}
			>
				{row.kind !== "context" ? (
					<span aria-hidden="true" className={cn("absolute inset-y-0 left-0 w-0.5", row.kind === "add" ? "bg-success" : "chat-diff-removed-bar")} />
				) : null}
				{diff.numbered ? (
					<span
						aria-hidden="true"
						className={cn(
							"shrink-0 select-none pr-4 pl-3 text-right tabular-nums",
							row.kind === "add" ? "text-success" : row.kind === "del" ? "text-error" : "text-passive",
						)}
						style={{ minWidth: gutter }}
					>
						{number ?? ""}
					</span>
				) : (
					<span aria-hidden="true" className="w-3 shrink-0" />
				)}
				<span className="whitespace-pre pr-4 text-foreground">
					{/* The bars and numbers are decorative: say which side a line is on in words. */}
					{row.kind === "add" ? <span className="sr-only">{t("chat.fileCard.lineAdded")} </span> : row.kind === "del" ? <span className="sr-only">{t("chat.fileCard.lineRemoved")} </span> : null}
					{renderRuns(runs)}
				</span>
			</div>,
		);
	});

	return (
		<FileCard
			kind="edit"
			path={path}
			label={label}
			additions={additions}
			deletions={deletions}
			copyText={patch}
			copyLabel={t("chat.fileCard.copyDiff")}
			footer={truncated ? (
				<p className="px-3 pb-2 text-xs leading-relaxed text-warning">{t("chat.fileCard.patchTruncated")}</p>
			) : null}
		>
			{rows}
		</FileCard>
	);
}

/** A row's code in its syntax colours. The whole line's tint and bar say it changed. */
function renderRuns(runs: DiffRun[] | undefined): ReactNode {
	if (!runs || runs.length === 0) return " ";
	return runs.map((run, index) => (run.className ? <span key={index} className={run.className}>{run.text}</span> : run.text));
}
