import { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Keyboard, Modal, Pressable, StyleSheet, Text, useWindowDimensions, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import Animated, { Easing, interpolate, runOnJS, useAnimatedStyle, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { DashboardSession } from "../api";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { useReducedMotion } from "../useReducedMotion";
import { Feather } from "../icons";
import { ProjectIcon } from "../ProjectIcon";
import type { ServerConfig } from "../config";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, type } from "../tokens";
import { workerRowIndicator } from "../workerRowMarker";
import { getConversationPage } from "./api";
import { LatticeCometLoader } from "./LatticeCometLoader";
import type { ConversationItem } from "./types";

/*
 * The orchestrator's crew at a glance, as a chat app shows its threads: a
 * small pill over the composer counts the orchestrator's workers, and opens
 * every agent in the project as a card of its conversation, side by side.
 * Swipe between them; tap one to go to it.
 */

/** One agent in the switcher: the project's orchestrator, or one of its workers; `current` is the chat it was opened from. */
export type SwitcherAgent = { id: string; title: string; working: boolean; needsYou?: boolean; orchestrator: boolean; current?: boolean; summary?: string | null };

/**
 * The agents a project's chats switch between: its orchestrator first, then
 * its live workers, those needing you first, then the working, each group
 * newest first. The chat it was opened from is marked current.
 */
export function switcherAgents(orchestrator: { id: string; title: string; working: boolean }, workers: readonly DashboardSession[], titleOf: (worker: DashboardSession) => string, currentId: string = orchestrator.id): SwitcherAgent[] {
	const crew = workers.map((worker) => ({
		id: worker.id,
		title: titleOf(worker),
		working: workerRowIndicator(worker) === "working",
		needsYou: workerRowIndicator(worker) === "attention",
		orchestrator: false,
		summary: worker.summary ?? worker.userPrompt,
		at: worker.lastActivityAt ?? "",
	}));
	// What needs you first, then what is working, each newest first.
	crew.sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || Number(b.working) - Number(a.working) || b.at.localeCompare(a.at));
	return [{ ...orchestrator, orchestrator: true, current: orchestrator.id === currentId }, ...crew.map(({ at: _at, ...agent }) => ({ ...agent, current: agent.id === currentId }))];
}

/**
 * The pill over the composer, in the board's marks: the lattice and how many
 * workers are active (working, or waiting on you), then the quiet ring and how
 * many are idle, each left out at zero, and a chevron up.
 */
export function AgentsPill({ active, idle, onPress }: { active: number; idle: number; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const total = active + idle;
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={[`${total} worker${total === 1 ? "" : "s"}`, active ? `${active} active` : null].filter(Boolean).join(", ")}
			accessibilityHint="Shows every agent in this project"
			hitSlop={space.sm}
			onPress={() => { haptics.select(); onPress(); }}
			style={({ pressed }) => [styles.pill, pressed && styles.pillPressed]}
			testID="agents-pill"
		>
			{active ? (
				<View testID="agents-pill-working" style={styles.pillCountGroup}>
					<LatticeCometLoader color={t.orange} />
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.pillCount}>{active}</Text>
				</View>
			) : null}
			{idle ? (
				<View testID="agents-pill-idle" style={styles.pillCountGroup}>
					<View style={styles.ring} />
					<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.pillCount}>{idle}</Text>
				</View>
			) : null}
			<AppSymbol name="chevronUp" size={iconSize.xs} color={t.textTertiary} weight="semibold" />
		</Pressable>
	);
}

