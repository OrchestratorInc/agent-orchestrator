import { forwardRef, useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ComponentProps, type Ref } from "react";
import { Platform, StyleSheet } from "react-native";
import { KeyboardChatScrollView } from "react-native-keyboard-controller";
import Animated, {
	runOnJS,
	runOnUI,
	scrollTo,
	useAnimatedReaction,
	useAnimatedRef,
	useAnimatedStyle,
	useDerivedValue,
	useEvent,
	useFrameCallback,
	useSharedValue,
	type AnimatedRef,
	type SharedValue,
} from "react-native-reanimated";
import type { CardGlide } from "./cardGlide";
import type { SentRoomLift } from "./sentRoomLift";
import { useMountedCallback } from "../useMountedCallback";
import { contentEnd, GLIDE_WAIT_MS, glideStep, heldAtEnd, SHRINK_SETTLE_MS, withinEnd } from "./timelineScroll";

type ChatScrollProps = ComponentProps<typeof KeyboardChatScrollView>;
type ScrollHost = Animated.ScrollView;

/**
 * The chat's scroll view with the follow glide's ref beside the list's own.
 * VirtualizedList clones its scroll component with its ref, so a ref given in
 * `renderScrollComponent` would be dropped; this one takes the list's ref and
 * hands the view to both.
 */
export const FollowScrollView = forwardRef(function FollowScrollView(
	{ followRef, lift, keyboardMoving, cardMoving, held, offset = 0, ...props }: Omit<ChatScrollProps, "freeze"> & { followRef: AnimatedRef<ScrollHost>; lift: SentRoomLift; keyboardMoving: SharedValue<boolean>; cardMoving?: SharedValue<boolean>; held: SharedValue<boolean> },
	ref: Ref<ScrollHost>,
) {
	const both = useCallback((view: ScrollHost | null) => {
		followRef(view);
		if (typeof ref === "function") ref(view);
		else if (ref) (ref as { current: ScrollHost | null }).current = view;
	}, [followRef, ref]);
	const covered = useSyncExternalStore(lift.subscribe, lift.covered);
	const notifyInsets = useMountedCallback(props.onContentInsetChange);
	// keyboard-controller reads a new `offset` only on a keyboard event or as a freeze ends, so a change needs a brief freeze.
	const resyncing = useSharedValue(false);
	const freeze = useDerivedValue(() => resyncing.value || held.value || (cardMoving ? cardMoving.value : false), [cardMoving, held]);
	// Must read `resyncing` too: a request made as the last one ends leaves `freeze` unchanged and would never end.
	useAnimatedReaction(() => resyncing.value && freeze.value, (seen) => {
		if (seen) resyncing.value = false;
	});
	const drawn = useRef(covered);
	useEffect(() => {
		if (drawn.current === covered) return;
		drawn.current = covered;
		if (!lift.keyboardOpen()) return;
		runOnUI(() => {
			"worklet";
			// A keyboard on the move settles the room itself as it ends.
			if (keyboardMoving.value) return;
			resyncing.value = true;
		})();
	}, [covered, keyboardMoving, lift, resyncing]);
	return <KeyboardChatScrollView {...props} ref={both} offset={offset + covered} freeze={freeze} onContentInsetChange={props.onContentInsetChange && notifyInsets} />;
});

const SCROLL_EVENTS = ["onScroll", "onScrollBeginDrag", "onScrollEndDrag", "onMomentumScrollBegin", "onMomentumScrollEnd"] as const;
type ScrollEvent = { eventName: string; contentOffset: { y: number }; contentSize: { height: number } };

export type FollowGlide = {
	scrollRef: AnimatedRef<ScrollHost>;
	/** Where the list is, on the UI thread. */
	position: SharedValue<number>;
	/** Whether a finger is on the list, on the UI thread. */
	touching: SharedValue<boolean>;
	/** Glides to the end of content `height` tall (see `contentEnd`); one already under way takes the new end without starting over. */
	glideTo(height: number, shown: number, top: number, reach: number): void;
	/** The list was put at the end of content `height` tall by an instant scroll of ours. */
	place(height: number, shown: number, top: number): void;
	stop(): void;
	/** Whether a glide is moving the list. */
	active(): boolean;
	/** Forces a commit each frame the glide moves (see `commit`). */
	commitStyle: ReturnType<typeof useAnimatedStyle>;
};

