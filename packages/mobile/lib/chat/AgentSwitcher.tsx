import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Keyboard, type LayoutChangeEvent, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import Animated, { Easing, runOnJS, runOnUI, scrollTo, useAnimatedRef, useAnimatedScrollHandler, useAnimatedStyle, useSharedValue, withDelay, withTiming, type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";
import type { DashboardSession } from "../api";
import { AgentLogo } from "../AgentLogo";
import { AppSymbol } from "../AppSymbol";
import { CupertinoChevron } from "../cupertinoChevron";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { ProjectIcon } from "../ProjectIcon";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { MachineAvatar } from "../MachineIdentity";
import type { MachineAppearance } from "../machineAppearance";
import { dockRestingInset } from "../session/keyboardInset";
import { font, fontScaleCap, iconSize, prose, radius, space, touchTarget, type } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { workerRowIndicator } from "../workerRowMarker";
import { loadAgentPreviews, primeAgentChat, useAgentPreview, type AgentPreview, type TurnMark } from "./agentPreviews";
import { dropAgentSwitcher, finishAgentSwitcher, onSessionShown, openAgentSwitcher, updateAgentSwitcher, useAgentSwitcherState, warmAgentSwitcher, type AgentSwitcherRequest, type SwitcherAgent } from "./agentSwitcherStore";
import { userMessageSurfaceStyle } from "./chatChrome";
import { LatticeCometLoader } from "./LatticeCometLoader";
import { LatticeActiveContext } from "./latticeActivity";
import type { ConversationItem } from "./types";

/*
 * The orchestrator's crew at a glance, as a phone shows its open apps: a
 * small pill over the composer counts the orchestrator's workers, and opens
 * every agent in the project as a card of its chat, side by side. Each card
 * is that chat in miniature, laid out at the screen's size and scaled down,
 * so the chat it was opened from shrinks into its card and a chosen card
 * grows into its chat. Swipe between them; tap one to go to it.
 */

export type { SwitcherAgent } from "./agentSwitcherStore";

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
		harness: worker.harness,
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

// How long an orchestrator's chat sits open before its crew's cards are read
// ahead and the switcher drawn, hidden: past its own first load, so neither
// competes with it.
const WARM_DELAY_MS = 1_200;

/**
 * An orchestrator chat's switcher: reads its agents' cards ahead and draws the
 * switcher hidden while the chat sits open, keeps it current, and returns what
 * opens it. A chat with no switcher passes null.
 */
export function useAgentSwitcher(request: AgentSwitcherRequest | null): () => void {
	const latest = useRef(request);
	latest.current = request;
	useEffect(() => { if (request) updateAgentSwitcher(request.owner, request); }, [request]);
	const ids = request ? request.agents.map((agent) => agent.id).join("\n") : "";
	const config = request?.config ?? null;
	const machine = request?.machine ?? "";
	useEffect(() => {
		if (!ids) return;
		const timer = setTimeout(() => {
			if (latest.current) warmAgentSwitcher(latest.current);
			void loadAgentPreviews(config, machine, ids.split("\n"));
		}, WARM_DELAY_MS);
		return () => clearTimeout(timer);
	}, [config, ids, machine]);
	const owner = request?.owner;
	useEffect(() => () => { if (owner) dropAgentSwitcher(owner); }, [owner]);
	return useCallback(() => {
		if (!latest.current) return;
		Keyboard.dismiss();
		openAgentSwitcher(latest.current);
	}, []);
}

/** The switcher, drawn over the whole app (the root layout) once a chat has handed it over. */
export function AgentSwitcherLayer() {
	const { request, open } = useAgentSwitcherState();
	return request ? <SwitcherOverlay request={request} open={open} /> : null;
}

// Most of the screen a card takes; its neighbours show at the sides.
const MAX_CARD_SHARE = 0.74;
const CARD_GAP = space.md;
// Room above and below the cards inside their scroller, which clips: the
// light theme's card shadow falls about 32 below a card, and cut at the card's
// edge it drew a hard grey band. Even above and below, so the row's centre,
// which the zoom grows about, stays the card's.
const SHADOW_ROOM = 40;
const HEADER = 52;
const DOTS = 24;
const TOOLBAR = 72;
// Cards beside the one centred sit a little smaller, as they slide in.
const NEIGHBOUR_SHRINK = 0.06;
const PRESS_SHRINK = 0.03;

/*
 * The motion. `zoom` is 1 with a card filling the screen, 0 with the cards in
 * their row, and a little below 0 as the switcher shrinks away. Opening, the
 * chat's card takes the chat's place at once, at full size over a solid
 * backdrop, then settles into the row on iOS's drawer curve; the title and
 * toolbar follow once the cards have mostly landed. Faded in instead, the
 * card and the chat showed through each other, a step apart, for the first
 * frames of the zoom. Choosing a card grows it back to full size and the chat
 * underneath takes its place.
 */
const ZOOM_OUT = { duration: 420, easing: Easing.bezier(0.32, 0.72, 0, 1) };
const ZOOM_IN = { duration: 340, easing: Easing.bezier(0.32, 0.72, 0, 1) };
const CHROME_IN = { duration: 220, easing: Easing.out(Easing.cubic) };
const CHROME_IN_DELAY = 180;
const CHROME_OUT = { duration: 120, easing: Easing.in(Easing.quad) };
const REVEAL = { duration: 200, easing: Easing.out(Easing.quad) };
const SHRINK_AWAY = { duration: 200, easing: Easing.in(Easing.cubic) };
const FADE_AWAY = { duration: 200, easing: Easing.in(Easing.quad) };
const REDUCED = { duration: 150, easing: Easing.out(Easing.quad) };
// How long a chosen chat may take to draw before the switcher lifts off it anyway.
const SHOWN_FALLBACK_MS = 1_500;

type Geometry = { scale: number; cardWidth: number; cardHeight: number; step: number; side: number; cardTop: number; lift: number };

/** Where the cards sit: the screen's shape scaled down into the room between the title and the dots. */
function switcherGeometry(width: number, height: number, insets: EdgeInsets): Geometry {
	const top = insets.top + HEADER;
	const bottom = insets.bottom + TOOLBAR + DOTS;
	const room = height - top - bottom - space.md * 2;
	const cardWidth = Math.round(width * Math.min(MAX_CARD_SHARE, room / height));
	const scale = cardWidth / width;
	const cardHeight = height * scale;
	const cardTop = top + (height - top - bottom - cardHeight) / 2;
	// How far the card's centre sits from the screen's: what a zoom to full size closes.
	const lift = height / 2 - (cardTop + cardHeight / 2);
	return { scale, cardWidth, cardHeight, step: cardWidth + CARD_GAP, side: (width - cardWidth - CARD_GAP) / 2, cardTop, lift };
}

function currentIndex(agents: readonly SwitcherAgent[]) {
	return Math.max(0, agents.findIndex((agent) => agent.current));
}

/** The same agent object while nothing on its card changed, so a poll that rebuilt the list redraws no card. */
function useSteadyAgents(agents: readonly SwitcherAgent[]): readonly SwitcherAgent[] {
	const kept = useRef(new Map<string, SwitcherAgent>());
	return useMemo(() => {
		const next = new Map<string, SwitcherAgent>();
		const steady = agents.map((agent) => {
			const before = kept.current.get(agent.id);
			const same = before && (Object.keys(agent) as (keyof SwitcherAgent)[]).every((key) => before[key] === agent[key]) && Object.keys(before).length === Object.keys(agent).length;
			const chosen = same ? before : agent;
			next.set(agent.id, chosen);
			return chosen;
		});
		kept.current = next;
		return steady;
	}, [agents]);
}

function SwitcherOverlay({ request, open }: { request: AgentSwitcherRequest; open: boolean }) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	// Its own frame, the area the chat draws in: the window can be shorter on
	// Android, edge to edge, and a card sized from it would not line up with
	// the chat it stands in for.
	const window = useWindowDimensions();
	const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
	const width = frame?.width ?? window.width;
	const height = frame?.height ?? window.height;
	const onFrame = useCallback((event: LayoutChangeEvent) => {
		const { width: w, height: h } = event.nativeEvent.layout;
		setFrame((was) => (was && was.width === w && was.height === h ? was : { width: w, height: h }));
	}, []);
	const reduceMotion = useReducedMotion();
	const { machine, config } = request;
	const agents = useSteadyAgents(request.agents);
	const geometry = useMemo(() => switcherGeometry(width, height, insets), [width, height, insets]);
	const { scale, cardHeight, step, side, cardTop, lift } = geometry;
	const [index, setIndex] = useState(() => currentIndex(agents));
	const [leaving, setLeaving] = useState(false);
	const [settled, setSettled] = useState(false);
	const scroller = useAnimatedRef<Animated.ScrollView>();
	const scrollX = useSharedValue(currentIndex(agents) * step);
	const shownIndex = useSharedValue(currentIndex(agents));
	const zoom = useSharedValue(1);
	const focusX = useSharedValue(0);
	const cards = useSharedValue(0);
	const backdrop = useSharedValue(0);
	const chrome = useSharedValue(0);
	const leavingRef = useRef(false);
	const cleanup = useRef<(() => void)[]>([]);
	const openedAt = useRef(currentIndex(agents));

	useEffect(() => () => { for (const undo of cleanup.current) undo(); }, []);

	// Put back while hidden, so opening commits nothing but `open` itself.
	useEffect(() => {
		if (open) return;
		setLeaving(false);
		setSettled(false);
	}, [open]);

	// Each opening starts on the chat it came from, in full, and plays in once
	// the UI thread has a frame for it.
	useEffect(() => {
		if (!open) return;
		const at = currentIndex(agents);
		openedAt.current = at;
		leavingRef.current = false;
		setLeaving(false);
		setSettled(false);
		setIndex(at);
		const settle = () => setSettled(true);
		const x = at * step;
		const reduce = reduceMotion;
		runOnUI(() => {
			"worklet";
			scrollTo(scroller, x, 0, false);
			scrollX.value = x;
			shownIndex.value = at;
			focusX.value = 0;
			zoom.value = reduce ? 0 : 1;
			// At full size the card covers the chat exactly: it and the backdrop
			// behind it are on screen whole from the first frame.
			cards.value = reduce ? 0 : 1;
			backdrop.value = reduce ? 0 : 1;
			chrome.value = 0;
			requestAnimationFrame(() => {
				if (reduce) {
					cards.value = withTiming(1, REDUCED);
					chrome.value = withTiming(1, REDUCED);
					backdrop.value = withTiming(1, REDUCED, (done) => { if (done) runOnJS(settle)(); });
					return;
				}
				zoom.value = withTiming(0, ZOOM_OUT, (done) => { if (done) runOnJS(settle)(); });
				chrome.value = withDelay(CHROME_IN_DELAY, withTiming(1, CHROME_IN));
			});
		})();
	}, [open]); // eslint-disable-line react-hooks/exhaustive-deps

	// Each card's latest lines again once it has landed (most were read ahead):
	// the one on show first, then outwards from it.
	useEffect(() => {
		if (!settled) return;
		const from = openedAt.current;
		const order = agents.map((agent, at) => ({ id: agent.id, away: Math.abs(at - from) })).sort((a, b) => a.away - b.away).map((agent) => agent.id);
		void loadAgentPreviews(config, machine, order);
	}, [settled]); // eslint-disable-line react-hooks/exhaustive-deps

	const leave = () => {
		if (leavingRef.current || !open) return false;
		leavingRef.current = true;
		setLeaving(true);
		return true;
	};
	/** Off the screen with no card to grow into: everything shrinks a little as it fades. */
	const fadeAway = () => {
		chrome.value = withTiming(0, CHROME_OUT);
		if (reduceMotion) {
			cards.value = withTiming(0, REDUCED);
			backdrop.value = withTiming(0, REDUCED, (done) => { if (done) runOnJS(finishAgentSwitcher)(); });
			return;
		}
		zoom.value = withTiming(-0.1, SHRINK_AWAY);
		cards.value = withTiming(0, FADE_AWAY);
		backdrop.value = withTiming(0, FADE_AWAY, (done) => { if (done) runOnJS(finishAgentSwitcher)(); });
	};
	/**
	 * A card at full size, over its own chat: it fades off, and the chat is what
	 * it was. The card hides the backdrop whole by now; faded with it, the
	 * backdrop greyed the chat through the card's fade. With Reduce Motion the
	 * card never grew, so the backdrop still fades with it.
	 */
	const reveal = () => {
		backdrop.value = reduceMotion ? withTiming(0, REVEAL) : 0;
		cards.value = withTiming(0, REVEAL, (done) => { if (done) runOnJS(finishAgentSwitcher)(); });
	};
	/** Grows the card at `at` from wherever it sits in the row to fill the screen. */
	const zoomInto = (at: number, then: () => void) => {
		focusX.value = at * step - scrollX.value;
		chrome.value = withTiming(0, CHROME_OUT);
		if (reduceMotion) { then(); return; }
		zoom.value = withTiming(1, ZOOM_IN, (done) => { if (done) runOnJS(then)(); });
	};

	/** Back to this chat: its card grows back into it when it is on show or beside it, else everything fades. */
	const close = () => {
		if (!leave()) return;
		const at = agents.findIndex((agent) => agent.current);
		if (reduceMotion || at < 0 || Math.abs(at * step - scrollX.value) > step * 1.05) fadeAway();
		else zoomInto(at, reveal);
	};

	/**
	 * A card chosen. This chat's own grows back into it. Another grows to fill
	 * the screen while its chat opens underneath, seeded with the lines the card
	 * showed, and fades off it once that chat has drawn: the switcher never
	 * shows this chat again, or a chat still loading.
	 */
	const choose = (agent: SwitcherAgent, at: number) => {
		haptics.select();
		if (agent.current) { close(); return; }
		if (!leave()) return;
		primeAgentChat(machine, agent.id);
		let grown = false;
		let drawn = false;
		let lifted = false;
		const liftOff = () => {
			if (lifted || !grown || !drawn) return;
			lifted = true;
			stopListening();
			clearTimeout(fallback);
			reveal();
		};
		const stopListening = onSessionShown((id) => {
			if (id !== agent.id || drawn) return;
			// Past its first frame, not just its commit.
			requestAnimationFrame(() => requestAnimationFrame(() => { drawn = true; liftOff(); }));
		});
		const fallback = setTimeout(() => { drawn = true; liftOff(); }, SHOWN_FALLBACK_MS);
		cleanup.current.push(stopListening, () => clearTimeout(fallback));
		zoomInto(at, () => { grown = true; liftOff(); });
		request.onSelect(agent);
	};
	const startNew = () => {
		const onNew = request.onNew;
		if (!onNew || !leave()) return;
		haptics.select();
		onNew();
		fadeAway();
	};
	const actions = useRef({ close, choose });
	actions.current = { close, choose };
	const onChoose = useCallback((agent: SwitcherAgent, at: number) => actions.current.choose(agent, at), []);

	useEffect(() => {
		if (!open) return;
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => { actions.current.close(); return true; });
		return () => subscription.remove();
	}, [open]);

	const count = agents.length;
	const onIndex = useCallback((next: number) => {
		setIndex(next);
		haptics.detent();
	}, []);
	const onScroll = useAnimatedScrollHandler({
		onScroll: (event) => {
			scrollX.value = event.contentOffset.x;
			const next = Math.max(0, Math.min(count - 1, Math.round(event.contentOffset.x / step)));
			if (next !== shownIndex.value) {
				shownIndex.value = next;
				runOnJS(onIndex)(next);
			}
		},
	});

	const backdropStyle = useAnimatedStyle(() => ({ opacity: backdrop.value }));
	const chromeStyle = useAnimatedStyle(() => ({ opacity: chrome.value }));
	// The row grows about the card's centre to 1/scale, which fills the screen
	// with the focused card, and moves that card's centre onto the screen's.
	const rowStyle = useAnimatedStyle(() => {
		const z = zoom.value;
		const grow = 1 + (1 / scale - 1) * z;
		const toward = Math.max(0, z);
		return {
			opacity: cards.value,
			transform: [{ translateX: -grow * focusX.value * toward }, { translateY: lift * toward }, { scale: grow }],
		};
	});

	const screen = useMemo(() => ({ width, height, insets }), [width, height, insets]);
	// The orchestrator's chat carries the agents pill over its composer; its card does too.
	const crewActive = agents.filter((agent) => !agent.orchestrator && (agent.needsYou || agent.working)).length;
	const crewIdle = agents.length - 1 - crewActive;
	const backdropColor = scheme === "dark" ? t.bgSurface : t.bgElevatedHover;
	const subtitleOf = (agent: SwitcherAgent) => agent.orchestrator ? request.hostName ?? request.title : request.title;
	return (
		<View
			style={StyleSheet.absoluteFill}
			onLayout={onFrame}
			// Opening and leaving only change its touch and accessibility props; let
			// go, the view would be flattened away on open and back on leaving, and
			// every card under it re-hung and redrawn in the first frame of the motion.
			collapsable={false}
			pointerEvents={open && !leaving ? "auto" : "none"}
			importantForAccessibility={open ? "auto" : "no-hide-descendants"}
			accessibilityElementsHidden={!open}
			accessibilityViewIsModal={open}
			testID="agent-switcher"
		>
			<Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: backdropColor }, backdropStyle]} />
			{/* The title and toolbar sit under the cards, which grow over them into a chat. */}
			<Animated.View style={[styles.header, { top: insets.top, height: HEADER }, chromeStyle]}>
				<View style={styles.titleRow} accessible accessibilityRole="header" accessibilityLabel={`${request.title}, agent ${index + 1} of ${count}`}>
					{request.project ? <ProjectIcon hostId={request.project.hostId} projectId={request.project.id} name={request.title} size={22} /> : null}
					<Text style={styles.title} numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.title}>{request.title}</Text>
				</View>
			</Animated.View>
			<Animated.View style={[styles.bottom, { paddingBottom: insets.bottom }, chromeStyle]} pointerEvents="box-none">
				<PageDots count={count} scrollX={scrollX} step={step} />
				{/* The cards' own toolbar: close, and New, the one action that stands out. */}
				<View style={styles.toolbar}>
					<Pressable accessibilityRole="button" accessibilityLabel="Close" accessibilityHint="Returns to this chat" onPress={() => { haptics.select(); close(); }} hitSlop={space.xs} style={({ pressed }) => [styles.closeTool, pressed && styles.toolPressed]} testID="agent-switcher-close">
						<AppSymbol name="close" size={iconSize.md} color={t.textPrimary} weight="semibold" />
					</Pressable>
					{request.onNew ? (
						<Pressable accessibilityRole="button" accessibilityLabel="New task" accessibilityHint="Starts a new task in this project" onPress={startNew} style={({ pressed }) => [styles.newTool, pressed && styles.newToolPressed]} testID="agent-switcher-new">
							<Feather name="edit-3" size={iconSize.md} color={t.bgBase} strokeWidth={2.25} />
							<Text style={styles.newToolLabel} maxFontSizeMultiplier={fontScaleCap.chrome}>New</Text>
						</Pressable>
					) : null}
				</View>
			</Animated.View>
			{/* Drawn hidden ahead of the tap: its loaders stay still until it opens.
			    Faded as one picture (needsOffscreenAlphaCompositing, used only below
			    full opacity): faded layer by layer, a card's white grounds showed
			    through its dark mic and text halfway off the chat. */}
			<LatticeActiveContext.Provider value={open}>
				<Animated.View style={[styles.row, { top: cardTop - SHADOW_ROOM, height: cardHeight + SHADOW_ROOM * 2 }, rowStyle]} needsOffscreenAlphaCompositing>
					<Animated.ScrollView
						ref={scroller}
						horizontal
						contentOffset={{ x: openedAt.current * step, y: 0 }}
						showsHorizontalScrollIndicator={false}
						snapToInterval={step}
						decelerationRate="fast"
						disableIntervalMomentum
						onScroll={onScroll}
						scrollEventThrottle={16}
						contentContainerStyle={{ paddingHorizontal: side, paddingVertical: SHADOW_ROOM }}
					>
						{agents.map((agent, at) => (
							<AgentCard
								key={agent.id}
								agent={agent}
								at={at}
								near={Math.abs(at - index) <= 2}
								geometry={geometry}
								screen={screen}
								machine={machine}
								project={request.project}
								subtitle={subtitleOf(agent)}
								hostAppearance={agent.orchestrator ? request.hostAppearance : undefined}
								crew={agent.orchestrator ? `${crewActive}/${crewIdle}` : undefined}
								scrollX={scrollX}
								zoom={zoom}
								onChoose={onChoose}
							/>
						))}
					</Animated.ScrollView>
				</Animated.View>
			</LatticeActiveContext.Provider>
		</View>
	);
}

