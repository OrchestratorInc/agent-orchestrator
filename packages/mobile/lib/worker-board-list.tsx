import { totalMemory } from "expo-device";
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ComponentProps, type ReactElement, type RefObject } from "react";
import { Alert, FlatList, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, useWindowDimensions, View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewProps, type ListViewToken } from "react-native";
import { useWorkerScrollbar } from "./worker-scrollbar";
import { BoardRowScope, createVisibleRows, VisibleRowsContext } from "./boardRowVisibility";
import { KeyboardControllerNative, KeyboardEvents, useKeyboardState, useWindowDimensions as useKeyboardWindowDimensions, type KeyboardEventData } from "react-native-keyboard-controller";
import { LayoutAnimationConfig } from "react-native-reanimated";
import { SafeAreaListener } from "react-native-safe-area-context";
import { boardOrderAt, groupSessions, isArchived, type BoardSection } from "./agentsView";
import type { DashboardSession } from "./api";
import { AppSymbol } from "./AppSymbol";
import { foldedSections, setSectionFolded, useFoldedSections } from "./boardSectionsStore";
import type { AppSymbolProps } from "./AppSymbol.types";
import { ArchivedWorkerRow } from "./archived-worker-row";
import { useArchivedSessions, type ArchiveSource } from "./archive/useArchivedSessions";
import { haptics } from "./haptics";
import { hostedProjectKey, hostedRowKey, hostedSessionKey, sessionHostId, sessionMachineIdentity } from "./hostedRows";
import { relativeTime } from "./notificationView";
import { usePressFeedback } from "./pressFeedback";
import { refreshControlColors } from "./refreshControlColors";
import { Spinner } from "./Spinner";
import { useApp } from "./store";
import type { MachineFreshness } from "./machineFreshness";
import { useForeground } from "./useForeground";
import { useMachineFreshness } from "./useMachineFreshness";
import type { Theme } from "./theme";
import { statusVisual } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { ListSectionHeader } from "./ui";
import { MenuRowWidthScope, type MenuRowWidths } from "./useMenuRowWidth";
import { ARCHIVE_CLOUD_SESSION_CONFIRM } from "./cloud/sessionMenu";
import { isCloudHost } from "./cloud/mapping";
import { ARCHIVE_SESSION_CONFIRM } from "./worker-action-model";
import { WorkerListRow } from "./worker-list-row";
import { useOrchestratorNames } from "./orchestrator/useOrchestratorPresentation";
import { useWorkerOwners } from "./orchestrator/useWorkerOwners";
import { filterWorkerSessions } from "./worker-search";
import { archivedSessionHref, rememberArchivedRow } from "./session/sessionRoute";
import { beginRestore, endRestore, useRestoreInFlight } from "./archive/restoreGate";
import { iconSize, radius, space, touchTarget, type } from "./tokens";
import { userFacingError } from "./connectionError";

// The archive rides along as one more section so it scrolls with the board
// rather than being pinned like desktop's strip — a phone has no room for a
// permanent footer above the tab bar.
type ListSection =
	| BoardSection
	| { zone: "pinned"; label: string; color: string; data: DashboardSession[] }
	| { zone: "archive"; label: string; color: string; data: DashboardSession[] }
	| { zone: "search"; label: string; color: string; data: DashboardSession[] };

/**
 * Sections that never fold, whatever the user has toggled.
 *
 * Search results are a transient answer — folding the thing you just asked for
 * is a way to lose it. `needs_you` is the reason the app was opened at all, and
 * `recent` is the ordinary list beneath a plain text separator. `pinned` folds,
 * so a long pinned list can be put away to reach the rest of the board. Archive
 * has its own disclosure control below the live board.
 */
const ALWAYS_OPEN = new Set<ListSection["zone"]>(["search", "needs_you", "recent"]);
const boardRowKey = (item: BoardRow) => item.key;
const BOARD_HEADER = "header:board";

/**
 * One flat list, not a SectionList, and that is load-bearing.
 *
 * Flattening gives every host-qualified worker one stable key across sections,
 * including pin/unpin and status changes, without native row reflow animations.
 */
export type BoardRow =
	| { kind: "header"; key: string; label: string; open: boolean; collapsible: boolean }
	| { kind: "archive"; key: string }
	| { kind: "session"; key: string; session: DashboardSession }
	// Read-only with Restore, as on desktop. See ArchivedWorkerRow.
	| { kind: "archived"; key: string; session: DashboardSession }
	// Loading, failed, or more to come, below an archive that pages.
	| { kind: "archive-status"; key: string };

const NO_ARCHIVE_SOURCES: readonly ArchiveSource[] = [];

const sessionRow = (session: DashboardSession): BoardRow =>
	isArchived(session)
		? { kind: "archived", key: hostedSessionKey(session), session }
		: { kind: "session", key: hostedSessionKey(session), session };

function keepsRowOrder(previous: BoardRow[], next: BoardRow[]) {
	if (previous === next || previous.every((row, index) => row.key === next[index]?.key)) return true;
	const positions = new Map(previous.map((row, index) => [row.key, index]));
	let last = -1;
	for (const row of next) {
		const position = positions.get(row.key);
		if (position === undefined) continue;
		if (position < last) return false;
		last = position;
	}
	return true;
}

function AndroidBoardCell({ children, onFocusCapture, onLayout, style }: ComponentProps<typeof View>) {
	return <View collapsable={false} onFocusCapture={onFocusCapture} onLayout={onLayout} style={style}>{children}</View>;
}

export const BOARD_LIST_WINDOW = { initialNumToRender: 12, maxToRenderPerBatch: 8, windowSize: 7 } as const;
const ANDROID_BOARD_LIST_WINDOW = { ...BOARD_LIST_WINDOW, CellRendererComponent: AndroidBoardCell, maxToRenderPerBatch: 4, updateCellsBatchingPeriod: 10 } as const;
const TOP_OVERSCAN = (ANDROID_BOARD_LIST_WINDOW.windowSize - 1) / 2;
const FLING_SPEED_DP_PER_MS = 4;
const MIN_FLING_STEP_DP = 16;
const ramGiB = (totalMemory ?? 0) / 1024 ** 3;
const FLING_WINDOW = ramGiB > 12 ? 45 : ramGiB > 6 ? 25 : 13;
const WARM_WINDOW = 15;
const JUMP_WINDOW = ramGiB > 12 ? WARM_WINDOW : FLING_WINDOW;
const WARM_INITIAL_ROWS = 22;
const ANDROID_SCROLL_BATCH = { maxToRenderPerBatch: 1, updateCellsBatchingPeriod: 128 } as const;
const ANDROID_FLING_BATCH = ramGiB > 12 ? { maxToRenderPerBatch: 2, updateCellsBatchingPeriod: 1 } : { maxToRenderPerBatch: 6 };

