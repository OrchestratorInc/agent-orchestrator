import { useFocusEffect, useRouter } from "expo-router";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactElement, type RefObject } from "react";
import { Alert, AppState, FlatList, Platform, Pressable, RefreshControl, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewProps, type ListViewToken } from "react-native";
import { BoardRowScope, createVisibleRows, VisibleRowsContext } from "./boardRowVisibility";
import { KeyboardControllerNative, KeyboardEvents, useKeyboardState, useWindowDimensions as useKeyboardWindowDimensions, type KeyboardEventData } from "react-native-keyboard-controller";
import { LayoutAnimationConfig } from "react-native-reanimated";
import { SafeAreaListener } from "react-native-safe-area-context";
import {
	absorbNewHosts,
	groupSessions,
	hasNewHost,
	holdOrder,
	isArchived,
	shouldResnapshot,
	snapshotOrder,
	updatedSince,
	type BoardSection,
	type OrderSnapshot,
} from "./agentsView";
import type { DashboardSession } from "./api";
import { AppSymbol } from "./AppSymbol";
import { setSectionFolded, useFoldedSections } from "./boardSectionsStore";
import type { AppSymbolProps } from "./AppSymbol.types";
import { ArchivedWorkerRow } from "./archived-worker-row";
import { useArchivedSessions, type ArchiveSource } from "./archive/useArchivedSessions";
import { haptics } from "./haptics";
import { hostedProjectKey, hostedRowKey, hostedSessionKey, sessionHostId, sessionMachineIdentity } from "./hostedRows";
import { usePressFeedback } from "./pressFeedback";
import { refreshControlColors } from "./refreshControlColors";
import { Spinner } from "./Spinner";
import { useApp } from "./store";
import type { MachineFreshness } from "./machineFreshness";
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
import { filterWorkerSessions } from "./worker-search";
import { fontScaleCap, iconSize, radius, space, touchTarget, type } from "./tokens";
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

/**
 * A screenful of rows either side of the viewport, rather than FlatList's ten.
 *
 * The default (21 viewports in total) kept roughly 200 rows mounted, which on a
 * board with a long archive meant building and laying out every one of them the
 * moment Archive opened. Seven still leaves three screens of runway each way for
 * a fling, and the rows are cheap enough to fill it as the list moves.
 */
