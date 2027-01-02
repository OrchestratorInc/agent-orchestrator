import {
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
	type RefObject,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Check, Plus, Send as SendIcon } from "@/components/app-icons";
import type { FileAnnotationTarget } from "../../shared/file-annotations";
import {
	type WorkspaceCompareMode,
	type WorkspaceFileDetail,
	type WorkspaceFileSummary,
} from "../hooks/useSessionWorkspaceFiles";
import { useParsedDiff } from "../hooks/useParsedDiff";
import { useDiffHighlight } from "../hooks/useDiffHighlight";
import { isStrayEscape } from "../lib/ime-escape";
import { aoBridge } from "../lib/bridge";
import { cn } from "../lib/utils";
import type { DiffRow, DiffRowKind } from "../lib/diff-parser";
import type { DiffRun } from "../lib/diff-highlight";
import { Button } from "./ui/button";
import { ImageDiffView } from "./ImageDiffView";
import { ArtifactNoteBox } from "./artifact-comments/ArtifactNoteBox";
import "./chat/code-theme.css";
import { EmptyState } from "./EmptyState";
import type { RutoScene } from "./illustrations/ruto-scenes";

type WorkspaceFileStatus = WorkspaceFileSummary["status"];

export type ActiveFileAnnotationTarget = FileAnnotationTarget & {
	rowIndex?: number;
	/** What Cmd/Ctrl+C in the box copies for selected code: the selected part of its lines. */
	copyText?: string;
	/** Keeps one shared annotation model from rendering the composer in two panes. */
	surface?: "focused" | "review";
	/** The artifact's version when its box was opened: the file may be rewritten meanwhile. */
	writtenOn?: string;
	/** Its box came back with its file, and leaves the focus where it is. */
	restored?: boolean;
};
export type FileAnnotationStatus = "idle" | "sending" | "sent" | "error";
export type FileAnnotationModel = {
	/** Every open comment box, oldest first. They can sit on several lines and files at once. */
	targets: ActiveFileAnnotationTarget[];
	/** State of the send in progress or just finished, whichever comments it covers. */
	status: FileAnnotationStatus;
	/** The same, for one box: idle unless the send covers that comment. */
	statusFor: (target: ActiveFileAnnotationTarget) => FileAnnotationStatus;
	error: string;
	/** Opens a box on `target`, or closes the one already open there. */
	begin: (target: ActiveFileAnnotationTarget) => void;
	draftFor: (target: ActiveFileAnnotationTarget) => string;
	setDraft: (target: ActiveFileAnnotationTarget, draft: string) => void;
	/** Closes the box on `target`, or every box when no target is given. */
	cancel: (target?: ActiveFileAnnotationTarget) => void;
	/** Sends the comment on `target` (`text` is that box's local draft), or every written comment when no target is given. */
	submit: (target?: ActiveFileAnnotationTarget, text?: string) => Promise<void>;
	/** Leaves a thread on `target` and closes its box. Present only for an unpublished artifact. */
	add?: (target: ActiveFileAnnotationTarget, text: string) => void;
	/** As `add`, and puts the thread in the session's chat box too (the Add to chat shortcut). */
	addToChat?: (target: ActiveFileAnnotationTarget, text: string) => void;
	/** Adds the note and sends it to the agent now. */
	sendInChat?: (target: ActiveFileAnnotationTarget, text: string) => void;
	/** Send in chat shows but cannot be used: the session takes no messages. */
	sendInChatDisabled?: boolean;
};

/** Closes every open box that `match` picks out, leaving comments elsewhere alone. */
export function cancelFileAnnotations(annotation: FileAnnotationModel, match: (target: ActiveFileAnnotationTarget) => boolean): void {
	for (const target of annotation.targets.filter(match)) annotation.cancel(target);
}

export function fileAnnotationKey(target: ActiveFileAnnotationTarget): string {
	// A range's last line only where there is one: other keys stay as they were saved.
	return [target.surface ?? "", target.scope ?? "", target.side, target.line ?? "", target.path, target.quote ?? "", target.element ?? "", ...(target.endLine != null ? [target.endLine] : []), ...(target.elementPath ? [target.elementPath] : [])].join("\u0000");
}

/** A box on part of a rendered file: selected text, or a picked element with no text. */
export function isPickedTarget(target: ActiveFileAnnotationTarget): boolean {
	return target.quote != null || target.element != null;
}

// Split (old | new) view only means something when both sides have content to
// compare. Added files have nothing on the old side; deleted files have
// nothing on the new side — splitting them just wastes half the pane on an
// empty column, so those always render unified regardless of the toggle.
export function canSplitCompare(status: WorkspaceFileStatus): boolean {
	return status === "modified" || status === "renamed";
}


function emptyDiffMessage(compareMode: WorkspaceCompareMode | undefined, t: TFunction): string {
	return compareMode === "base" ? t("files.noChangesBase") : t("files.noChangesHead");
}