/** A row any part of which shows counts as on screen, so its lattice is never seen still. */
// How far a worker row runs on below its rename field (its subtitle line and
// padding), plus a little air: what must clear the keyboard with the field.
const RENAME_ROW_BELOW_FIELD = 35 + space.sm;
const BOARD_ROW_VIEWABILITY = { itemVisiblePercentThreshold: 1, minimumViewTime: 0 } as const;

/**
 * The Workers board's grouped list: a collapsible Pinned, Needs you, Recent,
 * and a collapsible Archive, with every row action wired.
 *
 * Extracted so a project's own page shows its workers exactly as the Workers tab
 * does — same grouping, same ordering, same swipe and long-press actions —
 * rather than a second list that would drift from this one. Callers scope the
 * sessions; this owns how they are presented and acted on.
 *
 * Its rows share one width (see `MenuRowWidthScope`), so a row mounted in a
 * later render batch is sized on its first frame. A screen that remounts the
 * board passes `rowWidths` to keep that width across the remount.
 */
export function WorkerBoardList({ rowWidths, ...props }: ComponentProps<typeof WorkerBoard> & { rowWidths?: MenuRowWidths }) {
	return <MenuRowWidthScope widths={rowWidths}><WorkerBoard {...props} /></MenuRowWidthScope>;
}

const NO_EXTRA_PROJECTS: readonly { id: string; hostId?: string; name: string }[] = [];