export const BOARD_LIST_WINDOW = { initialNumToRender: 12, maxToRenderPerBatch: 8, windowSize: 7 } as const;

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
	/** Non-empty switches the board to a single flat "Search results" section. */
	query?: string;
	listRef?: RefObject<FlatList<BoardRow> | null>;
	contentBottomInset: number;
	/** "automatic" under a translucent header, which the board tab's large title is. */
	contentInsetAdjustmentBehavior?: ScrollViewProps["contentInsetAdjustmentBehavior"];
	/**
	 * How much of the list's top a translucent header covers. The list insets
	 * its rows itself; what floats over it, and Android's pull-to-refresh
	 * spinner, start this far down. iOS's spinner is left where UIKit puts it.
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
	const { projects, allProjects, currentHostId, connection, hostStates, kill, renameWorker, setWorkerPinned, restore, resumeAgent } = useApp();
	// Each machine's dot beside its name on the rows; only drawn where rows name their machine.
	const freshness = useMachineFreshness();
	const [renamingWorkerId, setRenamingWorkerId] = useState<string>();
	// The rows are memoised on their session, so a live text-size change would
	// leave them drawn at the old size's measurements, cut into fragments,
	// until a relaunch. The list is rebuilt once instead (see its key).
	const { fontScale } = useWindowDimensions();
	const [activeSwipeId, setActiveSwipeId] = useState<string>();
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

	const projectNames = useMemo(
		() => new Map([...extraProjects, ...projects, ...allProjects].map((project) => [hostedProjectKey(project), project.name])),
		[extraProjects, projects, allProjects],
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

	// The order is held still while the user looks (see OrderSnapshot): rows
	// update in place and news waits behind the "N updated" pill. Accepting news
	// installs the new snapshot atomically, without an intermediate empty one.
	const freshLive = useMemo(() => [...fresh.pinned, ...fresh.sections.flatMap((section) => section.data)], [fresh]);

	// The archive: inline from a machine that still sends it with the poll, paged
	// from one that does not, and merged into one list in archive order. It is
	// only fetched while someone is looking at it (Archive open, or a search).
	const searching = query.trim().length > 0;
	const [archiveRefresh, setArchiveRefresh] = useState(0);
	const pagedArchive = useArchivedSessions(archiveSources, {
		active: archiveOpen || searching,
		exhaustive: searching,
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
		() => searching
			? filterWorkerSessions(archived, query, (_projectId, session) => projectNameFor(session), (status) => statusVisual(t, status).label)
			: [],
		[searching, archived, query, projectNameFor, t],
	);
	const archiveStatusShown = pagedArchive.loading || pagedArchive.error !== null || pagedArchive.hasMore;
	const [snapshot, setSnapshot] = useState<OrderSnapshot>(() => snapshotOrder(freshLive, hostedSessionKey));
	// A new board starts over in the render that shows it, so its first frame is
	// already in its own order, without the last board's held news.
	const [shownIdentity, setShownIdentity] = useState(identityKey);
	const boardMoved = shownIdentity !== identityKey;
	if (boardMoved) {
		setShownIdentity(identityKey);
		setSnapshot(snapshotOrder(freshLive, hostedSessionKey));
		setArchiveOpen(initialArchiveOpen);
		setRenamingWorkerId(undefined);
		setActiveSwipeId(undefined);
	}
	const freshLiveRef = useRef(freshLive);
	freshLiveRef.current = freshLive;
	// The list's own handle when the page passes none (a project's page passes
	// none), so the pill's scroll to the top is never a silent no-op that only
	// re-sorts the rows under the reader.
	const ownListRef = useRef<FlatList<BoardRow>>(null);
	const list = listRef ?? ownListRef;
	// The rows on screen, so a working row's lattice animates only while it is
	// seen (see boardRowVisibility). Both stable, as FlatList requires.
	const [visibleRows] = useState(createVisibleRows);
	const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
		visibleRows.set(new Set(viewableItems.map((token) => token.key)));
	}).current;
	// Tabs keep the board mounted while another screen shows, so its lattices
	// also rest while the board is out of focus, and resume on its return.
	useFocusEffect(useCallback(() => {
		visibleRows.focus(true);
		return () => visibleRows.focus(false);
	}, [visibleRows]));
	// Where the list's top rests: iOS insets a list under a clear header by the
	// bars' share of its safe area (`contentInsetAdjustmentBehavior`), so the top
	// is at minus that, and offset 0 leaves the first rows under the bar. Measured
	// with the empty board's height below; zero where nothing covers the list.
	const restingTop = useRef(0);
	// The list's scroll, kept off React state so a scroll re-renders the pill
	// alone (it follows the header up), never the whole board. Null until the
	// list first scrolls, which is its resting top.
	const scrollY = useRef<number | null>(null);
	const scrollListeners = useRef(new Set<() => void>());
	const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
		scrollY.current = event.nativeEvent.contentOffset.y;
		scrollListeners.current.forEach((listener) => listener());
		onScroll?.(event);
	}, [onScroll]);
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
	// The page's header rows (its title spacer, the stale banner, the machine
	// chips): the pill rests below them rather than over the chips (#7982).
	const [headerHeight, setHeaderHeight] = useState(0);
	const measureHeader = useCallback((event: LayoutChangeEvent) => setHeaderHeight(event.nativeEvent.layout.height), []);
	// One request per pill tap, so the scroll runs in the commit that installs the
	// new order and only then. A flag read on the next snapshot change instead
	// stayed armed when a tap changed nothing, then jumped the list on some later,
	// unrelated re-sort.
	const [latestRequest, setLatestRequest] = useState(0);
	const held = useMemo(() => {
		// Another machine's first load joins the held order rather than replacing
		// it, so news already waiting behind the pill neither jumps nor vanishes.
		const order = absorbNewHosts(snapshot, freshLive, hostedSessionKey);
		const pinned = holdOrder(order, fresh.pinned, hostedSessionKey);
		const sections = fresh.sections.map((section) => ({ ...section, data: holdOrder(order, section.data, hostedSessionKey) }));
		const shown = [...pinned, ...sections.flatMap((section) => section.data)];
		const stale = shown.some((session, i) => session !== freshLive[i]);
		return { pinned, sections, stale, updated: stale ? updatedSince(order, freshLive, hostedSessionKey) : 0 };
	}, [snapshot, fresh, freshLive]);
	const { pinned, sections } = held;
	useEffect(() => {
		if (freshLive.length === 0) return;
		if (hasNewHost(snapshot, freshLive)) {
			setSnapshot((previous) => absorbNewHosts(previous, freshLive, hostedSessionKey));
			return;
		}
		if (shouldResnapshot(snapshot, freshLive, held.stale, hostedSessionKey)) {
			setSnapshot(previous => snapshotOrder(freshLive, hostedSessionKey, previous));
		}
	}, [snapshot, freshLive, held.stale]);
	const resort = useCallback(() => setSnapshot(previous => snapshotOrder(freshLiveRef.current, hostedSessionKey, previous)), []);
	useLayoutEffect(() => {
		if (latestRequest === 0) return;
		// Not animated: the rows have just re-sorted, and an animated scroll across
		// them would draw recycled cells mid-move.
		const top = restingTop.current;
		list.current?.scrollToOffset({ offset: top ? -top : 0, animated: false });
	}, [latestRequest, list]);
	// A new board opens at its top with no rail left open on a row it kept.
	const shownBoard = useRef(identityKey);
	useLayoutEffect(() => {
		if (shownBoard.current === identityKey) return;
		shownBoard.current = identityKey;
		activeSwipeRef.current?.close();
		activeSwipeRef.current = undefined;
		const top = restingTop.current;
		list.current?.scrollToOffset({ offset: top ? -top : 0, animated: false });
	}, [identityKey, list]);
	// Opening the board, coming back to the app, or a different set of workers
	// is looking again, so each re-sorts. Leaving it counts too: tabs keep
	// visited screens mounted, so unmounting alone does not say the user moved on.
	const focusEpoch = useRef(0);
	useFocusEffect(useCallback(() => {
		resort();
		return () => { focusEpoch.current += 1; };
	}, [resort]));
	useEffect(() => {
		const sub = AppState.addEventListener("change", (state) => {
			if (state === "active") resort();
		});
		return () => sub.remove();
	}, [resort]);
	useEffect(resort, [resort]);
	// Pulling to refresh is asking for the latest order too.
	const refreshAndResort = useCallback(async () => {
		setArchiveRefresh((value) => value + 1);
		try {
			await onRefresh();
		} finally {
			resort();
		}
	}, [onRefresh, resort]);
	const showLatest = useCallback(() => {
		resort();
		setLatestRequest((request) => request + 1);
	}, [resort]);

	// The archive is the last section, rendered only when expanded so a collapsed
	// strip costs nothing to scroll past.
	const listSections = useMemo<ListSection[]>(() => {
		if (searching) {
			const data = [...filteredGroups.pinned, ...filteredGroups.sections.flatMap((section) => section.data), ...searchedArchive];
			// Kept while the archive is still being read, or could not be, so its
			// status row (progress, or the error and Retry) shows instead of "no
			// results" for a match that has not arrived yet.
			return data.length === 0 && !pagedArchive.loading && !pagedArchive.error
				? []
				: [{ zone: "search", label: "Search results", color: t.accent, data }];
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
	}, [searching, filteredGroups, searchedArchive, pagedArchive.loading, pagedArchive.error, pinned, sections, archiveCount, archived, archiveOpen, t]);
	// Nothing live, only history. The Archive row used to be the whole board then,
	// which kept the list non-empty and so hid the empty state behind it. Now the
	// empty state fills the screen and Archive sits beneath it as a footer.
	const archiveOnly = archiveFooter && listSections.length === 1 && listSections[0].zone === "archive";

	// Headers and rows as one array of siblings, so a row changing section is a
	// reorder rather than an unmount. See BoardRow.
	const listData = useMemo<BoardRow[]>(
		() =>
			listSections.flatMap((section): BoardRow[] => {
				const status: BoardRow[] = archiveStatusShown && (section.zone === "search" || (section.zone === "archive" && archiveOpen))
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
					// Search mixes live and archived workers; each keeps its own row.
					...(open ? section.data.map(sessionRow) : []),
					...status,
				];
			}),
		[collapsedSections, listSections, archiveStatusShown, archiveOpen, archiveOnly],
	);

	// Disclosure and plain presses stay silent; haptics mark an outcome (a pin, a
	// recovery, a restore) or a destructive confirmation.
	const toggleSection = useCallback((zone: string) => {
		setSectionFolded(zone, !collapsedSections[zone]);
	}, [collapsedSections]);

	// The swipeable's callbacks reach JS after the UI thread has already begun
	// opening the next rail. Close the previous row synchronously so two action
	// rails cannot be visible while React propagates the active id.
	const openExclusiveSwipe = useCallback((id: string, close: () => void) => {
		const previous = activeSwipeRef.current;
		if (previous?.id !== id) previous?.close();
		activeSwipeRef.current = { id, close };
		setActiveSwipeId(id);
	}, []);
	const closeExclusiveSwipe = useCallback((id: string) => {
		if (activeSwipeRef.current?.id === id) activeSwipeRef.current = undefined;
		setActiveSwipeId((activeId) => (activeId === id ? undefined : activeId));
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
			if (current()) {
				restoringRef.current = undefined;
				setRestoringKey(undefined);
			}
		}
	}, [restore, router, currentHostId, machineOffline]);

	// Recycled list cells must never carry animated offsets across reordering.
	const toggleArchive = useCallback(() => setArchiveOpen((value) => !value), []);
	const actions = useMemo(() => ({
		renameStart: setRenamingWorkerId,
		rename: renameWorker,
		pin: updateWorkerPin,
		archive: confirmDeleteSession,
		recover: runWorkerRecovery,
	}), [renameWorker, updateWorkerPin, confirmDeleteSession, runWorkerRecovery]);
	const renderItem = useCallback(({ item }: { item: BoardRow }) => {
		if (item.kind === "archive") return <ArchiveHeader count={archiveCount} open={archiveOpen} onToggle={toggleArchive} />;
		if (item.kind === "archive-status") return <ArchiveStatusRow loading={pagedArchive.loading} error={pagedArchive.error}
			hasMore={pagedArchive.hasMore} onRetry={pagedArchive.retry} onLoadMore={pagedArchive.loadMore} />;
		if (item.kind === "header") return <ListSectionHeader label={item.label} open={item.open} bare icon={SECTION_ICONS[item.key.replace("header:", "")]}
			onToggle={item.collapsible ? () => toggleSection(item.key.replace("header:", "")) : undefined} />;
		if (item.kind === "archived") return <ArchivedWorkerRow session={item.session} nowBucket={nowBucket}
			projectName={showProject ? projectNameFor(item.session) : item.session.harness || "Agent"}
			restoring={restoringKey === item.key} restoreDisabled={restoringKey !== undefined}
			offline={machineOffline(item.session)} restoreError={restoreErrors[item.key]} onRestore={restoreArchived} showMachine={showMachine} />;
		return <BoardRowScope rowKey={item.key}><BoundWorkerRow session={item.session} hostId={currentHostId} nowBucket={nowBucket}
			projectName={showProject ? projectNameFor(item.session) : item.session.harness || "Agent"}
			isRenaming={renamingWorkerId === item.key} activeSwipeId={activeSwipeId}
			onSwipeOpen={openExclusiveSwipe} onSwipeClose={closeExclusiveSwipe} actions={actions} showMachine={showMachine}
			freshness={freshness.get(sessionHostId(item.session) ?? currentHostId ?? "")} /></BoardRowScope>;
	}, [archiveCount, archiveOpen, pagedArchive.loading, pagedArchive.error, pagedArchive.hasMore, pagedArchive.retry, pagedArchive.loadMore, toggleArchive, toggleSection, currentHostId, nowBucket, showProject, showMachine, projectNameFor,
		renamingWorkerId, activeSwipeId, openExclusiveSwipe, closeExclusiveSwipe, actions, restoringKey, restoreErrors, restoreArchived, machineOffline, freshness]);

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
	const insetsForBars = Platform.OS === "ios" && contentInsetAdjustmentBehavior === "automatic";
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
	const measuredHeader = ListHeaderComponent ? <View onLayout={measureHeader}>{ListHeaderComponent}</View> : ListHeaderComponent;
	// One container either way: moving the page's header into another parent
	// when the board turns archive-only rebuilt everything in it (the machine
	// chips, the orchestrator strip), which blanked and redrew them.
	const header = ListHeaderComponent || archiveOnly ? (
		<View style={archiveOnly ? styles.archiveOnly : undefined}>
			{measuredHeader}
			{archiveOnly ? ListEmptyComponent : null}
			{archiveOnly ? <ArchiveHeader count={archiveCount} open={archiveOpen} onToggle={toggleArchive} /> : null}
		</View>
	) : measuredHeader;

	return (
		<View style={styles.listWrap}>
			{/* A new text size rebuilds the list, so every row is measured again.
			    Nothing enters or leaves with an animation as it does. */}
			<VisibleRowsContext.Provider value={visibleRows}>
			<LayoutAnimationConfig key={fontScale} skipEntering skipExiting>
				<FlatList
					ref={list}
					data={listData}
					// The native scrollTo clamps to the list's own inset, which leaves out
					// the one iOS adds for the bars, so "Show latest" could not reach the top.
					scrollToOverflowEnabled={insetsForBars}
					keyExtractor={boardRowKey}
					{...BOARD_LIST_WINDOW}
					removeClippedSubviews={false}
					contentContainerStyle={contentContainerStyle}
					contentInsetAdjustmentBehavior={contentInsetAdjustmentBehavior}
					keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
					keyboardShouldPersistTaps="handled"
					refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshAndResort} progressViewOffset={spinnerOffset} {...refreshControlColors(t)} />}
					ListHeaderComponent={header ?? undefined}
					ListHeaderComponentStyle={archiveOnly ? styles.archiveOnly : undefined}
					ListEmptyComponent={archiveOnly ? undefined : ListEmptyComponent ?? undefined}
					ListFooterComponent={renameRoom ? <View style={{ height: renameRoom }} /> : undefined}
					renderItem={renderItem}
					// The next archive page loads as its end comes into view.
					onEndReached={archiveOpen || searching ? pagedArchive.loadMore : undefined}
					onEndReachedThreshold={1.5}
					onScroll={handleScroll}
					scrollEventThrottle={16}
					onScrollEndDrag={onScrollEnd}
					onMomentumScrollEnd={onScrollEnd}
					onScrollToTop={onScrollEnd}
					viewabilityConfig={BOARD_ROW_VIEWABILITY}
					onViewableItemsChanged={onViewableItemsChanged}
				/>
			</LayoutAnimationConfig>
			</VisibleRowsContext.Provider>
			{/* After the list, never before it: iOS's large title follows the page's
			    first subviews down to a scroll view, and a view ahead of the list
			    left the title expanded over the rows as they scrolled. */}
			{insetsForBars ? <SafeAreaListener pointerEvents="none" style={StyleSheet.absoluteFill} onChange={measureVisible} /> : null}
		{held.updated > 0 && !query.trim() ? <UpdatesPill count={held.updated} overlayTopInset={overlayTopInset} headerHeight={headerHeight}
			restingTop={restingTop} scrollY={scrollY} scrollListeners={scrollListeners} onPress={showLatest} /> : null}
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
	"session" | "hostId" | "projectName" | "nowBucket" | "isRenaming" | "activeSwipeId" | "onSwipeOpen" | "onSwipeClose"> & {
	showMachine: boolean;
	/** The row's machine's freshness: dims the row once it can't be reached. */
	freshness?: MachineFreshness;
	actions: {
		renameStart(id: string | undefined): void;
		rename(id: string, title: string, hostId?: string): Promise<void>;
		pin(session: DashboardSession, pinned: boolean): Promise<void>;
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
		onDelete: () => actions.archive(session),
		onResume: () => { void actions.recover(session, "resume"); },
		onRestore: () => { void actions.recover(session, "restore"); },
	}), [actions, session, rowKey]);
	return <WorkerListRow {...props} rowKey={rowKey} machine={machine} unreachable={freshness === "unreachable"} {...handlers} />;
});

