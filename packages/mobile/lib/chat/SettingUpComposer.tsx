import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppSymbol } from "../AppSymbol";
import type { Theme } from "../theme";
import { dockRestingInset } from "../session/keyboardInset";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, stateOpacity, touchTarget } from "../tokens";
import { ChatAttachmentMenu } from "./ChatAttachmentMenu";
import { ComposerGlass } from "./composer-glass";
import { ComposerStartingShimmer } from "./ComposerStartingShimmer";
import { COMPOSER_CORNER_COLUMN, COMPOSER_DISC, COMPOSER_FIELD_HEIGHT, COMPOSER_FONT_SCALE_CAP, COMPOSER_RADIUS, composerStyleRules } from "./composerStyles";

const nothing = () => {};

/** The composer at rest, locked and shimmering, where a chat's own will be once it is read. */
export function SettingUpComposer({ placeholder }: { placeholder: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	return (
		<View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={[styles.dock, styles.floating, { paddingBottom: dockRestingInset(insets.bottom) }]}>
			<View style={styles.composer}>
				<ComposerGlass radius={COMPOSER_RADIUS} />
				<ComposerStartingShimmer />
				<View style={styles.row}>
					<ChatAttachmentMenu disabled canAttachFile={false} onTakePhoto={nothing} onChoosePhoto={nothing} onChooseFile={nothing} />
					<Text numberOfLines={1} maxFontSizeMultiplier={COMPOSER_FONT_SCALE_CAP} style={[styles.input, styles.placeholder]}>{placeholder}</Text>
					<View style={[styles.round, styles.inactive]}><View style={styles.disc}><AppSymbol name={{ ios: "mic.fill", android: "mic" }} size={iconSize.sm} weight="bold" color={t.onAccent} /></View></View>
				</View>
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	...composerStyleRules(t),
	floating: { position: "absolute", left: 0, right: 0, bottom: 0, backgroundColor: "transparent" },
	row: { flexDirection: "row", alignItems: "center" },
	placeholder: { color: t.textTertiary, minHeight: COMPOSER_FIELD_HEIGHT, marginLeft: COMPOSER_CORNER_COLUMN - touchTarget },
	round: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	inactive: { opacity: stateOpacity.disabled },
	disc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.accent },
});