// How much of the screen's width a card takes; its neighbours peek in at the sides.
const CARD_SHARE = 0.72;
const CARD_GAP = space.md;
// Room above and below a card: the header, and the caption under it.
const CAPTION = 44;
// How much larger the cards start, and how they move: out eases to a stop,
// back in is a touch quicker.
const ZOOM_FROM = 1.08;
// Two values, one after the other, so the chat and the cards never show
// through each other. Opening, the veil covers the chat, then the cards come
// in over it, settling from a little larger on iOS's drawer curve; closing,
// the cards go first and the veil clears after them.
const VEIL_IN = { duration: 160, easing: Easing.out(Easing.cubic) };
const CARDS_IN = { duration: 380, easing: Easing.bezier(0.32, 0.72, 0, 1) };
const CARDS_IN_DELAY = 120;
const CARDS_OUT = { duration: 160, easing: Easing.in(Easing.cubic) };
const VEIL_OUT = { duration: 200, easing: Easing.out(Easing.cubic) };
const VEIL_OUT_DELAY = 150;
const PUSH_SETTLE_MS = 420;

export function AgentSwitcher({ visible, title, project, agents, config, onSelect, onClose, onNew }: {
	visible: boolean;
	/** The project, over the cards. */
	title: string;
	/** The project's machine and id, for its icon beside the title. */
	project?: { hostId?: string; id: string };
	agents: readonly SwitcherAgent[];
	config: ServerConfig | null;
	/** A worker's card was chosen: open it. The switcher closes itself over it once it has settled. */
	onSelect(agent: SwitcherAgent): void;
	onClose(): void;
	/** New: a new task in this project. The switcher closes itself over it once it has settled. */
	onNew?(): void;
}) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const { width, height } = useWindowDimensions();
	const cardWidth = Math.round(width * CARD_SHARE);
	const side = (width - cardWidth) / 2;
	const cardHeight = Math.round(Math.min(height * 0.62, cardWidth * 2));
	const [index, setIndex] = useState(0);
	const list = useRef<FlatList<SwitcherAgent>>(null);
	const reduceMotion = useReducedMotion();
	// The zoom: opening, the cards settle out from a little larger as they fade
	// in over the chat; closing or choosing a card, they ease back into it as
	// they fade. The cards never stand in for the chat at full size, where
	// their few lines and the chat's own would not match.
	const veil = useSharedValue(0);
	const cards = useSharedValue(0);
	const [mounted, setMounted] = useState(visible);
	// The zoom starts once iOS has the switcher on screen (the Modal's onShow),
	// not as it is mounted: started there, the zoom ran while the Modal was
	// still being presented, and the switcher appeared already open. Until then
	// it is drawn at the zoom's start, fully clear. Previews load once it has
	// settled, so no fetch or render lands mid-zoom.
	const awaitingLayout = useRef(false);
	const [settled, setSettled] = useState(false);
	const startZoom = () => {
		if (!awaitingLayout.current) return;
		awaitingLayout.current = false;
		requestAnimationFrame(() => {
			veil.value = withTiming(1, VEIL_IN);
			cards.value = withDelay(CARDS_IN_DELAY, withTiming(1, CARDS_IN, (done) => { if (done) runOnJS(setSettled)(true); }));
		});
	};
	useEffect(() => {
		if (visible) {
			Keyboard.dismiss();
			// Opens on the chat it came from.
			const at = Math.max(0, agents.findIndex((agent) => agent.current));
			setIndex(at);
			list.current?.scrollToOffset({ offset: at * (cardWidth + CARD_GAP), animated: false });
			if (reduceMotion) {
				veil.value = 1;
				cards.value = 1;
				setSettled(true);
				setMounted(true);
				return;
			}
			setSettled(false);
			veil.value = 0;
			cards.value = 0;
			awaitingLayout.current = true;
			// Reopened while it was still closing: already on screen.
			if (mounted) startZoom();
			else setMounted(true);
		} else if (mounted) {
			awaitingLayout.current = false;
			if (reduceMotion) {
				veil.value = 0;
				cards.value = 0;
			} else {
				cards.value = withTiming(0, CARDS_OUT);
				veil.value = withDelay(VEIL_OUT_DELAY, withTiming(0, VEIL_OUT, (done) => { if (done) runOnJS(setMounted)(false); }));
			}
			if (reduceMotion) setMounted(false);
		}
	}, [visible]); // eslint-disable-line react-hooks/exhaustive-deps
	/**
	 * A card chosen. This chat's own card closes the switcher back onto it.
	 * Another opens underneath at once, and the switcher fades off it once the
	 * push has settled, so that agent is what it reveals: closing first showed
	 * this chat again before the other slid in over it.
	 */
	const choose = (agent: SwitcherAgent) => {
		haptics.select();
		if (agent.current) { onClose(); return; }
		onSelect(agent);
		setTimeout(onClose, reduceMotion ? 0 : PUSH_SETTLE_MS);
	};
	/** Goes somewhere else under the switcher, then fades off it, as a worker's card does. */
	const leaveTo = (go: () => void) => {
		haptics.select();
		go();
		setTimeout(onClose, reduceMotion ? 0 : PUSH_SETTLE_MS);
	};
	const backdropStyle = useAnimatedStyle(() => ({ opacity: veil.value }));
	const chromeStyle = useAnimatedStyle(() => ({
		opacity: cards.value,
		transform: [{ translateY: interpolate(cards.value, [0, 1], [-8, 0]) }],
	}));
	const cardsStyle = useAnimatedStyle(() => ({
		opacity: cards.value,
		transform: [{ scale: interpolate(cards.value, [0, 1], [ZOOM_FROM, 1]) }],
	}));
	const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
		const next = Math.round(event.nativeEvent.contentOffset.x / (cardWidth + CARD_GAP));
		if (next !== index && next >= 0 && next < agents.length) {
			setIndex(next);
			haptics.detent();
		}
	};
	return (
		<Modal visible={mounted} transparent animationType="none" statusBarTranslucent onRequestClose={onClose} onShow={startZoom}>
			<View style={styles.root} testID="agent-switcher">
				<Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: scheme === "dark" ? t.bgSurface : t.bgElevated }, backdropStyle]} />
				<View style={[styles.backdrop, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
					<Animated.View style={[styles.header, chromeStyle]}>
						<View style={styles.heading} accessible accessibilityRole="header" accessibilityLabel={`${title}, agent ${index + 1} of ${agents.length}`}>
							<View style={styles.titleRow}>
								{project ? <ProjectIcon hostId={project.hostId} projectId={project.id} name={title} size={20} /> : null}
								<Text style={styles.title} numberOfLines={1}>{title}</Text>
							</View>
							<PageDots count={agents.length} index={index} />
						</View>
					</Animated.View>
					<Animated.View style={[styles.cards, cardsStyle]}>
						<FlatList
							ref={list}
							horizontal
							data={agents as SwitcherAgent[]}
							keyExtractor={(agent) => agent.id}
							showsHorizontalScrollIndicator={false}
							snapToInterval={cardWidth + CARD_GAP}
							decelerationRate="fast"
							disableIntervalMomentum
							// Each card carries its share of the gap on both sides, so a snap
							// lands every card dead centre however far along it is.
							contentContainerStyle={{ paddingHorizontal: side - CARD_GAP / 2, alignItems: "center" }}
							getItemLayout={(_data, at) => ({ length: cardWidth + CARD_GAP, offset: (cardWidth + CARD_GAP) * at, index: at })}
							onScroll={onScroll}
							scrollEventThrottle={16}
							initialNumToRender={3}
							windowSize={5}
							renderItem={({ item, index: at }) => (
								<AgentCard agent={item} config={config} near={settled && Math.abs(at - index) <= 1} width={cardWidth} height={cardHeight} onPress={() => choose(item)} />
							)}
						/>
					</Animated.View>
					{/* The cards' own toolbar: close, and New, the one action that stands out. */}
					<Animated.View style={[styles.toolbar, chromeStyle]}>
						<Pressable accessibilityRole="button" accessibilityLabel="Close" accessibilityHint="Returns to this chat" onPress={() => { haptics.select(); onClose(); }} hitSlop={space.xs} style={({ pressed }) => [styles.closeTool, pressed && styles.toolPressed]} testID="agent-switcher-close">
							<AppSymbol name="close" size={iconSize.md} color={t.textPrimary} weight="semibold" />
						</Pressable>
						{onNew ? (
							<Pressable accessibilityRole="button" accessibilityLabel="New task" accessibilityHint="Starts a new task in this project" onPress={() => leaveTo(onNew)} style={({ pressed }) => [styles.newTool, pressed && styles.newToolPressed]} testID="agent-switcher-new">
								<Feather name="edit-3" size={iconSize.md} color={t.bgBase} strokeWidth={2.25} />
								<Text style={styles.newToolLabel}>New</Text>
							</Pressable>
						) : null}
					</Animated.View>
				</View>
			</View>
		</Modal>
	);
}

