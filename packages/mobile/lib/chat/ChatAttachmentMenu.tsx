import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { AccessibilityInfo, BackHandler, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View, type ViewInstance } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { withAlpha } from "../../../shared/theme/color";
import { AppSymbol } from "../AppSymbol";
import { usePressFeedback } from "../pressFeedback";
import type { AppSymbolName } from "../symbols";
import { useTheme, useThemeState } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { useReducedMotion } from "../useReducedMotion";
import { useStableFunctionProps } from "../useStableFunctionProps";
import { WindowOverlay } from "../WindowOverlay";
import { attachCardFrame, cardCorner, cardRowHeight, CARD_PADDING, type CardPlatform } from "./attachCardLayout";
import { CARD_CLOSE_MS, CARD_FROM_SCALE, CARD_OPEN_MS, CARD_ROWS_BACK_MS, CARD_SPRING, EMPHASIZED_ACCELERATE, EMPHASIZED_DECELERATE, REDUCED_FADE_MS, STANDARD } from "./attachMotion";
import { currentAttachPanel, handPanelOrigin, isAskingForPanel, subscribeAttachPanel, type MenuReturn, type WindowRect } from "./attachPanelStore";
import type { ChatAttachmentMenuProps } from "./ChatAttachmentMenu.types";
import { COMPOSER_DISC } from "./composerStyles";
import { PHOTO_PANEL_AVAILABLE } from "./photoLibrary";

type Choice = "camera" | "photo" | "file";

/** The card's rows, top to bottom, as Codex and ChatGPT order theirs. */
const ROWS: readonly { id: Choice; label: string; symbol: AppSymbolName }[] = [
	{ id: "camera", label: "Camera", symbol: "camera" },
	{ id: "photo", label: "Photos", symbol: "photo" },
	{ id: "file", label: "Files", symbol: "attach" },
];

type Pickers = Pick<ChatAttachmentMenuProps, "onTakePhoto" | "onChoosePhoto" | "onChooseFile">;

const cardRows = (canAttachFile: boolean) => ROWS.filter((row) => row.id !== "file" || canAttachFile);
const cardPlatform = (): CardPlatform => (Platform.OS === "ios" ? "ios" : "android");

/** Where the card is opened from, and whether a panel is going back into it. */
type CardOpening = { trigger: WindowRect; returning: boolean };

/** A view's box in the window, or null when it is not laid out. */
function measureInWindow(ref: RefObject<ViewInstance | null>): Promise<WindowRect | null> {
	return new Promise((resolve) => {
		const node = ref.current;
		if (!node) {
			resolve(null);
			return;
		}
		node.measureInWindow((x, y, width, height) => resolve(width > 0 && height > 0 ? { x, y, width, height } : null));
	});
}

/**
 * The composer's way to attach a new photo, a saved one or a file: a plus
 * that opens a card of the three, the way Codex and ChatGPT do. The card grows
 * out of the plus, over the composer, and Camera grows on into the app's
 * camera (see ./CameraPanel), and Photos on iOS into its recent photos (see
 * ./PhotoPanel); Files, and Photos on Android, close it and open the system
 * pickers. Drawn the same on both platforms, it answers touches the way each
 * one's own menus do: a highlight on iOS, a ripple on Android.
 *
 * A panel's Back returns here: the panel shrinks into the card, drawn where
 * it now belongs, and the card opens there with its rows fading in.
 *
 * The card is in the window's overlay, not a page or a modal of its own, so
 * the keyboard stays up while it is open (see ../WindowOverlay).
 */