export function ReviewDiffBody({
	annotation,
	detail,
	detailLoadedAt,
	emptyFallback,
	filePath,
	onActiveSelectionChange,
	sessionId,
	hostId,
	split,
	wrap,
}: {
	annotation: FileAnnotationModel;
	detail: WorkspaceFileDetail;
	detailLoadedAt: number;
	emptyFallback?: ReactNode;
	filePath: string;
	onActiveSelectionChange: (active: boolean) => void;
	sessionId: string;
	hostId?: string;
	split: boolean;
	wrap: boolean;
}) {
	const { t } = useTranslation();
	void filePath;
	const { rows, pending } = useParsedDiff(detail.diff);
	// An image has no readable line diff, so it renders as the images themselves
	// rather than the binary placeholder.
	if (detail.imageMediaType) {
		return (
			<ImageDiffView
				path={detail.path}
				sessionId={sessionId}
				hostId={hostId}
				split={split}
				status={detail.status}
				version={detailLoadedAt}
			/>
		);
	}
	if (detail.binary) {
		return <PanelMessage compact>{t("files.binaryUnavailable")}</PanelMessage>;
	}
	if (pending) {
		return <PanelMessage compact>{t("files.loadingDiff")}</PanelMessage>;
	}
	if (rows.length === 0) {
		return emptyFallback ?? <PanelMessage compact>{emptyDiffMessage(detail.compareMode, t)}</PanelMessage>;
	}
	return (
		<DiffView
			annotation={annotation}
			onActiveSelectionChange={onActiveSelectionChange}
			path={detail.path}
			previousPath={detail.previousPath}
			rows={rows}
			split={split}
			truncated={detail.diffTruncated}
			wrap={wrap}
		/>
	);
}

const diffRowTone: Record<Exclude<DiffRowKind, "hunk">, string> = {
	add: "bg-success/10",
	del: "bg-error/10",
	context: "",
};

const diffMarkerGlyph: Record<Exclude<DiffRowKind, "hunk">, string> = {
	add: "+",
	del: "-",
	context: " ",
};

// A real (non-collapsed) selection whose
// anchor lives inside this DiffView's scroll container.
function isSelectionActiveIn(selection: Selection | null, container: HTMLElement | null): boolean {
	if (!selection || !container || selection.isCollapsed) return false;
	return selection.anchorNode !== null && container.contains(selection.anchorNode);
}

// SessionFilesView has no per-file scroll box — the Files panel is one
// continuous list, and an expanded file's rows scroll as part of that same
// shared container (`[data-files-scroll-root]`). Below the threshold every
// row just renders directly, unchanged from before (the vast majority of
// diffs never pay for any of this). Above it, only the rows actually
// scrolled into view are mounted, via @tanstack/react-virtual attached to
// that SHARED scroll container rather than a container of this file's own —
// `scrollMargin` is this file's row-list's offset from the top of the shared
// scrollable content, since the virtualizer needs that to know which of its
// rows fall inside the current viewport. That offset shifts whenever
// anything above this file changes height (another file expanding or
// collapsing, or gaining/losing its own virtualized rows), so it's
// re-measured via a ResizeObserver on the full file list rather than once.
// Rows wrap (`whitespace-pre-wrap`) and the panel's available width varies a
// lot — full window width when the Files view is maximized, much narrower
// when docked alongside the terminal — so a long line can be one row of
// height in the maximized view and several wrapped rows tall when docked.
// ESTIMATED_ROW_HEIGHT is only the initial guess for a row that hasn't
// rendered yet; `measureElement` corrects it to the row's real height once
// mounted, which is what keeps rows from overlapping when they wrap.
const ROW_VIRTUALIZE_THRESHOLD = 150;
const ESTIMATED_ROW_HEIGHT = 20;

function useSharedScrollRowVirtualizer(
	scrollContainerRef: RefObject<HTMLElement | null>,
	count: number,
	enabled: boolean,
) {
	const listRef = useRef<HTMLDivElement>(null);
	const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
	const [scrollMargin, setScrollMargin] = useState(0);

	useEffect(() => {
		if (!enabled) return;
		setScrollElement(scrollContainerRef.current?.closest<HTMLElement>("[data-files-scroll-root]") ?? null);
	}, [enabled, scrollContainerRef]);

	// A regular effect, not useLayoutEffect: "Expand All" mounts many DiffView
	// instances in the same commit, and React runs every layout effect from
	// that commit synchronously, before the browser is allowed to paint
	// anything. A read (getBoundingClientRect) here forces a synchronous
	// layout — N of those back to back, all before first paint, is exactly
	// what made "Expand All" stall. A plain effect still measures almost
	// immediately (one frame later at worst), which is an imperceptible
	// one-time cost for something that self-corrects, in exchange for never
	// blocking paint on how many files just got expanded at once.
	useEffect(() => {
		if (!enabled || !scrollElement || !listRef.current) return;
		const measure = () => {
			if (!listRef.current) return;
			const listRect = listRef.current.getBoundingClientRect();
			const scrollRect = scrollElement.getBoundingClientRect();
			setScrollMargin(listRect.top - scrollRect.top + scrollElement.scrollTop);
		};
		measure();
		const resizeTarget = scrollElement.querySelector<HTMLElement>(".session-files-review-list") ?? scrollElement;
		const observer = new ResizeObserver(measure);
		observer.observe(resizeTarget);
		return () => observer.disconnect();
	}, [enabled, scrollElement]);

	const virtualizer = useVirtualizer({
		count,
		getScrollElement: () => (enabled ? scrollElement : null),
		estimateSize: () => ESTIMATED_ROW_HEIGHT,
		// Every row outside the viewport that overscan pulls in is a row that
		// still has to pay full first-time cost (render + a real DOM
		// measurement, see useSharedScrollRowVirtualizer's comment above) the
		// first time it's scrolled into range. A smaller buffer means fewer
		// never-before-seen rows get force-measured on each scroll jump,
		// trading a slightly higher chance of a one-frame blank edge during
		// very fast scrolling for less of that first-pass cost on big files.
		overscan: 8,
		scrollMargin,
	});

	return { listRef, virtualizer };
}

