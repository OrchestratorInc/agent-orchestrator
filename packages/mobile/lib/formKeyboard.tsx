import { Host } from "@expo/ui/jetpack-compose";
import { useCallback, useContext, useEffect, useMemo, useRef, type ComponentProps } from "react";
import { findNodeHandle, ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewInstance, type ScrollViewProps, type ViewInstance } from "react-native";
import { KeyboardControllerNative, useKeyboardState, useWindowDimensions } from "react-native-keyboard-controller";
import { RevealFieldContext, RevealHostContext, type RevealHost } from "./formReveal";
import { space } from "./tokens";

// Android: a form page's scroll view that keeps the focused field above the
// keyboard. The keyboard controller keeps the window from resizing for the
// keyboard, and its own avoiding views only follow React Native's text
// inputs; a form's fields are Compose fields inside Hosts, which the scroll
// view never hears about. Padding the page for the keyboard left a field low
// on the page under the keys (the new project's Name, at the end).

/** Room kept between the focused field's section and the keyboard. */
const KEYBOARD_CLEARANCE = space.lg;

/**
 * Fresh measurements, a frame apart, while the page keeps scrolling under
 * them: enough to outlast an animated scroll, not to chase the user's drag.
 */
const MAX_REMEASURES = 20;

/**
 * The scroll view for a page of form Hosts. While the keyboard is up the page
 * ends in the keyboard's height of space, so the last field can rise above
 * it, and the Host holding the focused field scrolls just clear of the keys,
 * never so far that its top passes the top of the page.
 */
export function FormKeyboardScrollView({ children, onScroll, ...props }: ScrollViewProps) {
	const scroll = useRef<ScrollViewInstance>(null);
	const offset = useRef(0);
	const focusedHost = useRef<ViewInstance | null>(null);
	const keyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
	const { height: windowHeight } = useWindowDimensions();
	const geometry = useRef({ keyboard, windowHeight });
	geometry.current = { keyboard, windowHeight };

	const reveal = useCallback((attempt = 0) => {
		const focused = focusedHost.current;
		const host = focused ? findNodeHandle(focused) : null;
		const page = scroll.current ? findNodeHandle(scroll.current) : null;
		if (!geometry.current.keyboard || host == null || page == null) return;
		const measuredAt = offset.current;
		void Promise.all([KeyboardControllerNative.viewPositionInWindow(host), KeyboardControllerNative.viewPositionInWindow(page)]).then(([field, frame]) => {
			// Another field took focus meanwhile: its own reveal places the page.
			if (focusedHost.current !== focused) return;
			// The keyboard as it is now: it may have closed, or changed height, meanwhile.
			const { keyboard: keys, windowHeight: screen } = geometry.current;
			if (!keys) return;
			// The page moved while it was measured (a scroll still settling):
			// the positions may not match the offset, so measure again.
			if (offset.current !== measuredAt) {
				if (attempt < MAX_REMEASURES) requestAnimationFrame(() => reveal(attempt + 1));
				return;
			}
			const visibleBottom = Math.min(frame.y + frame.height, screen - keys);
			const covered = field.y + field.height + KEYBOARD_CLEARANCE - visibleBottom;
			const by = Math.min(covered, field.y - frame.y - KEYBOARD_CLEARANCE);
			if (by > 0) scroll.current?.scrollTo({ y: measuredAt + by, animated: true });
		}, () => undefined);
	}, []);

	// A frame on, so the page has laid out the space it scrolls into.
	const revealSoon = useCallback(() => {
		requestAnimationFrame(() => reveal());
	}, [reveal]);
	useEffect(() => {
		if (keyboard) revealSoon();
	}, [keyboard, revealSoon]);
	const revealHost = useCallback<RevealHost>((host) => {
		focusedHost.current = host;
		if (geometry.current.keyboard) revealSoon();
	}, [revealSoon]);

	const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
		offset.current = event.nativeEvent.contentOffset.y;
		onScroll?.(event);
	}, [onScroll]);

	return (
		<RevealHostContext value={revealHost}>
			<ScrollView ref={scroll} scrollEventThrottle={16} {...props} onScroll={handleScroll}>
				{children}
				{keyboard ? <View style={{ height: keyboard }} /> : null}
			</ScrollView>
		</RevealHostContext>
	);
}

/** A form's Host: a field in it that takes focus is kept above the keyboard. */
export function FormHost(props: ComponentProps<typeof Host>) {
	const revealHost = useContext(RevealHostContext);
	const host = useRef<ViewInstance>(null);
	const revealField = useMemo(() => (revealHost ? () => revealHost(host.current) : null), [revealHost]);
	return (
		<RevealFieldContext value={revealField}>
			<Host ref={host} {...props} />
		</RevealFieldContext>
	);
}
