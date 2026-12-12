import { LoadingState } from "../../../lib/LoadingState";
import * as Clipboard from "expo-clipboard";
import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Platform, Pressable, ScrollView, Share, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { FlatList, GestureDetector } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SvgXml } from "react-native-svg";
import { parseUnifiedDiff } from "../../../../shared/files/diff-parser";
import { ChatMarkdown } from "../../../lib/chat/ChatMarkdown";
import { userFacingError } from "../../../lib/connectionError";
import { rowDividerWidth } from "../../../lib/divider";
import { haptics } from "../../../lib/haptics";
import { hostRouteMatches, machineState } from "../../../lib/hostRoute";
import { MachineOfflineState } from "../../../lib/MachineOfflineState";
import { MachineRejectedState } from "../../../lib/MachineRejectedState";
import { retryWhenVerified, useOpenWhenVerified, useVerifiedOnMount } from "../../../lib/heldBackend";
import { ImageViewer } from "../../../lib/ImageViewer";
import { usePressFeedback } from "../../../lib/pressFeedback";
import { useGlassBarInset } from "../../../lib/useHeaderOverlap";
import { Spinner } from "../../../lib/Spinner";
import { HostScope, useAppSelector } from "../../../lib/store";
import type { Theme } from "../../../lib/theme";
import { useTheme, useThemedStyles } from "../../../lib/ThemeProvider";
import { ToastHost } from "../../../lib/Toast";
import { font, fontScaleCap, radius, space, type } from "../../../lib/tokens";
import { Button, EmptyState } from "../../../lib/ui";
import { useToast } from "../../../lib/useToast";
import type { FileRead, WorkspaceFileDetail } from "../../../lib/files/api";
import type { FilesBackend, WorkspaceImageSource } from "../../../lib/files/backend";
import { useFilesBackend } from "../../../lib/files/useFilesBackend";
import { CODE_LINE_HEIGHT, codeContentWidth, DiffLine, FoldRow, gutterWidth, InlineComment, LineCounts, MARKER_WIDTH, SelectionComposer, codeScale as scaleForFont, type ComposerAction } from "../../../lib/files/components";
import { fileIcon } from "../../../lib/files/fileIcons";
import {
	annotationTarget,
	commentAnchor,
	CONTEXT_STEP,
	contentLines,
	diffDisplayRows,
	fileDisplayRows,
	isImagePath,
	isMarkdownPath,
	isSvgPath,
	languageForPath,
	orderedChanges,
	previewLines,
	selectedLines,
	selectionLabel,
	splitPath,
	statusLabel,
	withInlineComments,
	type DisplayRow,
} from "../../../lib/files/model";
import { addReviewComment, reviewKey } from "../../../lib/files/reviewStore";
import { REVIEW_BUTTON_RISE } from "../../../lib/files/ReviewButton.types";
import { ReviewButton } from "../../../lib/files/ReviewButton";
import { useFileActions } from "../../../lib/files/useFileActions";
import { useReviewSender } from "../../../lib/files/useReviewSender";
import { useLineDrag } from "../../../lib/files/useLineDrag";
import { useWorkspaceManifest } from "../../../lib/files/useWorkspace";
import { SegmentedChoice, type SegmentedChoiceOption } from "../../../lib/files/SegmentedChoice";
import { annotationContext, branchLabel, changesLabel, fileRead, imageComparable, inPick, selectionParams, type SelectionParams } from "../../../lib/files/selection";
import { useBranchBackend, useChangeList, useRouteSelection } from "../../../lib/files/useChangeList";
import { useContentWidth } from "../../../lib/LayoutMetricsProvider";

export { RouteErrorBoundary as ErrorBoundary } from "../../../lib/RouteErrorBoundary";

type Mode = "diff" | "file";
const diffRowKey = (row: DisplayRow) => row.key;
/** The one control over how the file reads: its diff, its text, or a markdown file rendered. */
type ViewChoice = "diff" | "file" | "preview" | "source";
type Selection = { anchor: number; focus: number };

/**
 * Where previous/next file lives. iOS steps through changed files from the
 * header's chevrons, as Mail steps through messages: UIKit's bottom toolbar is
 * only driven from iOS 18, and once shown it stays on the navigation
 * controller for every page under it. Android floats Material's toolbar over
 * the bottom of this page alone.
 */
const STEP_IN_HEADER = Platform.OS === "ios";
/** Material's floating toolbar: 64dp, and the gap it keeps above what it floats over. */
const FLOATING_TOOLBAR_CLEARANCE = 64 + space.sm;
/** Lines shown above a cited line when the file opens at it. */
const CITED_CONTEXT_ROWS = 4;
/**
 * Rows the list's measured room overstates when a file cut short opens at its
 * end: the note saying so arrives with the file, after the room was measured,
 * and takes up to that much of it. Starting that much later keeps the last line
 * on screen; the list's bottom padding takes any rows to spare.
 */
const END_MARGIN_ROWS = 3;

export default function SessionFileScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><SessionFileContent /></HostScope> : <SessionFileContent />;
}

