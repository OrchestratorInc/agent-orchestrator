import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent, type ScrollViewInstance, type ViewInstance } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, { Easing, LayoutAnimationConfig, SlideInLeft, SlideInRight, SlideOutLeft, SlideOutRight, useAnimatedReaction, useAnimatedStyle, useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { rowDividerWidth } from "../divider";
import { PAGE_SLIDE_MS } from "../motion";
import { withSteadyTiming } from "../steadyTiming";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, space, touchTarget, type } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import type { CardGlide } from "./cardGlide";
import { ComposerGlass, composerGlassSupported } from "./composer-glass";
import { COMPOSER_RADIUS } from "./composerStyles";
import { fieldRevealOffset, RevealFocusedField } from "./fieldReveal";
import { requestCardMaxHeight } from "./requestDockModel";

/** The share of the card's room a question may hold in place before it scrolls with its answers. */
const PINNED_TITLE_SHARE = 0.45;
/** How long past the glide its last scroll takes to be heard back. */
const LANDING_MS = 100;
/** How long past the glide the conversation's padding takes to settle (the screens' COMPOSER_SETTLE_MS, and its render). */
const PADDING_MS = 250;
const RIM = composerGlassSupported ? 0 : rowDividerWidth;

/**
 * The card every request is drawn in: what is asked, its content, and one row
 * that answers it. The row at the foot never moves. The content is as tall as
 * the page it shows, up to the card's cap, and scrolls past that.
 */
export function RequestCardFrame({ eyebrow, title, context, pager, trailing, page = 0, forward = true, growth, glide, error, footer, children }: {
	/** Names the request while a long question scrolls away from the header. */
	eyebrow: string;
	title: string;
	/** Background to the question, quieter under it. */
	context?: string;
	pager?: ReactNode;
	trailing?: ReactNode;
	page?: number;
	forward?: boolean;
	/** How far the card has grown past its shortest page so far, for the conversation above it. */
	growth?: SharedValue<number>;
	/** The card's height as drawn; moving until the last frame of a glide has landed. */
	glide?: CardGlide;
	error?: string;
	footer?: ReactNode;
	children?: ReactNode;
}) {
	const styles = useThemedStyles(makeStyles);
	const reduceMotion = useReducedMotion();
	const windowHeight = useWindowDimensions().height;
	const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));
	const maxHeight = requestCardMaxHeight(windowHeight, keyboardHeight);

	const [headHeight, setHeadHeight] = useState(0);
	const [footHeight, setFootHeight] = useState(0);
	const [titleHeights, setTitleHeights] = useState<Record<string, number>>({});
	const [bodyHeights, setBodyHeights] = useState<Record<string, number>>({});
	const [longTitles, setLongTitles] = useState<Record<string, boolean>>({});

	const titleKey = `${page}:${maxHeight}`;
	const titleScrolls = Boolean(longTitles[titleKey]);
	const bodyKey = `${page}:${titleScrolls}`;
	const headShown = Boolean(pager) || titleScrolls;
	const scrolls = titleScrolls || Boolean(children);
	const around = (headShown ? headHeight : 0) + footHeight + RIM * 2;
	const room = Math.max(0, maxHeight - around);
	const titleHeight = titleScrolls || !title ? 0 : titleHeights[bodyKey];
	const bodyHeight = scrolls ? bodyHeights[bodyKey] : 0;
	const natural = titleHeight === undefined || bodyHeight === undefined ? undefined : titleHeight + bodyHeight;
	const target = natural === undefined ? undefined : Math.min(natural + around, maxHeight);
	const clipped = natural !== undefined && natural > room + 1;

	const height = useSharedValue(-1);
	const baseHeight = useSharedValue(-1);
	const shownPage = useRef(page);
	const movingUntil = useRef(0);
	useLayoutEffect(() => {
		if (target === undefined) return;
		if (shownPage.current !== page) {
			shownPage.current = page;
			movingUntil.current = Date.now() + PAGE_SLIDE_MS;
		}
		if (reduceMotion || keyboardHeight || Date.now() >= movingUntil.current) {
			height.value = target;
			return;
		}
		if (glide) {
			glide.moving.value = true;
			glide.restsAt.value = Date.now() + PAGE_SLIDE_MS + PADDING_MS;
		}
		let current = true;
		let landing: ReturnType<typeof setTimeout> | undefined;
		const landed = () => {
			if (!current || !glide) return;
			glide.restsAt.value = Date.now() + PADDING_MS;
			landing = setTimeout(() => { glide.moving.value = false; }, LANDING_MS);
		};
		height.value = withSteadyTiming(target, { duration: PAGE_SLIDE_MS, easing: Easing.out(Easing.cubic) }, (finished) => {
			"worklet";
			if (finished) scheduleOnRN(landed);
		});
		return () => {
			current = false;
			clearTimeout(landing);
			if (glide) glide.moving.value = false;
		};
	}, [glide, height, keyboardHeight, page, reduceMotion, target]);
	const sized = useAnimatedStyle(() => (height.value < 0 ? {} : { height: height.value }));
	useAnimatedReaction(() => height.value, (next, previous) => {
		if (next < 0 || next === previous) return;
		if (baseHeight.value < 0 || next < baseHeight.value) baseHeight.value = next;
		if (growth) growth.value = next - baseHeight.value;
		if (glide) glide.height.value = next;
	}, [glide, growth]);
	useEffect(() => () => { if (growth) growth.value = 0; }, [growth]);

	const scroll = useRef<ScrollViewInstance>(null);
	const offset = useRef(0);
	const focused = useRef<{ field: ViewInstance | null; input?: ViewInstance | null } | undefined>(undefined);
	const bringFocused = useCallback(() => {
		const list = scroll.current;
		const field = focused.current?.field;
		const input = focused.current?.input ?? field;
		if (!list || !field || !input) return;
		list.measureInWindow((_listX, visibleTop, _listWidth, listHeight) => field.measureInWindow((_x, fieldTop, _width, fieldHeight) => input.measureInWindow((_inputX, inputTop, _inputWidth, inputHeight) => {
			const y = fieldRevealOffset({ fieldTop, fieldBottom: fieldTop + fieldHeight, inputTop, inputBottom: inputTop + inputHeight, visibleTop, visibleBottom: visibleTop + listHeight, offset: offset.current });
			if (y !== undefined) list.scrollTo({ y, animated: true });
		})));
	}, []);
	const reveal = useCallback((field: ViewInstance | null, input?: ViewInstance | null) => {
		focused.current = { field, input };
		bringFocused();
	}, [bringFocused]);

	const measureTitle = (event: LayoutChangeEvent) => {
		const measured = event.nativeEvent.layout.height;
		setTitleHeights((old) => old[bodyKey] === measured ? old : { ...old, [bodyKey]: measured });
	};
	const titleTooLong = Boolean(titleHeight && footHeight && titleHeight > room * (children ? PINNED_TITLE_SHARE : 1));
	useLayoutEffect(() => {
		if (titleTooLong) setLongTitles((old) => ({ ...old, [titleKey]: true }));
	}, [titleKey, titleTooLong]);
	const heading = title ? <View style={styles.heading}>
		<Text accessibilityRole="header" maxFontSizeMultiplier={fontScaleCap.title} style={[styles.title, headShown && styles.titleUnderHead, context ? styles.titleOverContext : null]}>{title}</Text>
		{context ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.context}>{context}</Text> : null}
	</View> : null;

	return (
		<Animated.View style={[styles.card, { maxHeight }, sized]}>
			<ComposerGlass radius={COMPOSER_RADIUS} />
			<View style={styles.clip}>
				{headShown ? <View style={styles.head} onLayout={(event) => setHeadHeight(event.nativeEvent.layout.height)}>
					{pager ?? <Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.eyebrow}>{eyebrow}</Text>}
					{trailing}
				</View> : null}
				<View style={styles.viewport}>
					<LayoutAnimationConfig skipEntering skipExiting>
						<Animated.View
							key={page}
							style={styles.page}
							entering={reduceMotion ? undefined : (forward ? SlideInRight : SlideInLeft).duration(PAGE_SLIDE_MS)}
							exiting={reduceMotion ? undefined : (forward ? SlideOutLeft : SlideOutRight).duration(PAGE_SLIDE_MS)}
						>
							{titleScrolls || !title ? null : <View style={[styles.titleRow, headShown && styles.titleRowUnderHead]} onLayout={measureTitle}>
								{heading}
								{headShown ? null : trailing}
							</View>}
							{scrolls ? <ScrollView
								ref={scroll}
								style={styles.body}
								keyboardShouldPersistTaps="handled"
								scrollEventThrottle={16}
								onScroll={(event) => { offset.current = event.nativeEvent.contentOffset.y; }}
								onLayout={bringFocused}
								onContentSizeChange={(_width, measured) => setBodyHeights((old) => old[bodyKey] === measured ? old : { ...old, [bodyKey]: measured })}
							>
								{titleScrolls ? <View style={styles.titleInScroll}>{heading}</View> : null}
								<RevealFocusedField.Provider value={reveal}>{children}</RevealFocusedField.Provider>
							</ScrollView> : null}
						</Animated.View>
					</LayoutAnimationConfig>
				</View>
				<View style={[styles.foot, clipped && styles.footEdge]} onLayout={(event) => setFootHeight(event.nativeEvent.layout.height)}>
					{error ? <Text accessibilityRole="alert" maxFontSizeMultiplier={fontScaleCap.body} style={styles.error}>{error}</Text> : null}
					{footer ?? <View style={styles.footSpace} />}
				</View>
			</View>
		</Animated.View>
	);
}

