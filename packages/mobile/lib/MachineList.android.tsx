import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View, type AccessibilityActionEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { measure, scrollTo, useAnimatedRef, useAnimatedScrollHandler, useAnimatedStyle, useFrameCallback, useSharedValue, withTiming, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { AppSymbol } from "./AppSymbol";
import { haptics } from "./haptics";
import { moveItem } from "./machineOrder";
import { moveSlot, slotOrder } from "./slotOrder";
import { reconcileDrop } from "./stripOrder";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { duration, iconSize, radius, space, touchTarget, type } from "./tokens";
import { SHEET_SCROLL_CONTENT } from "./ui";
import type { ListedMachine, MachineListProps } from "./useMachineList";

const MACHINE_ROW_HEIGHT = 72;
const EDGE = 72;
const EDGE_SPEED = 8;
/** TalkBack reads rows by layout position, not transform, so each sits one pixel lower. */
const READING_STEP = StyleSheet.hairlineWidth;

type Drag = {
	key: SharedValue<string | null>;
	positions: SharedValue<Record<string, number>>;
	y: SharedValue<number>;
	startY: SharedValue<number>;
	startScroll: SharedValue<number>;
	scroll: SharedValue<number>;
	translation: SharedValue<number>;
	finger: SharedValue<number>;
	follow: () => void;
	lift: () => void;
	drop: (ids: string[]) => void;
};

/** Compose has no reorderable list, so the rows are React Native's. */
export function MachineList({ machines, onReorder, onForget, header }: MachineListProps) {
	const order = machines.map((machine) => machine.id).join("\n");
	const key = useSharedValue<string | null>(null);
	const positions = useSharedValue<Record<string, number>>(Object.fromEntries(machines.map((machine, index) => [machine.id, index])));
	const y = useSharedValue(0);
	const startY = useSharedValue(0);
	const startScroll = useSharedValue(0);
	const scroll = useSharedValue(0);
	const translation = useSharedValue(0);
	const finger = useSharedValue(0);
	const contentHeight = useSharedValue(0);
	const scrollRef = useAnimatedRef<Animated.ScrollView>();
	const { height: windowHeight } = useWindowDimensions();
	const styles = useThemedStyles(makeStyles);
	const latest = useRef({ order, onReorder });
	useLayoutEffect(() => { latest.current = { order, onReorder }; }, [order, onReorder]);
	useLayoutEffect(() => {
		if (key.value !== null) return;
		positions.value = Object.fromEntries(order.split("\n").map((id, index) => [id, index]));
	}, [key, order, positions]);

	const step = useCallback(() => haptics.detent(), []);
	const follow = useCallback(() => {
		"worklet";
		const id = key.value;
		if (id === null) return;
		const lastSlot = Object.keys(positions.value).length - 1;
		y.value = Math.min(lastSlot * MACHINE_ROW_HEIGHT, Math.max(0, startY.value + translation.value + scroll.value - startScroll.value));
		const to = Math.round(y.value / MACHINE_ROW_HEIGHT);
		if (to === positions.value[id]) return;
		positions.value = moveSlot(positions.value, id, to);
		scheduleOnRN(step);
	}, [key, positions, scroll, startScroll, startY, step, translation, y]);
	const edgeScroll = useFrameCallback(() => {
		"worklet";
		if (key.value === null) return;
		const box = measure(scrollRef);
		if (!box) return;
		const bottom = Math.min(box.pageY + box.height, windowHeight);
		const direction = finger.value < box.pageY + EDGE ? -1 : finger.value > bottom - EDGE ? 1 : 0;
		const next = Math.min(Math.max(0, contentHeight.value - box.height), Math.max(0, scroll.value + direction * EDGE_SPEED));
		if (next === scroll.value) return;
		scrollTo(scrollRef, 0, next, false);
		scroll.value = next;
		follow();
	}, false);
	const onScroll = useAnimatedScrollHandler((event) => { if (key.value === null) scroll.value = event.contentOffset.y; });
	const lift = useCallback(() => {
		haptics.press();
		edgeScroll.setActive(true);
	}, [edgeScroll]);
	const drop = useCallback((ids: string[]) => {
		edgeScroll.setActive(false);
		// A machine may have come or gone under the drag.
		const next = reconcileDrop(ids, latest.current.order.split("\n"));
		positions.value = Object.fromEntries(next.map((id, index) => [id, index]));
		if (next.join("\n") !== latest.current.order) latest.current.onReorder(next);
	}, [edgeScroll, positions]);
	const drag = useMemo<Drag>(() => ({ key, positions, y, startY, startScroll, scroll, translation, finger, follow, lift, drop }), [drop, finger, follow, key, lift, positions, scroll, startScroll, startY, translation, y]);

	const moveBy = (index: number, by: number) => {
		onReorder(moveItem(machines, index, by > 0 ? index + 2 : index - 1).map((machine) => machine.id));
	};

	return (
		<Animated.ScrollView
			ref={scrollRef}
			nestedScrollEnabled
			onScroll={onScroll}
			scrollEventThrottle={16}
			onContentSizeChange={(_width, height) => { contentHeight.value = height; }}
			contentContainerStyle={SHEET_SCROLL_CONTENT}
		>
			{header}
			<View style={[styles.rows, { height: machines.length * MACHINE_ROW_HEIGHT }]}>
				{machines.map((machine, index) => (
					<Row
						key={machine.id}
						machine={machine}
						index={index}
						last={index === machines.length - 1}
						drag={drag}
						onMoveBy={(by) => moveBy(index, by)}
						onForget={() => void onForget(machine)}
					/>
				))}
			</View>
		</Animated.ScrollView>
	);
}

function Row({ machine, index, last, drag, onMoveBy, onForget }: {
	machine: ListedMachine;
	index: number;
	last: boolean;
	drag: Drag;
	onMoveBy: (by: number) => void;
	onForget: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { id } = machine;
	const { key, positions, y, startY, startScroll, scroll, translation, finger, follow, lift, drop } = drag;
	const pan = useMemo(() => Gesture.Pan()
		.minDistance(0)
		.onStart((event) => {
			key.value = id;
			startY.value = (positions.value[id] ?? 0) * MACHINE_ROW_HEIGHT;
			y.value = startY.value;
			startScroll.value = scroll.value;
			translation.value = 0;
			finger.value = event.absoluteY;
			scheduleOnRN(lift);
		})
		.onUpdate((event) => {
			translation.value = event.translationY;
			finger.value = event.absoluteY;
			follow();
		})
		.onFinalize(() => {
			if (key.value !== id) return;
			key.value = null;
			scheduleOnRN(drop, slotOrder(positions.value));
		}), [drop, finger, follow, id, key, lift, positions, scroll, startScroll, startY, translation, y]);
	const moving = useAnimatedStyle(() => {
		const held = key.value === id;
		const slot = (positions.value[id] ?? index) * MACHINE_ROW_HEIGHT;
		const top = index * READING_STEP;
		return {
			transform: [{ translateY: held ? y.value - top : withTiming(slot - top, { duration: duration.slow }) }],
			zIndex: held ? 1 : 0,
			elevation: held ? 6 : 0,
			backgroundColor: held ? t.bgElevatedHover : "transparent",
		};
	});
	return (
		<Animated.View style={[styles.row, { top: index * READING_STEP }, moving]}>
			<GestureDetector gesture={pan}>
				<View
					style={styles.grip}
					accessible
					accessibilityLabel={`Reorder ${machine.name}`}
					accessibilityActions={[
						...(index > 0 ? [{ name: "up", label: "Move up" }] : []),
						...(last ? [] : [{ name: "down", label: "Move down" }]),
					]}
					onAccessibilityAction={(event: AccessibilityActionEvent) => onMoveBy(event.nativeEvent.actionName === "up" ? -1 : 1)}
					testID={`machine-grip-${id}`}
				>
					<AppSymbol name="dragHandle" size={iconSize.xl} color={t.textTertiary} />
				</View>
			</GestureDetector>
			<AppSymbol name={machine.icon} size={iconSize.xl} color={t.textSecondary} />
			<View style={styles.text} accessible>
				<Text numberOfLines={1} style={styles.name}>{machine.name}</Text>
				<Text numberOfLines={1} style={[styles.status, machine.offline && styles.offline]}>{machine.status}</Text>
			</View>
			{machine.canForget ? (
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={`Forget ${machine.name}`}
					android_ripple={{ color: t.accentTint, borderless: true, radius: touchTarget / 2 }}
					onPress={onForget}
					style={styles.bin}
					testID={`machine-forget-${id}`}
				>
					<AppSymbol name="delete" size={iconSize.xl} color={t.textSecondary} />
				</Pressable>
			) : null}
		</Animated.View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	rows: { marginHorizontal: -space.md },
	row: { position: "absolute", left: 0, right: 0, height: MACHINE_ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.sm, borderRadius: radius.md },
	grip: { width: touchTarget, height: MACHINE_ROW_HEIGHT, alignItems: "center", justifyContent: "center", marginRight: -space.sm },
	text: { flex: 1, minWidth: 0 },
	name: { ...type.body, color: t.textPrimary },
	status: { ...type.footnote, color: t.textSecondary },
	offline: { color: t.red },
	bin: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
});