// Past this many the dots would run off the row; the title's count says where you are.
const MAX_DOTS = 12;

/** Where the switcher stands among the agents, as a pager's dots, following the swipe. */
function PageDots({ count, scrollX, step }: { count: number; scrollX: SharedValue<number>; step: number }) {
	const styles = useThemedStyles(makeStyles);
	if (count < 2 || count > MAX_DOTS) return <View style={styles.dots} />;
	return (
		<View style={styles.dots} importantForAccessibility="no-hide-descendants">
			{Array.from({ length: count }, (_, at) => <PageDot key={at} at={at} scrollX={scrollX} step={step} />)}
		</View>
	);
}

function PageDot({ at, scrollX, step }: { at: number; scrollX: SharedValue<number>; step: number }) {
	const styles = useThemedStyles(makeStyles);
	const style = useAnimatedStyle(() => {
		const near = 1 - Math.min(1, Math.abs(scrollX.value / step - at));
		return { opacity: 0.3 + 0.7 * near, transform: [{ scale: 0.8 + 0.2 * near }] };
	});
	return <Animated.View style={[styles.dot, style]} />;
}

type Screen = { width: number; height: number; insets: EdgeInsets };

const AgentCard = memo(function AgentCard({ agent, at, near, geometry, screen, machine, project, subtitle, hostAppearance, crew, scrollX, zoom, onChoose }: {
	agent: SwitcherAgent;
	at: number;
	/** Within a couple of cards of the one on show: drawn in full, the rest as outlines until swiped near. */
	near: boolean;
	geometry: Geometry;
	screen: Screen;
	machine: string;
	project?: { hostId?: string; id: string };
	subtitle: string;
	/** The orchestrator's machine glyph, before its name. */
	hostAppearance?: MachineAppearance;
	/** The orchestrator's crew as its pill counts it, active/idle. */
	crew?: string;
	scrollX: SharedValue<number>;
	zoom: SharedValue<number>;
	onChoose(agent: SwitcherAgent, at: number): void;
}) {
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	const preview = useAgentPreview(machine, agent.id);
	const pressed = useSharedValue(0);
	const { cardWidth, cardHeight, scale, step } = geometry;
	const style = useAnimatedStyle(() => {
		const away = Math.min(1, Math.abs(scrollX.value - at * step) / step);
		// No smaller beside the one on show once a card is growing to fill the screen.
		const resting = 1 - Math.max(0, Math.min(1, zoom.value));
		return { transform: [{ scale: 1 - NEIGHBOUR_SHRINK * away * resting - PRESS_SHRINK * pressed.value }] };
	});
	return (
		<View style={{ width: cardWidth + CARD_GAP, alignItems: "center" }}>
			<Animated.View style={style}>
				<Pressable
					accessibilityRole="button"
					accessibilityLabel={agent.current ? `${agent.title}, this chat` : `${agent.title}${agent.orchestrator ? ", orchestrator" : agent.needsYou ? ", needs you" : agent.working ? ", working" : ""}`}
					accessibilityHint={agent.current ? "Returns to this chat" : agent.orchestrator ? "Opens the orchestrator" : "Opens this worker"}
					onPressIn={() => { pressed.value = withTiming(1, { duration: 90, easing: Easing.out(Easing.quad) }); }}
					onPressOut={() => { pressed.value = withTiming(0, { duration: 160, easing: Easing.out(Easing.quad) }); }}
					onPress={() => onChoose(agent, at)}
					style={[styles.card, scheme === "dark" ? styles.cardDark : styles.cardLight, { width: cardWidth, height: cardHeight }]}
					testID={`agent-card-${agent.id}`}
				>
					{/* The chat at the screen's own size, scaled down about the card's centre. */}
					<View
						pointerEvents="none"
						style={{ position: "absolute", width: screen.width, height: screen.height, left: (cardWidth - screen.width) / 2, top: (cardHeight - screen.height) / 2, transform: [{ scale }] }}
					>
						<Miniature agent={agent} preview={near ? preview : undefined} screen={screen} project={project} subtitle={subtitle} hostAppearance={hostAppearance} crew={crew} />
					</View>
				</Pressable>
			</Animated.View>
		</View>
	);
});