export function ChatAttachmentMenu({ disabled, canAttachFile, onTakePhoto, onChoosePhoto, onChooseFile }: ChatAttachmentMenuProps) {
	const t = useTheme();
	const target = useRef<ViewInstance>(null);
	const disc = useRef<ViewInstance>(null);
	const [openFrom, setOpenFrom] = useState<CardOpening | null>(null);
	const screen = useWindowDimensions();
	const insets = useSafeAreaInsets();
	// Where the plus and its disc were when the card opened, keyboard and all:
	// a panel that brings the keyboard back goes back to them.
	const opened = useRef<{ trigger: WindowRect; disc: WindowRect | null } | null>(null);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	// The card outlives the render that opened it, and the composer's
	// attachment key can change while it is up: it calls the latest pickers.
	const pickers = useStableFunctionProps({ onTakePhoto, onChoosePhoto, onChooseFile });
	// Attachments turning off (a reviewer that stopped), or files coming or
	// going with the agent's capabilities, closes the card: its rows no longer
	// match what may be attached. A layout effect, so it is shut in the same
	// commit, before a row tapped just then is heard.
	useLayoutEffect(() => {
		setOpenFrom(null);
	}, [disabled, canAttachFile]);
	const measureButton = useCallback(async (asOpened = false) => (asOpened && opened.current?.disc) || measureInWindow(disc), []);
	const open = () => {
		void Promise.all([measureInWindow(target), measureInWindow(disc)]).then(([rect, discRect]) => {
			if (!rect) return;
			opened.current = { trigger: rect, disc: discRect };
			setOpenFrom({ trigger: rect, returning: false });
		});
	};
	// A panel going back asks where the card would be now: the plus has moved
	// if the keyboard went down for the panel.
	const { backToMenu } = useStableFunctionProps({
		backToMenu: async (asOpened = false): Promise<MenuReturn | null> => {
			if (disabled || !mounted.current) return null;
			const rect = (asOpened && opened.current?.trigger) || (await measureInWindow(target));
			if (!rect || !mounted.current) return null;
			const frame = attachCardFrame({ trigger: rect, rows: cardRows(canAttachFile).length, screen, topInset: insets.top, platform: cardPlatform() });
			return {
				card: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
				corner: cardCorner(cardPlatform()),
				color: t.bgElevated,
				open: () => {
					if (!mounted.current) return;
					// Reopened where the plus is now: a later panel measures the disc afresh.
					if (!asOpened) opened.current = { trigger: rect, disc: null };
					setOpenFrom({ trigger: rect, returning: true });
				},
			};
		},
	});

	const button = { accessibilityRole: "button", accessibilityLabel: "Attach", accessibilityState: { disabled, expanded: openFrom !== null } } as const;
	// A plus, not a paperclip: the composer is one row of three controls, and the
	// clip read as an attachment badge on the field rather than a way in.
	// The plus in a filled circle, the height of the model's capsule beside it,
	// inside a full touch target.
	const glyph = (
		<View ref={disc} collapsable={false} style={[styles.disc, { backgroundColor: t.bgElevated }]} testID="chat-attachment-disc">
			<AppSymbol name="add" size={iconSize.lg} color={t.textSecondary} />
		</View>
	);

	if (disabled) return <View accessible {...button} style={[styles.trigger, styles.disabled]}>{glyph}</View>;

	// No ripple and no haptic: the card growing out of the plus is the answer
	// to the tap, and a ripple spreading under it read as a stray click.
	return (
		<>
			<Pressable ref={target} {...button} onPress={open} style={styles.trigger} testID="chat-attachment-menu">
				{glyph}
			</Pressable>
			{openFrom ? (
				<WindowOverlay>
					<AttachCard
						trigger={openFrom.trigger}
						returning={openFrom.returning}
						canAttachFile={canAttachFile}
						pickers={pickers}
						measureButton={measureButton}
						backToMenu={backToMenu}
						onClosed={() => setOpenFrom(null)}
					/>
				</WindowOverlay>
			) : null}
		</>
	);
}

/**
 * The open card, with the page under it still in view. A tap outside it, the
 * Android back button or the screen reader's escape closes it.
 */