/**
 * Follows the end of a conversation that is growing under the reader on the UI
 * thread, so the list moves with each line rather than stepping a line at a
 * time, and keeps one continuous motion however often the end moves: a new
 * target only changes where the glide is heading.
 *
 * It owns the list only while nobody else does. The person's finger stops it
 * on the UI thread in the frame the drag starts (and JS hears of the drag too),
 * and while the keyboard moves the list it waits; the screen asks again once
 * the keyboard settles.
 */
export function useFollowGlide(keyboardMoving: SharedValue<boolean>, onKeyboardTook: () => void): FollowGlide {
	const scrollRef = useAnimatedRef<ScrollHost>();
	const target = useSharedValue(0);
	const shown = useSharedValue(0);
	const top = useSharedValue(0);
	// How tall the list last said its content is.
	const tall = useSharedValue(0);
	// Where the glide has put the list, or where the list was last seen while no glide ran.
	const position = useSharedValue(0);
	const gliding = useSharedValue(false);
	// iOS reports a scroll of ours from inside our `scrollTo`; any other during a glide is the list's own move.
	const stepping = useSharedValue(false);
	const touching = useSharedValue(false);
	const reach = useSharedValue(0);
	const waited = useSharedValue(0);
	// How far a shrink left the list past its end, and when: iOS counts that much twice (see `heldAtEnd`).
	const pulled = useSharedValue({ by: 0, at: 0 });
	// Bumped by every glide asked for, so a glide that came to rest cannot stop the frames of a newer one.
	const ticket = useSharedValue(0);
	const parked = useSharedValue(true);
	const asked = useRef(0);
	const onPark = useMountedCallback(handOff);

	const frames = useFrameCallback((frame) => {
		"worklet";
		// Stopped by a drag, by the screen, or arrived: the frames stop until the next glide.
		const park = (toKeyboard: boolean) => {
			gliding.value = false;
			if (parked.value) return;
			parked.value = true;
			runOnJS(onPark)(ticket.value, toKeyboard);
		};
		if (!gliding.value || touching.value) return park(false);
		// keyboard-controller moves the list with the keys; follow again once they stop.
		if (keyboardMoving.value) return park(true);
		const elapsed = frame.timeSincePreviousFrame ?? 16;
		const next = glideStep(position.value, target.value, elapsed, reach.value);
		if (next === position.value) return park(false);
		stepping.value = true;
		scrollTo(scrollRef, 0, next, false);
		// That scroll said how tall the content really is.
		const allowed = Platform.OS === "ios" ? withinEnd(position.value, next, contentEnd(tall.value, shown.value, top.value)) : next;
		if (allowed !== next) scrollTo(scrollRef, 0, allowed, false);
		stepping.value = false;
		waited.value = allowed === position.value ? waited.value + elapsed : 0;
		position.value = allowed;
		if (waited.value > GLIDE_WAIT_MS) park(false);
	}, false);
	function handOff(endedTicket: number, toKeyboard: boolean) {
		if (endedTicket !== asked.current) return;
		frames.setActive(false);
		if (toKeyboard) onKeyboardTook();
	}

	// The list's own movements, read on the UI thread: where it is, during a
	// glide too when iOS moves it to hold its place, and the person's drag, which
	// ends a glide before its next frame.
	const watch = useEvent<ScrollEvent>((event) => {
		"worklet";
		if (event.eventName.endsWith("onScrollBeginDrag")) {
			touching.value = true;
			gliding.value = false;
		} else if (event.eventName.endsWith("onScrollEndDrag")) touching.value = false;
		const before = tall.value;
		tall.value = event.contentSize.height;
		if (Platform.OS !== "ios") {
			if (!gliding.value) position.value = event.contentOffset.y;
			return;
		}
		if (stepping.value) return;
		const end = contentEnd(event.contentSize.height, shown.value, top.value);
		if (event.contentSize.height !== before) {
			const follows = !touching.value && !keyboardMoving.value && (gliding.value || position.value >= contentEnd(before, shown.value, top.value) - 1);
			pulled.value = { by: follows && event.contentSize.height < before ? Math.max(0, position.value - end) : 0, at: Date.now() };
		}
		position.value = event.contentOffset.y;
		if (gliding.value) target.value = end;
		if (pulled.value.by === 0 || touching.value || keyboardMoving.value || Date.now() - pulled.value.at > SHRINK_SETTLE_MS) return;
		const held = heldAtEnd(event.contentOffset.y, pulled.value.by, end);
		if (held === event.contentOffset.y) return;
		pulled.value = { by: 0, at: 0 };
		position.value = held;
		stepping.value = true;
		scrollTo(scrollRef, 0, held, false);
		stepping.value = false;
	}, SCROLL_EVENTS as unknown as string[]) as unknown as { workletEventHandler?: { registerForEvents(tag: number): void; unregisterFromEvents(tag: number): void } };
	useEffect(() => scrollRef.observe((tag) => {
		const handler = watch.workletEventHandler;
		// Reanimated's own scroll-offset hook registers the same way; should an
		// upgrade move it, the glide loses track of the list and starts from stale
		// offsets, so say so in development rather than fail quietly.
		if (__DEV__ && !handler) console.warn("useFollowGlide: Reanimated no longer exposes workletEventHandler; follow glides cannot track the list's own scrolls.");
		if (!tag || !handler) return;
		handler.registerForEvents(tag as number);
		return () => handler.unregisterFromEvents(tag as number);
	}), [scrollRef, watch]);

	// Reanimated applies a scrollTo from a frame callback with the next commit;
	// a style that changes with every step makes that commit this frame
	// (keyboard-controller's chat scroll view does the same for its own).
	const commitStyle = useAnimatedStyle(() => ({ transform: [{ translateY: position.value }] }));

	return useMemo(() => ({
		scrollRef,
		position,
		touching,
		commitStyle,
		glideTo(height: number, fits: number, rest: number, distance: number) {
			asked.current += 1;
			ticket.value = asked.current;
			parked.value = false;
			target.value = contentEnd(height, fits, rest);
			shown.value = fits;
			top.value = rest;
			waited.value = 0;
			reach.value = distance;
			gliding.value = true;
			frames.setActive(true);
		},
		place(height: number, fits: number, rest: number) {
			gliding.value = false;
			shown.value = fits;
			top.value = rest;
			position.value = contentEnd(height, fits, rest);
		},
		stop() {
			gliding.value = false;
		},
		active() {
			return gliding.value;
		},
	}), [commitStyle, frames, gliding, parked, position, reach, scrollRef, shown, target, ticket, top, touching, waited]);
}

