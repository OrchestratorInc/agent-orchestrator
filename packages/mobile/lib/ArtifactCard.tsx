import { Pressable, StyleSheet, Text, View } from "react-native";
import { ArtifactPoster } from "./ArtifactPoster";
import { formatArtifactSize, type SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { relativeTime } from "./notificationView";
import type { Theme } from "./theme";
import { useThemedStyles } from "./ThemeProvider";
import { fontScaleCap, press, radius, space, type } from "./tokens";

/**
 * An artifact's card in a gallery: a peek at it over its name and a line
 * under that. A worker's own gallery says when and how big; the sidebar's
 * Artifacts says which worker made it and when.
 */
export function ArtifactCard({ artifact, backend, sessionId, visible, refreshes, versionOf, meta, onOpen, onMenu }: {
	artifact: SessionArtifact;
	/** Where the preview loads from; none draws the type's icon tile. */
	backend: ArtifactsBackend | null;
	sessionId: string;
	/** On screen: the card's preview of its contents may load. */
	visible: boolean;
	/** Pulls to refresh so far; a failed preview is tried again after one. */
	refreshes: number;
	versionOf(path: string): string | undefined;
	/** The line under the name; by default public, age and size. */
	meta?: string;
	onOpen(): void;
	onMenu?(): void;
}) {
	const styles = useThemedStyles(makeStyles);
	const visibility = artifact.shareUrl ? (artifact.shareAccess === "restricted" ? "Private" : "Public") : "";
	const line = meta ?? [visibility, relativeTime(artifact.updatedAt), formatArtifactSize(artifact.size)].filter(Boolean).join(" · ");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={line ? `${artifact.name}, ${line}` : artifact.name}
			accessibilityHint={onMenu ? "Opens the artifact. Long-press for more actions." : "Opens the artifact."}
			accessibilityActions={onMenu ? [{ name: "longpress", label: "More actions" }] : undefined}
			onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "longpress") onMenu?.(); }}
			onPress={onOpen}
			onLongPress={onMenu}
			delayLongPress={350}
			style={styles.card}
			testID={`artifact-card-${artifact.path}`}
		>
			{({ pressed }) => (<>
				<ArtifactPoster artifact={artifact} backend={backend} sessionId={sessionId} visible={visible} versionOf={versionOf} retries={refreshes} style={styles.poster} />
				<View style={styles.label}>
					<Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} style={styles.name}>{artifact.name}</Text>
					{line ? <Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} style={styles.meta}>{line}</Text> : null}
				</View>
				{/* Pressed, the card dims under a veil: an Android WebView does not fade
				    with a parent's opacity, and fading one can blank it for a frame. */}
				{pressed ? <View pointerEvents="none" style={styles.pressed} /> : null}
			</>)}
		</Pressable>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	card: { overflow: "hidden", borderRadius: radius.lg, borderCurve: "continuous", backgroundColor: t.bgElevated, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle },
	poster: { aspectRatio: 4 / 3 },
	pressed: { ...StyleSheet.absoluteFill, backgroundColor: t.bgBase, opacity: 1 - press.opacity },
	label: { paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.hair },
	name: { fontFamily: "Geist_500Medium", color: t.textPrimary, fontSize: type.subheadline.fontSize, fontWeight: "500" },
	meta: { fontFamily: "Geist_400Regular", color: t.textTertiary, fontSize: type.caption2.fontSize, lineHeight: type.caption2.lineHeight },
});