/** Where the switcher stands among the agents, as a pager's dots under the title. */
function PageDots({ count, index }: { count: number; index: number }) {
	const styles = useThemedStyles(makeStyles);
	if (count < 2) return null;
	return (
		<View style={styles.dots} importantForAccessibility="no-hide-descendants">
			{Array.from({ length: count }, (_, at) => <View key={at} style={[styles.dot, at === index && styles.dotOn]} />)}
		</View>
	);
}

function AgentCard({ agent, config, near, width, height, onPress }: { agent: SwitcherAgent; config: ServerConfig | null; near: boolean; width: number; height: number; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const items = useConversationPreview(config, agent.id, near);
	// The page's colour coming in over the card's top, where older lines are cut off.
	const fade = useMemo(() => `linear-gradient(to bottom, ${t.bgBase}, ${t.bgBase}00)`, [t.bgBase]);
	return (
		<View style={{ width: width + CARD_GAP, paddingHorizontal: CARD_GAP / 2 }}>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={agent.current ? `${agent.title}, this chat` : `${agent.title}${agent.orchestrator ? ", orchestrator" : agent.working ? ", working" : ""}`}
				accessibilityHint={agent.current ? "Returns to this chat" : agent.orchestrator ? "Opens the orchestrator" : "Opens this worker"}
				onPress={onPress}
				style={({ pressed }) => [styles.card, { height }, pressed && styles.cardPressed]}
				testID={`agent-card-${agent.id}`}
			>
				{/* The conversation's latest lines, held to the card's foot as a chat's are. */}
				<View style={styles.preview}>
					{items === undefined ? null : items.length ? items.map((item) => <PreviewItem key={item.id} item={item} />) : (
						<Text style={styles.previewEmpty} numberOfLines={6}>{agent.summary || "No messages yet"}</Text>
					)}
				</View>
				<View pointerEvents="none" style={[styles.previewFade, { experimental_backgroundImage: fade }]} />
			</Pressable>
			<View style={styles.caption}>
				{agent.orchestrator ? <AppSymbol name="chat" size={iconSize.sm} color={t.textTertiary} />
					: agent.needsYou ? <Feather name="alert-circle" size={13} color={t.red} strokeWidth={2.25} />
					: agent.working ? <LatticeCometLoader color={t.orange} />
					: <View style={styles.ring} />}
				<Text style={styles.captionText} numberOfLines={1}>{agent.title}</Text>
			</View>
		</View>
	);
}

function PreviewItem({ item }: { item: ConversationItem }) {
	const styles = useThemedStyles(makeStyles);
	if (item.kind === "activity") return <Text style={styles.activity} numberOfLines={1}>{item.summary}</Text>;
	const text = plainText(item.text);
	if (!text) return null;
	return item.role === "user" ? (
		<View style={styles.bubble}><Text style={styles.bubbleText} numberOfLines={4}>{text}</Text></View>
	) : (
		<Text style={styles.reply} numberOfLines={8}>{text}</Text>
	);
}

/** Markdown read as plain lines: what a card this small can show. */
export function plainText(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, "")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
		.replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, "$2")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

