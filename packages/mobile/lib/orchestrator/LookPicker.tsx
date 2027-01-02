import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { BOT_CHARACTERS, BOT_COLORS, botColorHex, botLookToken, type BotCharacter, type BotColor } from "../../../shared/orchestrator/bot-look";
import { haptics } from "../haptics";
import type { Theme } from "../theme";
import { useThemeState, useThemedStyles } from "../ThemeProvider";
import { radius, space, type } from "../tokens";
import { CHARACTER_NAMES, COLOR_NAMES } from "./objectives";
import { ChoiceOrchestratorFace } from "./ChoiceOrchestratorFace";

const CELL_FACE = 40;
const CELL_HEIGHT = 64;
const PER_ROW = 5;
const CHARACTER_ROWS = Array.from({ length: Math.ceil(BOT_CHARACTERS.length / PER_ROW) }, (_, row) => BOT_CHARACTERS.slice(row * PER_ROW, (row + 1) * PER_ROW));
const SWATCH = 28;
/** The figure stands this far below the middle of the square it is drawn in. */
const FACE_DROP = 0.06;

/**
 * How an orchestrator looks: one of the ten characters, in one of the eight
 * colours. Each pick takes effect at once; the caller saves it.
 */
export function LookPicker({ color, character, onChange, disabled }: {
	color: BotColor;
	character: BotCharacter;
	onChange(next: { color: BotColor; character: BotCharacter }): void;
	disabled?: boolean;
}) {
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	const [played, setPlayed] = useState<{ character: BotCharacter; times: number }>();
	const pick = (next: { color: BotColor; character: BotCharacter }) => {
		if (next.color === color && next.character === character) return;
		haptics.select();
		onChange(next);
	};
	return (
		<View style={styles.root}>
			<Text style={styles.label}>Character</Text>
			<View testID="look-characters" accessibilityRole="radiogroup" style={styles.grid}>
				{CHARACTER_ROWS.map((row) => <View key={row[0]} style={styles.row}>{row.map((item) => {
					const on = item === character;
					return (
						<Pressable
							key={item}
							testID={`look-character-${item}`}
							accessibilityRole="radio"
							accessibilityLabel={CHARACTER_NAMES[item]}
							accessibilityState={{ checked: on, disabled }}
							disabled={disabled}
							onPress={() => {
								setPlayed((last) => ({ character: item, times: (last?.times ?? 0) + 1 }));
								pick({ color, character: item });
							}}
							style={[styles.cell, on && styles.cellOn]}
						>
							<View style={styles.face}>
								<ChoiceOrchestratorFace look={botLookToken(color, item)} size={CELL_FACE} picked={played?.character === item ? played.times : 0} />
							</View>
						</Pressable>
					);
				})}</View>)}
			</View>
			<Text style={styles.label}>Color</Text>
			<View testID="look-colors" accessibilityRole="radiogroup" style={styles.swatches}>
				{BOT_COLORS.map((item) => {
					const on = item === color;
					return (
						<Pressable
							key={item}
							testID={`look-color-${item}`}
							accessibilityRole="radio"
							accessibilityLabel={COLOR_NAMES[item]}
							accessibilityState={{ checked: on, disabled }}
							disabled={disabled}
							hitSlop={6}
							onPress={() => pick({ color: item, character })}
							style={[styles.swatchRing, on && styles.swatchRingOn]}
						>
							<View style={[styles.swatch, { backgroundColor: botColorHex(item, scheme) }]} />
						</Pressable>
					);
				})}
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		root: { gap: space.sm },
		label: { fontFamily: "DMSans_500Medium", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		grid: { gap: space.xs },
		row: { flexDirection: "row", gap: space.xs },
		cell: { flex: 1, height: CELL_HEIGHT, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 2, borderColor: "transparent" },
		face: { transform: [{ translateY: -CELL_FACE * FACE_DROP }] },
		cellOn: { borderColor: t.textPrimary, backgroundColor: t.bgElevated },
		swatches: { flexDirection: "row", justifyContent: "space-between" },
		swatchRing: { padding: 3, borderRadius: radius.pill, borderWidth: 2, borderColor: "transparent" },
		swatchRingOn: { borderColor: t.textPrimary },
		swatch: { width: SWATCH, height: SWATCH, borderRadius: radius.pill },
	});