/**
 * Keeps the conversation against a request card while the card changes height.
 * keyboard-controller adds each frame's step to a scroll offset it has not
 * heard back yet, so most of a glide is lost; this one counts from its start.
 * A finger on the conversation takes it for the rest of the glide.
 */
export function useCardFollow({ scrollRef, position, touching }: FollowGlide, { top, range, growth, card }: { top: number; range: SharedValue<number>; growth?: SharedValue<number>; card?: CardGlide }): void {
	const start = useSharedValue<{ offset: number; height: number } | null>(null);
	const taken = useSharedValue(false);
	useAnimatedReaction(() => ({ height: card ? card.height.value : 0, moving: card ? card.moving.value : false }), (next, previous) => {
		if (!previous || !next.moving) {
			start.value = null;
			taken.value = false;
			return;
		}
		if (touching.value) taken.value = true;
		if (taken.value || next.height === previous.height) return;
		const from = start.value ?? { offset: position.value, height: previous.height };
		start.value = from;
		const end = range.value + (growth ? growth.value : 0);
		position.value = Math.max(top, Math.min(from.offset + next.height - from.height, end));
		scrollTo(scrollRef, 0, position.value, false);
	});
}

export const glideStyles = StyleSheet.create({
	commit: { display: "none", position: "absolute" },
});