function WorkerBoard({
	sessions,
	query = "",
	listRef,
	keepWarmOnBlur = false,
	animateReselect,
	contentBottomInset,
	contentInsetAdjustmentBehavior,
	overlayTopInset = 0,
	refreshing,
	onRefresh,
	ListHeaderComponent,
	ListEmptyComponent,
	initialArchiveOpen = false,
	showProject = true,
	showMachine = true,
	identityKey,
	archiveSources = NO_ARCHIVE_SOURCES,
	archiveFooter = false,
	onEmptyChange,
	onScroll,
	onScrollEnd,
	extraProjects = NO_EXTRA_PROJECTS,
}: {
	sessions: DashboardSession[];
	/**
	 * Projects the rows may belong to that aren't the person's own: those of
	 * sessions shared with them, so a shared row names its project too.
	 */
	extraProjects?: readonly { id: string; hostId?: string; name: string }[];
	/** Non-empty switches the board to "Search results", with archived matches under Archive. */
	query?: string;
	listRef?: RefObject<FlatList<BoardRow> | null>;
	keepWarmOnBlur?: boolean;
	animateReselect?: RefObject<boolean>;
	contentBottomInset: number;
	/** "automatic" under a translucent header, which the board tab's large title is. */
	contentInsetAdjustmentBehavior?: ScrollViewProps["contentInsetAdjustmentBehavior"];
	/**
	 * How much of the list's top a translucent header covers. The list insets
	 * its rows itself; Android's pull-to-refresh spinner starts this far down.
	 * iOS's spinner is left where UIKit puts it.
	 */
	overlayTopInset?: number;
	refreshing: boolean;
	onRefresh(): void | Promise<void>;
	ListHeaderComponent?: ReactElement | null;
	ListEmptyComponent?: ReactElement | null;
	initialArchiveOpen?: boolean;
	/** Off on a project's own page, where every row would repeat its name; the agent shows instead. */
	showProject?: boolean;
	/**
	 * Off when every row is on one machine, which the page names once at its
	 * top instead: the same name on every row only crowded the details.
	 */
	showMachine?: boolean;
	/** The list's scroll, for what floats over it (the Android FAB's fold). */
	onScroll?: ScrollViewProps["onScroll"];
	/**
	 * Where a scroll came to rest: a drag let go, its momentum spent, or iOS's
	 * scroll to top. `onScroll` is throttled and can miss the last frame.
	 */
	onScrollEnd?: ScrollViewProps["onScroll"];
	/**
	 * Changes when the *set* of workers changes wholesale: another machine or
	 * project filter. The board starts over on a new value (at its top, in the
	 * current order, Archive folded, no swipe or rename left open), but a row
	 * on both boards stays as it is.
	 *
	 * The whole list used to be remounted instead, so that recycled cells and
	 * row exit animations of the old board could not draw under the new one.
	 * Neither exists now (a plain FlatList, and rows with no layout
	 * animations), and building every row again made choosing a machine take
	 * seconds on an Android phone.
	 */
	identityKey?: string;
	/**
	 * Machines whose daemon pages its archive. Their archived workers are not in
	 * `sessions`; they are fetched when Archive opens, or a search runs.
	 */
	archiveSources?: readonly ArchiveSource[];
	/**
	 * With nothing live, show `ListEmptyComponent` filling the screen and Archive
	 * beneath it as a footer, instead of Archive as the board's only row. The
	 * Workers tab's idle state is written for that; a project page's "no workers
	 * yet" copy is not, so it keeps the plain Archive row.
	 */
	archiveFooter?: boolean;
	/**
	 * Told whether `ListEmptyComponent` is what the board shows (with Archive
	 * beneath it or not), so a page whose empty state offers its own way to
	 * start a task can leave its floating one out: one way at a time.
	 */
	onEmptyChange?(empty: boolean): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const { projects, allProjects, currentHostId, connection, hostStates, kill, renameWorker, setWorkerPinned, setWorkerRead, restore, resumeAgent } = useApp();
	// Each machine's dot beside its name on the rows; only drawn where rows name their machine.
	const freshness = useMachineFreshness();
	const [renamingWorkerId, setRenamingWorkerId] = useState<string>();
	// The rows are memoised on their session, so a live text-size change would
	// leave them drawn at the old size's measurements, cut into fragments,
	// until a relaunch. The list is rebuilt once instead (see its key).
	const { fontScale } = useWindowDimensions();
	const activeSwipeRef = useRef<{ id: string; close(): void } | undefined>(undefined);
	// Collapsed by default, like desktop's archive strip: it is history, and on a
	// long-running project it is most of the sessions.
	const [archiveOpen, setArchiveOpen] = useState(initialArchiveOpen);
	// Folded groups, by zone: Pinned is the one live group that folds; Archive
	// has its own disclosure row below them. The phone's choice, kept across
	// launches and shared by every board (see boardSectionsStore).
	const collapsedSections = useFoldedSections();
	// Minute-granular, so a memoised row still updates its relative timestamp even
	// when nothing about the session itself has changed.
	const nowBucket = Math.floor(Date.now() / 60_000);

	const nameOf = useOrchestratorNames();
	const projectNames = useMemo(
		() => new Map([...extraProjects, ...projects, ...allProjects].map((project) => [hostedProjectKey(project), nameOf(project)])),
		[extraProjects, projects, allProjects, nameOf],
	);
	const projectNameFor = useCallback((session: DashboardSession) => {
		const hostId = sessionHostId(session);
		return session.projectId
			? projectNames.get(hostId ? hostedRowKey(hostId, session.projectId) : session.projectId) ?? session.projectId
			: "Standalone";
	}, [projectNames]);
	const filteredSessions = useMemo(
		() =>
			filterWorkerSessions(
				sessions,
				query,
				(_projectId, session) => projectNameFor(session),
				(status) => statusVisual(t, status).label,
			),
		[sessions, query, projectNameFor, t],
	);
	const fresh = useMemo(() => groupSessions(t, sessions), [t, sessions]);
	const filteredGroups = useMemo(() => query.trim() ? groupSessions(t, filteredSessions) : fresh, [t, filteredSessions, query, fresh]);

	const freshLive = useMemo(() => [...fresh.pinned, ...fresh.sections.flatMap((section) => section.data)], [fresh]);

	// The archive: inline from a machine that still sends it with the poll, paged
	// from one that does not, and merged into one list in archive order. It is
	// only fetched while someone is looking at it: Archive open, or a search's
	// Archive opened. A search alone reads none of it, since searching the
	// archive means reading all of it.
	const searching = query.trim().length > 0;
	// The search's own Archive, folded until tapped, so closing it never folds
	// the board's Archive.
	const [searchArchiveOpen, setSearchArchiveOpen] = useState(false);
	if (!searching && searchArchiveOpen) setSearchArchiveOpen(false);
	const archiveSearched = searching && searchArchiveOpen;
	// What the page shows, so a board Archive left open neither reads nor pages
	// behind the search's folded one.
	const archiveShown = searching ? searchArchiveOpen : archiveOpen;
	const [archiveRefresh, setArchiveRefresh] = useState(0);
	const pagedArchive = useArchivedSessions(archiveSources, {
		active: archiveShown,
		exhaustive: archiveSearched,
		inline: fresh.archived,
		refreshToken: archiveRefresh,
	});
	// A restored session is live by the next poll, before the archive refreshes.
	const liveKeys = useMemo(() => new Set(freshLive.map(hostedSessionKey)), [freshLive]);
	const archived = useMemo(
		() => pagedArchive.rows.filter((session) => !liveKeys.has(hostedSessionKey(session))),
		[pagedArchive.rows, liveKeys],
	);
	const archiveCount = pagedArchive.total;
	const searchedArchive = useMemo(
		() => archiveSearched
			? filterWorkerSessions(archived, query, (_projectId, session) => projectNameFor(session), (status) => statusVisual(t, status).label)
			: [],
		[archiveSearched, archived, query, projectNameFor, t],
	);
	const archiveStatusShown = pagedArchive.loading || pagedArchive.error !== null || pagedArchive.hasMore;
	// A search's matches once its Archive is open; folded, it has none to count
	// (the archive's total is not a match count).
	const archiveHeaderCount = !searching ? archiveCount : searchArchiveOpen ? searchedArchive.length : undefined;
	const [flingWindow, setFlingWindow] = useState<number | "jump" | null>(null);
	const [scrolling, setScrolling] = useState(false);
	const [shownIdentity, setShownIdentity] = useState(identityKey);
	const boardMoved = shownIdentity !== identityKey;
	const recent = fresh.sections.find((section) => section.zone === "recent")?.data;
	const [readingOrder, setReadingOrder] = useState<Set<string> | null>(null);
	if (readingOrder) {
		const tail = recent?.at(-1);
		if (boardMoved || searching || !recent || !tail) {
			setReadingOrder(null);
		} else if (!readingOrder.has(hostedSessionKey(tail))) {
			const lastKnown = recent.findLastIndex((session) => readingOrder.has(hostedSessionKey(session)));
			const appended = recent.slice(lastKnown + 1).map(hostedSessionKey);
			setReadingOrder(new Set(lastKnown < 0 ? appended : [...readingOrder, ...appended]));
		}
	}
	if (boardMoved) {
		setFlingWindow(null);
		setScrolling(false);
		setShownIdentity(identityKey);
		setArchiveOpen(initialArchiveOpen);
		setRenamingWorkerId(undefined);
		activeSwipeRef.current?.close();
		activeSwipeRef.current = undefined;
	}
	// The list's own handle when the page passes none (a project's page passes none).
	const ownListRef = useRef<FlatList<BoardRow>>(null);
	const list = listRef ?? ownListRef;
	// The rows on screen, so a working row's lattice animates only while it is
	// seen (see boardRowVisibility). Both stable, as FlatList requires.
	const [visibleRows] = useState(createVisibleRows);
	const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
		const keys = new Set(viewableItems.map((token) => token.key));
		if (!viewableItems.length || viewableItems[0].index === 0) keys.add(BOARD_HEADER);
		visibleRows.set(keys);
	}).current;
	// Tabs keep the board mounted while another screen shows, so its lattices
	// also rest while the board is out of focus, and resume on its return.
	const focused = useIsFocused();
	const foreground = useForeground();
	const active = focused && foreground;
	useLayoutEffect(() => {
		visibleRows.focus(active);
	}, [active, visibleRows]);
	const canExpand = Platform.OS === "android" && active;
	const warmBoard = ramGiB > 12 && !searching && (recent?.length ?? 0) > 48;
	const keepWarm = keepWarmOnBlur && warmBoard;
	const paceScroll = canExpand && keepWarm && flingWindow !== FLING_WINDOW;
	useEffect(() => {
		if (Platform.OS !== "android") return;
		if (!active) {
			setScrolling(false);
			if (!keepWarm) setFlingWindow(null);
			return;
		}
		if (!warmBoard || flingWindow !== null) return;
		const timer = setTimeout(() => setFlingWindow((current) => current ?? WARM_WINDOW), 750);
		return () => clearTimeout(timer);
	}, [active, flingWindow, identityKey, keepWarm, warmBoard]);
	// Where the list's top rests: iOS insets a list under a clear header by the
	// bars' share of its safe area (`contentInsetAdjustmentBehavior`), so the top
	// is at minus that, and offset 0 leaves the first rows under the bar. Measured
	// with the empty board's height below; zero where nothing covers the list.
	const restingTop = useRef(0);
	const scrollY = useRef<number | null>(null);
	const dragging = useRef(false);
	useLayoutEffect(() => {
		if (animateReselect) animateReselect.current = true;
	}, [animateReselect, identityKey, fontScale]);
	const trackPosition = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
		const offset = event.nativeEvent.contentOffset.y;
		scrollY.current = offset;
		if (Platform.OS !== "android") return;
		if (animateReselect) {
			const height = event.nativeEvent.layoutMeasurement.height;
			if (canExpand && !animateReselect.current && offset === 0) setFlingWindow("jump");
			animateReselect.current = height <= 0 || offset <= height * TOP_OVERSCAN;
		}
		if (searching) return;
		if (offset <= 0) {
			if (readingOrder) setReadingOrder(null);
		} else if (!readingOrder && recent?.length) {
			setReadingOrder(new Set(recent.map(hostedSessionKey)));
		}
	}, [animateReselect, canExpand, readingOrder, recent, searching]);
	const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
		if (canExpand) {
			const delta = event.nativeEvent.contentOffset.y - (scrollY.current ?? 0);
			if (delta && !scrolling && keepWarmOnBlur && (paceScroll || visibleRows.visible(BOARD_HEADER))) setScrolling(true);
			const velocity = event.nativeEvent.velocity?.y ?? 0;
			if (flingWindow !== FLING_WINDOW && Math.abs(velocity) > FLING_SPEED_DP_PER_MS && delta * Math.sign(velocity) > MIN_FLING_STEP_DP) {
				setFlingWindow(FLING_WINDOW);
			} else if (flingWindow === "jump" && event.nativeEvent.contentOffset.y > 0) {
				setFlingWindow(JUMP_WINDOW);
			}
		}
		trackPosition(event);
		onScroll?.(event);
	}, [canExpand, flingWindow, keepWarmOnBlur, onScroll, paceScroll, scrolling, trackPosition, visibleRows]);
	// A row renamed low on the board would sit under the keyboard: neither the
	// list nor the page moves for it. While a rename has the keyboard up, the
	// list ends in the keyboard's height of space, so even the last row can rise,
	// and scrolls just enough for the field and the rest of its row to clear the
	// keys.
	const renameKeyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
	const renameRoom = renamingWorkerId && renameKeyboard > 0 ? renameKeyboard : 0;
	const { height: windowHeight } = useKeyboardWindowDimensions();
	useEffect(() => {
		if (!renameRoom) return;
		let live = true;
		// Measured natively once the keys are up: React Native's own measure
		// leaves out the inset iOS adds for the bars, and while the row's menu
		// closes it still holds the row where the menu lifted it.
		const reveal = ({ target }: KeyboardEventData) => {
			if (target <= 0) return;
			void KeyboardControllerNative.viewPositionInWindow(target).then(({ y, height }) => {
				const covered = y + height + RENAME_ROW_BELOW_FIELD - (windowHeight - renameRoom);
				if (!live || covered <= 0) return;
				list.current?.scrollToOffset({ offset: (scrollY.current ?? -restingTop.current) + covered, animated: true });
			}, () => undefined);
		};
		const shown = KeyboardEvents.addListener("keyboardDidShow", reveal);
		return () => {
			live = false;
			shown.remove();
		};
	}, [renameRoom, windowHeight, list]);
	const { pinned } = fresh;
	const sections = useMemo(() => {
		if (!readingOrder || !recent) return fresh.sections;
		const current = new Map(recent.map((session) => [hostedSessionKey(session), session]));
		const retained = Array.from(readingOrder, (key) => current.get(key)).filter((session) => session !== undefined);
		if (retained.length === recent.length && retained.every((session, index) => session === recent[index])) return fresh.sections;
		return fresh.sections.map((section) => section.zone === "recent" ? { ...section, data: retained } : section);
	}, [fresh.sections, readingOrder, recent]);
	// A new board opens at its top with no rail left open on a row it kept.
	const shownBoard = useRef(identityKey);
	useLayoutEffect(() => {
		if (shownBoard.current === identityKey) return;
		shownBoard.current = identityKey;
		scrollY.current = null;
		activeSwipeRef.current?.close();
		activeSwipeRef.current = undefined;
		const top = restingTop.current;
		list.current?.scrollToOffset({ offset: top ? -top : 0, animated: false });
	}, [identityKey, list]);
	// Leaving the board drops a restore's pending navigation: tabs keep visited
	// screens mounted, so unmounting alone does not say the user moved on.
	const focusEpoch = useRef(0);
	useFocusEffect(useCallback(() => () => { focusEpoch.current += 1; }, []));
	// Pulling to refresh reads the archive again too.
	const refreshBoard = useCallback(async () => {
		setArchiveRefresh((value) => value + 1);
		await onRefresh();
	}, [onRefresh]);

	// The archive is the last section, rendered only when expanded so a collapsed
	// strip costs nothing to scroll past.
	const listSections = useMemo<ListSection[]>(() => {
		if (searching) {
			// Live and archived matches stay apart, behind the same Archive row as the
			// board, so a search never passes history off as running work.
			const live = [...filteredGroups.pinned, ...filteredGroups.sections.flatMap((section) => section.data)];
			// Folded, Archive is offered whenever there is one to search; opened, it
			// stays so a search that found nothing there says so.
			const archiveKept = searchArchiveOpen || archiveCount > 0 || archived.length > 0;
			return [
				...(live.length ? [{ zone: "search" as const, label: "Search results", color: t.accent, data: live }] : []),
				...(archiveKept
					? [{ zone: "archive" as const, label: "Archive", color: t.textFaint, data: searchArchiveOpen ? searchedArchive : [] }]
					: []),
			];
		}
		const liveSections: ListSection[] = [
			...(pinned.length ? [{ zone: "pinned" as const, label: "Pinned", color: t.amber, data: pinned }] : []),
			...sections,
		];
		if (archiveCount === 0 && archived.length === 0) return liveSections;
		return [
			...liveSections,
			{ zone: "archive" as const, label: "Archive", color: t.textFaint, data: archiveOpen ? archived : [] },
		];
	}, [searching, filteredGroups, searchedArchive, searchArchiveOpen, pinned, sections, archiveCount, archived, archiveOpen, t]);
	// Nothing live, only history. The Archive row used to be the whole board then,
	// which kept the list non-empty and so hid the empty state behind it. Now the
	// empty state fills the screen and Archive sits beneath it as a footer.
	// A search with no live match is the same: its "no results" fills the screen,
	// with the folded Archive beneath; once opened, its matches are results.
	const archiveOnly = archiveFooter && !archiveSearched && listSections.length === 1 && listSections[0].zone === "archive";

	// Headers and rows as one array of siblings, so a row changing section is a
	// reorder rather than an unmount. See BoardRow.
	const listData = useMemo<BoardRow[]>(
		() =>
			listSections.flatMap((section): BoardRow[] => {
				const status: BoardRow[] = archiveStatusShown && section.zone === "archive" && archiveShown
					? [{ kind: "archive-status", key: "archive:status" }]
					: [];
				if (section.zone === "archive") {
					return [
						...(archiveOnly ? [] : [{ kind: "archive", key: "header:archive" } as const]),
						...section.data.map(sessionRow),
						...status,
					];
				}
				const collapsible = !ALWAYS_OPEN.has(section.zone);
				const open = !collapsible || !collapsedSections[section.zone];
				return [
					{ kind: "header", key: `header:${section.zone}`, label: section.label, open, collapsible } as const,
					...(open ? section.data.map(sessionRow) : []),
					...status,
				];
			}),
		[collapsedSections, listSections, archiveStatusShown, archiveShown, archiveOnly],
	);

	// Disclosure and plain presses stay silent; haptics mark an outcome (a pin, a
	// recovery, a restore) or a destructive confirmation.
	const toggleSection = useCallback((zone: string) => {
		setSectionFolded(zone, !foldedSections()[zone]);
	}, []);

	// The swipeable's callbacks reach JS after the UI thread has already begun
	// opening the next rail. Close the previous row synchronously so two action
	// rails cannot be visible without re-rendering every other board row.
	const openExclusiveSwipe = useCallback((id: string, close: () => void) => {
		const previous = activeSwipeRef.current;
		if (previous?.id !== id) previous?.close();
		activeSwipeRef.current = { id, close };
	}, []);
	const closeExclusiveSwipe = useCallback((id: string) => {
		if (activeSwipeRef.current?.id === id) activeSwipeRef.current = undefined;
	}, []);

	const updateWorkerPin = useCallback(async (session: DashboardSession, pinned: boolean) => {
		// A worker pinned into a folded Pinned would vanish from the board, so
		// pinning opens it. Unpinning leaves the fold alone.
		if (pinned) setSectionFolded("pinned", false);
		try {
			await setWorkerPinned(session.id, pinned, sessionHostId(session));
			haptics.success();
		} catch (cause) {
			haptics.error();
			Alert.alert("Couldn't update pin", userFacingError(cause, "Please try again."));
		}
	}, [setWorkerPinned]);

	const updateWorkerRead = useCallback(async (session: DashboardSession, read: boolean) => {
		try {
			await setWorkerRead(session.id, read, session.replyAt, sessionHostId(session));
			haptics.success();
		} catch (cause) {
			haptics.error();
			Alert.alert(read ? "Couldn't mark as read" : "Couldn't mark as unread", userFacingError(cause, "Please try again."));
		}
	}, [setWorkerRead]);

	// Resume restarts a stopped agent; restore brings back a terminated session.
	// Both are recoveries rather than destructive, so neither asks first — the
	// failure path is an alert, not a confirmation.
	const runWorkerRecovery = useCallback(async (session: DashboardSession, kind: "resume" | "restore") => {
		try {
			await (kind === "resume" ? resumeAgent(session.id, sessionHostId(session)) : restore(session.id, sessionHostId(session)));
			haptics.success();
		} catch (cause) {
			haptics.error();
			Alert.alert(
				kind === "resume" ? "Couldn't resume the agent" : "Couldn't restore the session",
				userFacingError(cause, "Please try again."),
			);
		}
	}, [restore, resumeAgent]);

	const confirmDeleteSession = useCallback((session: DashboardSession) => {
		haptics.warning();
		// A cloud session's attached files go with it, which its copy says.
		const copy = isCloudHost(sessionHostId(session)) ? ARCHIVE_CLOUD_SESSION_CONFIRM : ARCHIVE_SESSION_CONFIRM;
		Alert.alert(
			copy.title,
			copy.message,
			[
				{ text: copy.cancel, style: "cancel" },
				{ text: copy.confirm, style: "destructive", onPress: () => void kill(session.id, sessionHostId(session)).catch(() => {}) },
			],
		);
	}, [kill]);

	// Desktop's archive: one restore at a time, the error under the card it
	// belongs to, and a successful restore opens the session. A restore that
	// finishes after the user has moved to another board must not navigate, nor
	// one that finishes after they left this one for another tab or session:
	// the board stays mounted then, so only the focus epoch says they went.
	const [restoringKey, setRestoringKey] = useState<string>();
	const [restoreErrors, setRestoreErrors] = useState<Record<string, string>>({});
	const restoringRef = useRef<string | undefined>(undefined);
	const restoreGeneration = useRef(0);
	useEffect(() => {
		restoreGeneration.current += 1;
		restoringRef.current = undefined;
		setRestoringKey(undefined);
		setRestoreErrors({});
	}, [identityKey]);
	useEffect(() => () => { restoreGeneration.current += 1; }, []);
	// Restore is a request to the session's own machine, so like desktop it is
	// unavailable while that machine is unreachable. Keyed by the offline ids
	// rather than hostStates, which is a new array on every poll.
	const offlineKey = hostStates.filter((host) => host.connection !== "open").map((host) => host.hostId).join("\n");
	const offlineHosts = useMemo(() => new Set(offlineKey ? offlineKey.split("\n") : []), [offlineKey]);
	const machineOffline = useCallback((session: DashboardSession) => {
		const hostId = sessionHostId(session);
		// A row without a host id belongs to this board's own connection (HostScope
		// already scopes that to the right machine).
		return hostId ? offlineHosts.has(hostId) : connection !== "open";
	}, [offlineHosts, connection]);
	const restoreArchived = useCallback(async (session: DashboardSession) => {
		if (restoringRef.current || machineOffline(session)) return;
		const key = hostedSessionKey(session);
		if (!beginRestore(key)) return;
		const generation = restoreGeneration.current;
		const current = () => generation === restoreGeneration.current;
		const focus = focusEpoch.current;
		restoringRef.current = key;
		setRestoringKey(key);
		setRestoreErrors(({ [key]: _cleared, ...rest }) => rest);
		try {
			await restore(session.id, sessionHostId(session));
			if (!current()) return;
			haptics.success();
			// The busy state below still clears; only the navigation is dropped.
			if (focus !== focusEpoch.current) return;
			router.push({
				pathname: "/session/[id]",
				params: { id: session.id, projectId: session.projectId, hostId: sessionHostId(session) ?? currentHostId },
			});
		} catch (cause) {
			if (!current()) return;
			haptics.error();
			setRestoreErrors((errors) => ({ ...errors, [key]: userFacingError(cause, "Couldn't restore this session.") }));
		} finally {
			endRestore(key);
			if (current()) {
				restoringRef.current = undefined;
				setRestoringKey(undefined);
			}
		}
	}, [restore, router, currentHostId, machineOffline]);
	// Also held by an archived conversation's own Restore.
	const restoreInFlight = useRestoreInFlight();
	// An archived row opens its conversation read-only, with Restore (ArchivedChatScreen).
	const openArchived = useCallback((session: DashboardSession) => {
		const href = archivedSessionHref(session, currentHostId);
		rememberArchivedRow(session, href.params.hostId);
		router.push(href);
	}, [router, currentHostId]);

	// Recycled list cells must never carry animated offsets across reordering.
	const toggleArchive = useCallback(() => {
		if (searching) setSearchArchiveOpen((value) => !value);
		else setArchiveOpen((value) => !value);
	}, [searching]);
	const actions = useMemo(() => ({
		renameStart: setRenamingWorkerId,
		rename: renameWorker,
		pin: updateWorkerPin,
		read: updateWorkerRead,
		archive: confirmDeleteSession,
		recover: runWorkerRecovery,
	}), [renameWorker, updateWorkerPin, updateWorkerRead, confirmDeleteSession, runWorkerRecovery]);
	const ownerOf = useWorkerOwners(currentHostId);
	const renderItem = useCallback(({ item }: { item: BoardRow }) => {
		if (item.kind === "archive") return <ArchiveHeader count={archiveHeaderCount} open={archiveShown} onToggle={toggleArchive} />;
		if (item.kind === "archive-status") return <ArchiveStatusRow loading={pagedArchive.loading} error={pagedArchive.error}
			hasMore={pagedArchive.hasMore} onRetry={pagedArchive.retry} onLoadMore={pagedArchive.loadMore} />;
		if (item.kind === "header") return <ListSectionHeader label={item.label} open={item.open} bare icon={SECTION_ICONS[item.key.replace("header:", "")]}
			onToggle={item.collapsible ? () => toggleSection(item.key.replace("header:", "")) : undefined} />;
		if (item.kind === "archived") return <ArchivedWorkerRow session={item.session} nowBucket={nowBucket}
			projectName={showProject ? projectNameFor(item.session) : item.session.harness || "Agent"}
			restoring={restoringKey === item.key} restoreDisabled={restoringKey !== undefined || restoreInFlight}
			offline={machineOffline(item.session)} restoreError={restoreErrors[item.key]} onRestore={restoreArchived} onOpen={openArchived} showMachine={showMachine} />;
		// A worker a V2 orchestrator started names it, with its face.
		const owner = ownerOf(item.session);
		return <BoundWorkerRow session={item.session} hostId={currentHostId} updated={relativeTime(boardOrderAt(item.session))}
			projectName={owner ? `by ${owner.name}` : showProject ? projectNameFor(item.session) : item.session.harness || "Agent"}
			ownerLook={owner?.look}
			isRenaming={renamingWorkerId === item.key}
			onSwipeOpen={openExclusiveSwipe} onSwipeClose={closeExclusiveSwipe} actions={actions} showMachine={showMachine}
			freshness={freshness.get(sessionHostId(item.session) ?? currentHostId ?? "")} />;
	}, [archiveHeaderCount, archiveShown, pagedArchive.loading, pagedArchive.error, pagedArchive.hasMore, pagedArchive.retry, pagedArchive.loadMore, toggleArchive, toggleSection, currentHostId, nowBucket, showProject, showMachine, projectNameFor,
		renamingWorkerId, openExclusiveSwipe, closeExclusiveSwipe, actions, restoringKey, restoreInFlight, restoreErrors, restoreArchived, openArchived, machineOffline, freshness, ownerOf]);

	// An empty board's message is centred in what the bars leave of the page.
	// Grown to the list's frame, as `flexGrow` grows it, an iOS list inset for
	// a clear header and tab bar (`contentInsetAdjustmentBehavior`) sat the
	// message below the middle and scrolled the rest under the tab bar. The
	// bars are what the page's safe area takes from its frame.
	const [visibleHeight, setVisibleHeight] = useState(0);
	const measureVisible = useCallback(({ insets, frame }: { insets: { top: number; bottom: number }; frame: { height: number } }) => {
		setVisibleHeight(Math.max(0, frame.height - insets.top - insets.bottom));
		// The listener has the list's frame, so its safe area is the one iOS
		// insets the list by: the top is where "Show latest" scrolls back to.
		restingTop.current = insets.top;
	}, []);
	const androidBatch = flingWindow === "jump"
		? { maxToRenderPerBatch: BOARD_LIST_WINDOW.maxToRenderPerBatch }
		: paceScroll && scrolling ? ANDROID_SCROLL_BATCH : ANDROID_FLING_BATCH;
	const androidWindow = flingWindow === null && !keepWarm
		? ANDROID_BOARD_LIST_WINDOW
		: {
			...ANDROID_BOARD_LIST_WINDOW,
			initialNumToRender: keepWarm ? WARM_INITIAL_ROWS : BOARD_LIST_WINDOW.initialNumToRender,
			...androidBatch,
			windowSize: flingWindow === "jump" ? JUMP_WINDOW : flingWindow ?? BOARD_LIST_WINDOW.windowSize,
		};
	const insetsForBars = Platform.OS === "ios" && contentInsetAdjustmentBehavior === "automatic";
	const { indicator, props: scrollbarProps, show: showScrollbar, hide: hideScrollbar } = useWorkerScrollbar(list, listData.length, fontScale, overlayTopInset, contentBottomInset);
	useLayoutEffect(() => {
		dragging.current = false;
	}, [active, identityKey]);
	const handleDragStart = useCallback(() => {
		dragging.current = true;
		showScrollbar?.();
	}, [showScrollbar]);
	useEffect(() => {
		if (!scrolling) return;
		// Android can cancel a fling without sending momentum end.
		let previous = scrollY.current;
		const timer = setInterval(() => {
			if (!dragging.current && scrollY.current === previous) {
				setScrolling(false);
				hideScrollbar?.();
			}
			previous = scrollY.current;
		}, 200);
		return () => clearInterval(timer);
	}, [scrolling, hideScrollbar]);
	const handleScrollEnd = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
		dragging.current = false;
		trackPosition(event);
		hideScrollbar?.();
		onScrollEnd?.(event);
	}, [onScrollEnd, trackPosition, hideScrollbar]);
	const handleMomentumEnd = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
		if (dragging.current) return;
		setScrolling(false);
		handleScrollEnd(event);
	}, [handleScrollEnd]);
	// Android's spinner alone. UIKit already sets iOS's under the large-title
	// bar; an offset there moved it a whole header lower, onto the rows, and
	// jumped it as the bar's height changed during the pull.
	const spinnerOffset = Platform.OS === "android" ? overlayTopInset : undefined;
	const showsEmpty = listData.length === 0 || archiveOnly;
	// Before paint, so a page that hides its own New task while the list is
	// empty settles on the first frame instead of the one after.
	useLayoutEffect(() => { onEmptyChange?.(showsEmpty); }, [onEmptyChange, showsEmpty]);
	// The Archive footer is sized the same way, so it rests just above the tab bar.
	const contentContainerStyle = insetsForBars && visibleHeight && showsEmpty
		? { minHeight: visibleHeight, paddingBottom: contentBottomInset }
		: { flexGrow: 1, paddingBottom: contentBottomInset };

	// The header grows to the space left, so the empty state centres in it and
	// Archive rests at the bottom; opened, its rows follow beneath.
	// One container either way: moving the page's header into another parent
	// when the board turns archive-only rebuilt everything in it (the machine
	// chips, the orchestrator strip), which blanked and redrew them.
	const header = ListHeaderComponent || archiveOnly ? (
		<View style={archiveOnly ? styles.archiveOnly : undefined}>
			{Platform.OS === "android" && ListHeaderComponent
				? <BoardRowScope rowKey={BOARD_HEADER} paused={scrolling}>{ListHeaderComponent}</BoardRowScope>
				: ListHeaderComponent}
			{archiveOnly ? ListEmptyComponent : null}
			{archiveOnly ? <ArchiveHeader count={archiveHeaderCount} open={archiveShown} onToggle={toggleArchive} /> : null}
		</View>
	) : ListHeaderComponent;
	const firstWorkerIndex = header ? 2 : 1;
	const committedRows = useRef(listData);
	const [, reanchor] = useReducer((n: number) => n + 1, 0);
	const reading = readingOrder && !boardMoved && !searching;
	const reordering = reading && !keepsRowOrder(committedRows.current, listData);
	useLayoutEffect(() => {
		committedRows.current = listData;
		if (reordering) reanchor();
	}, [listData, reordering]);
	const renderAnchoredScroll = useCallback((props: ScrollViewProps) => (
		<ScrollView {...props} maintainVisibleContentPosition={{ minIndexForVisible: firstWorkerIndex }} />
	), [firstWorkerIndex]);

	return (
		<View style={styles.listWrap}>
			{/* A new text size rebuilds the list, so every row is measured again.
			    Nothing enters or leaves with an animation as it does. */}
			<VisibleRowsContext.Provider value={visibleRows}>
			<LayoutAnimationConfig key={fontScale} skipEntering skipExiting>
				<FlatList
					ref={list}
					{...scrollbarProps}
					data={listData}
					renderScrollComponent={reading && !reordering ? renderAnchoredScroll : undefined}
					// The native scrollTo clamps to the list's own inset, which leaves out
					// the one iOS adds for the bars, so "Show latest" could not reach the top.
					scrollToOverflowEnabled={insetsForBars}
					keyExtractor={boardRowKey}
					{...(Platform.OS === "android" ? androidWindow : BOARD_LIST_WINDOW)}
					removeClippedSubviews={Platform.OS === "android"}
					contentContainerStyle={contentContainerStyle}
					contentInsetAdjustmentBehavior={contentInsetAdjustmentBehavior}
					keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
					keyboardShouldPersistTaps="handled"
					refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshBoard} progressViewOffset={spinnerOffset} {...refreshControlColors(t)} />}
					ListHeaderComponent={header ?? undefined}
					ListHeaderComponentStyle={archiveOnly ? styles.archiveOnly : undefined}
					ListEmptyComponent={archiveOnly ? undefined : ListEmptyComponent ?? undefined}
					ListFooterComponent={renameRoom ? <View style={{ height: renameRoom }} /> : undefined}
					renderItem={renderItem}
					// The next archive page loads as its end comes into view.
					onEndReached={archiveShown ? pagedArchive.loadMore : undefined}
					onEndReachedThreshold={1.5}
					onScroll={handleScroll}
					scrollEventThrottle={16}
					onScrollBeginDrag={Platform.OS === "android" ? handleDragStart : undefined}
					onScrollEndDrag={Platform.OS === "android" ? handleScrollEnd : onScrollEnd}
					onMomentumScrollEnd={Platform.OS === "android" ? handleMomentumEnd : onScrollEnd}
					onScrollToTop={onScrollEnd}
					viewabilityConfig={BOARD_ROW_VIEWABILITY}
					onViewableItemsChanged={onViewableItemsChanged}
				/>
			</LayoutAnimationConfig>
			</VisibleRowsContext.Provider>
			{indicator}
			{/* After the list, never before it: iOS's large title follows the page's
			    first subviews down to a scroll view, and a view ahead of the list
			    left the title expanded over the rows as they scrolled. */}
			{insetsForBars ? <SafeAreaListener pointerEvents="none" style={StyleSheet.absoluteFill} onChange={measureVisible} /> : null}
		</View>
	);
}