const TITLE_INSET = (touchTarget - type.body.lineHeight) / 2;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		card: {
			borderRadius: COMPOSER_RADIUS,
			borderCurve: "continuous",
			borderWidth: RIM,
			borderColor: t.borderDefault,
			backgroundColor: composerGlassSupported ? "transparent" : t.bgElevated,
		},
		clip: { flexGrow: 1, flexShrink: 1, borderRadius: COMPOSER_RADIUS - RIM, borderCurve: "continuous", overflow: "hidden" },
		head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: touchTarget, paddingLeft: space.lg, paddingRight: space.xxs },
		eyebrow: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "600" },
		viewport: { flexGrow: 1, flexShrink: 1, overflow: "hidden" },
		page: { flexShrink: 1 },
		titleRow: { flexDirection: "row", alignItems: "flex-start", paddingLeft: space.lg, paddingRight: space.xxs, paddingTop: space.xxs },
		titleRowUnderHead: { paddingRight: space.lg, paddingTop: 0 },
		titleInScroll: { flexDirection: "row", paddingHorizontal: space.lg },
		heading: { flex: 1 },
		title: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", paddingVertical: TITLE_INSET },
		titleUnderHead: { paddingTop: 0 },
		titleOverContext: { paddingBottom: space.xxs },
		context: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, paddingBottom: TITLE_INSET },
		body: { flexGrow: 0, flexShrink: 1 },
		foot: { borderTopWidth: rowDividerWidth, borderTopColor: "transparent" },
		footEdge: { borderTopColor: t.borderDefault },
		footSpace: { height: space.sm },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, paddingHorizontal: space.lg, paddingTop: space.xs },
	});