function SessionFileContent() {
	const params = useLocalSearchParams<{ sessionId: string; path: string; mode?: Mode; previousPath?: string; hostId?: string; line?: string } & SelectionParams>();
	// What the Files screen was comparing; a file opened from chat has none, the worktree's base.
	const pick = useRouteSelection(params);
	const picked = Object.keys(selectionParams(pick)).length > 0;
	const id = String(params.sessionId ?? "");
	const path = String(params.path ?? "");
	const router = useRouter();
	const navigation = useNavigation();
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const appLoading = useAppSelector((state) => state.loading);
	const appMachine = useAppSelector(machineState);
	// The paired machine's daemon, or Orchestrator Cloud for a cloud session.
	const { backend, cloud, signedOut, unreachable } = useFilesBackend();
	const hostMatches = hostRouteMatches(params.hostId, currentHostId);
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { height, fontScale } = useWindowDimensions();
	const width = useContentWidth();
	// The list's own height, under the header and the notes above it.
	const [bodyHeight, setBodyHeight] = useState(0);
	const codeScale = scaleForFont(fontScale);

	const { manifest } = useWorkspaceManifest(hostMatches ? backend : null, id, hostMatches);
	const branchBackend = useBranchBackend(hostMatches ? backend : null, pick.branch);
	const viewing = pick.branch.kind !== "checked_out";
	const { groups } = useChangeList(branchBackend, id, pick, manifest, hostMatches);
	const changes = useMemo(() => orderedChanges(groups ?? []), [groups]);
	const position = changes.findIndex((file) => file.path === path);
	const listed = position >= 0 ? changes[position] : undefined;
	// The diff the pick reads: a worktree section, one commit, or the whole range.
	const readKey = JSON.stringify(fileRead(pick, listed));
	const read = useMemo(() => JSON.parse(readKey) as FileRead, [readKey]);

	const [detail, setDetail] = useState<WorkspaceFileDetail | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string>();
	const [mode, setMode] = useState<Mode>(params.mode === "file" ? "file" : "diff");
	// A line a chat link cited (`file.ts:12`): the file opens there, and a
	// markdown file shows its source, where that line is. It opens unwrapped:
	// every row is then one line high, which is what lets the list open at line
	// 4000 at once (see `rowLayout`). Wrap lines turns wrapping back on.
	const citedLine = Number(params.line) > 0 ? Math.floor(Number(params.line)) : undefined;
	const [wrap, setWrap] = useState(!citedLine);
	const [rendered, setRendered] = useState(!citedLine);
	const [revealed, setRevealed] = useState<Record<string, number>>({});
	const [selection, setSelection] = useState<Selection | null>(null);
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string>();
	const [composerRise, setComposerRise] = useState(0);
	const toast = useToast();
	// `show` is stable where the controller is not, so callbacks keep their identity.
	const showToast = toast.show;
	const insets = useSafeAreaInsets();
	const glassInset = useGlassBarInset();
	const { openReview } = useFileActions({ sessionId: id, hostId: params.hostId, toast });
	const list = useRef<FlatList<DisplayRow>>(null);
	const request = useRef(0);

	const key = reviewKey(currentHostId, id);
	const review = useReviewSender(backend, key, id);

	// What says the file changed under us: its fingerprint in the manifest, or the
	// whole workspace version for a file the manifest does not list.
	// Another branch moves on its own, with nothing in the worktree's version to say so.
	const fingerprint = listed?.fileFingerprint || (viewing ? "" : manifest?.workspaceVersion) || "";
	// The read in flight, cancelled by the next one and when the page closes, so
	// one still waiting for the connection is never sent for a page that has gone.
	const reading = useRef<AbortController | null>(null);
	useEffect(() => () => reading.current?.abort(), []);
	const load = useCallback(async (quiet: boolean) => {
		if (!branchBackend || !hostMatches || !path) return;
		const ticket = ++request.current;
		reading.current?.abort();
		const controller = new AbortController();
		reading.current = controller;
		if (!quiet) setLoading(true);
		try {
			const next = await branchBackend.file(id, path, read, controller.signal);
			if (ticket !== request.current) return;
			setDetail(next);
			setLoadError(undefined);
		} catch (cause) {
			if (ticket === request.current && !quiet) setLoadError(userFacingError(cause, "Couldn't open this file."));
		} finally {
			if (ticket === request.current) setLoading(false);
		}
	}, [branchBackend, hostMatches, id, path, read]);

	// A new path starts from a clean slate; the same path reloads quietly when the
	// agent edits it, keeping the reader's place.
	useEffect(() => {
		setDetail(null);
		setRevealed({});
		setSelection(null);
		setActionError(undefined);
		void load(false);
	}, [load]);
	const seenFingerprint = useRef(fingerprint);
	useEffect(() => {
		if (!fingerprint || seenFingerprint.current === fingerprint) return;
		const first = !seenFingerprint.current;
		seenFingerprint.current = fingerprint;
		if (!first) void load(true);
	}, [fingerprint, load]);

	const changed = Boolean(detail ? detail.status !== "unmodified" || detail.diff : listed);
	const effectiveMode: Mode = !changed ? "file" : detail?.deleted ? "diff" : mode;
	const lines = useMemo(() => detail ? contentLines(detail.deleted ? undefined : detail.content, detail.contentTruncated || detail.binary) : null, [detail]);
	// A file past the machine's size limit arrives cut short: the File view shows
	// what arrived, under a note saying so, rather than nothing.
	const preview = useMemo(() => detail?.contentTruncated && !detail.binary && !detail.deleted && detail.content ? previewLines(detail.content) : null, [detail]);
	const parsed = useMemo(() => detail?.diff ? parseUnifiedDiff(detail.diff) : [], [detail?.diff]);
	const baseRows = useMemo<DisplayRow[]>(() => {
		if (!detail || detail.binary) return [];
		return effectiveMode === "diff" ? diffDisplayRows(parsed, lines, revealed) : fileDisplayRows(lines ?? preview ?? []);
	}, [detail, effectiveMode, lines, parsed, revealed]);
	// Comments on this file, queued and sent, drawn under the lines they are about.
	// What a comment here is made on; only this pick's comments are drawn on its lines.
	const context = useMemo(() => annotationContext(pick), [pick]);
	// Another branch, or part of the changes, in words: under the title, and on each queued comment.
	const compared = picked ? [viewing ? branchLabel(pick.branch) : "", changesLabel(pick.changes)].filter(Boolean).join(" · ") : "";
	const fileComments = useMemo(() => review.all.filter((comment) => comment.target.path === path && inPick(comment.target, context)), [context, path, review.all]);
	const commentById = useMemo(() => new Map(fileComments.map((comment) => [comment.id, comment])), [fileComments]);
	const rows = useMemo(() => withInlineComments(baseRows, fileComments), [baseRows, fileComments]);
	const citedIndex = useMemo(() => citedLine ? rows.findIndex((row) => row.type === "line" && row.row.kind !== "del" && row.row.newNo === citedLine) : -1, [citedLine, rows]);
	const digits = useMemo(() => String(rows.reduce((max, row) => row.type === "line" ? Math.max(max, row.row.newNo ?? 0, row.row.oldNo ?? 0) : max, 0)).length, [rows]);
	const language = languageForPath(path);
	const { name, dir } = splitPath(path);
	const markdown = isMarkdownPath(path);
	const image = isImagePath(path);
	const svg = isSvgPath(path);
	const imageSources = useImageSources(branchBackend, id, path, detail, changed, image, read);

	// Lines with a comment card under them, so a screen reader hears "has a comment" there.
	const commented = useMemo(() => new Set(fileComments.flatMap((comment) => comment.anchor ? [`${comment.anchor.side}:${comment.anchor.line}`] : [])), [fileComments]);

	useLayoutEffect(() => {
		navigation.setOptions({ title: name || "File" });
	}, [name, navigation]);

	const go = useCallback((offset: number) => {
		const target = changes[position + offset];
		if (!target) return;
		router.setParams({ path: target.path, previousPath: target.previousPath ?? "", mode: "diff", line: "" });
		// A cited line chose this file's view (its text, a markdown file's source,
		// unwrapped); the next file opens as Files opens any changed file. A view
		// the reader chose themselves carries on, as it always has.
		if (citedLine) {
			setMode("diff");
			setRendered(true);
			setWrap(true);
		}
	}, [changes, citedLine, position, router]);

	const onSelect = useCallback((index: number) => {
		setActionError(undefined);
		setSelection((current) => current && current.anchor === index && current.focus === index ? null : { anchor: index, focus: index });
	}, []);
	const onExtend = useCallback((index: number) => {
		setActionError(undefined);
		setSelection((current) => current ? { anchor: current.anchor, focus: index } : { anchor: index, focus: index });
	}, []);
	const expand = useCallback((foldId: string) => {
		setRevealed((current) => ({ ...current, [foldId]: (current[foldId] ?? 0) + CONTEXT_STEP }));
	}, []);

	// Changes, then the file itself: rendered and as source for markdown, as text
	// otherwise. A file with nothing to compare shows only the ways it reads.
	const comparable = changed && !detail?.deleted;
	const readable = markdown && !detail?.binary && !detail?.deleted;
	const viewOptions: SegmentedChoiceOption<ViewChoice>[] = [
		...(comparable ? [{ key: "diff" as const, label: "Changes" }] : []),
		...(readable ? [{ key: "preview" as const, label: "Preview" }, { key: "source" as const, label: "Source" }] : comparable ? [{ key: "file" as const, label: "File" }] : []),
	];
	const view: ViewChoice = effectiveMode === "diff" ? "diff" : readable ? (rendered ? "preview" : "source") : "file";
	const chooseView = useCallback((next: ViewChoice) => {
		const nextMode: Mode = next === "diff" ? "diff" : "file";
		if (next === "preview" || next === "source") setRendered(next === "preview");
		if (nextMode !== mode) {
			setMode(nextMode);
			setSelection(null);
		}
	}, [mode]);

	const copyPath = useCallback(() => {
		void Clipboard.setStringAsync(path);
		haptics.success();
		showToast("Path copied.");
	}, [path, showToast]);
	const sharePath = useCallback(() => {
		// Dismissing the share sheet resolves; only a sheet that cannot open rejects.
		void Share.share({ message: path }).catch(() => showToast("Couldn't open the share sheet."));
	}, [path, showToast]);

	const canStep = position >= 0 && changes.length > 1;
	const atFirst = position <= 0;
	const atLast = position >= changes.length - 1;
	const stepLabel = `${position + 1} of ${changes.length}`;
	const wrappable = !image && !(markdown && rendered && effectiveMode === "file");

	// The page's header actions: on iOS the chevrons that step through the
	// changed files, then one menu for how the file reads and what to do with
	// its path. A menu's check marks a choice on both platforms; Android's menu
	// items carry no selected state for TalkBack, so the menu's own label says
	// whether lines wrap. Memoized: each new element re-registers the header's
	// items, and a line drag re-renders the page per frame.
	const headerItems = useMemo(() => {
		const pathActions = [
			<Stack.Toolbar.MenuAction key="copy" icon={fileIcon("copy")} onPress={copyPath}>Copy path</Stack.Toolbar.MenuAction>,
			<Stack.Toolbar.MenuAction key="share" icon={fileIcon("share")} onPress={sharePath}>Share</Stack.Toolbar.MenuAction>,
		];
		return (
			<Stack.Toolbar placement="right">
				{STEP_IN_HEADER && canStep ? (
					<Stack.Toolbar.Button icon={fileIcon("previous")} accessibilityLabel={`Previous changed file. This is ${stepLabel}`} disabled={atFirst} onPress={() => go(-1)} />
				) : null}
				{STEP_IN_HEADER && canStep ? (
					<Stack.Toolbar.Button icon={fileIcon("next")} accessibilityLabel={`Next changed file. This is ${stepLabel}`} disabled={atLast} onPress={() => go(1)} />
				) : null}
				<Stack.Toolbar.Menu
					icon={fileIcon("more")}
					accessibilityLabel={Platform.OS === "android" && wrappable ? `File actions, long lines ${wrap ? "wrap" : "scroll sideways"}` : "File actions"}
				>
					{wrappable ? (
						<Stack.Toolbar.MenuAction icon={fileIcon("wrapLines")} isOn={wrap} onPress={() => setWrap((value) => !value)}>Wrap lines</Stack.Toolbar.MenuAction>
					) : null}
					{readable ? (
						<Stack.Toolbar.MenuAction icon={fileIcon("preview")} isOn={view === "preview"} onPress={() => chooseView("preview")}>Preview</Stack.Toolbar.MenuAction>
					) : null}
					{readable ? (
						<Stack.Toolbar.MenuAction icon={fileIcon("source")} isOn={view === "source"} onPress={() => chooseView("source")}>Source</Stack.Toolbar.MenuAction>
					) : null}
					{/* The path's actions in a section of their own once the view's
					    choices sit above them. Android opens an inline section with a
					    divider, which at the top of the menu would rule off nothing. */}
					{wrappable || readable ? <Stack.Toolbar.Menu inline title="">{pathActions}</Stack.Toolbar.Menu> : pathActions}
				</Stack.Toolbar.Menu>
			</Stack.Toolbar>
		);
	}, [atFirst, atLast, canStep, chooseView, copyPath, go, readable, sharePath, stepLabel, view, wrap, wrappable]);

	const chosen = useMemo(() => selection ? selectedLines(rows, selection.anchor, selection.focus) : [], [rows, selection]);
	const selectionStart = selection ? Math.min(selection.anchor, selection.focus) : -1;
	const selectionEnd = selection ? Math.max(selection.anchor, selection.focus) : -1;

	// Hold-and-drag, or drag the line numbers, to select a range. Starting on an
	// end of the current selection picks that end up instead of starting over.
	// The numbers and the +/− column grow with the text, and so does the strip.
	const drag = useLineDrag({
		listRef: list,
		gutterWidth: gutterWidth(digits, codeScale) + MARKER_WIDTH * codeScale,
		enabled: rows.length > 0,
		onStart: (index) => {
			setActionError(undefined);
			setSelection((current) => {
				if (current) {
					const low = Math.min(current.anchor, current.focus);
					const high = Math.max(current.anchor, current.focus);
					if (index === low && low !== high) return { anchor: high, focus: index };
					if (index === high && low !== high) return { anchor: low, focus: index };
				}
				return { anchor: index, focus: index };
			});
		},
		onMove: (index) => setSelection((current) => current ? { anchor: current.anchor, focus: index } : { anchor: index, focus: index }),
		onEnd: () => {},
	});
	const resetDrag = drag.reset;
	useEffect(() => { resetDrag(); }, [path, effectiveMode, resetDrag]);

	// The composer covers the bottom of the list. When the end of a selection
	// lands among the last rows on screen, lift it into view above the composer.
	const lastVisible = useRef(0);
	const onViewable = useRef(({ viewableItems }: { viewableItems: Array<{ index: number | null | undefined }> }) => {
		lastVisible.current = viewableItems.reduce((max, item) => Math.max(max, item.index ?? 0), 0);
	}).current;
	useEffect(() => {
		// Mid-drag the finger drives the scroll; lift the selection only once it lands.
		if (!selection || drag.dragging || selection.focus < lastVisible.current - 10) return;
		const timer = setTimeout(() => list.current?.scrollToIndex({ index: selection.focus, viewPosition: 0.3, animated: true }), 60);
		return () => clearTimeout(timer);
	}, [drag.dragging, selection]);
	// Unwrapped code rows are all one line high, so the list is told every row's
	// place instead of measuring each one. It then opens at the cited line (a
	// few lines of context above it) drawing only the rows there: line 4000 opens
	// as fast as line 1. A wrapped row, or a comment card, has no known height;
	// such a list is laid out by measuring, as before.
	const rowHeight = CODE_LINE_HEIGHT * codeScale;
	const uniformRows = useMemo(() => !wrap && rows.every((row) => row.type === "line"), [rows, wrap]);
	const contentWidth = useMemo(() => wrap ? 0 : codeContentWidth(rows, digits, codeScale), [codeScale, digits, rows, wrap]);
	const rowLayout = useCallback((_: ArrayLike<DisplayRow> | null | undefined, index: number) => ({ length: rowHeight, offset: rowHeight * index, index }), [rowHeight]);
	// A cited line past the part that arrived opens where that part ends.
	const citedPast = Boolean(citedLine && preview && effectiveMode === "file" && citedIndex < 0 && rows.length && citedLine > preview.length);
	const jumpIndex = citedIndex >= 0 ? citedIndex : citedPast ? rows.length - 1 : -1;
	const openAt = citedPast
		? Math.max(0, rows.length - Math.floor((bodyHeight || height) / rowHeight) + END_MARGIN_ROWS)
		: citedIndex > 0 ? Math.max(0, citedIndex - CITED_CONTEXT_ROWS) : 0;
	// Without known heights, a cited line is scrolled to once per list, roughly.
	const roughJumpFor = useRef("");
	const listKey = `${path}:${effectiveMode}:${wrap}`;
	useEffect(() => {
		if (uniformRows || jumpIndex < 0 || roughJumpFor.current === listKey) return;
		roughJumpFor.current = listKey;
		const timer = setTimeout(() => list.current?.scrollToIndex({ index: jumpIndex, viewPosition: 0.3, animated: false }), 0);
		return () => clearTimeout(timer);
	}, [jumpIndex, listKey, uniformRows]);
	const label = chosen.length ? selectionLabel(chosen) : "";

	const act = useCallback(async (action: ComposerAction, text: string) => {
		if (!backend || !detail || !chosen.length) return;
		const feedback = text.trim();
		const target = { ...annotationTarget({ path, previousPath: detail.previousPath, workspaceVersion: detail.workspaceVersion, fileFingerprint: detail.fileFingerprint }, chosen), ...context };
		const anchor = commentAnchor(chosen);
		if (action === "comment") {
			addReviewComment(key, { label: `${name} · ${label}${compared ? ` · ${compared}` : ""}`, feedback, target, anchor });
			haptics.success();
			setSelection(null);
			showToast("Comment added to the review.");
			return;
		}
		setBusy(true);
		setActionError(undefined);
		try {
			await backend.sendFeedback(id, [{ target, feedback }]);
			// What was sent stays on the line, like a posted review comment.
			addReviewComment(key, { label: `${name} · ${label}${compared ? ` · ${compared}` : ""}`, feedback, target, anchor, status: "sent" });
			haptics.success();
			setSelection(null);
			showToast("Sent. The agent's reply appears in the session.");
		} catch (cause) {
			haptics.error();
			setActionError(userFacingError(cause, "Couldn't send that to the agent."));
		} finally {
			setBusy(false);
		}
	}, [backend, chosen, compared, context, detail, id, key, label, name, path, showToast]);

	const copySelection = useCallback(() => {
		void Clipboard.setStringAsync(chosen.map((row) => row.text).join("\n"));
		showToast(`Copied ${label.toLowerCase()}.`);
	}, [chosen, label, showToast]);

	const renderDiffRow = useCallback(({ item, index }: { item: DisplayRow; index: number }) => item.type === "fold" ? (
		<FoldRow hidden={item.hidden} section={item.section} expandable={item.expandable} onExpand={() => expand(item.id)} />
	) : item.type === "comment" ? (
		commentById.get(item.commentId) ? <InlineComment comment={commentById.get(item.commentId)!} digits={digits} scale={codeScale} onRemove={review.remove} /> : null
	) : (
		<DiffLine
			row={item.row}
			index={index}
			language={language}
			wrap={wrap}
			digits={digits}
			scale={codeScale}
			selected={index >= selectionStart && index <= selectionEnd}
			cited={index === citedIndex && !selection}
			edge={index === selectionStart && index === selectionEnd ? "both" : index === selectionStart ? "start" : index === selectionEnd ? "end" : undefined}
			commented={commented.has(item.row.kind === "del" ? `old:${item.row.oldNo}` : `new:${item.row.newNo}`)}
			selectionActive={Boolean(selection)}
			onSelect={onSelect}
			onExtend={onExtend}
		/>
	), [citedIndex, codeScale, commentById, commented, digits, expand, language, onExtend, onSelect, review.remove, selection, selectionEnd, selectionStart, wrap]);

	if (!hostMatches) return <View style={styles.center}><EmptyState icon="monitor" title="This file belongs to another machine" message="Open it from that machine's session." action={<Button title="Open board" icon="workers" onPress={() => router.dismissTo("/")} />} /></View>;
	// A cold start (a deep link, a notification) lands before the saved pairing
	// loads; that is not "offline" yet.
	if (signedOut) return <View style={styles.center}>{headerItems}<EmptyState icon="cloud" title="Signed out of Orchestrator Cloud" message="Sign in from Settings to see this file." /></View>;
	if (unreachable) return <View style={styles.center}>{headerItems}<EmptyState icon="cloud" title="Can't reach Orchestrator Cloud" message={unreachable.message} action={<Button title="Retry" icon="refresh" loading={unreachable.retrying} onPress={unreachable.retry} />} /></View>;
	if (!backend && (appLoading || cloud)) return <View style={styles.center}>{headerItems}<LoadingState label="Connecting" /></View>;
	// Not for a connection an app switch closed: that one reconnects. A machine
	// that refused this phone says so rather than spinning (see machineState).
	const machine = !backend ? appMachine : "ok";
	if (machine === "rejected") return <View style={styles.center}>{headerItems}<MachineRejectedState /></View>;
	if (machine === "offline") return <View style={styles.center}>{headerItems}<MachineOfflineState message="The file loads once the app reconnects." /></View>;

	// Where the file lives and how much changed, under the title that names it;
	// then the one control over how it reads. iOS adds the file's place among the
	// changes, which Android's toolbar shows instead.
	const place = STEP_IN_HEADER && canStep ? stepLabel : "";
	const counts = detail && changed ? <LineCounts additions={detail.additions} deletions={detail.deletions} binary={detail.binary} /> : null;
	const where = [place ? `Changed file ${place}` : "", dir ? `in ${dir}` : ""].filter(Boolean).join(", ");
	// The place keeps its width and only the folder gives way, from its head,
	// so a deep path never hides which of the changes this is.
	const metaRow = place || dir || counts ? (
		<View style={styles.metaRow}>
			<View accessible={Boolean(where)} accessibilityLabel={where || undefined} style={styles.metaWhere}>
				{place ? <Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} style={styles.metaPlace}>{dir ? `${place} · ` : place}</Text> : null}
				{dir ? <Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} ellipsizeMode="head" style={styles.metaText}>{`${dir}/`}</Text> : null}
			</View>
			{counts}
		</View>
	) : null;
	const truncation = detail?.diffTruncated && effectiveMode === "diff"
		? "This diff is too large to show in full; the end is cut off."
		: detail?.contentTruncated && effectiveMode === "file"
			? citedPast && preview ? `This file is too large to show in full. Line ${citedLine} is past the part shown, which ends at line ${preview.length}.` : "This file is too large to show in full."
			: "";
	// Another branch, or part of the changes: said under the title, since the
	// page reads the same either way. The branch is named only when it is not the worktree's.
	const meta = metaRow || compared || detail?.previousPath || viewOptions.length > 1 || truncation ? (
		<View style={styles.meta}>
			{compared ? <Text accessibilityLabel={`Comparing ${compared}`} maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} ellipsizeMode="middle" style={styles.compared}>{compared}</Text> : null}
			{metaRow}
			{detail?.previousPath ? <Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} style={styles.renamed}>{`Renamed from ${detail.previousPath}`}</Text> : null}
			{viewOptions.length > 1 ? <SegmentedChoice<ViewChoice> value={view} options={viewOptions} onChange={chooseView} accessibilityLabel="View" /> : null}
			{truncation ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.warn}>{truncation}</Text> : null}
		</View>
	) : null;

	// Android's previous/next: Material's floating toolbar over the bottom of the
	// page, out of the way while a selection's composer has the bottom edge. The
	// toolbar's own tint covers a disabled button's dimming, so the arrow that
	// can't step (at the first or last file) takes the dimmed ink itself.
	const stepper = !STEP_IN_HEADER && canStep && !selection ? (
		<Stack.Toolbar placement="bottom">
			<Stack.Toolbar.Button icon={fileIcon("previous")} accessibilityLabel="Previous changed file" disabled={atFirst} tintColor={atFirst ? t.textTertiary : undefined} onPress={() => go(-1)} />
			<Stack.Toolbar.View>
				<Text accessibilityLabel={`File ${stepLabel}`} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.stepCount}>{stepLabel}</Text>
			</Stack.Toolbar.View>
			<Stack.Toolbar.Button icon={fileIcon("next")} accessibilityLabel="Next changed file" disabled={atLast} tintColor={atLast ? t.textTertiary : undefined} onPress={() => go(1)} />
		</Stack.Toolbar>
	) : null;
	const composing = Boolean(selection && chosen.length && !drag.dragging);
	const stepperClearance = stepper ? FLOATING_TOOLBAR_CLEARANCE : 0;

	let body: React.ReactNode;
	if (loading && !detail) {
		body = <View style={styles.center}><EmptyState busy title={`Opening ${name}…`} /></View>;
	} else if (loadError && !detail) {
		body = <View style={styles.center}><EmptyState icon="alert-triangle" title="Couldn't open this file" message={loadError} action={<Button title="Try again" icon="refresh-cw" onPress={() => void load(false)} />} /></View>;
	} else if (detail && image && !imageComparable(read)) {
		// The machine can't read a worktree scope's image sides yet; showing the base and the worktree would contradict the diff.
		body = <View style={styles.center}><EmptyState icon="image" title={`No image preview for ${changesLabel(pick.changes)}`} message="Images are compared in All changes, a single commit, or another branch." /></View>;
	} else if (detail && image && !imageSources.unavailable) {
		body = imageSources.resolved
			? <ImageCompare backend={backend} detail={detail} name={name} sources={imageSources} />
			: <View style={styles.center}><EmptyState busy title={`Opening ${name}…`} /></View>;
	} else if (detail && svg && effectiveMode === "file" && lines && !detail.binary) {
		body = <ScrollView contentContainerStyle={styles.preview}><SvgXml xml={detail.content} width="100%" height={width} /></ScrollView>;
	} else if (detail?.binary) {
		body = <View style={styles.center}><EmptyState icon="file" title="Binary file" message="This file isn't text, so there's nothing to show line by line." /></View>;
	} else if (detail && markdown && rendered && effectiveMode === "file") {
		body = <ScrollView contentContainerStyle={styles.markdown}><ChatMarkdown text={detail.content} /></ScrollView>;
	} else if (detail && !rows.length) {
		body = <View style={styles.center}><EmptyState icon={effectiveMode === "diff" ? "check" : "file"} title={effectiveMode === "diff" ? "No changes in this file" : "Empty file"} message={effectiveMode === "diff" && !picked ? "It matches the base branch." : undefined} /></View>;
	} else {
		const listView = (
			<GestureDetector gesture={drag.gesture}>
			<FlatList
				key={`${path}:${effectiveMode}`}
				ref={list}
				{...drag.listProps}
				scrollEnabled={!drag.dragging}
				data={rows}
				keyExtractor={diffRowKey}
				extraData={`${selection?.anchor}:${selection?.focus}:${wrap}:${commented.size}:${commentById.size}`}
				initialNumToRender={28}
				maxToRenderPerBatch={Platform.OS === "android" ? 22 : 24}
				updateCellsBatchingPeriod={Platform.OS === "android" ? 16 : undefined}
				windowSize={Platform.OS === "android" && !wrap ? 13 : 7}
				onViewableItemsChanged={onViewable}
				getItemLayout={uniformRows ? rowLayout : undefined}
				initialScrollIndex={uniformRows && openAt > 0 ? openAt : undefined}
				onScrollToIndexFailed={({ index }) => list.current?.scrollToOffset({ offset: index * CODE_LINE_HEIGHT * codeScale, animated: true })}
				contentContainerStyle={{ paddingBottom: (selection ? 260 : review.comments.length ? 140 : 96) + stepperClearance }}
				renderItem={renderDiffRow}
			/>
			</GestureDetector>
		);
		body = wrap ? listView : (
			<ScrollView horizontal bounces={false} contentContainerStyle={{ minWidth: width }}>
				<View style={{ width: Math.max(width, contentWidth) }}>{listView}</View>
			</ScrollView>
		);
	}

	return (
		<View style={[styles.screen, { paddingTop: glassInset }]}>
			{headerItems}
			{meta}
			<View style={styles.body} onLayout={(event) => setBodyHeight(event.nativeEvent.layout.height)}>{body}</View>
			{composing ? (
				<SelectionComposer
					label={`${name} · ${label}`}
					busy={busy}
					error={actionError}
					onAction={(action, text) => void act(action, text)}
					onCopy={copySelection}
					onClose={() => setSelection(null)}
					onRise={setComposerRise}
				/>
			) : (
				<>
					{stepper}
					<ReviewButton count={review.comments.length} bottomOffset={stepperClearance} onPress={openReview} />
				</>
			)}
			<ToastHost
				toast={toast}
				bottomOffset={composing
					? composerRise + space.sm
					: stepper || review.comments.length ? insets.bottom + stepperClearance + (review.comments.length ? REVIEW_BUTTON_RISE : space.md) : undefined}
			/>
		</View>
	);
}