/** Each board section's glyph, before its label. */
const SECTION_ICONS: Record<string, AppSymbolProps["name"]> = {
	pinned: "pin",
	needs_you: "notifications",
	recent: "history",
	search: "search",
};

type BoundWorkerRowProps = Pick<ComponentProps<typeof WorkerListRow>,
	"session" | "hostId" | "projectName" | "ownerLook" | "updated" | "isRenaming" | "activeSwipeId" | "onSwipeOpen" | "onSwipeClose"> & {
	showMachine: boolean;
	/** The row's machine's freshness: dims the row once it can't be reached. */
	freshness?: MachineFreshness;
	actions: {
		renameStart(id: string | undefined): void;
		rename(id: string, title: string, hostId?: string): Promise<void>;
		pin(session: DashboardSession, pinned: boolean): Promise<void>;
		read(session: DashboardSession, read: boolean): Promise<void>;
		archive(session: DashboardSession): void;
		recover(session: DashboardSession, kind: "resume" | "restore"): Promise<void>;
	};
};

// Bind once per changed session, not once per whole-board context publication.
const BoundWorkerRow = memo(function BoundWorkerRow({ actions, showMachine, freshness, ...props }: BoundWorkerRowProps) {
	const session = props.session;
	const rowKey = hostedSessionKey(session);
	// Freshness shows once, on the machine's filter chip; rows only dim when it can't be reached.
	const machine = useMemo(() => (showMachine ? sessionMachineIdentity(session) : undefined), [session, showMachine]);
	const handlers = useMemo(() => ({
		onRenameStart: () => actions.renameStart(rowKey),
		onRenameCancel: () => actions.renameStart(undefined),
		onRename: (title: string) => actions.rename(session.id, title, sessionHostId(session)),
		onSetPinned: (pinned: boolean) => actions.pin(session, pinned),
		onSetRead: (read: boolean) => actions.read(session, read),
		onDelete: () => actions.archive(session),
		onResume: () => { void actions.recover(session, "resume"); },
		onRestore: () => { void actions.recover(session, "restore"); },
	}), [actions, session, rowKey]);
	return <WorkerListRow {...props} rowKey={rowKey} machine={machine} unreachable={freshness === "unreachable"} {...handlers} />;
});

