import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { headerTitleWidth } from "../pagerTitle";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { font, fontScaleCap, type } from "../tokens";

/**
 * A browser's header: the page's title over the site it's on, as a browser's
 * address bar shows it. A title alone doesn't say which site is asking for a
 * password, and a page with none showed only "Browser".
 */
export function BrowserHeaderTitle({ title, address, actions }: { title: string; address: string; actions: number }) {
	const styles = useThemedStyles(makeStyles);
	const { width } = useWindowDimensions();
	return (
		<View accessible accessibilityRole="header" accessibilityLabel={`${title}, ${address}`} style={[styles.root, { maxWidth: headerTitleWidth(width, actions) }]}>
			<Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} style={styles.title}>{title}</Text>
			{/* A long host keeps its start and the site's own name at the end. */}
			<Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} ellipsizeMode="head" style={styles.address}>{address}</Text>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	root: { alignItems: "center", justifyContent: "center" },
	title: { fontFamily: font.semibold, maxWidth: "100%", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "600" },
	address: { fontFamily: font.regular, maxWidth: "100%", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
