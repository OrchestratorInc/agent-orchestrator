import Hand from "lucide-react-native/icons/hand";
import PencilLine from "lucide-react-native/icons/pencil-line";
import Shield from "lucide-react-native/icons/shield";
import ShieldAlert from "lucide-react-native/icons/shield-alert";
import ShieldCheck from "lucide-react-native/icons/shield-check";
import ShieldX from "lucide-react-native/icons/shield-x";
import { memo, useEffect, useRef, type ComponentType } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Pressable } from "react-native-gesture-handler";
import { COMPOSER_RADIUS } from "./chat/composerStyles";
import type { ApprovalMode } from "./chat/types";
import { ComposerOverlay, OverlayHeading } from "./composer-overlay";
import { useWarmAfterIdle } from "./effort-slider-host";
import { haptics } from "./haptics";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, iconSize, space, touchTarget, type } from "./tokens";
import { markTouchInside } from "./touchOutside";
import { useTouchDownPress } from "./useTouchDownPress";
import { useEffortSliderOpen, useEffortSliderSwitchOpen, type EffortSliderSwitch } from "./useEffortSlider";

/*
 * The chat's permission mode, picked the way its effort is: the composer's
 * button lays the modes over the composer, headed "Permissions › Auto" as the
 * slider is, as a grid of large buttons two to a row, the mode's icon over
 * its name. A stack of four tall rows reached far up the screen, out of the
 * thumb's way; the grid is centred on the composer's control row, where the
 * thumb already is. The one in force sits in a soft wash of the text colour
 * rather than being ticked; what each mode lets the agent do is its button's
 * screen reader hint.
 */

export type PermissionChoice = {
	value: string;
	label: string;
	description?: string;
	selected: boolean;
	/** The mode whose icon and colour it takes (see approvalLook); none for an agent's own tier. */
	look?: ApprovalMode;
	/** Claude's Don't Ask, which refuses what is not allowed: its own mark, not Manual's hand (isDontAskChoice). */
	refuses?: boolean;
	/** A mode the agent picked for a switch cannot run in: shown, dimmed, and not picked. */
	disabled?: boolean;
};

// Every button this tall: a full thumb's press, whatever its name.
const TILE_HEIGHT = 64;
const TILE_GAP = space.xs;
// The grid is laid over the composer's pill, its full width, and the
// buttons' corners are concentric with the pill's, an even inset in.
const LIST_INSET = space.xs;
const TILE_RADIUS = COMPOSER_RADIUS - LIST_INSET;

// How far the grid's foot reaches over the keys' top edge.
const GRID_KEYS_OVERLAP = 34;
// How long after opening a press still belongs to the touch that opened it.
const OPENING_TOUCH_MS = 250;
// The veil's fade under the grid, over the keys: long, as the model list's.
const GRID_VEIL_FALL = 140;

/** The grid's height for `count` modes, two to a row. */
export function permissionGridHeight(count: number): number {
	const rows = Math.max(1, Math.ceil(count / 2));
	return rows * TILE_HEIGHT + (rows - 1) * TILE_GAP + LIST_INSET * 2;
}

type LucideIcon = ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

/** Desktop's permission icons: asking first, accepting edits, approving routine actions, never asking, refusing what is not allowed. */
function permissionIcon(look: ApprovalMode | undefined, refuses?: boolean): LucideIcon {
	if (refuses) return ShieldX;
	if (look === "bypass-permissions") return ShieldAlert;
	if (look === "accept-edits") return PencilLine;
	if (look === "auto") return ShieldCheck;
	return Hand;
}

/** The mode that never asks, drawn in the warning colour so it never reads as routine. */
function warns(look: ApprovalMode | undefined): boolean {
	return look === "bypass-permissions";
}

/**
 * The composer's button: the current mode's icon, in the warning colour while
 * nothing is asked. Like the effort gauge it toggles as the finger lands, and
 * `onPress` (closing whatever else is open) runs first.
 */
export function PermissionPickerButton({ slider, choices, unknown, disabled, onPress, testID }: {
	slider: EffortSliderSwitch;
	choices: readonly PermissionChoice[];
	/** The mode in force can't be known (a Cloud chat still loading): the button names none. */
	unknown?: boolean;
	disabled: boolean;
	onPress?: () => void;
	testID: string;
}) {
	const t = useTheme();
	const open = useEffortSliderSwitchOpen(slider) && !disabled && choices.length > 0;
	const current = choices.find((choice) => choice.selected);
	const Icon = unknown ? Shield : permissionIcon(current?.look, current?.refuses);
	// Once per physical touch, and still for a screen reader (see useTouchDownPress).
	const press = useTouchDownPress(() => {
		haptics.tap();
		onPress?.();
		slider.setOpen(!open);
	});
	return (
		<Pressable
			{...press}
			onTouchStart={markTouchInside}
			disabled={disabled}
			accessibilityRole="button"
			accessibilityLabel={unknown ? "Permissions" : `Permissions, ${current?.label ?? "default"}`}
			accessibilityState={{ expanded: open, disabled }}
			testID={testID}
			style={({ pressed }) => [buttonStyles.target, (pressed || disabled) && buttonStyles.dim]}
		>
			{/* The speedometer's visual size beside it: a 20pt shield reads larger than its half-circle. */}
			<Icon size={iconSize.md} strokeWidth={2} color={warns(current?.look) ? t.amber : open ? t.textPrimary : t.textSecondary} />
		</Pressable>
	);
}

/**
 * The picker over the composer, wired to the composer's switch as the effort
 * slider is: built hidden once the screen is idle, revealed on open, closed by
 * a tap outside, the keyboard, back, or a pick. No timeout: it is a list to
 * read. Memoised against a composer re-rendering under a streaming reply.
 */
