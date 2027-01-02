import { useState } from "react";
import { StyleSheet, View } from "react-native";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { space } from "../tokens";
import { Button, EmptyState } from "../ui";
import { RenderDocument, SKELETON_DELAY_MS, useRenderPage, useRenderSource } from "./RenderFrame";
import { RenderSkeleton } from "./RenderSkeleton";

/**
 * An agent's page over the whole screen, scrollable and pinch-zoomable, with
 * its links live. The route around it (app/render.tsx) supplies the native
 * header and the modal presentation, so it swipes away like any other.
 */
export function RenderViewer({ path, title }: { path: string; title: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	// The page stays up through an app switch instead of saying the machine
	// isn't connected; its document keeps what it loaded with (RenderDocument).
	const pageSource = useRenderSource(path, attempt);
	const { available, cloud } = pageSource;
	const page = useRenderPage();
	if (!available || failed) {
		const retryable = available || cloud;
		return (
			<View accessibilityRole="alert" style={styles.center}>
				<EmptyState
					icon="warning"
					iconColor={t.red}
					title="Couldn't load this page"
					message={available ? undefined : cloud ? "Orchestrator Cloud didn't open this page." : "This machine isn't connected."}
					action={retryable ? <Button title="Retry" icon="refresh" onPress={() => { setFailed(false); setAttempt((value) => value + 1); page.reset(); }} /> : undefined}
				/>
			</View>
		);
	}
	return (
		<View style={styles.body}>
			<RenderDocument key={page.mount} pageSource={pageSource} displayMode="fullscreen" onReady={page.ready} onGone={() => page.gone(() => setFailed(true))} onFailed={() => setFailed(true)} />
			{page.loading ? <RenderSkeleton height={Number.POSITIVE_INFINITY} label={title} style={styles.skeleton} delayMs={SKELETON_DELAY_MS} /> : null}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	// Edge to edge: the page carries the thread's inset itself (VIEWER_STYLE_SCRIPT).
	body: { flex: 1, backgroundColor: t.bgBase },
	skeleton: { position: "absolute", top: 0, left: space.xl, right: space.xl, height: 360 },
	center: { flex: 1, backgroundColor: t.bgBase },
});
