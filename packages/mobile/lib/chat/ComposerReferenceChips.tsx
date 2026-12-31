import { memo } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { AgentLogo } from "../AgentLogo";
import { AppSymbol } from "../AppSymbol";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { OrchestratorFace } from "../orchestrator/OrchestratorFace";
import { usePressFeedback } from "../pressFeedback";
import { toneColor } from "../prView";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, fontScaleCap, iconSize, radius, space, touchTarget, type } from "../tokens";
import { PR_GLYPHS, PR_TONES } from "../workerRowPullRequest";
import type { ComposerReference } from "./composerReferences";
import { usePullRequestState } from "./pullRequestState";

const CHIP_HEIGHT = 32;
const CHIP_MAX_WIDTH = 220;

/** The sessions and pull requests the draft links to, over the field. */
export const ComposerReferenceChips = memo(function ComposerReferenceChips({ references, onRemove }: { references: readonly ComposerReference[]; onRemove(reference: ComposerReference): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	if (!references.length) return null;
	return (
		<View collapsable={false} style={styles.tray}>
			<ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
				{references.map((reference) => (
					<View key={reference.href} style={styles.chip}>
						{reference.look ? <OrchestratorFace look={reference.look} size={iconSize.lg} /> : reference.kind === "session" ? <AgentLogo harness={reference.harness} size={iconSize.sm} /> : <PullRequestGlyph href={reference.href} />}
						<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.title}>{reference.title}</Text>
						<Pressable
							hitSlop={{ top: (touchTarget - CHIP_HEIGHT) / 2, bottom: (touchTarget - CHIP_HEIGHT) / 2, left: space.xs, right: space.xs }}
							accessibilityRole="button"
							accessibilityLabel={`Remove ${reference.title}`}
							android_ripple={feedback.android_ripple}
							onPress={() => { haptics.tap(); onRemove(reference); }}
							style={({ pressed }) => [styles.remove, pressed && feedback.pressed]}
						>
							<AppSymbol name="close" size={iconSize.xs} color={t.textTertiary} />
						</Pressable>
					</View>
				))}
			</ScrollView>
		</View>
	);
});

function PullRequestGlyph({ href }: { href: string }) {
	const t = useTheme();
	const state = usePullRequestState(href) ?? "open";
	return <Feather name={PR_GLYPHS[state]} size={iconSize.xs} color={toneColor(t, PR_TONES[state])} />;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	tray: { flexGrow: 0, flexShrink: 0 },
	content: { gap: space.sm, paddingTop: space.sm, paddingHorizontal: space.md },
	chip: { height: CHIP_HEIGHT, maxWidth: CHIP_MAX_WIDTH, flexDirection: "row", alignItems: "center", gap: space.xs, paddingLeft: space.sm, borderRadius: radius.pill, borderCurve: "continuous", backgroundColor: t.bgElevated, borderWidth: rowDividerWidth, borderColor: t.borderSubtle },
	title: { fontFamily: font.medium, flexShrink: 1, color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	remove: { width: CHIP_HEIGHT - space.xs, height: CHIP_HEIGHT, alignItems: "center", justifyContent: "center" },
});