// Each agent's latest lines, kept for the app's life so a card swiped past
// and back never loads twice; read again each time the switcher opens.
const previews = new Map<string, ConversationItem[]>();
const PREVIEW_ITEMS = 8;

/** The last few lines of an agent's conversation, once the card is near the one on show. */
function useConversationPreview(config: ServerConfig | null, sessionId: string, enabled: boolean): ConversationItem[] | undefined {
	const [items, setItems] = useState(() => previews.get(sessionId));
	useEffect(() => {
		if (!enabled || !config) return;
		let live = true;
		getConversationPage(config, sessionId)
			.then((page) => {
				const latest = page.items.filter((item) => item.kind === "message" ? item.text.trim() !== "" : item.summary.trim() !== "").slice(-PREVIEW_ITEMS);
				previews.set(sessionId, latest);
				if (live) setItems(latest);
			})
			// A terminal-mode worker has no conversation to show: its card shows its summary.
			.catch(() => { if (live) setItems((current) => current ?? []); });
		return () => { live = false; };
	}, [config, enabled, sessionId]);
	return items;
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		pill: { flexDirection: "row", alignItems: "center", gap: space.md, height: 32, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: t.bgSurface, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault, shadowColor: "#000", shadowOpacity: 0.08, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 2 },
		pillPressed: { backgroundColor: t.bgElevated },
		pillCountGroup: { flexDirection: "row", alignItems: "center", gap: 5 },
		pillCount: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "500", fontVariant: ["tabular-nums"] },
		root: { flex: 1 },
		backdrop: { flex: 1 },
		header: { flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.md },
		toolbar: { flexDirection: "row", justifyContent: "center", gap: space.md, paddingBottom: space.md },
		// A quiet round close beside New, which carries the page's one strong fill.
		closeTool: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center", backgroundColor: t.bgSurface, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault, shadowColor: "#000", shadowOpacity: 0.08, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 2 },
		toolPressed: { backgroundColor: t.bgElevated },
		newTool: { flexDirection: "row", alignItems: "center", gap: space.xs, height: 48, paddingHorizontal: space.xxl, borderRadius: radius.pill, backgroundColor: t.textPrimary, shadowColor: "#000", shadowOpacity: 0.14, shadowRadius: 10, shadowOffset: { width: 0, height: 3 }, elevation: 3 },
		newToolPressed: { opacity: 0.85 },
		newToolLabel: { ...type.subheadline, fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.bgBase },
		heading: { flex: 1, alignItems: "center", gap: space.xs },
		titleRow: { flexDirection: "row", alignItems: "center", gap: space.xs, maxWidth: "100%" },
		title: { ...type.headline, color: t.textPrimary, flexShrink: 1 },
		dots: { flexDirection: "row", gap: 5 },
		dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: t.textFaint, opacity: 0.45 },
		dotOn: { backgroundColor: t.textSecondary, opacity: 1 },
		cards: { flex: 1, justifyContent: "center", paddingBottom: CAPTION },
		card: { overflow: "hidden", borderRadius: radius.xxl, borderCurve: "continuous", backgroundColor: t.bgBase, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle, shadowColor: "#000", shadowOpacity: 0.12, shadowRadius: 18, shadowOffset: { width: 0, height: 6 }, elevation: 6 },
		cardPressed: { opacity: 0.85 },
		preview: { flex: 1, justifyContent: "flex-end", gap: space.sm, padding: space.md },
		previewFade: { position: "absolute", left: 0, right: 0, top: 0, height: 72 },
		previewEmpty: { ...type.footnote, color: t.textTertiary },
		bubble: { alignSelf: "flex-end", maxWidth: "88%", paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: t.bgElevated },
		bubbleText: { ...type.footnote, color: t.textPrimary },
		reply: { ...type.footnote, color: t.textPrimary },
		activity: { ...type.caption2, color: t.textTertiary },
		caption: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs, height: CAPTION, paddingHorizontal: space.sm },
		captionText: { ...type.subheadline, color: t.textSecondary, flexShrink: 1 },
		ring: { width: 8, height: 8, borderRadius: 4, backgroundColor: t.textFaint },
	});