/**
 * An agent's chat as its page draws it, at full size: the header's title
 * capsule and menu, the latest messages from the top (the newest kept in view
 * when they run past the composer), and the composer.
 */
const Miniature = memo(function Miniature({ agent, preview, screen, project, subtitle, hostAppearance, crew }: { agent: SwitcherAgent; preview?: AgentPreview; screen: Screen; project?: { hostId?: string; id: string }; subtitle: string; hostAppearance?: MachineAppearance; crew?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const stateColor = agent.needsYou ? t.amber : agent.working ? t.orange : t.green;
	return (
		<View style={[styles.mini, { width: screen.width, height: screen.height, paddingTop: screen.insets.top }]}>
			<View style={styles.miniBar}>
				<View style={styles.miniCapsule}>
					<View style={styles.miniBack}><CupertinoChevron color={t.textPrimary} size={iconSize.lg} /></View>
					{agent.orchestrator && project ? <ProjectIcon hostId={project.hostId} projectId={project.id} name={agent.title} size={22} /> : <AgentLogo harness={agent.harness} size={22} />}
					<View style={styles.miniTitleCopy}>
						<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.title} style={styles.miniTitle}>{agent.title}</Text>
						<View style={styles.miniSubtitleRow}>
							<View style={[styles.miniStateDot, { backgroundColor: stateColor }]} />
							{hostAppearance ? <MachineAvatar appearance={hostAppearance} size={12} color={t.textTertiary} /> : null}
							<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.miniSubtitle}>{subtitle}</Text>
						</View>
					</View>
				</View>
				<View style={styles.miniMenu}><AppSymbol name="more" size={iconSize.lg} color={t.textPrimary} /></View>
			</View>
			<View style={styles.miniTranscript}>
				<View style={styles.miniLines}>
					{preview === undefined ? <MiniatureLoading /> : preview.items.length ? preview.items.map((item) => <MiniatureItem key={item.id} item={item} mark={preview.marks[item.id]} />) : agent.summary ? (
						<View style={styles.miniUserRow}><View style={styles.miniBubble}><Text style={styles.miniUserText} numberOfLines={10}>{agent.summary}</Text></View></View>
					) : null}
				</View>
				<View style={styles.miniSpacer} />
			</View>
			{crew ? <View style={styles.miniPillRow}><AgentsPill active={Number(crew.split("/")[0])} idle={Number(crew.split("/")[1])} onPress={noop} /></View> : null}
			<View style={[styles.miniComposer, { marginBottom: dockRestingInset(screen.insets.bottom) }]}>
				<View style={styles.miniAttach}><AppSymbol name="add" size={iconSize.lg} color={t.textSecondary} /></View>
				<Text style={styles.miniPlaceholder} numberOfLines={1}>Message this worker…</Text>
				<View style={styles.miniMic}><AppSymbol name="mic" size={iconSize.md} color={t.bgBase} /></View>
			</View>
		</View>
	);
});