// Below a paged archive: the next page loading, a failure to retry, or a way to
// ask for more when the end of the list was reached before a page arrived.
const ArchiveStatusRow = memo(function ArchiveStatusRow({ loading, error, hasMore, onRetry, onLoadMore }: {
	loading: boolean;
	error: string | null;
	hasMore: boolean;
	onRetry(): void;
	onLoadMore(): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const buttonFeedback = usePressFeedback("button");
	const rowFeedback = usePressFeedback("row");
	if (error) {
		return (
			<View style={styles.archiveStatus}>
				<Text accessibilityRole="alert" style={[styles.archiveStatusText, { color: t.red }]} numberOfLines={2}>{error}</Text>
				<Pressable accessibilityRole="button" accessibilityLabel="Retry loading archived sessions" onPress={onRetry}
					android_ripple={buttonFeedback.android_ripple}
					style={({ pressed }) => [styles.archiveRetry, pressed && buttonFeedback.pressed]}>
					<Text style={styles.archiveStatusAction}>Retry</Text>
				</Pressable>
			</View>
		);
	}
	if (loading) {
		return (
			<View style={styles.archiveStatus} accessible accessibilityLabel="Loading archived sessions">
				<Spinner color={t.textTertiary} />
				<Text style={styles.archiveStatusText}>Loading archived sessions…</Text>
			</View>
		);
	}
	if (!hasMore) return null;
	return (
		<Pressable accessibilityRole="button" onPress={onLoadMore} android_ripple={rowFeedback.android_ripple}
			style={({ pressed }) => [styles.archiveStatus, pressed && rowFeedback.pressed]}>
			<Text style={styles.archiveStatusAction}>Show more</Text>
		</Pressable>
	);
});

const ArchiveHeader = memo(function ArchiveHeader({ count, open, onToggle }: { count?: number; open: boolean; onToggle: () => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityState={{ expanded: open }}
			accessibilityLabel={count === undefined ? "Archive" : `Archive, ${count} session${count === 1 ? "" : "s"}`}
			accessibilityHint={count === undefined ? "Searches archived workers" : undefined}
			android_ripple={feedback.android_ripple}
			onPress={onToggle}
			style={({ pressed }) => [styles.archiveHeader, pressed && feedback.pressed]}
		>
			<AppSymbol name={open ? "chevronDown" : "chevronForward"} size={iconSize.sm} color={t.textTertiary} />
			<Text style={styles.archiveLabel}>Archive</Text>
			{count === undefined ? null : <Text style={styles.archiveCount}>{count}</Text>}
		</Pressable>
	);
});

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		listWrap: { flex: 1 },
		archiveOnly: { flexGrow: 1 },
		archiveHeader: {
			flexDirection: "row",
			alignItems: "center",
			gap: space.sm,
			minHeight: touchTarget,
			marginTop: space.sm,
			paddingHorizontal: space.lg,
		},
		archiveLabel: { fontFamily: "DMSans_500Medium", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500", flex: 1 },
		archiveCount: { color: t.textFaint, fontSize: type.footnote.fontSize, fontWeight: "600", fontFamily: t.fontMono },
		archiveStatus: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, minHeight: 56, paddingHorizontal: space.lg },
		archiveStatusText: { flexShrink: 1, fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		archiveRetry: { minHeight: touchTarget, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm, borderCurve: "continuous", overflow: "hidden" },
		archiveStatusAction: { fontFamily: "DMSans_600SemiBold", color: t.accent, fontSize: type.footnote.fontSize, fontWeight: "600" },
	});