function AttachCard({ trigger, returning, canAttachFile, pickers, measureButton, backToMenu, onClosed }: {
	trigger: WindowRect;
	/** Opened by a panel going back into it: already grown, its rows fading in. */
	returning: boolean;
	canAttachFile: boolean;
	pickers: Pickers;
	measureButton(asOpened?: boolean): Promise<WindowRect | null>;
	backToMenu(asOpened?: boolean): Promise<MenuReturn | null>;
	onClosed(): void;
}) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const platform = cardPlatform();
	const screen = useWindowDimensions();
	const insets = useSafeAreaInsets();
	const reduceMotion = useReducedMotion();
	const rows = cardRows(canAttachFile);
	const frame = attachCardFrame({ trigger, rows: rows.length, screen, topInset: insets.top, platform });
	const corner = cardCorner(platform);
	const fromScale = reduceMotion ? 1 : CARD_FROM_SCALE[platform];

	const shown = useSharedValue(returning ? 1 : 0);
	const rowsShown = useSharedValue(returning ? 0 : 1);
	const leaving = useRef(false);
	const [handing, setHanding] = useState(false);
	const panelOpen = useSyncExternalStore(subscribeAttachPanel, () => currentAttachPanel() !== null);
	const asking = useSyncExternalStore(subscribeAttachPanel, isAskingForPanel);
	const firstRow = useRef<ViewInstance>(null);

	useEffect(() => {
		// The panel went back into the card's box and colour: only the rows are new.
		if (returning) rowsShown.value = withTiming(1, { duration: CARD_ROWS_BACK_MS, easing: STANDARD });
		else shown.value = reduceMotion
			? withTiming(1, { duration: REDUCED_FADE_MS })
			: platform === "ios"
				? withSpring(1, CARD_SPRING)
				: withTiming(1, { duration: CARD_OPEN_MS, easing: EMPHASIZED_DECELERATE });
		// Screen readers start on the first choice, as in a system menu.
		const focus = setTimeout(() => {
			if (firstRow.current) AccessibilityInfo.sendAccessibilityEvent(firstRow.current, "focus");
		}, 0);
		return () => clearTimeout(focus);
		// Runs once: the card opens once, and closing is its own animation.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const close = useCallback(() => {
		if (leaving.current) return;
		leaving.current = true;
		shown.value = withTiming(0, { duration: reduceMotion ? REDUCED_FADE_MS : CARD_CLOSE_MS, easing: EMPHASIZED_ACCELERATE }, () => scheduleOnRN(onClosed));
	}, [onClosed, reduceMotion, shown]);

	useEffect(() => {
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			close();
			return true;
		});
		return () => subscription.remove();
	}, [close]);

	// After Camera or Photos: the card waits, dimmed, while the permission
	// prompt is up. The panel opening takes its place at once (it starts drawn
	// as the card, see ./useAttachPanel); a panel that never opens (access
	// refused, a full composer) lets it close as usual.
	useEffect(() => {
		if (!handing) return;
		if (panelOpen) {
			leaving.current = true;
			onClosed();
			return;
		}
		if (!asking) close();
	}, [handing, panelOpen, asking, close, onClosed]);

	const choose = (choice: Choice) => {
		if (leaving.current || handing) return;
		// Camera, and Photos where the app draws its own (iOS), grow on out of the card.
		if (choice === "camera" || (choice === "photo" && PHOTO_PANEL_AVAILABLE)) {
			handPanelOrigin({
				card: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
				cardCorner: corner,
				cardColor: t.bgElevated,
				measureButton,
				buttonColor: t.bgElevated,
				backToMenu,
			});
			if (choice === "camera") pickers.onTakePhoto();
			else pickers.onChoosePhoto();
			if (isAskingForPanel()) {
				setHanding(true);
				return;
			}
			// The composer turned the photo down before asking (it is full).
			handPanelOrigin(null);
			close();
			return;
		}
		close();
		if (choice === "photo") pickers.onChoosePhoto();
		else pickers.onChooseFile();
	};

	const cardStyle = useAnimatedStyle(() => {
		const k = shown.value;
		return {
			opacity: Math.min(1, k * 2.5),
			transform: [{ scale: fromScale + (1 - fromScale) * k }],
		};
	});

	const rowsStyle = useAnimatedStyle(() => ({ opacity: rowsShown.value }));

	const dark = scheme === "dark";
	return (
		<View style={StyleSheet.absoluteFill}>
			<Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} testID="attach-card-outside" />
			<Animated.View
				style={[
					styles.card,
					platform === "ios" ? (dark ? styles.shadowDark : styles.shadowLight) : styles.elevation,
					dark && { borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle },
					{
						left: frame.x,
						top: frame.y,
						width: frame.width,
						height: frame.height,
						borderRadius: corner,
						backgroundColor: t.bgElevated,
						transformOrigin: [frame.originX, frame.originY, 0],
					},
					handing && styles.handing,
					cardStyle,
				]}
				onAccessibilityEscape={close}
				testID="attach-card"
			>
				<Animated.View style={rowsStyle}>
					{rows.map((row, index) => (
						<AttachRow key={row.id} ref={index === 0 ? firstRow : undefined} label={row.label} symbol={row.symbol} platform={platform} corner={corner} onPress={() => choose(row.id)} />
					))}
				</Animated.View>
			</Animated.View>
		</View>
	);
}

