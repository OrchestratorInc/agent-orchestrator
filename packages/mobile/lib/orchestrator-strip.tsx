import { Image } from "expo-image";
import { useIsFocused } from "expo-router";
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View, useWindowDimensions, type AccessibilityActionEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { Easing, FadeIn, scrollTo, useAnimatedRef, useAnimatedReaction, useAnimatedScrollHandler, useAnimatedStyle, useDerivedValue, useFrameCallback, useReducedMotion, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { hostedProjectKey, type HostedProjectRow } from "./hostedRows";
import { orchestratorStatus, type OrchestratorProjectRow } from "./orchestratorView";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { duration, easingCurve, fontScaleCap, gutter, radius, space, type } from "./tokens";
import { AppSymbol } from "./AppSymbol";
import { CloudMark } from "./CloudMark";
import { isCloudHost } from "./cloud/mapping";
import { useExperiment } from "./experiments/store";
import { machineSymbolNames, type MachineSymbol } from "./machineAppearance";
import { Dot } from "./ui";
import { forgetProjectAvatar, useProjectAvatars } from "./useProjectAvatars";
import { haptics } from "./haptics";
import { preloadStripOrder, reconcileDrop, useStripOrder } from "./stripOrder";
import { orchestratorListState } from "./orchestrator/orchestratorList";
import { squareMachines } from "./orchestrator/squareMachines";
import { UnreadCount } from "./orchestrator/UnreadCount";
import { unreadLabel, unreadReplies, useCloudReadMarks } from "./orchestrator/unreadReplies";
import { useLatestMessage } from "./orchestrator/useLatestMessages";
import { ORCHESTRATOR_V2_EXPERIMENT, useOrchestratorNames, useOrchestratorPresentation } from "./orchestrator/useOrchestratorPresentation";
import { WorkingOrchestratorFace } from "./orchestrator/WorkingOrchestratorFace";

/** Two-letter monogram from a project name: "docs-site" → "DS", "ao" → "AO". */
export function projectMonogram(name: string): string {
	const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
	return (words[0] ?? name).slice(0, 2).toUpperCase();
}

const SQUARE = 52;
/** Every square's slot, so a dragged one moves a whole slot at a time. */
const SLOT = 76;
/** How long a square is held before it lifts to be dragged. */
const LIFT_AFTER = 300;
/** How near either end a dragged square scrolls the strip, and how fast. */
const EDGE = 44;
const EDGE_SPEED = 6;
/** One bright amber in both schemes: the light theme's own is a text colour, too brown to catch the eye. */
const NEEDS_YOU = "#ffb900";
const ON_NEEDS_YOU = "#1f1600";
const SETTLE = { damping: 22, stiffness: 260, mass: 0.8 };
/** The row's inset from the strip's edges: the squares line up with the board's gutter. */
const ROW_INSET = gutter - (SLOT - SQUARE) / 2;
// A square that comes (a project made) fades in, and the others slide to
// their new slots, as they do when one goes. A new scope (another machine's
// chip) is not a change to animate: it draws at once.
const ENTER = FadeIn.duration(duration.slow);
/**
 * Another machine's chip cross-fades the squares: the last scope's leave
 * quickly while the new ones settle in, overlapping, so the row never stands
 * empty. Each fade steps with the frames drawn, at most `FRAME_CAP` a frame,
 * rather than with the clock: on Android the board's redraw for the new scope
 * holds the UI thread for a frame or ten right after the rows mount, and a
 * clocked fade (a layout animation) had finished by the first frame drawn,
 * so the rows swapped at once. Reduce Motion skips it.
 */
const SCOPE_IN_MS = duration.slower;
const SCOPE_OUT_MS = duration.slow;
const FRAME_MS = 1000 / 60;
const FRAME_CAP = FRAME_MS * 1.5;
const easeIn = Easing.bezierFn(...easingCurve.decelerate);
const easeOut = Easing.bezierFn(...easingCurve.accelerate);
/** Set by the last scope's row while it fades out: its squares stay put. */
const LeavingRow = createContext(false);
/**
 * Pictures already drawn this launch. A square drawn again (another
 * machine's chip, the strip rebuilt) starts on its picture rather than its
 * initials, which flashed under the cross-fade while the file reloaded.
 */
const drawnPictures = new Set<string>();
/**
 * Every square drawn this launch. Only a project not among them fades in:
 * the strip rebuilt (the board redrawing its header) or a machine's chip
 * coming back brings squares that are not new, and fading those in blanked
 * the row while the busy board redrew.
 */
const seenSquares = new Set<string>();

preloadStripOrder();

/** The keys in their slots' order. */
function slotOrder(positions: Record<string, number>): string[] {
	"worklet";
	return Object.keys(positions).sort((a, b) => positions[a] - positions[b]);
}

/** Moves one key to a slot, shifting the ones between along by one. */
function moveSlot(positions: Record<string, number>, key: string, to: number): Record<string, number> {
	"worklet";
	const from = positions[key];
	const next: Record<string, number> = {};
	for (const other of Object.keys(positions)) {
		const at = positions[other];
		if (other === key) next[other] = to;
		else if (from < to && at > from && at <= to) next[other] = at - 1;
		else if (from > to && at >= to && at < from) next[other] = at + 1;
		else next[other] = at;
	}
	return next;
}

const clamp = (value: number, min: number, max: number) => {
	"worklet";
	return Math.min(max, Math.max(min, value));
};

/** The drag in flight, shared by every square and the strip's edge scroll. */
type Drag = {
	key: SharedValue<string | null>;
	positions: SharedValue<Record<string, number>>;
	/** The dragged square's x along the row. */
	x: SharedValue<number>;
	startX: SharedValue<number>;
	startScroll: SharedValue<number>;
	/** The strip's scroll offset. */
	scroll: SharedValue<number>;
	translation: SharedValue<number>;
	finger: SharedValue<number>;
	follow: () => void;
	lift: () => void;
	drop: (keys: string[]) => void;
};

/**
 * Experiment: every project's orchestrator as a row of squares above the
 * Workers board. A square opens (or starts) that orchestrator through the same
 * launcher the Projects page uses; its corner dot is the orchestrator's state.
 * The square shows the repository owner's picture, as desktop's sidebar does
 * (see `useProjectAvatars`), over its initials, which stay for a project
 * without one or while it first loads.
 */
/**
 * Experiment: every project's orchestrator as a row of squares above the
 * Workers board. A square opens (or starts) that orchestrator through the same
 * launcher the Projects page uses; its corner dot is the orchestrator's state.
 * The square shows the repository owner's picture, as desktop's sidebar does
 * (see `useProjectAvatars`), over its initials, which stay for a project
 * without one or while it first loads.
 *
 * The squares keep the user's order (`useStripOrder`), never the state's:
 * holding one lifts it, and dragging slides the others aside; letting go
 * keeps the new order.
 */
export const OrchestratorStrip = memo(function OrchestratorStrip({
	rows,
	busyProjects,
	selectedProjectKey,
	scope,
	onOpen,
}: {
	rows: readonly HostedProjectRow[];
	busyProjects: ReadonlySet<string>;
	selectedProjectKey?: string;
	/** What the rows are filtered to (a machine's chip); a new one draws without animating. */
	scope?: string;
	onOpen: (row: OrchestratorProjectRow) => void;
}) {
	const styles = useThemedStyles(makeStyles);
	const pictures = useProjectAvatars(rows.map((row) => row.project), SQUARE * 3);
	const items = useMemo(() => rows.map((row) => ({
		key: hostedProjectKey(row.project),
		cloud: isCloudHost(row.project.hostId),
		hostName: row.project.hostName,
		name: row.project.name,
	})), [rows]);
	const { keys, loaded, save } = useStripOrder(items);
	const rowsByKey = useMemo(() => new Map(rows.map((row) => [hostedProjectKey(row.project), row])), [rows]);
	// Projects shown more than once under one name (the same repo on two
	// machines): those squares also name their machine.
	const nameOf = useOrchestratorNames();
	const twinNames = useMemo(() => {
		const counts = new Map<string, number>();
		for (const row of rows) {
			const name = `${isCloudHost(row.project.hostId)}\n${nameOf(row.project)}`;
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
		return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
	}, [nameOf, rows]);
	const v2 = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const machines = useMemo(() => squareMachines(v2 ? rows.map((row) => row.project) : []), [rows, v2]);
	const order = keys.join("\n");

	const scrollRef = useAnimatedRef<Animated.ScrollView>();
	const scrollX = useSharedValue(0);
	// The strip spans the window: start from its width, so the squares are
	// centred in the first frame without waiting for a layout pass the board's
	// redraw can hold up.
	const { width: windowWidth } = useWindowDimensions();
	const viewWidth = useSharedValue(windowWidth);
	const contentWidth = useSharedValue(0);
	const dragKey = useSharedValue<string | null>(null);
	const positions = useSharedValue<Record<string, number>>({});
	const dragX = useSharedValue(0);
	const startX = useSharedValue(0);
	const startScroll = useSharedValue(0);
	const translation = useSharedValue(0);
	const finger = useSharedValue(0);
	const [dragging, setDragging] = useState(false);
	// The one that needs the user, kept in view as squares load around it until the strip is touched.
	const reveal = useRef<{ key?: string; needing: string }>({ needing: "" });
	// The squares drawn with the strip don't fade in; only ones that come later
	// do, and not ones a new scope brought.
	const drawn = useRef(false);
	const shownScope = useRef(scope);
	const rescoped = shownScope.current !== scope;
	// The row last drawn, kept to fade out when another scope's comes, and the
	// one fading out now. Each scope's row is its own view (keyed by scope), so
	// another machine's squares draw straight into their own slots and centre,
	// never first where the last scope's were.
	const lastRow = useRef<ShownRow | null>(null);
	const lastScroll = useRef(0);
	const [fading, setFading] = useState<ShownRow | null>(null);
	const leaving = rescoped && lastRow.current ? { ...lastRow.current, scroll: lastScroll.current } : fading;
	const reduceMotion = useReducedMotion();
	useLayoutEffect(() => {
		if (rescoped) scrollRef.current?.scrollTo({ x: 0, animated: false });
	}, [rescoped, scrollRef]);

	// The slots follow the order, except under a finger: a drag owns them
	// until it lets go.
	useLayoutEffect(() => {
		if (dragKey.value) return;
		positions.value = Object.fromEntries(order.split("\n").map((key, index) => [key, index]));
	}, [dragKey, order, positions]);

	const step = useCallback(() => haptics.detent(), []);
	const follow = useCallback(() => {
		"worklet";
		const key = dragKey.value;
		if (!key) return;
		const last = Object.keys(positions.value).length - 1;
		const x = clamp(startX.value + translation.value + scrollX.value - startScroll.value, 0, last * SLOT);
		dragX.value = x;
		const to = clamp(Math.round(x / SLOT), 0, last);
		if (to === positions.value[key]) return;
		positions.value = moveSlot(positions.value, key, to);
		scheduleOnRN(step);
	}, [dragKey, dragX, positions, scrollX, startScroll, startX, step, translation]);

	// Near either end the strip scrolls under a dragged square.
	const edgeScroll = useFrameCallback(() => {
		"worklet";
		if (!dragKey.value) return;
		const max = contentWidth.value - viewWidth.value;
		if (max <= 0) return;
		const direction = finger.value < EDGE ? -1 : finger.value > viewWidth.value - EDGE ? 1 : 0;
		const next = clamp(scrollX.value + direction * EDGE_SPEED, 0, max);
		if (next === scrollX.value) return;
		scrollTo(scrollRef, next, 0, false);
		scrollX.value = next;
		follow();
	}, false);

	const lift = useCallback(() => {
		haptics.press();
		reveal.current.key = undefined;
		setDragging(true);
		edgeScroll.setActive(true);
	}, [edgeScroll]);
	const droppedAt = useRef(0);
	// The order as drawn now, for a drop: read through a ref, so a poll changing
	// it mid-drag doesn't rebuild the drag under the finger.
	const shownOrder = useRef(order);
	useLayoutEffect(() => { shownOrder.current = order; }, [order]);
	const drop = useCallback((dropped: string[]) => {
		droppedAt.current = Date.now();
		edgeScroll.setActive(false);
		setDragging(false);
		// The projects may have changed under the drag (a poll): keep the dropped
		// order for those still here, add new ones at the end, and slot them all
		// again, as the slots' effect skipped them while the drag held them.
		const next = reconcileDrop(dropped, shownOrder.current.split("\n").filter(Boolean));
		positions.value = Object.fromEntries(next.map((key, index) => [key, index]));
		if (next.join("\n") !== shownOrder.current) save(next);
	}, [edgeScroll, positions, save]);

	const drag: Drag = useMemo(() => ({
		key: dragKey, positions, x: dragX, startX, startScroll, scroll: scrollX, translation, finger, follow, lift, drop,
	}), [dragKey, dragX, drop, finger, follow, lift, positions, scrollX, startScroll, startX, translation]);

	const keepScroll = useCallback((x: number) => { lastScroll.current = x; }, []);
	const onScroll = useAnimatedScrollHandler({
		// While a drag scrolls the strip, the drag owns the offset; scroll events
		// lag a frame behind and would pull it back.
		onScroll: (event) => { if (!dragKey.value) scrollX.value = event.contentOffset.x; },
		// Where the row stopped, so a scope's row fading out stays where it was
		// as the strip goes back to its start.
		onEndDrag: (event) => { scheduleOnRN(keepScroll, event.contentOffset.x); },
		onMomentumEnd: (event) => { scheduleOnRN(keepScroll, event.contentOffset.x); },
	});

	const moveBy = useCallback((key: string, by: number) => {
		const from = keys.indexOf(key);
		const to = from + by;
		if (from < 0 || to < 0 || to >= keys.length) return;
		const next = [...keys];
		next.splice(to, 0, ...next.splice(from, 1));
		save(next);
	}, [keys, save]);

	// The squares keep the user's order, so one that starts needing them may be past either end.
	const needing = keys.filter((key) => {
		const row = rowsByKey.get(key);
		return v2 && row?.project.identity && orchestratorListState(row.link) === "needs-you";
	}).join("\n");
	const stripShown = loaded && rows.length > 0;
	const showNeeding = useCallback((animated: boolean) => {
		const index = reveal.current.key ? keys.indexOf(reveal.current.key) : -1;
		if (index < 0) return;
		const end = 2 * ROW_INSET + keys.length * SLOT - windowWidth;
		scrollRef.current?.scrollTo({ x: Math.max(0, Math.min(ROW_INSET + (index + 0.5) * SLOT - windowWidth / 2, end)), animated });
	}, [keys, scrollRef, windowWidth]);
	const touched = useCallback(() => { reveal.current.key = undefined; }, []);
	useEffect(() => {
		if (!stripShown || dragging) return;
		const now = needing.split("\n").filter(Boolean);
		const before = new Set(reveal.current.needing.split("\n"));
		const kept = reveal.current.key && now.includes(reveal.current.key) ? reveal.current.key : undefined;
		reveal.current = { key: now.find((key) => !before.has(key)) ?? kept, needing };
		showNeeding(!reduceMotion);
	}, [dragging, needing, reduceMotion, showNeeding, stripShown]);

	// A drag's release is not a tap, wherever the platform leaves the press.
	const open = useCallback((row: OrchestratorProjectRow) => {
		if (dragKey.value || Date.now() - droppedAt.current < 400) return;
		onOpen(row);
	}, [dragKey, onOpen]);

	const squares = keys.map((key, index) => {
		const row = rowsByKey.get(key);
		if (!row) return null;
		return (
			<SortableSquare key={key} id={key} index={index} drag={drag} fade={drawn.current && !rescoped && !seenSquares.has(key)}>
				<OrchestratorSquare
					row={row}
					machine={machines.get(row.project.hostId)?.name ?? (twinNames.has(`${isCloudHost(row.project.hostId)}\n${nameOf(row.project)}`) ? row.project.hostName : undefined)}
					symbol={machines.get(row.project.hostId)?.symbol}
					picture={pictures.get(key)}
					busy={busyProjects.has(key)}
					selected={key === selectedProjectKey}
					onOpen={open}
					onMove={(by) => moveBy(key, by)}
					canMove={{ left: index > 0, right: index < keys.length - 1 }}
				/>
			</SortableSquare>
		);
	});
	const shown = stripShown;
	useEffect(() => {
		drawn.current = shown;
		shownScope.current = scope;
		if (shown) keys.forEach((key) => seenSquares.add(key));
		if (rescoped) setFading(reduceMotion ? null : leaving);
		lastRow.current = shown ? { scope, count: keys.length, squares, scroll: 0 } : null;
	});
	const gone = useCallback(() => setFading(null), []);

	if (!shown) return null;
	return (
		<View style={styles.strip} accessibilityRole="toolbar" accessibilityLabel="Orchestrators">
			<Animated.ScrollView
				ref={scrollRef}
				horizontal
				showsHorizontalScrollIndicator={false}
				scrollEnabled={!dragging}
				onScroll={onScroll}
				scrollEventThrottle={16}
				onLayout={(event) => { viewWidth.value = event.nativeEvent.layout.width; }}
				onScrollBeginDrag={touched}
				onContentSizeChange={(width) => {
					contentWidth.value = width;
					showNeeding(!reduceMotion);
				}}
				contentContainerStyle={styles.content}
				// The board under it keeps the status bar's scroll to top: iOS gives
				// it to no list when two on screen want it.
				scrollsToTop={false}
			>
				<View>
					{/* The last scope's row over the new one, fading out where it
					    was. Same key as when it was the current row: it stays mounted. */}
					{leaving && !reduceMotion ? (
						<ScopeRow
							key={`scope:${leaving.scope ?? ""}`}
							phase="leaving"
							count={leaving.count}
							shift={-leaving.scroll}
							windowWidth={windowWidth}
							viewWidth={viewWidth}
							onGone={gone}
						>
							{leaving.squares}
						</ScopeRow>
					) : null}
					<ScopeRow
						key={`scope:${scope ?? ""}`}
						phase={drawn.current && !reduceMotion ? "entering" : "shown"}
						count={keys.length}
						shift={0}
						windowWidth={windowWidth}
						viewWidth={viewWidth}
					>
						{squares}
					</ScopeRow>
				</View>
			</Animated.ScrollView>
		</View>
	);
});

/** A scope's row as last drawn: kept to fade out over the next scope's. */
type ShownRow = { scope?: string; count: number; squares: ReactNode; scroll: number };

/**
 * One scope's row of squares: centred while they fit, fading in when another
 * scope's chip brought it and out when the next one replaces it.
 */
function ScopeRow({ phase, count, shift, windowWidth, viewWidth, onGone, children }: {
	/** "shown" draws at once (the strip's first frame); "leaving" fades out over the new row. */
	phase: "shown" | "entering" | "leaving";
	count: number;
	/** Where the row sat against the strip's start, for a leaving row the strip scrolled. */
	shift: number;
	windowWidth: number;
	viewWidth: SharedValue<number>;
	onGone?: () => void;
	children: ReactNode;
}) {
	const styles = useThemedStyles(makeStyles);
	// Centred while the squares fit. The layout places the row at its centre
	// from the first frame (the strip spans the window): waiting for the UI
	// thread to place it left the row empty for a few hundred milliseconds at
	// launch. After that the layout keeps that first place and only the
	// transform moves the row, sliding it to the new centre as a square comes
	// or goes: a layout move lands a frame before the transform that would
	// hold it, and the row jumped for that frame. The right margin takes the
	// first place back off the row's width, so the strip scrolls no further
	// than the squares.
	const fitOffset = Math.max(0, (windowWidth - 2 * ROW_INSET - count * SLOT) / 2);
	const [placed] = useState(fitOffset);
	const counted = useSharedValue(count);
	useLayoutEffect(() => { counted.value = count; }, [count, counted]);
	const centre = useSharedValue(-1);
	useAnimatedReaction(
		() => (viewWidth.value > 0 ? Math.max(0, (viewWidth.value - 2 * ROW_INSET - counted.value * SLOT) / 2) : -1),
		(target) => {
			if (target < 0) return;
			centre.value = centre.value < 0 ? target : withSpring(target, SETTLE);
		},
	);
	const slide = useAnimatedStyle(() => ({
		transform: [{ translateX: (centre.value < 0 ? fitOffset : centre.value) - placed }],
	}));

	// Both fades step together, so a row brought back while it was leaving
	// turns round from where it was.
	const leaving = phase === "leaving";
	const entered = useSharedValue(phase === "entering" ? 0 : 1);
	const left = useSharedValue(0);
	const going = useSharedValue(leaving);
	const running = useSharedValue(false);
	// Each fade is a run; a run that ended reports back late, so a stale report
	// (the first draw settling just as the scope changed) must not stop the
	// next run's fade halfway, which left the last scope's row on screen.
	const run = useRef(0);
	const runShown = useSharedValue(0);
	const stop = useRef(() => {});
	const settle = useCallback((ended: number, gone: boolean) => {
		if (ended !== run.current) return;
		stop.current();
		if (gone) onGone?.();
	}, [onGone]);
	const fade = useFrameCallback((frame) => {
		"worklet";
		if (!running.value) return;
		const step = Math.min(frame.timeSincePreviousFrame ?? FRAME_MS, FRAME_CAP);
		entered.value = Math.min(1, entered.value + step / SCOPE_IN_MS);
		const target = going.value ? 1 : 0;
		left.value = target ? Math.min(1, left.value + step / SCOPE_OUT_MS) : Math.max(0, left.value - step / SCOPE_OUT_MS);
		if (entered.value < 1 || left.value !== target) return;
		running.value = false;
		scheduleOnRN(settle, runShown.value, going.value);
	}, false);
	useEffect(() => { stop.current = () => fade.setActive(false); });
	// Gone (a faster switch dropped it): a late report must not clear the row fading now.
	useEffect(() => () => { run.current = -1; }, []);
	useLayoutEffect(() => {
		run.current += 1;
		runShown.value = run.current;
		going.value = leaving;
		running.value = true;
		fade.setActive(true);
	}, [fade, going, leaving, runShown, running]);
	const look = useAnimatedStyle(() => {
		const shownIn = easeIn(entered.value);
		const shownOut = easeOut(left.value);
		return {
			opacity: shownIn * (1 - shownOut),
			transform: [{ scale: (0.97 + 0.03 * shownIn) * (1 - 0.02 * shownOut) }],
		};
	});

	return (
		<LeavingRow.Provider value={leaving}>
			<Animated.View
				pointerEvents={leaving ? "none" : "auto"}
				importantForAccessibility={leaving ? "no-hide-descendants" : "auto"}
				accessibilityElementsHidden={leaving}
				style={[{ marginLeft: placed + shift, marginRight: -placed }, leaving && styles.leavingRow, look]}
			>
				<Animated.View style={[styles.row, slide]}>{children}</Animated.View>
			</Animated.View>
		</LeavingRow.Provider>
	);
}

/**
 * One square's slot. It sits in the row at its index and is moved by
 * transform: to its slot while another is dragged past, or under the finger
 * while it is the one dragged.
 */
function SortableSquare({ id, index, drag, fade, children }: {
	id: string;
	index: number;
	drag: Drag;
	/** Fades in: a square that came after the strip was drawn. */
	fade: boolean;
	children: React.ReactNode;
}) {
	const x = useSharedValue(index * SLOT);
	// A square slides to its slot when the slots change. The first slots it
	// sees may still be the last scope's (another machine's chip, its squares
	// new here): those it skips, drawn where its index puts it. A row fading
	// out keeps its squares where they were, though the new scope's order
	// moves a project they share.
	const leaving = useContext(LeavingRow);
	useAnimatedReaction(
		() => drag.positions.value[id],
		(slot, previous) => {
			if (leaving || slot === undefined || slot === previous || drag.key.value === id) return;
			if (previous === null && slot !== index) return;
			x.value = withSpring(slot * SLOT, SETTLE);
		},
	);
	const lifted = useDerivedValue(() => withSpring(drag.key.value === id ? 1 : 0, SETTLE));
	const pan = useMemo(() => Gesture.Pan()
		.activateAfterLongPress(LIFT_AFTER)
		.onStart((event) => {
			drag.key.value = id;
			drag.x.value = x.value;
			drag.startX.value = x.value;
			drag.startScroll.value = drag.scroll.value;
			drag.translation.value = 0;
			drag.finger.value = event.absoluteX;
			scheduleOnRN(drag.lift);
		})
		.onUpdate((event) => {
			if (drag.key.value !== id) return;
			drag.translation.value = event.translationX;
			drag.finger.value = event.absoluteX;
			drag.follow();
		})
		.onFinalize(() => {
			if (drag.key.value !== id) return;
			const slot = drag.positions.value[id] ?? 0;
			x.value = drag.x.value;
			x.value = withSpring(slot * SLOT, SETTLE);
			drag.key.value = null;
			scheduleOnRN(drag.drop, slotOrder(drag.positions.value));
		}), [drag, id, x]);
	const style = useAnimatedStyle(() => {
		const held = drag.key.value === id;
		return {
			zIndex: held ? 1 : 0,
			transform: [
				{ translateX: (held ? drag.x.value : x.value) - index * SLOT },
				{ scale: 1 + lifted.value * 0.08 },
			],
		};
	});
	return (
		<GestureDetector gesture={pan}>
			<Animated.View entering={fade ? ENTER : undefined} style={[{ width: SLOT }, style]}>{children}</Animated.View>
		</GestureDetector>
	);
}

export function OrchestratorSquare({ row, machine, symbol, picture, busy, selected, hint, onOpen, onMove, canMove = NO_MOVES }: {
	row: HostedProjectRow;
	/** Its machine's name, when the squares shown run in more than one place. */
	machine?: string;
	/** Its machine's glyph, for the square's corner. */
	symbol?: MachineSymbol;
	/** The owner picture's file once kept on disk, else its URL. */
	picture?: string;
	busy: boolean;
	selected: boolean;
	/** What pressing does, when it is not opening the orchestrator. */
	hint?: string;
	onOpen: (row: OrchestratorProjectRow) => void;
	/** Moves the square a slot along, for a screen reader, which cannot drag. */
	onMove?: (by: number) => void;
	canMove?: { left: boolean; right: boolean };
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const focused = useIsFocused();
	const status = orchestratorStatus(t, row.link);
	const running = row.action === "open";
	const cloud = isCloudHost(row.project.hostId);
	// On a V2 machine the square is the orchestrator's face, under its own name.
	const presentation = useOrchestratorPresentation(row.project.hostId, row.project.name, row.project.identity);
	const face = presentation.kind === "orchestrator" ? presentation : undefined;
	const name = presentation.name;
	const state = face && orchestratorListState(row.link);
	const needsYou = state === "needs-you" && !busy;
	const replies = unreadReplies(row, useLatestMessage(row.project.hostId, face ? row.link?.id : undefined), useCloudReadMarks());
	const unread = face && replies.count ? unreadLabel(replies) : undefined;
	// Per source, as the picture moves from its URL to its kept file: once any
	// has drawn, the initials stay hidden while the next one loads.
	const [loadedUri, setLoadedUri] = useState<string | undefined>(() => (picture && drawnPictures.has(picture) ? picture : undefined));
	const [failedUri, setFailedUri] = useState<string>();
	const logo = !face && picture && failedUri !== picture ? picture : undefined;
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${face ? name : `${name} orchestrator`}${machine ? ` on ${machine}` : cloud ? ", Cloud" : ""}, ${status.label}${unread ? `, ${unread} unread` : ""}`}
			accessibilityHint={hint ?? (running ? "Opens the orchestrator" : "Starts the orchestrator")}
			accessibilityState={{ busy, disabled: busy, selected }}
			accessibilityActions={[
				...(canMove.left ? [{ name: "moveLeft", label: "Move left" }] : []),
				...(canMove.right ? [{ name: "moveRight", label: "Move right" }] : []),
			]}
			onAccessibilityAction={(event: AccessibilityActionEvent) => {
				if (event.nativeEvent.actionName === "moveLeft") onMove?.(-1);
				else if (event.nativeEvent.actionName === "moveRight") onMove?.(1);
			}}
			disabled={busy}
			onPress={() => onOpen(row)}
			style={styles.tile}
		>
			{({ pressed }) => (
				<>
					<View
						style={[
							styles.square,
							face && styles.faceSquare,
							selected && (face ? styles.faceSelected : styles.squareSelected),
							needsYou && styles.faceNeedsYou,
							pressed && (face ? styles.facePressed : styles.squarePressed),
						]}
					>
						{busy ? (
							<ActivityIndicator size="small" color={t.textSecondary} />
						) : face ? (
							// A stopped or never-started orchestrator rests dimmed, as a logo does.
							<View style={!running && !selected && styles.logoIdle}>
								<WorkingOrchestratorFace look={face.look} size={SQUARE} working={focused && state === "working"} />
							</View>
						) : logo && loadedUri ? null : (
							<Text
								maxFontSizeMultiplier={fontScaleCap.chrome}
								style={[styles.monogram, { color: running || selected ? t.textPrimary : t.textTertiary }]}
							>
								{projectMonogram(row.project.name)}
							</Text>
						)}
						{logo && !busy ? (
							<Image
								source={{ uri: logo }}
								contentFit="cover"
								cachePolicy="memory"
								recyclingKey={logo}
								onLoad={() => {
									drawnPictures.add(logo);
									setLoadedUri(logo);
								}}
								onError={() => {
									drawnPictures.delete(logo);
									setFailedUri(logo);
									setLoadedUri(undefined);
									if (logo.startsWith("file:")) forgetProjectAvatar(logo);
								}}
								accessibilityIgnoresInvertColors
								// A stopped or never-started orchestrator's logo rests dimmed,
								// as its initials do.
								style={[styles.logo, !running && !selected && styles.logoIdle]}
							/>
						) : null}
						{needsYou ? (
							<View testID="orchestrator-needs-you" style={styles.needsYou}>
								<Text maxFontSizeMultiplier={1} numberOfLines={1} style={styles.needsYouText}>Needs you</Text>
							</View>
						) : cloud ? (
							// A Cloud project's mark, opposite the state dot.
							<View style={styles.cloudMark}>
								<CloudMark size={18} color={t.textSecondary} halo={t.bgBase} />
							</View>
						) : symbol ? (
							<View testID="orchestrator-machine" style={styles.machineMark}>
								<AppSymbol name={machineSymbolNames[symbol]} size={11} color={t.textPrimary} />
							</View>
						) : null}
						{needsYou && !unread ? null : (
							<View style={[styles.dotSlot, unread && styles.unreadSlot]}>
								{unread ? (
									<UnreadCount label={unread} />
								) : running ? (
									<Dot color={status.color} size={8} breathing={status.breathing} />
								) : (
									<View style={styles.hollowDot} />
								)}
							</View>
						)}
					</View>
					<Text
						maxFontSizeMultiplier={fontScaleCap.chrome}
						numberOfLines={1}
						style={[styles.name, selected && styles.nameSelected]}
					>
						{name}
					</Text>
					{machine ? (
						<Text maxFontSizeMultiplier={fontScaleCap.chrome} numberOfLines={1} style={styles.machine}>
							{machine}
						</Text>
					) : null}
				</>
			)}
		</Pressable>
	);
}

const NO_MOVES = { left: false, right: false };

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		strip: { flexGrow: 0 },
		// The squares line up with the board's gutter (ROW_INSET); the tile's
		// own side room (SLOT - SQUARE) holds the name under each.
		// Once the squares overflow, the content outgrows the view and scrolls
		// from the start; while they fit, the row's offset centres them.
		content: { flexGrow: 1, paddingHorizontal: ROW_INSET, paddingTop: space.sm, paddingBottom: space.md },
		row: { flexDirection: "row" },
		leavingRow: { position: "absolute", top: 0, left: 0 },
		tile: { width: SLOT, paddingHorizontal: space.xxs, alignItems: "center", gap: space.xs },
		square: {
			width: SQUARE,
			height: SQUARE,
			borderRadius: radius.md,
			borderCurve: "continuous",
			backgroundColor: t.bgElevated,
			alignItems: "center",
			justifyContent: "center",
		},
		squareSelected: { backgroundColor: t.bgElevatedHover, borderWidth: 1.5, borderColor: t.accent, borderCurve: "continuous" },
		squarePressed: { backgroundColor: t.bgElevatedHover, transform: [{ scale: 0.96 }] },
		// An orchestrator's face is its own avatar: no square behind it.
		faceSquare: { backgroundColor: "transparent" },
		faceSelected: { borderWidth: 1.5, borderColor: t.accent, borderCurve: "continuous" },
		facePressed: { transform: [{ scale: 0.96 }] },
		faceNeedsYou: { borderWidth: 2, borderColor: NEEDS_YOU, borderCurve: "continuous" },
		// Over the ring's bottom edge, clear of the name, so nothing moves when it comes.
		needsYou: { position: "absolute", bottom: -8, left: -8, right: -8, alignItems: "center" },
		needsYouText: { fontFamily: "DMSans_700Bold", fontWeight: "700", fontSize: 10, lineHeight: 14, paddingHorizontal: 5, borderRadius: radius.pill, overflow: "hidden", backgroundColor: NEEDS_YOU, color: ON_NEEDS_YOU },
		machineMark: { position: "absolute", bottom: -4, right: -4, width: 20, height: 20, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, borderWidth: 2, borderColor: t.bgBase, backgroundColor: t.bgElevatedHover },
		// Inset by the selection ring, so the ring stays visible around the logo.
		logo: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, borderRadius: radius.md - 1.5, borderCurve: "continuous", overflow: "hidden" },
		logoIdle: { opacity: 0.45 },
		monogram: { fontFamily: "Geist_600SemiBold", fontSize: type.callout.fontSize, fontWeight: "600" },
		cloudMark: { position: "absolute", bottom: -5, right: -5 },
		dotSlot: {
			position: "absolute",
			top: -3,
			right: -3,
			padding: 2.5,
			borderRadius: radius.pill,
			backgroundColor: t.bgBase,
		},
		unreadSlot: { top: -6, right: -6 },
		hollowDot: { width: 8, height: 8, borderRadius: radius.pill, borderWidth: 1.25, borderColor: t.textFaint },
		name: { ...type.caption2, color: t.textSecondary },
		// Under the name, closer than the tile's gap: one label in two lines.
		machine: { ...type.caption2, color: t.textTertiary, marginTop: -space.xs, marginHorizontal: -space.xxs },
		nameSelected: { color: t.textPrimary },
	});
