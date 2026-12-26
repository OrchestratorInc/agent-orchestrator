import { useLocalSearchParams, useNavigation } from "expo-router";
import { useLayoutEffect } from "react";
import { StyleSheet, Text, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useRefreshActions } from "../../lib/useRefreshActions";
import { ReviewerComposer } from "../../lib/chat/ReviewerComposer";
import { ChatTimeline } from "../../lib/chat/ChatTimeline";
import { CloudReviewerScreen } from "../../lib/cloud/CloudReviewerScreen";
import { isCloudHost } from "../../lib/cloud/mapping";
import { useChatKeyboard } from "../../lib/chat/useChatKeyboard";
import { useMobileConversation } from "../../lib/chat/useConversation";
import { hostRouteMatches } from "../../lib/hostRoute";
import { Spinner } from "../../lib/Spinner";
import { HostScope, useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useThemedStyles } from "../../lib/ThemeProvider";
import { SYSTEM_GLASS_HEADER } from "../../lib/stackScreenOptions";
import { useGlassBarInset } from "../../lib/useHeaderOverlap";
import { space, type } from "../../lib/tokens";
import { Button, EmptyState } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

export default function ReviewerConversationScreen() {
	const { hostId, reviewId = "", sessionId = "", title } = useLocalSearchParams<{ hostId?: string; reviewId?: string; sessionId?: string; title?: string }>();
	// A Cloud review's conversation comes from Orchestrator Cloud, not a daemon.
	if (isCloudHost(hostId)) return <CloudReviewerScreen reviewId={reviewId} sessionId={sessionId.trim()} title={title} />;
	return hostId ? <HostScope key={hostId} hostId={hostId}><ReviewerConversationContent /></HostScope> : <ReviewerConversationContent />;
}

function ReviewerConversationContent() {
	const { reviewId = "", sessionId = "", title, hostId: routeHostId } = useLocalSearchParams<{ reviewId: string; sessionId?: string; title?: string; hostId?: string }>();
	const workerSessionId = sessionId.trim();
	const navigation = useNavigation();
	// Read via useApp() so reviewer chat requests queue ahead of selector-driven covered chats on resume.
	const { config, machine, currentHostId, waitForConnection } = useApp();
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const styles = useThemedStyles(makeStyles);
	// The review id owns the conversation routes; the worker id owns attachment
	// staging and SSE refresh. Never stage reviewer attachments under a review id.
	const conversation = useMobileConversation(hostMatches ? config : null, hostMatches ? machine : "", workerSessionId, { reviewId, eventSessionId: workerSessionId, waitForConnection });
	const conversationRetry = useRefreshActions(conversation.refresh, { scope: reviewId });
	// The session chat's keyboard handling, so the reviewer composer sits above
	// the keyboard the same way on both platforms.
	const chatKeyboard = useChatKeyboard({ underHeader: SYSTEM_GLASS_HEADER });
	const glassInset = useGlassBarInset();

	useLayoutEffect(() => navigation.setOptions({ title: title ? `Review · ${title}` : "Reviewer chat" }), [navigation, title]);

	if (!hostMatches) return <EmptyState icon="chat" title="Review belongs to another machine" message="Open it from that machine's session." />;
	if (conversation.loading && !conversation.snapshot) return <View style={styles.center}><Spinner size="large" accessibilityLabel="Loading reviewer chat" /></View>;
	if (!conversation.snapshot) return <EmptyState icon="chat" title="Reviewer chat unavailable" message={conversation.unavailable?.message || conversation.error || "The reviewer conversation has not started yet."} action={<Button title="Try again" icon="refresh" loading={conversationRetry.retrying} onPress={conversationRetry.retry} />} />;

	return <KeyboardAvoidingView style={[styles.screen, { paddingTop: glassInset }, chatKeyboard.rootStyle]} behavior={chatKeyboard.behavior} keyboardVerticalOffset={chatKeyboard.keyboardVerticalOffset}>
		{conversation.unavailable?.message || conversation.error || conversation.actionError ? <Text accessibilityRole="alert" style={styles.error}>{conversation.unavailable?.message || conversation.error || conversation.actionError}</Text> : null}
		{conversation.pendingSends.map((pendingSend) => pendingSend.state === "failed" ? <View key={pendingSend.id} style={styles.pending}><Text accessibilityRole="alert" style={styles.error}>{pendingSend.error || "Message delivery uncertain"}</Text><Button title={pendingSend.restored && pendingSend.hasAttachments ? "Refresh history" : "Retry"} loading={pendingSend.restored && pendingSend.hasAttachments && conversationRetry.retrying} onPress={() => void (pendingSend.restored && pendingSend.hasAttachments ? conversationRetry.retry() : conversation.retrySend(pendingSend.id)).catch(() => {})} /><Button title="Discard" variant="ghost" onPress={() => void conversation.discardSend(pendingSend.id).catch(() => {})} /></View> : null)}
		<ChatTimeline snapshot={conversation.snapshot} liveReplies={conversation.liveReplies} loadingOlder={conversation.loadingOlder} olderError={conversation.olderError} onLoadOlder={() => void conversation.loadOlder()} approvalPending={conversation.pendingActions.includes("approval")} inputPending={conversation.pendingActions.includes("input")} onDecide={conversation.resolveApproval} onResolveInput={conversation.resolveInput} />
		<ReviewerComposer attachmentKey={`reviewer.${routeHostId || currentHostId || ""}.${reviewId}`} attachmentsEnabled={Boolean(workerSessionId)} busy={conversation.snapshot.controller.state === "busy"} stopped={conversation.snapshot.controller.state === "stopped" || Boolean(conversation.unavailable)} onSend={conversation.send} onAcknowledgeSend={conversation.acknowledgeSend} completedRetry={conversation.completedRetry} onInterrupt={conversation.interrupt} restingInset={chatKeyboard.restingInset} dockRiseOverride={chatKeyboard.dockRiseOverride} />
	</KeyboardAvoidingView>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.bgBase },
	error: { ...type.footnote, color: t.red, paddingHorizontal: space.lg, paddingVertical: space.sm, backgroundColor: t.tintRed },
	pending: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
});