type ImageSide = WorkspaceImageSource;

/**
 * Both sides of a changed image. A machine's are URLs read with its Bearer
 * header; Orchestrator Cloud has no image URL, so its are read as data and
 * may not exist, which `unavailable` reports so the page says so instead.
 */
function useImageSources(backend: FilesBackend | null, sessionId: string, path: string, detail: WorkspaceFileDetail | null, changed: boolean, image: boolean, read: FileRead) {
	const [sources, setSources] = useState<{ key: string; before?: ImageSide; after?: ImageSide }>();
	const wantBefore = Boolean(detail && detail.status !== "added" && changed);
	const wantAfter = Boolean(detail && !detail.deleted);
	const version = detail?.workspaceVersion ?? "";
	const key = JSON.stringify([backend?.key, sessionId, path, version, wantBefore, wantAfter, read]);
	useEffect(() => {
		if (!backend || !detail || !image) return;
		// Cancelled with the page or the image it was for, even while waiting for the connection.
		const controller = new AbortController();
		// A side that can't be read is no side: the page then says the image is
		// unavailable rather than staying on Opening… with the read rejected. One
		// that timed out waiting for the connection is not an answer: it is read
		// again once the machine is verified, not kept as missing.
		const side = (which: "before" | "after") => retryWhenVerified(backend, (signal) => backend.imageSource(sessionId, path, which, version, read, signal), controller.signal).catch(() => undefined);
		void Promise.all([
			wantBefore ? side("before") : undefined,
			wantAfter ? side("after") : undefined,
		]).then(([before, after]) => { if (!controller.signal.aborted) setSources({ key, before, after }); });
		return () => controller.abort();
		// `key` covers what the effect reads from `detail`.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, image]);
	const resolved = sources?.key === key;
	// One side again, through the connection the machine answers on now (see ImageCompare).
	const resolveSide = useCallback((which: "before" | "after", signal?: AbortSignal) => backend ? backend.imageSource(sessionId, path, which, version, read, signal) : Promise.resolve(undefined), [backend, path, read, sessionId, version]);
	return { before: resolved ? sources.before : undefined, after: resolved ? sources.after : undefined, resolved, unavailable: resolved && !sources.before && !sources.after, resolveSide };
}

/**
 * A changed image, before and after. Each pane opens the full-screen viewer,
 * where it zooms. The daemon's images need the connection's Bearer header,
 * which React Native's Android image loader forwards only for an array source.
 */
function ImageCompare({ backend, detail, name, sources }: { backend: FilesBackend | null; detail: WorkspaceFileDetail; name: string; sources: { before?: ImageSide; after?: ImageSide; resolveSide(which: "before" | "after", signal?: AbortSignal): Promise<ImageSide | undefined> } }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button", { foreground: true });
	const [viewing, setViewing] = useState<{ label: string; source: ImageSide }>();
	// The images load with the machine's credential: drawn afresh (or opened
	// full screen) only once the machine has answered as itself, while what is
	// already on screen stays through a reconnect (see heldBackend).
	const verified = useVerifiedOnMount(backend);
	// The pane being opened shows it is, while it waits for the connection too;
	// one the connection stays away from (or can't resolve) says so, and a tap
	// tries again.
	const opener = useOpenWhenVerified<ImageSide>(backend);
	// The sides drawn are read again through the connection verified for this
	// mount, never the page's stored ones: those may be an earlier connection's
	// (read before an app switch), whose address may now be another device's,
	// and they carry the credential. Cloud's sides are data, read once, and are
	// drawn as they are. Read once: the page mounts this again for another file.
	const rereads = Boolean(backend?.whenVerified);
	const [drawn, setDrawn] = useState<{ before?: ImageSide; after?: ImageSide }>();
	useEffect(() => {
		if (!verified || !rereads) return;
		const controller = new AbortController();
		const side = (which: "before" | "after", had: ImageSide | undefined) => had ? sources.resolveSide(which, controller.signal).catch(() => undefined) : Promise.resolve(undefined);
		void Promise.all([side("before", sources.before), side("after", sources.after)]).then(([before, after]) => { if (!controller.signal.aborted) setDrawn({ before, after }); });
		return () => controller.abort();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [verified]);
	const shown = rereads ? drawn : sources;
	if (!verified || !shown) return <View style={styles.center}><EmptyState busy title={`Opening ${name}…`} /></View>;
	const panes = [
		shown.before ? { label: detail.deleted ? "Deleted" : "Before", side: "before" as const, source: shown.before } : null,
		shown.after ? { label: detail.status === "added" ? "Added" : shown.before ? "After" : statusLabel[detail.status], side: "after" as const, source: shown.after } : null,
	].filter((pane): pane is NonNullable<typeof pane> => Boolean(pane));
	if (!panes.length) return <View style={styles.center}><EmptyState icon="alert-triangle" title={`Couldn't open ${name}`} /></View>;
	// The viewer is a new request with the credential. The pane's source may be
	// the last connection's (an address the machine answered on before the app
	// switch), so it is resolved again through the verified connection; the
	// comparison already on screen stays as it is. Cloud's sources are data, read once.
	const open = (pane: (typeof panes)[number]) => {
		if (!backend?.whenVerified) {
			setViewing(pane);
			return;
		}
		opener.open(pane.side, (signal) => sources.resolveSide(pane.side, signal), (source) => setViewing({ label: pane.label, source }));
	};
	return (
		<ScrollView contentContainerStyle={styles.images}>
			{panes.map((pane) => (
				<View key={pane.label} style={styles.imagePane}>
					<Text accessibilityRole="header" maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.imageLabel}>{pane.label}</Text>
					<Pressable
						accessibilityRole="imagebutton"
						accessibilityLabel={`${pane.label} image`}
						accessibilityHint="Opens it full screen to zoom"
						accessibilityState={{ busy: opener.pending === pane.side }}
						onPress={() => open(pane)}
						android_ripple={feedback.android_ripple}
						style={({ pressed }) => [styles.imageFrame, pressed && feedback.pressed]}
					>
						<Image accessibilityIgnoresInvertColors source={Platform.OS === "android" ? [pane.source] : pane.source} resizeMode="contain" style={styles.image} />
						{opener.pending === pane.side ? <View style={styles.imageOpening}><Spinner /></View> : null}
					</Pressable>
					{opener.failed === pane.side ? <Text accessibilityRole="alert" style={styles.imageOpenError}>Couldn't open this image full screen. Tap it to try again.</Text> : null}
				</View>
			))}
			{viewing ? <ImageViewer visible name={`${name}, ${viewing.label.toLowerCase()}`} source={viewing.source} onClose={() => setViewing(undefined)} /> : null}
		</ScrollView>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	body: { flex: 1 },
	center: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, padding: space.xxl, backgroundColor: t.bgBase },
	meta: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.md, gap: space.sm, borderBottomWidth: rowDividerWidth, borderColor: t.borderSubtle, backgroundColor: t.bgBase },
	metaRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
	metaWhere: { flex: 1, flexDirection: "row", alignItems: "center" },
	metaPlace: { flexShrink: 0, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, color: t.textTertiary },
	metaText: { flex: 1, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, color: t.textTertiary },
	stepCount: { ...type.footnote, fontFamily: font.medium, color: t.textSecondary, paddingHorizontal: space.sm },
	renamed: { ...type.footnote, color: t.blue },
	compared: { fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, color: t.textSecondary },
	warn: { ...type.footnote, color: t.amber },
	preview: { padding: space.lg },
	markdown: { padding: space.lg, paddingBottom: 120 },
	images: { padding: space.lg, gap: space.lg, paddingBottom: 120 },
	imagePane: { gap: space.xs },
	imageLabel: { ...type.footnote, fontFamily: font.semibold, color: t.textSecondary },
	imageFrame: { borderRadius: radius.md, borderCurve: "continuous", overflow: "hidden", backgroundColor: t.bgElevated, borderWidth: rowDividerWidth, borderColor: t.borderSubtle },
	imageOpening: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center" },
	imageOpenError: { ...type.footnote, color: t.red },
	image: { width: "100%", aspectRatio: 1 },
});