const noop = () => {};

/** Before a card's lines arrive: the shapes of a prompt and a reply, still. */
function MiniatureLoading() {
	const styles = useThemedStyles(makeStyles);
	return (
		<>
			<View style={styles.miniUserRow}><View style={[styles.miniBubble, styles.miniGhostBubble]} /></View>
			<View style={styles.miniAssistantRow}>
				<View style={[styles.miniGhostLine, { width: "92%" }]} />
				<View style={[styles.miniGhostLine, { width: "84%" }]} />
				<View style={[styles.miniGhostLine, { width: "56%" }]} />
			</View>
		</>
	);
}

function MiniatureItem({ item, mark }: { item: ConversationItem; mark?: TurnMark }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	if (item.kind === "activity") {
		return (
			<View style={styles.miniActivity}>
				<LatticeCometLoader color={t.orange} />
				<Text style={styles.miniActivityText} numberOfLines={1}>{item.summary}</Text>
			</View>
		);
	}
	const text = messageTail(plainText(item.text));
	if (!text) return null;
	return item.role === "user" ? (
		<>
			<View style={styles.miniUserRow}><View style={styles.miniBubble}><Text style={styles.miniUserText}>{text}</Text></View></View>
			{mark?.status ? <View style={styles.miniStatusRow}><Text style={styles.miniStatus} numberOfLines={1}>{mark.status}</Text></View> : null}
		</>
	) : (
		<>
			<View style={styles.miniAssistantRow}><Text style={styles.miniProse}>{text}</Text></View>
			{mark?.time ? (
				<View style={styles.miniTimeRow}>
					<View style={styles.miniCopy}><Feather name="copy" size={iconSize.sm} color={t.textTertiary} /></View>
					<Text style={styles.miniTime}>{mark.time}</Text>
				</View>
			) : null}
		</>
	);
}

