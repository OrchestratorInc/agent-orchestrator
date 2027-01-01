import { CircularProgressIndicator, Column, Host, ListItem, Text as ComposeText } from "@expo/ui/jetpack-compose";
import { clickable, size, testID } from "@expo/ui/jetpack-compose/modifiers";
import { ScrollView, StyleSheet, Text } from "react-native";
import { NO_REVIEWERS, type ReviewerChoiceSheetProps } from "./reviewer-choice-sheet.types";
import { ReviewerPicker } from "./reviewer-picker";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles, useThemeState } from "./ThemeProvider";
import { font, iconSize, radius, space, type } from "./tokens";
import { SHEET_SCROLL_CONTENT, SheetHeader } from "./ui";

const headline = { typography: "bodyLarge", fontFamily: font.regular } as const;
const supporting = { typography: "bodyMedium", fontFamily: font.regular } as const;

export function ReviewerChoiceSheet({ alert, reviewer, loading, useDefault }: ReviewerChoiceSheetProps) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const colors = { containerColor: t.bgSurface, contentColor: t.textPrimary, supportingContentColor: t.textTertiary };
	return (
		<ScrollView style={styles.screen} contentContainerStyle={SHEET_SCROLL_CONTENT} nestedScrollEnabled>
			<SheetHeader title="Reviewer" />
			{alert ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.alert}>{alert}</Text> : null}
			{reviewer || loading ? (
				<Host matchContents={{ vertical: true }} colorScheme={scheme} style={styles.list}>
					<Column>
						{reviewer ? <ReviewerPicker {...reviewer} /> : (
							<ListItem colors={colors}>
								<ListItem.HeadlineContent><ComposeText style={headline}>Reviewer</ComposeText></ListItem.HeadlineContent>
								<ListItem.TrailingContent><CircularProgressIndicator color={t.accent} strokeWidth={3} modifiers={[size(iconSize.xl, iconSize.xl)]} /></ListItem.TrailingContent>
							</ListItem>
						)}
						{useDefault ? (
							<ListItem colors={colors} modifiers={[clickable(useDefault.onPress), testID("review-default")]}>
								<ListItem.HeadlineContent><ComposeText style={headline}>Use default reviewer</ComposeText></ListItem.HeadlineContent>
								<ListItem.SupportingContent><ComposeText style={supporting}>{useDefault.label}</ComposeText></ListItem.SupportingContent>
							</ListItem>
						) : null}
					</Column>
				</Host>
			) : alert ? null : <Text style={styles.empty}>{NO_REVIEWERS}</Text>}
		</ScrollView>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgSurface },
	alert: { ...type.footnote, color: t.red, backgroundColor: t.tintRed, borderRadius: radius.md, borderCurve: "continuous", padding: space.md, marginBottom: space.sm },
	list: { marginHorizontal: -space.lg },
	empty: { ...type.footnote, color: t.textTertiary, paddingVertical: space.md },
});
