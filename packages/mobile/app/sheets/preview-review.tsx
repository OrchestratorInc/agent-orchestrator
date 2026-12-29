import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useEffect, useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { backOr } from "../../lib/backNavigation";
import { plural } from "../../lib/files/model";
import { QueuedComments } from "../../lib/files/QueuedComments";
import { reviewKey } from "../../lib/files/reviewStore";
import { usePreviewCommentSender } from "../../lib/preview/previewCommentSender";
import { previewCommentRows } from "../../lib/preview/previewComments";
import { HostScope, useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useThemedStyles } from "../../lib/ThemeProvider";
import { space, type } from "../../lib/tokens";
import { Button, SheetHeader } from "../../lib/ui";

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** The comments queued on a session's app preview, as Files' review sheet lists its own. */
export default function PreviewReviewSheet() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><PreviewReviewContent /></HostScope> : <PreviewReviewContent />;
}

function PreviewReviewContent() {
	const { sessionId } = useLocalSearchParams<{ sessionId: string }>();
	const id = String(sessionId ?? "");
	const router = useRouter();
	const navigation = useNavigation();
	const { config, currentHostId } = useApp();
	const styles = useThemedStyles(makeStyles);
	const review = usePreviewCommentSender(config, id, reviewKey(currentHostId ?? undefined, id));
	const rows = useMemo(() => previewCommentRows(review.comments), [review.comments]);
	const count = review.comments.length;

	useEffect(() => {
		if (count || !navigation.isFocused()) return;
		backOr(router);
	}, [count, navigation, router]);

	useEffect(() => {
		if (!review.sending) return;
		navigation.setOptions({ gestureEnabled: false });
		return () => navigation.setOptions({ gestureEnabled: true });
	}, [navigation, review.sending]);

	return (
		<View style={styles.sheet}>
			<View style={styles.header}>
				<SheetHeader title="Review comments" />
			</View>
			<QueuedComments comments={rows} onRemove={review.remove} disabled={review.sending} />
			<View style={styles.footer}>
				{review.error ? <Text accessibilityRole="alert" style={styles.error}>{review.error}</Text> : null}
				<Button title={`Send ${plural(count, "comment")}`} icon="send" loading={review.sending} disabled={!count} onPress={() => void review.send(review.comments)} />
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	sheet: { flex: 1, backgroundColor: t.bgSurface },
	header: { paddingHorizontal: space.xl, paddingTop: space.xl, paddingBottom: space.md },
	footer: { gap: space.sm, paddingHorizontal: space.xl, paddingTop: space.md, paddingBottom: space.xl },
	error: { ...type.footnote, color: t.red },
});