/**
 * Where the "N updated" pill floats, from the list's top: just below the page's
 * header rows while they are on screen, so it never covers the machine chips,
 * and just below the bar once they have scrolled up under it.
 *
 * The header is the list's first content, so its bottom sits `headerHeight -
 * scrollY` from the list's top on both platforms: iOS's list rests at minus
 * the bars' inset, Android's at 0 with the bar's spacer inside the header.
 */
export function updatesPillTop({ overlayTopInset, headerHeight, scrollY }: { overlayTopInset: number; headerHeight: number; scrollY: number }): number {
	return Math.max(overlayTopInset, headerHeight - scrollY) + space.sm;
}

// News that arrived while the board was held still. Tapping re-sorts and goes
// to the top, where the news now is.
function UpdatesPill({ count, overlayTopInset, headerHeight, restingTop, scrollY, scrollListeners, onPress }: {
	count: number;
	overlayTopInset: number;
	headerHeight: number;
	restingTop: RefObject<number>;
	scrollY: RefObject<number | null>;
	scrollListeners: RefObject<Set<() => void>>;
	onPress: () => void;
}) {
	const subscribe = useCallback((listener: () => void) => {
		const listeners = scrollListeners.current;
		listeners.add(listener);
		return () => { listeners.delete(listener); };
	}, [scrollListeners]);
	const top = useSyncExternalStore(subscribe, () =>
		updatesPillTop({ overlayTopInset, headerHeight, scrollY: scrollY.current ?? -restingTop.current }));
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button", { tone: "onAccent" });
	const label = `${count} updated`;
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${label}. Show latest.`}
			android_ripple={feedback.android_ripple}
			// No touch margin past the capsule: at rest it sits on the first section
			// header, and a margin took taps meant to fold Pinned.
			onPress={onPress}
			style={({ pressed }) => [styles.updatesPill, { top }, pressed && feedback.pressed]}
		>
			<AppSymbol name={{ ios: "arrow.up", android: "arrow_upward" }} size={iconSize.sm} color={t.onAccent} />
			{/* Capped as a pill: uncapped, the largest text size grew it over the
			    "Pinned" label and chevron it rests beside. */}
			<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.updatesLabel}>{label}</Text>
		</Pressable>
	);
}

// Below a paged archive: the next page loading, a failure to retry, or a way to
// ask for more when the end of the list was reached before a page arrived.
function ArchiveStatusRow({ loading, error, hasMore, onRetry, onLoadMore }: {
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
}

function ArchiveHeader({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityState={{ expanded: open }}
			accessibilityLabel={`Archive, ${count} session${count === 1 ? "" : "s"}`}
			android_ripple={feedback.android_ripple}
			onPress={onToggle}
			style={({ pressed }) => [styles.archiveHeader, pressed && feedback.pressed]}
		>
			<AppSymbol name={open ? "chevronDown" : "chevronForward"} size={iconSize.sm} color={t.textTertiary} />
			<Text style={styles.archiveLabel}>Archive</Text>
			<Text style={styles.archiveCount}>{count}</Text>
		</Pressable>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		listWrap: { flex: 1 },
		archiveOnly: { flexGrow: 1 },
		updatesPill: {
			position: "absolute",
			alignSelf: "center",
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			paddingHorizontal: space.md,
			paddingVertical: space.sm,
			borderRadius: radius.pill,
			borderCurve: "continuous",
			backgroundColor: t.accent,
			// The scrim's dark, not a fixed black, so the shadow follows the theme.
			shadowColor: t.scrim,
			shadowOpacity: 0.5,
			shadowRadius: 8,
			shadowOffset: { width: 0, height: 2 },
			elevation: 6,
			// Android's ripple is bounded by the view, not its corners; iOS keeps
			// the shadow that clipping would cut off.
			overflow: Platform.OS === "android" ? "hidden" : "visible",
		},
		updatesLabel: { fontFamily: "DMSans_600SemiBold", color: t.onAccent, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "600" },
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