export const PermissionPickerHost = memo(function PermissionPickerHost({ slider, choices, busy, onChoose, note }: {
	slider: EffortSliderSwitch;
	choices: readonly PermissionChoice[];
	busy: boolean;
	onChoose: (value: string) => void;
	/** Under the heading: why the mode in force is not the one asked for (an agent switch). */
	note?: string;
}) {
	const { open } = useEffortSliderOpen(choices, busy, undefined, slider, null);
	// As the effort slider's host: a request card replacing the composer must
	// not leave the picker to reopen by itself when the card goes.
	useEffect(() => () => slider.setOpen(false), [slider]);
	const warm = useWarmAfterIdle();
	if (!(open || warm)) return null;
	return (
		<PermissionPickerOverlay
			visible={open}
			onDismiss={() => slider.setOpen(false)}
			choices={choices}
			note={note}
			onChoose={(value) => {
				slider.setOpen(false);
				onChoose(value);
			}}
		/>
	);
});

export function PermissionPickerOverlay({ visible = true, onDismiss, choices, onChoose, note }: { visible?: boolean; onDismiss?: () => void; choices: readonly PermissionChoice[]; onChoose: (value: string) => void; note?: string }) {
	// Low, its foot over the keys' top strip, melting into them below as the
	// model list does. A tile may come up over the button that opened it: the
	// grid takes no press from that opening touch (see PermissionPicker).
	const keysOverlap = GRID_KEYS_OVERLAP;
	return (
		<ComposerOverlay overKeyboard keysOverlap={keysOverlap} veilFall={GRID_VEIL_FALL} onDismiss={onDismiss} visible={visible} fill>
			<PermissionPicker choices={choices} onChoose={onChoose} visible={visible} note={note} />
		</ComposerOverlay>
	);
}

export function PermissionPicker({ choices, onChoose, visible = true, note }: { choices: readonly PermissionChoice[]; onChoose: (value: string) => void; visible?: boolean; note?: string }) {
	// The touch that opened the grid is no pick: a tile that comes up under
	// the finger on the button took that touch's lift as one. A press is taken
	// only once the grid has been up a moment.
	const openedAt = useRef(0);
	useEffect(() => { if (visible) openedAt.current = Date.now(); }, [visible]);
	const settled = () => Date.now() - openedAt.current >= OPENING_TOUCH_MS;
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const current = choices.find((choice) => choice.selected);
	// Two to a row; an odd one out takes the last row to itself.
	const rows = Array.from({ length: Math.ceil(choices.length / 2) }, (_, row) => choices.slice(row * 2, row * 2 + 2));
	return (
		<View style={styles.stack}>
			{current ? <OverlayHeading title="Permissions" value={current.label} /> : null}
			{note ? <Text style={styles.note} accessibilityRole="alert">{note}</Text> : null}
			<View style={styles.grid} accessibilityRole="radiogroup" accessibilityLabel="Permissions" testID="permission-picker">
				{rows.map((pair) => (
					<View key={pair[0].value} style={styles.row}>
						{pair.map((choice) => {
							const Icon = permissionIcon(choice.look, choice.refuses);
							const warning = warns(choice.look);
							return (
								<Pressable
									key={choice.value}
									onPress={() => {
										if (!settled() || choice.disabled) return;
										if (!choice.selected) haptics.select();
										onChoose(choice.value);
									}}
									disabled={choice.disabled}
									accessibilityRole="radio"
									accessibilityState={{ checked: choice.selected, disabled: Boolean(choice.disabled) }}
									accessibilityLabel={choice.label}
									accessibilityHint={choice.description}
									testID={`permission-${choice.value}`}
									style={({ pressed }) => [styles.tile, choice.selected ? styles.tileSelected : pressed && styles.tilePressed, choice.disabled && styles.tileDisabled]}
								>
									<Icon size={iconSize.md} strokeWidth={2} color={warning ? t.amber : choice.selected ? t.textPrimary : t.textSecondary} />
									<Text style={[styles.title, !choice.selected && styles.titleIdle, warning && styles.warning]} numberOfLines={1}>{choice.label}</Text>
								</Pressable>
							);
						})}
					</View>
				))}
			</View>
		</View>
	);
}

const buttonStyles = StyleSheet.create({
	target: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	dim: { opacity: 0.5 },
});

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		stack: { gap: space.xs, alignItems: "center", alignSelf: "stretch" },
		grid: { alignSelf: "stretch", padding: LIST_INSET, gap: TILE_GAP },
		row: { flexDirection: "row", gap: TILE_GAP },
		// Under the heading, a line on why the mode shown is not the one asked for.
		note: { fontFamily: font.regular, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, color: t.amber, textAlign: "center", paddingHorizontal: space.md },
		// A mode the agent picked for a switch cannot run in.
		tileDisabled: { opacity: 0.4 },
		tile: {
			flex: 1,
			height: TILE_HEIGHT,
			alignItems: "center",
			justifyContent: "center",
			gap: space.xxs,
			paddingHorizontal: space.sm,
			borderRadius: TILE_RADIUS,
			borderCurve: "continuous",
			backgroundColor: t.bgSubtle,
			// Every button outlined alike, so the one in force gains no size.
			borderWidth: 1.5,
			borderColor: "transparent",
		},
		// The mode in force: a low wash of the text colour, outlined, in place of a tick.
		tileSelected: { backgroundColor: t.accentTint, borderColor: t.accentBorder },
		tilePressed: { backgroundColor: t.bgElevatedHover },
		title: { ...type.subheadline, fontFamily: type.headline.fontFamily, color: t.textPrimary },
		titleIdle: { color: t.textSecondary },
		warning: { color: t.amber },
	});