function AttachRow({ ref, label, symbol, platform, corner, onPress }: {
	ref?: RefObject<ViewInstance | null>;
	label: string;
	symbol: AppSymbolName;
	platform: CardPlatform;
	corner: number;
	onPress(): void;
}) {
	const t = useTheme();
	const feedback = usePressFeedback("row");
	const discSize = platform === "ios" ? DISC_IOS : DISC_ANDROID;
	return (
		<Pressable
			ref={ref}
			accessibilityRole="button"
			accessibilityLabel={label}
			onPress={onPress}
			android_ripple={feedback.android_ripple}
			// The highlight runs concentric with the card: its corner less the inset.
			style={({ pressed }) => [styles.row, { height: cardRowHeight(platform), borderRadius: corner - CARD_PADDING }, pressed && feedback.pressed]}
			testID={`attach-card-${label.toLowerCase()}`}
		>
			<View style={[styles.rowDisc, { width: discSize, height: discSize, backgroundColor: withAlpha(t.textPrimary, DISC_TINT) }]}>
				<AppSymbol name={symbol} size={platform === "ios" ? iconSize.lg : iconSize.xl} color={t.textPrimary} />
			</View>
			<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.body} style={[styles.label, { color: t.textPrimary }]}>{label}</Text>
		</Pressable>
	);
}

/** The circle behind each row's glyph: iOS's 34pt, Material's 40dp. */
const DISC_IOS = 34;
const DISC_ANDROID = 40;
/** The circle's fill, a tint of the ink so it shows on either theme. */
const DISC_TINT = 0.08;

const styles = StyleSheet.create({
	trigger: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	disc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
	disabled: { opacity: stateOpacity.disabled },
	card: { position: "absolute", paddingVertical: CARD_PADDING, borderCurve: "continuous" },
	shadowLight: { shadowColor: "#000", shadowOpacity: 0.16, shadowRadius: 24, shadowOffset: { width: 0, height: 10 } },
	shadowDark: { shadowColor: "#000", shadowOpacity: 0.5, shadowRadius: 24, shadowOffset: { width: 0, height: 10 } },
	// Material 3's menu sits at level 2; a touch higher here, over a busy chat.
	elevation: { elevation: 8 },
	handing: { opacity: stateOpacity.pressed },
	row: {
		marginHorizontal: CARD_PADDING,
		flexDirection: "row",
		alignItems: "center",
		gap: space.md,
		paddingHorizontal: space.sm,
		overflow: "hidden",
		borderCurve: "continuous",
	},
	rowDisc: { borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
	label: { ...type.body, flex: 1 },
});