function DiffView({
	annotation,
	onActiveSelectionChange,
	path,
	previousPath,
	rows,
	split,
	truncated,
	wrap,
}: {
	annotation: FileAnnotationModel;
	onActiveSelectionChange: (active: boolean) => void;
	path: string;
	previousPath?: string;
	rows: DiffRow[];
	split: boolean;
	truncated?: boolean;
	wrap: boolean;
}) {
	// @tanstack/react-virtual's useVirtualizer mutates its returned instance in place;
	// React Compiler would otherwise memoize virtualizer.getVirtualItems() to an empty list.
	"use no memo";
	const { t } = useTranslation();
	const containerRef = useRef<HTMLDivElement>(null);
	const [hasSelection, setHasSelection] = useState(false);
	const shouldVirtualize = !split && rows.length > ROW_VIRTUALIZE_THRESHOLD;
	const { listRef, virtualizer } = useSharedScrollRowVirtualizer(containerRef, rows.length, shouldVirtualize);
	const highlight = useDiffHighlight(rows, path, previousPath);
	const runs = useMemo(
		() => rows.map((row, index) => (row.kind === "del" ? highlight.oldSide[index] : highlight.newSide[index])),
		[rows, highlight],
	);

	useEffect(() => {
		const onSelectionChange = () => {
			setHasSelection(isSelectionActiveIn(window.getSelection(), containerRef.current));
		};
		document.addEventListener("selectionchange", onSelectionChange);
		return () => document.removeEventListener("selectionchange", onSelectionChange);
	}, []);

	useEffect(() => {
		onActiveSelectionChange(hasSelection);
	}, [hasSelection, onActiveSelectionChange]);

	return (
		<div>
			{truncated ? (
				<div className="shrink-0 border-b border-border bg-warning/10 px-3 py-1.5 text-xs text-warning">
					{t("files.diffTruncated")}
				</div>
			) : null}
			<div
				className="diff-code session-files-diff-scrollbar select-text overflow-x-auto overflow-y-visible bg-terminal font-mono text-xs leading-row text-terminal-foreground"
				ref={containerRef}
			>
				{split ? (
					<SplitDiff
						annotation={annotation}
						newRuns={highlight.newSide}
						oldRuns={highlight.oldSide}
						path={path}
						previousPath={previousPath}
						rows={rows}
						t={t}
					/>
				) : shouldVirtualize ? (
					<div
						className={cn("relative", !wrap && "min-w-max")}
						ref={listRef}
						style={{ height: virtualizer.getTotalSize() }}
					>
						{virtualizer.getVirtualItems().map((virtualRow) => {
							const row = rows[virtualRow.index];
							return (
								<div
									data-index={virtualRow.index}
									key={virtualRow.index}
									ref={virtualizer.measureElement}
									style={{
										position: "absolute",
										top: 0,
										left: 0,
										width: "100%",
										transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
									}}
								>
									<DiffRowContent
										annotation={annotation}
										index={virtualRow.index}
										path={path}
										previousPath={previousPath}
										row={row}
										runs={runs[virtualRow.index]}
										t={t}
										wrap={wrap}
									/>
								</div>
							);
						})}
					</div>
				) : (
					<div className={cn(!wrap && "min-w-max")}>
						{rows.map((row, index) => (
							<DiffRowContent
								annotation={annotation}
								index={index}
								key={index}
								path={path}
								previousPath={previousPath}
								row={row}
								runs={runs[index]}
								t={t}
								wrap={wrap}
							/>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

const HunkBand = memo(function HunkBand({ row }: { row: DiffRow }) {
	return (
		<div className="flex select-none items-baseline gap-2 bg-surface-faint px-2.5 py-0.75 text-passive">
			<span className="shrink-0 text-passive">{row.text}</span>
			{row.section ? <span className="min-w-0 truncate text-passive">{row.section}</span> : null}
		</div>
	);
});

type DiffRowContentProps = {
	annotation: FileAnnotationModel;
	index: number;
	path: string;
	previousPath?: string;
	row: DiffRow;
	runs: DiffRun[];
	t: TFunction;
	wrap: boolean;
};

// One unified-view diff row, shared between the plain (non-virtualized) and
// virtualized render paths so they can't drift apart from each other.
function DiffRowContentInner({ annotation, index, path, previousPath, row, runs, t, wrap }: DiffRowContentProps) {
	if (row.kind === "hunk") return <HunkBand row={row} />;
	return (
		<div>
			<div
				className={cn("group/line relative flex", diffRowTone[row.kind])}
				data-diff-row=""
				data-kind={row.kind}
				data-new-no={row.newNo ?? ""}
				data-old-no={row.oldNo ?? ""}
				data-row-index={index}
			>
				<LineFeedbackButton
					active={rowAnnotationTargets(annotation.targets, path, index).length > 0}
					onClick={() => annotation.begin(lineAnnotationTarget(path, previousPath, row, index))}
					t={t}
					target={lineAnnotationTarget(path, previousPath, row, index)}
				/>
				<span className="w-9 shrink-0 select-none border-r border-border/50 bg-terminal px-1.5 text-right text-passive tabular-nums">
					{row.newNo ?? row.oldNo ?? ""}
				</span>
				<span
					className={cn(
						"w-4 shrink-0 select-none text-center",
						row.kind === "add" && "text-success",
						row.kind === "del" && "text-error",
					)}
				>
					{diffMarkerGlyph[row.kind]}
				</span>
				<span className={cn("pr-3", wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>
					{renderDiffRuns(runs, row.kind === "add")}
				</span>
			</div>
			{rowAnnotationTargets(annotation.targets, path, index).map((target) => (
				<FileAnnotationComposer annotation={annotation} key={fileAnnotationKey(target)} target={target} />
			))}
		</div>
	);
}

// `annotation` is a fresh object on every SessionFilesView render (its draft
// text, send status, etc. all live there), so a plain memo would never skip
// a re-render — every row would see a "changed" prop on every keystroke
// anywhere in the panel, on top of every scroll tick. Only a row that HAS or
// HAD an open annotation box actually needs to re-render when
// `annotation` changes; every other row only cares about `row`/`index`/
// `path`/`previousPath`/`wrap`, which are stable across scroll-driven
// re-renders. This is what actually lets scrolling skip re-running the
// i18next calls, cn() calls, and nested Button for rows that are already
// mounted and unchanged.
const DiffRowContent = memo(DiffRowContentInner, (prev, next) => {
	if (
		prev.row !== next.row ||
		prev.index !== next.index ||
		prev.path !== next.path ||
		prev.previousPath !== next.previousPath ||
		prev.runs !== next.runs ||
		prev.wrap !== next.wrap
	) {
		return false;
	}
	const prevActive = rowAnnotationTargets(prev.annotation.targets, prev.path, prev.index).length > 0;
	const nextActive = rowAnnotationTargets(next.annotation.targets, next.path, next.index).length > 0;
	return !prevActive && !nextActive;
});

type SplitRow =
	| { kind: "hunk"; row: DiffRow }
	| { kind: "pair"; left: DiffRow | null; leftIndex: number | null; right: DiffRow | null; rightIndex: number | null };

// toSplitRows aligns the unified rows into left (old) / right (new) pairs: each
// run of deletions lines up index-for-index with the additions that follow it,
// context appears on both sides, and hunk headers span the full width. Each
// side also carries its original index into the flat `rows` array (leftIndex /
// rightIndex) so SplitSide can stamp the same data-row-index the unified view
// uses, without SplitSide re-deriving it via `rows.indexOf`.
function toSplitRows(rows: DiffRow[]): SplitRow[] {
	const out: SplitRow[] = [];
	let dels: Array<{ row: DiffRow; index: number }> = [];
	let adds: Array<{ row: DiffRow; index: number }> = [];
	const flush = () => {
		const count = Math.max(dels.length, adds.length);
		for (let i = 0; i < count; i += 1) {
			out.push({
				kind: "pair",
				left: dels[i]?.row ?? null,
				leftIndex: dels[i]?.index ?? null,
				right: adds[i]?.row ?? null,
				rightIndex: adds[i]?.index ?? null,
			});
		}
		dels = [];
		adds = [];
	};
	rows.forEach((row, index) => {
		if (row.kind === "del") {
			dels.push({ row, index });
			return;
		}
		if (row.kind === "add") {
			adds.push({ row, index });
			return;
		}
		flush();
		if (row.kind === "hunk") out.push({ kind: "hunk", row });
		else out.push({ kind: "pair", left: row, leftIndex: index, right: row, rightIndex: index });
	});
	flush();
	return out;
}

function SplitDiff({
	annotation,
	newRuns,
	oldRuns,
	path,
	previousPath,
	rows,
	t,
}: {
	annotation: FileAnnotationModel;
	newRuns: DiffRun[][];
	oldRuns: DiffRun[][];
	path: string;
	previousPath?: string;
	rows: DiffRow[];
	t: TFunction;
}) {
	const splitRows = useMemo(() => toSplitRows(rows), [rows]);
	return (
		<div>
			{splitRows.map((splitRow, index) =>
				splitRow.kind === "hunk" ? (
					<HunkBand key={`sh${index}`} row={splitRow.row} />
				) : (
					<div key={`sp${index}`}>
						<div className="grid grid-cols-2 divide-x divide-border/40">
							<SplitSide
								annotation={annotation}
								path={path}
								previousPath={previousPath}
								row={splitRow.left}
								rowIndex={splitRow.leftIndex}
								runs={splitRow.leftIndex === null ? null : oldRuns[splitRow.leftIndex]}
								side="old"
								t={t}
							/>
							<SplitSide
								annotation={annotation}
								path={path}
								previousPath={previousPath}
								row={splitRow.right}
								rowIndex={splitRow.rightIndex}
								runs={splitRow.rightIndex === null ? null : newRuns[splitRow.rightIndex]}
								side="new"
								t={t}
							/>
						</div>
						{[splitRow.leftIndex, splitRow.leftIndex === splitRow.rightIndex ? null : splitRow.rightIndex].flatMap((rowIndex) =>
							rowIndex === null ? [] : rowAnnotationTargets(annotation.targets, path, rowIndex),
						).map((target) => (
							<FileAnnotationComposer annotation={annotation} key={fileAnnotationKey(target)} target={target} />
						))}
					</div>
				),
			)}
		</div>
	);
}

function SplitSide({
	annotation,
	path,
	previousPath,
	row,
	rowIndex,
	runs,
	side,
	t,
}: {
	annotation: FileAnnotationModel;
	path: string;
	previousPath?: string;
	row: DiffRow | null;
	rowIndex: number | null;
	runs: DiffRun[] | null;
	side: "old" | "new";
	t: TFunction;
}) {
	if (!row || rowIndex === null || !runs) return <div className="bg-surface-faint/20" aria-hidden="true" />;
	const lineNo = side === "old" ? row.oldNo : row.newNo;
	const tone = row.kind === "hunk" ? "" : diffRowTone[row.kind];
	const target = lineNo == null ? null : lineAnnotationTarget(path, previousPath, row, rowIndex, side);
	return (
		<div
			className={cn("group/line relative flex min-w-0", tone)}
			data-diff-row=""
			data-kind={row.kind}
			data-new-no={row.newNo ?? ""}
			data-old-no={row.oldNo ?? ""}
			data-row-index={rowIndex}
		>
			{target ? (
				<LineFeedbackButton
					active={rowAnnotationTargets(annotation.targets, path, rowIndex).some((open) => open.side === side)}
					onClick={() => annotation.begin(target)}
					t={t}
					target={target}
				/>
			) : null}
			<span className="w-9 shrink-0 select-none border-r border-border/50 bg-terminal px-1.5 text-right text-passive tabular-nums">
				{lineNo ?? ""}
			</span>
			<span className="min-w-0 whitespace-pre-wrap break-all px-1.5">{renderDiffRuns(runs, row.kind === "add")}</span>
		</div>
	);
}

function lineAnnotationTarget(
	path: string,
	previousPath: string | undefined,
	row: DiffRow,
	rowIndex: number,
	side: "old" | "new" = row.kind === "del" ? "old" : "new",
): ActiveFileAnnotationTarget {
	return {
		path,
		previousPath,
		side,
		line: side === "old" ? (row.oldNo ?? undefined) : (row.newNo ?? undefined),
		oldLine: row.oldNo ?? undefined,
		newLine: row.newNo ?? undefined,
		lineKind: row.kind === "hunk" ? undefined : row.kind,
		lineText: row.text,
		rowIndex,
		surface: "focused",
	};
}

function rowAnnotationTargets(targets: ActiveFileAnnotationTarget[], path: string, rowIndex: number): ActiveFileAnnotationTarget[] {
	return targets.filter((target) => target.surface !== "review" && target.path === path && target.side !== "file" && target.rowIndex === rowIndex);
}

// `t` comes from the caller (which already holds one useTranslation()
// subscription) rather than calling useTranslation() here: this button is
// invisible until hover on every diff row, and a virtualized file can mount
// dozens of them per scroll tick — a separate i18n context subscription per
// row added up on large files.
function LineFeedbackButton({
	active,
	onClick,
	t,
	target,
}: {
	active: boolean;
	onClick: () => void;
	t: TFunction;
	target: ActiveFileAnnotationTarget;
}) {
	const side = t(target.side === "old" ? "files.oldSide" : "files.newSide");
	const label = t("files.addLineFeedback", { file: target.path, line: target.line, side });
	return <LineFeedbackButtonControl expanded={active} label={label} onClick={onClick} />;
}

// The single AO line-feedback affordance used by both the original diff rows
// and the Pierre-backed viewers. Pierre only provides the hovered-line slot;
// the control, styling, and annotation behavior remain AO-owned.
export function LineFeedbackButtonControl({
	expanded = false,
	gutter = false,
	label,
	onClick,
}: {
	expanded?: boolean;
	gutter?: boolean;
	label: string;
	onClick: () => void;
}) {
	return (
		<Button
			aria-label={label}
			aria-expanded={expanded || undefined}
			className={cn(
				"z-20 size-6 rounded-sm border-primary/70 shadow-md shadow-black/30",
				gutter
					? "relative size-5"
					: "absolute inset-y-0 left-6 my-auto opacity-0 transition-opacity focus-visible:opacity-100 group-hover/line:opacity-100",
			)}
			data-utility-button={gutter ? "" : undefined}
			onClick={(event) => {
				event.stopPropagation();
				onClick();
			}}
			size={null}
			type="button"
			variant="primary"
		>
			<Plus className="size-icon-md" aria-hidden="true" />
		</Button>
	);
}

// Like the browser's annotation box: one rounded card with a single
// auto-growing line, and the send shortcut, Cancel and Send underneath so the
// way out and the way forward are both obvious. ⌘/Ctrl+Enter sends (plain Enter
// adds a line, as the hint says), Esc cancels.
const COMPOSER_MAX_HEIGHT_PX = 160;

/** Focuses a file's own row in the review on screen. */
export function focusReviewFile(id: string): void {
	const rows = [...document.querySelectorAll<HTMLElement>(`[data-review-item-id="${CSS.escape(id)}"] button`)];
	rows.find((row) => row.getClientRects().length > 0)?.focus({ preventScroll: true });
}

type FeedbackBoxProps = {
	annotation: FileAnnotationModel;
	autoFocus?: boolean;
	/** Takes the focus the box held when it closes. */
	returnFocus?: () => void;
	target: ActiveFileAnnotationTarget;
};

export function FileAnnotationComposer({ annotation, autoFocus, returnFocus, target }: FeedbackBoxProps) {
	// An unpublished artifact's note goes to the chat box: chat's Add to chat box.
	if (annotation.add) return <ArtifactNoteComposer add={annotation.add} annotation={annotation} target={target} />;
	return <FileFeedbackComposer annotation={annotation} autoFocus={autoFocus} returnFocus={returnFocus} target={target} />;
}

/** Keeps its text as the box's draft if it goes away unadded: a virtualized row can unmount it. */
function ArtifactNoteComposer({ add, annotation, target }: { add: NonNullable<FileAnnotationModel["add"]>; annotation: FileAnnotationModel; target: ActiveFileAnnotationTarget }) {
	const { addToChat, sendInChat } = annotation;
	const { t } = useTranslation();
	const wholeFile = target.side === "file" && target.line == null && target.quote == null && target.element == null;
	const label = isPickedTarget(target) || wholeFile
		? t(wholeFile ? "files.fileFeedbackTarget" : "files.selectionFeedbackTarget", { file: target.path })
		: target.endLine != null && target.line != null && target.endLine > target.line
		? t("artifactComments.anchorLines", { start: target.line, end: target.endLine })
		: t("artifactComments.local.line", { line: target.newLine ?? target.line });
	return (
		<div className="p-2 font-sans">
			<ArtifactNoteBox
				autoFocus={!target.restored}
				// A line's box sits in the code column, which a narrow panel makes narrower than chat's box.
				className={isPickedTarget(target) ? "w-80 max-w-full" : "w-full max-w-80"}
				initialText={annotation.draftFor(target)}
				label={t("files.feedbackLabel", { target: label })}
				onAdd={(text) => add(target, text)}
				onAddToChat={addToChat ? (text) => addToChat(target, text) : undefined}
				onSendInChat={sendInChat ? (text) => sendInChat(target, text) : undefined}
				sendDisabled={annotation.sendInChatDisabled}
				onClose={() => annotation.cancel(target)}
				onDraft={(text) => annotation.setDraft(target, text)}
				// What Cmd/Ctrl+C copies once the selection went: the selected text.
				quote={target.quote ?? target.copyText ?? target.lineText ?? undefined}
				requireText={wholeFile}
			/>
		</div>
	);
}

function FileFeedbackComposer({ annotation, autoFocus, returnFocus, target }: FeedbackBoxProps) {
	const { t } = useTranslation();
	const formRef = useRef<HTMLFormElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	// Typing stays local to the box, so the diffs that read the shared model
	// don't re-render per keystroke; the model hears the text on send, when the
	// box loses focus (so a comment started elsewhere, or a send from another
	// box, sees it), or when the box goes away (a virtualized row can unmount
	// and remount it).
	const [text, setText] = useState(() => annotation.draftFor(target));
	const textRef = useRef(text);
	textRef.current = text;
	const saveDraftRef = useRef(() => annotation.setDraft(target, textRef.current));
	saveDraftRef.current = () => annotation.setDraft(target, textRef.current);
	useEffect(() => () => saveDraftRef.current(), []);
	// Only the newest box takes focus (or one that asks to), so an older one scrolling back into view
	// doesn't pull the caret away from the comment being written.
	const newest = autoFocus || annotation.targets[annotation.targets.length - 1] === target;
	useEffect(() => {
		if (!newest) return;
		const frame = window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
		return () => window.cancelAnimationFrame(frame);
	}, [newest, target]);
	const fitHeight = useCallback(() => {
		const textarea = textareaRef.current;
		if (!textarea) return;
		// Back to one row first; an empty box stays one row, so a placeholder that
		// wrapped while a popover was still settling its width can't size it.
		textarea.style.height = "";
		if (!textarea.value) return;
		textarea.style.height = `${Math.min(textarea.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`;
	}, []);
	useLayoutEffect(fitHeight, [fitHeight, text, target]);
	// Text rewraps when the box's width changes (popover settling, panel resize).
	useEffect(() => {
		const textarea = textareaRef.current;
		if (!textarea || typeof ResizeObserver === "undefined") return;
		let width = textarea.clientWidth;
		const observer = new ResizeObserver(() => {
			if (textarea.clientWidth === width) return;
			width = textarea.clientWidth;
			fitHeight();
		});
		observer.observe(textarea);
		return () => observer.disconnect();
	}, [fitHeight, target]);
	const side = target.side === "file" ? "" : t(target.side === "old" ? "files.oldSide" : "files.newSide");
	const targetLabel =
		isPickedTarget(target)
			? t("files.selectionFeedbackTarget", { file: target.path })
			: target.side === "file"
			? t("files.fileFeedbackTarget", { file: target.path })
			: t("files.lineFeedbackTarget", { file: target.path, line: target.line, side });
	// The quoted page selection, unless the box has its own text selected.
	const quoteToCopy = (box: HTMLTextAreaElement) => (box.selectionStart === box.selectionEnd ? target.quote : undefined);
	const status = annotation.statusFor(target);
	const sending = status === "sending";
	const sent = status === "sent";
	const holdsFocus = () => Boolean(formRef.current?.contains(document.activeElement));
	const cancel = () => {
		if (annotation.status !== "sending" && holdsFocus()) returnFocus?.();
		annotation.cancel(target);
	};
	// Sending disables the box's controls, so the box itself keeps the focus until it closes or fails.
	const keepFocus = () => {
		if (text.trim() && annotation.status !== "sending" && holdsFocus()) formRef.current?.focus({ preventScroll: true });
	};
	useEffect(() => {
		if (status === "error" && document.activeElement === formRef.current) textareaRef.current?.focus({ preventScroll: true });
	}, [status]);
	const returnOnCloseRef = useRef(() => {});
	returnOnCloseRef.current = () => {
		if ((sending || sent) && holdsFocus()) returnFocus?.();
	};
	useLayoutEffect(() => () => returnOnCloseRef.current(), []);
	const submit = () => {
		if (!text.trim() || sending || sent) return;
		keepFocus();
		void annotation.submit(target, text);
	};
	// The button sends this box; the shortcut sends every written comment, so
	// a review with several boxes open goes out in one keystroke.
	const writtenCount = annotation.targets.filter((open) => (open === target ? text : annotation.draftFor(open)).trim()).length;
	const submitAll = () => {
		if (sending || sent) return;
		annotation.setDraft(target, text);
		keepFocus();
		void annotation.submit();
	};

	return (
		<div className="p-2 font-sans">
			<form
				className="rounded-2xl border border-border bg-background px-2.5 py-2 outline-none"
				ref={formRef}
				tabIndex={-1}
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<textarea
					aria-label={t("files.feedbackLabel", { target: targetLabel })}
					className={cn(
						"board-scrollbar block min-h-7 w-full resize-none border-0 bg-transparent py-1 text-control leading-5 text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60",
						// Empty, a placeholder that wraps in a narrow column is clipped rather
						// than growing a scrollbar in a one-line box.
						text ? "overflow-y-auto" : "overflow-hidden",
					)}
					disabled={sending || sent}
					onBlur={() => annotation.setDraft(target, text)}
					// Focusing the box clears the page selection it was opened from, so
					// Cmd/Ctrl+C (or Edit > Copy) with nothing selected in the box copies
					// the quoted selection.
					onCopy={(event) => {
						const quote = quoteToCopy(event.currentTarget);
						if (quote === undefined) return;
						event.preventDefault();
						event.clipboardData.setData("text/plain", quote);
					}}
					onChange={(event) => {
						const next = event.target.value;
						setText(next);
						// The review bar counts written comments, so tell the model when
						// this box starts or stops having text, not on every keystroke.
						if (Boolean(next.trim()) !== Boolean(text.trim())) annotation.setDraft(target, next);
					}}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing || event.keyCode === 229) return;
						if (isStrayEscape(event.nativeEvent)) {
							event.preventDefault();
							event.stopPropagation();
						} else if (event.key === "Escape") {
							event.preventDefault();
							cancel();
<<<<<<< HEAD
						} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
=======
						} else if (event.key === "Enter" && event.metaKey !== event.ctrlKey && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing) {
>>>>>>> origin/main
							event.preventDefault();
							submitAll();
						} else if (event.key.toLowerCase() === "c" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
							const quote = quoteToCopy(event.currentTarget);
							if (quote === undefined) return;
							event.preventDefault();
							void aoBridge.clipboard.writeText(quote);
						}
					}}
					placeholder={t("files.feedbackPlaceholder")}
					ref={textareaRef}
					rows={1}
					title={targetLabel}
					value={text}
				/>
				{status === "error" ? (
					<p className="pt-1 text-xs text-error" role="alert">
						{annotation.error}
					</p>
				) : null}
				<div className="mt-1 flex items-center justify-end gap-1">
					{/* Truncates rather than squeezing the buttons in a narrow split column. */}
					<span className="sr-only" role="status">{sent ? t("files.feedbackSent") : ""}</span>
					<span className="mr-auto min-w-0 truncate text-caption text-passive">{writtenCount > 1 ? t("files.feedbackShortcutAll") : t("files.feedbackShortcut")}</span>
					<Button
						className="px-2"
						disabled={sending}
						onClick={cancel}
						size="sm"
						type="button"
						variant="quiet"
					>
						{t("files.cancelFeedback")}
					</Button>
					<Button
						aria-label={sent ? t("files.feedbackSent") : t("files.sendFeedback")}
						className="disabled:opacity-100"
						loading={sending}
						disabled={!text.trim() || sent}
						size="icon-sm"
						title={sent ? t("files.feedbackSent") : t("files.sendFeedback")}
						type="submit"
						variant="quiet"
					>
						{sent ? <Check aria-hidden="true" className="text-success" /> : <SendIcon aria-hidden="true" className={cn(!text.trim() && "opacity-50")} />}
					</Button>
				</div>
			</form>
		</div>
	);
}

// Each box sends its own comment; once several are written, this bar sends
// or drops them all together. `surface` keeps it to the pane that holds
// comments; the send covers every pane's.
export function FileAnnotationSendBar({ annotation, className, surface }: { annotation: FileAnnotationModel; className?: string; surface: "focused" | "review" }) {
	const { t } = useTranslation();
	const written = annotation.targets.filter((target) => annotation.draftFor(target).trim());
	const here = written.some((target) => (surface === "review" ? target.surface !== "focused" : target.surface !== "review"));
	// An unpublished artifact's notes go to the chat box one by one: there is nothing to send from here.
	if (annotation.add || !here || written.length < 2) return null;
	const sending = annotation.status === "sending";
	const sent = annotation.status === "sent";
	return (
		<div className={cn("flex min-h-9 shrink-0 items-center gap-1 border-t border-border bg-background px-3 py-1 font-sans", className)} data-testid="file-feedback-bar">
			<span className="mr-auto min-w-0 truncate text-xs text-muted-foreground" role="status">
				{annotation.status === "error" ? <span className="text-error">{annotation.error}</span> : sent ? t("files.feedbackSent") : null}
			</span>
			<Button className="px-2" disabled={sending || sent} onClick={() => annotation.cancel()} size="sm" type="button" variant="destructive-ghost">
				{t("files.discardFeedback")}
			</Button>
			<Button className="px-2" loading={sending} loadingLabel={t("browser.sending")} disabled={sent} onClick={() => void annotation.submit()} size="sm" type="button" variant="primary">
				{sent ? <Check aria-hidden="true" /> : <SendIcon aria-hidden="true" />}
				{t("files.sendAllFeedback", { count: written.length })}
			</Button>
		</div>
	);
}

function renderDiffRuns(runs: DiffRun[], add: boolean): ReactNode {
	return runs.map((run, index) =>
		run.changed ? (
			<span className={cn(run.className, "rounded-sm", add ? "bg-success/35" : "bg-error/35")} key={index}>
				{run.text}
			</span>
		) : run.className ? (
			<span className={run.className} key={index}>
				{run.text}
			</span>
		) : (
			run.text
		),
	);
}

export function PanelMessage({ action, children, compact = false }: { action?: ReactNode; children: ReactNode; compact?: boolean }) {
	return (
		<div
			className={cn(
				"grid place-items-center text-center text-xs text-muted-foreground",
				compact ? "min-h-16 p-3" : "min-h-[180px] p-6",
			)}
			data-file-panel-message=""
			data-telemetry-zone="files.message"
		>
			<div className="flex max-w-sm flex-col items-center gap-3">
				<p>{children}</p>
				{action ?? null}
			</div>
		</div>
	);
}

/**
 * A pane with nothing to show: an icon over a short heading and an optional
 * way out, a little above the middle of the space it fills (where the eye
 * lands), so it reads as a state of the pane rather than a stray line at its top.
 */
export function EmptyMessage({ title, action, scene, description }: { title: ReactNode; action?: ReactNode; scene?: RutoScene; description?: ReactNode }) {
	return (
		<div className="flex min-h-[180px] flex-1 flex-col items-center justify-center gap-3 p-6 pb-empty-offset-y text-center" data-testid="empty-message">
			{scene ? <EmptyState actions={action} description={description} scene={scene} size="panel" title={title} /> : (
				<>
					<p className="max-w-xs text-control text-muted-foreground">{title}</p>
					{action ?? null}
				</>
			)}
		</div>
	);
}

export function RetryButton({ onClick, disabled = false }: { onClick: () => void; disabled?: boolean }) {
	const { t } = useTranslation();
	return (
		<Button disabled={disabled} onClick={onClick} size="sm" type="button" variant="secondary">
			{t("files.retry")}
		</Button>
	);
}