// About a screen of prose: past it, only a message's end could show anyway.
const TAIL_CHARS = 1_200;

/**
 * A message's end, as the chat shows it scrolled to the newest line: a long
 * reply's opening lines sit above the screen there, so a card shows its last
 * lines, not its first.
 */
function messageTail(text: string): string {
	if (text.length <= TAIL_CHARS) return text;
	const cut = text.slice(-TAIL_CHARS);
	return `…${cut.slice(Math.max(0, cut.search(/\s/)) + 1)}`;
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

// The chat's own metrics (HeaderPill, ChatTimeline, the composer), so a card
// at full size lines up with the chat it stands for.
const BAR_PILL = 44;
// The agents pill's lift. A box shadow, not Android's elevation: an elevation
// shadow ignores its ancestors' opacity, so on a card fading off the chat the
// pill's shadow stayed whole, a grey pill over the chat's, until the very end.
const PILL_SHADOW = "0px 1px 3px rgba(0, 0, 0, 0.12), 0px 4px 12px rgba(0, 0, 0, 0.08)";
// The chat's resting composer: a touch target inside the pill's inset
// (composerStyles' COMPOSER_HEIGHT), under the dock's top padding.
const COMPOSER = touchTarget + space.xs * 2;
const COMPOSER_BUTTON = 34;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		pill: { flexDirection: "row", alignItems: "center", gap: space.md, height: 32, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: t.bgSurface, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault, boxShadow: PILL_SHADOW },
		pillPressed: { backgroundColor: t.bgElevated },
		pillCountGroup: { flexDirection: "row", alignItems: "center", gap: 5 },
		pillCount: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "500", fontVariant: ["tabular-nums"] },
		ring: { width: 8, height: 8, borderRadius: 4, backgroundColor: t.textFaint },
		header: { position: "absolute", left: 0, right: 0, alignItems: "center", justifyContent: "center", paddingHorizontal: space.xl },
		titleRow: { flexDirection: "row", alignItems: "center", gap: space.sm, maxWidth: "100%" },
		title: { ...type.headline, fontFamily: font.semibold, fontWeight: "600", color: t.textPrimary, flexShrink: 1 },
		row: { position: "absolute", left: 0, right: 0 },
		// A screen in the hand: the page's own colour, the screen's rounded
		// corners, and a soft lift off the backdrop in light mode; dark mode's
		// shadow would not show, so a hairline edges it instead.
		card: {
			overflow: "hidden",
			borderRadius: radius.xxl,
			borderCurve: "continuous",
			backgroundColor: t.bgBase,
			borderWidth: rowDividerWidth,
		},
		cardLight: { borderColor: t.borderSubtle, boxShadow: "0px 1px 2px rgba(0,0,0,0.05), 0px 10px 28px -6px rgba(0,0,0,0.16)" },
		cardDark: { borderColor: t.borderDefault },
		bottom: { position: "absolute", left: 0, right: 0, bottom: 0, alignItems: "center" },
		dots: { height: DOTS, flexDirection: "row", alignItems: "center", gap: 6 },
		dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: t.textSecondary },
		toolbar: { height: TOOLBAR, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.md },
		// A quiet round close beside New, which carries the page's one strong fill.
		closeTool: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center", backgroundColor: t.bgSurface, borderWidth: rowDividerWidth, borderColor: t.borderDefault },
		toolPressed: { backgroundColor: t.bgElevated },
		newTool: { flexDirection: "row", alignItems: "center", gap: space.xs, height: 48, paddingHorizontal: space.xxl, borderRadius: radius.pill, backgroundColor: t.textPrimary },
		newToolPressed: { opacity: 0.85 },
		newToolLabel: { ...type.subheadline, fontFamily: font.semibold, fontWeight: "600", color: t.bgBase },
		mini: { backgroundColor: t.bgBase },
		miniBar: { height: BAR_PILL, marginTop: space.xs, marginHorizontal: space.lg, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
		miniCapsule: { height: BAR_PILL, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space.sm, paddingStart: space.xxs, paddingEnd: space.lg, marginEnd: space.sm, borderRadius: radius.pill, backgroundColor: t.bgSurface, borderWidth: rowDividerWidth, borderColor: t.borderDefault },
		miniBack: { width: BAR_PILL - space.xs, height: BAR_PILL - space.xs, alignItems: "center", justifyContent: "center", marginEnd: -space.xs },
		miniTitleCopy: { flexShrink: 1, minWidth: 0 },
		miniTitle: { fontFamily: font.semibold, color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "600" },
		miniSubtitleRow: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: type.footnote.lineHeight },
		miniStateDot: { width: 7, height: 7, borderRadius: 2.2 },
		miniSubtitle: { fontFamily: font.regular, flexShrink: 1, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		miniMenu: { width: BAR_PILL, height: BAR_PILL, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.bgSurface, borderWidth: rowDividerWidth, borderColor: t.borderDefault },
		// Lines from the top, as the chat lays them out, the spacer under them
		// taking what is left; past the composer there is none left, the column
		// overflows upward, and the newest stay in view.
		miniTranscript: { flex: 1, overflow: "hidden", justifyContent: "flex-end" },
		miniLines: { flexShrink: 0, paddingHorizontal: space.xl, paddingTop: space.md + space.xs, paddingBottom: space.lg },
		miniSpacer: { flexGrow: 1, flexShrink: 1, flexBasis: 0 },
		miniUserRow: { alignItems: "flex-end", paddingTop: space.md, paddingBottom: space.xs },
		miniBubble: { maxWidth: "88%", backgroundColor: userMessageSurfaceStyle(t).backgroundColor, borderRadius: radius.xl, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md },
		miniUserText: { fontFamily: font.regular, color: userMessageSurfaceStyle(t).foregroundColor, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		miniAssistantRow: { paddingTop: space.sm, paddingBottom: space.xs, gap: space.sm },
		miniStatusRow: { minHeight: 44, justifyContent: "center", paddingVertical: space.xs, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderDefault },
		miniStatus: { fontFamily: font.medium, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
		miniTimeRow: { height: 28, flexDirection: "row", alignItems: "center", gap: space.xxs },
		miniCopy: { width: 28, height: 28, alignItems: "center", justifyContent: "center", marginLeft: -(28 - iconSize.sm) / 2 },
		miniTime: { fontFamily: font.regular, paddingHorizontal: space.xs, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontVariant: ["tabular-nums"] },
		miniProse: { ...prose, color: t.textPrimary },
		miniActivity: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm },
		miniActivityText: { ...type.footnote, color: t.textTertiary, flexShrink: 1 },
		miniGhostBubble: { width: "62%", height: 64 },
		miniGhostLine: { height: 14, borderRadius: 7, backgroundColor: t.bgElevated },
		miniPillRow: { alignItems: "center", paddingBottom: space.sm },
		miniComposer: { height: COMPOSER, marginTop: space.xs, marginHorizontal: space.sm, flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md, borderRadius: radius.pill, backgroundColor: t.bgSurface, borderWidth: rowDividerWidth, borderColor: t.borderDefault },
		miniAttach: { width: COMPOSER_BUTTON, height: COMPOSER_BUTTON, borderRadius: COMPOSER_BUTTON / 2, alignItems: "center", justifyContent: "center", backgroundColor: t.bgElevated },
		// The composer field's own type (composerStyles' input), so the line lands on the chat's.
		miniPlaceholder: { fontFamily: font.regular, fontSize: type.subheadline.fontSize, flex: 1, color: t.textFaint },
		miniMic: { width: COMPOSER_BUTTON, height: COMPOSER_BUTTON, borderRadius: COMPOSER_BUTTON / 2, alignItems: "center", justifyContent: "center", backgroundColor: t.textPrimary },
	});
