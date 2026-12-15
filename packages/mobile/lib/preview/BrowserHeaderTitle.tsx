import { Pressable, StyleSheet, Text, useWindowDimensions } from "react-native";
import { headerTitleWidth } from "../pagerTitle";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { font, fontScaleCap, type } from "../tokens";

/**
 * A browser's header: the page's title over the site it's on, as a browser's
 * address bar shows it. A title alone doesn't say which site is asking for a
 * password, and a page with none showed only "Browser". Tapping it opens
 * "Open URL…", as tapping Safari's address does.
 */
export function BrowserHeaderTitle({ title, address, actions, onPress }: { title: string; address?: string; actions: number; onPress?(): void }) {
	const styles = useThemedStyles(makeStyles);
	const { width } = useWindowDimensions();
	return (
		<Pressable
			accessibilityRole={onPress ? "button" : "header"}
			accessibilityLabel={address ? `${title}, ${address}` : title}
			accessibilityHint={onPress ? "Opens another address" : undefined}
			disabled={!onPress}
			onPress={onPress}
			hitSlop={8}
			style={({ pressed }) => [styles.root, { maxWidth: headerTitleWidth(width, actions) }, pressed && styles.pressed]}
		>
			<Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} style={styles.title}>{title}</Text>
			{/* A long host keeps its start and the site's own name at the end. */}
			{address ? <Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} ellipsizeMode="head" style={styles.address}>{address}</Text> : null}
		</Pressable>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	root: { alignItems: "center", justifyContent: "center" },
	pressed: { opacity: 0.5 },
	title: { fontFamily: font.semibold, maxWidth: "100%", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "600" },
	address: { fontFamily: font.regular, maxWidth: "100%", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
