import { useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { mobileReachablePreviewURL, type DashboardSession } from "../api";
import { AppSymbol } from "../AppSymbol";
import { userFacingError } from "../connectionError";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { InlineBanner } from "../InlineBanner";
import { machineBlocks, machineIssueTitle } from "../machineFreshness";
import { openGitHub } from "../openGitHub";
import { beginRestore, endRestore, useRestoreInFlight } from "../archive/restoreGate";
import { canRestore } from "../sessionStatus";
import { useAppSelector, useAppSnapshot } from "../store";
import { useSessionContentShown } from "../telemetry/useSessionSurface";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, space, touchTarget, type } from "../tokens";
import { Button, EmptyState } from "../ui";
import { useRefreshActions } from "../useRefreshActions";
import { workerActionSymbol } from "../worker-action-model";
import { artifactLink, sessionLink } from "./automationMessages";
import { ChatLinkProvider } from "./ChatMarkdown";
import { ChatTimeline } from "./ChatTimeline";
import { useChatPushTiming } from "./chatPushTiming";
import { errorBanner } from "./conversationBanners";
import { ConversationTitle } from "./ConversationTitle";
import { conversationProjectLabel } from "./conversationHeaderModel";
import { ShimmerText } from "./ShimmerText";
import { useMachineIssue } from "./useComposerMachineState";
import { useMobileConversation } from "./useConversation";

export const RESTORE_FAILED_COPY = "Couldn't restore this session.";

const nothing = async () => {};

/**
 * An archived worker's conversation, read-only: its history, paged as the live
 * chat pages it, with Restore where the composer would be. Nothing here can
 * send, steer, answer a request, roll back, fork or edit, and none of the live
 * chat's agent, account, preview or interface requests are made. Restoring
 * makes it a live session, and the route shows the ordinary chat in its place.
 */
export function ArchivedChatScreen({ session }: { session: DashboardSession }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const navigation = useNavigation();
	const router = useRouter();
	const insets = useSafeAreaInsets();
	const getAppState = useAppSnapshot();
	const config = useAppSelector((state) => state.config);
	const machine = useAppSelector((state) => state.machine);
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const connection = useAppSelector((state) => state.connection);
	const unreachable = useAppSelector((state) => state.unreachable);
	const linkHealth = useAppSelector((state) => state.linkHealth);
	const projectName = useAppSelector((state) => conversationProjectLabel(session, state.projects));
	const sessionNamesKey = useAppSelector((state) => state.sessions.map((item) => `${item.id}\u0000${item.displayName ?? ""}`).join("\n"));
	const waitForConnection = useCallback((hostId?: string) => getAppState().waitForConnection(hostId), [getAppState]);
	const conversation = useMobileConversation(config, machine, session.id, {
		waitForConnection,
		quietUnanswered: { machineAnswering: linkHealth === "ok" || linkHealth === "slow" },
	});
	const { holdArrivingSnapshot, timelineMounted } = useChatPushTiming(session.id, conversation.snapshot);
	const snapshot = conversation.snapshot;
	useSessionContentShown(Boolean(snapshot) && !holdArrivingSnapshot && timelineMounted && !conversation.unavailable);

	const conversationRetry = useRefreshActions(conversation.refresh, { scope: session.id });
	const { retry: retryMachine, retrying: retryingMachine } = useRefreshActions(async () => {
		if (currentHostId) await getAppState().refreshHost(currentHostId);
		await conversation.refresh();
	});

	const title = session.displayName || session.issueTitle || session.issueLabel || snapshot?.title || session.id;
	const harness = snapshot?.harness || session.harness || "Agent";
	useLayoutEffect(() => {
		navigation.setOptions({ headerTitle: () => <ConversationTitle title={title} subtitle={projectName} harness={harness} /> });
	}, [harness, navigation, projectName, title]);
	useLayoutEffect(() => () => navigation.setOptions({ headerTitle: undefined }), [navigation]);

	const openLink = useCallback((url: string) => {
		const target = sessionLink(url);
		if (target) {
			router.push({ pathname: "/session/[id]", params: { id: target.sessionId, projectId: target.projectId, hostId: currentHostId } });
			return;
		}
		const artifact = artifactLink(url);
		if (artifact) {
			router.push({ pathname: "/artifact/[sessionId]", params: { sessionId: artifact.sessionId, path: artifact.path, hostId: currentHostId } });
			return;
		}
		void openGitHub(mobileReachablePreviewURL(url, config?.host ?? "")?.href ?? url);
	}, [config?.host, currentHostId, router]);
	const nameOfSession = useCallback(
		(sessionId: string) => getAppState().sessions.find((candidate) => candidate.id === sessionId)?.displayName || undefined,
		// eslint-disable-next-line react-hooks/exhaustive-deps -- sessionNamesKey changes whenever any session id or displayName changes
		[getAppState, sessionNamesKey],
	);

	// The board's restore: the session's machine must be reachable (one that is
	// reconnecting is waited for), one request at a time, and a failure stays
	// here with its reason. Success needs nothing more: the route shows the live
	// chat once the session is live.
	const issue = useMachineIssue(currentHostId ?? undefined);
	const blocked = machineBlocks(issue);
	const restorable = canRestore(session);
	const [restoring, setRestoring] = useState(false);
	const [restoreError, setRestoreError] = useState<string>();
	const restoringRef = useRef(false);
	const mounted = useRef(true);
	useEffect(() => () => { mounted.current = false; }, []);
	// One Restore at a time across the app (see restoreGate).
	const restoreInFlight = useRestoreInFlight();
	const restoreSession = useCallback(async () => {
		if (restoringRef.current || blocked || !restorable) return;
		const gateKey = `archived-chat\n${currentHostId ?? ""}\n${session.id}`;
		if (!beginRestore(gateKey)) return;
		restoringRef.current = true;
		setRestoring(true);
		setRestoreError(undefined);
		try {
			await getAppState().restore(session.id, currentHostId ?? undefined);
			if (mounted.current) haptics.success();
		} catch (cause) {
			if (!mounted.current) return;
			haptics.error();
			setRestoreError(userFacingError(cause, RESTORE_FAILED_COPY));
		} finally {
			endRestore(gateKey);
			restoringRef.current = false;
			if (mounted.current) setRestoring(false);
		}
	}, [blocked, currentHostId, getAppState, restorable, session.id]);

	// The bar says what stops the machine, unless the page above it already does
	// in place of a conversation this phone never read.
	const barIssue = snapshot ? issue : null;
	const bar = (
		<View style={[styles.bar, { paddingBottom: Math.max(insets.bottom, space.sm) }]}>
			<View style={styles.barRow}>
				<AppSymbol name={blocked && barIssue ? "offline" : "archive"} size={iconSize.md} color={t.textSecondary} />
				<View style={styles.barCopy}>
					{barIssue?.kind === "reconnecting"
						? <ShimmerText text={machineIssueTitle(barIssue)} style={styles.barTitle} color={t.textTertiary} highlight={t.textPrimary} active />
						: <Text accessibilityLiveRegion="polite" maxFontSizeMultiplier={fontScaleCap.body} style={styles.barTitle}>{barIssue ? machineIssueTitle(barIssue) : "Archived"}</Text>}
					{restoreError ? (
						<Text accessibilityRole="alert" maxFontSizeMultiplier={fontScaleCap.body} style={styles.barError}>{restoreError}</Text>
					) : null}
				</View>
				{barIssue?.kind === "unreachable" ? (
					<Button title="Retry" variant="secondary" icon="refresh" loading={retryingMachine} onPress={() => void retryMachine()} />
				) : restorable ? (
					<Button
						title="Restore"
						variant="secondary"
						icon={workerActionSymbol("restore")}
						loading={restoring}
						disabled={blocked || (restoreInFlight && !restoring)}
						onPress={() => void restoreSession()}
					/>
				) : null}
			</View>
		</View>
	);

	const loadError = conversation.error ? errorBanner("load", conversation.error) : undefined;
	const [dismissedError, setDismissedError] = useState<string>();

	let content: ReactNode;
	if (conversation.unavailable) {
		content = <Centered><EmptyState icon="warning" title="Conversation unavailable" message={conversation.unavailable.message} /></Centered>;
	// Offline before loading: with no saved history the conversation stays
	// "loading" until a machine answers, so an archived row opened offline would
	// spin for good.
	} else if (!snapshot && linkHealth === "phone-offline") {
		content = <Centered><EmptyState icon="offline" title="You're offline" message="This conversation loads once this phone is back online." /></Centered>;
	} else if (!snapshot && connection !== "open" && linkHealth === "reconnecting") {
		content = <Centered><EmptyState icon="refresh" title="Reconnecting…" message="This conversation loads once the app reconnects." /></Centered>;
	} else if (!snapshot && unreachable) {
		content = <Centered><EmptyState icon="offline" title="This machine is offline" message="This conversation loads once the app reconnects." action={<Button title="Retry" icon="refresh" loading={conversationRetry.retrying} onPress={conversationRetry.retry} />} /></Centered>;
	} else if ((conversation.loading && !snapshot) || holdArrivingSnapshot) {
		content = <Centered alert={false}><EmptyState busy title="Loading conversation…" /></Centered>;
	} else if (!snapshot && conversation.errorUnreachable) {
		content = <Centered><EmptyState icon="refresh" title="Reconnecting…" message="This conversation loads once the app reconnects." action={<Button title="Retry" icon="refresh" loading={retryingMachine} onPress={() => void retryMachine()} />} /></Centered>;
	} else if (!snapshot) {
		content = <Centered><EmptyState icon="warning" iconColor={t.red} title="Couldn't load the conversation" message={conversation.error} action={<Button title="Retry" icon="refresh" loading={conversationRetry.retrying} onPress={conversationRetry.retry} />} /></Centered>;
	} else {
		content = timelineMounted ? (
			<ChatLinkProvider onLinkOpen={openLink} sessionName={nameOfSession}>
				<ChatTimeline
					snapshot={snapshot}
					liveReplies={conversation.liveReplies}
					loadingOlder={conversation.loadingOlder}
					olderError={conversation.olderError}
					onLoadOlder={conversation.loadOlder}
					// A request left open when the session ended cannot be answered.
					approvalPending
					inputPending
					onDecide={nothing}
					onResolveInput={nothing}
					emptyHeading="No messages"
				/>
			</ChatLinkProvider>
		) : null;
	}

	return (
		<View style={styles.screen} testID="archived-chat">
			{/* A refresh that failed over saved history, as the live chat shows it:
			    the machine can answer the board and still fail this conversation. */}
			{snapshot && loadError && dismissedError !== loadError.key ? (
				<InlineBanner tone="danger" icon="offline" title={loadError.title} body={loadError.body} action="Retry" progress={conversationRetry.retrying ? "Refreshing conversation…" : undefined} onPress={conversationRetry.retrying ? undefined : conversationRetry.retry} onDismiss={() => setDismissedError(loadError.key)} />
			) : null}
			<View style={styles.conversation}>{content}</View>
			{bar}
		</View>
	);
}

/** A state filling the conversation's place; one the reader must know of is announced. */
function Centered({ children, alert = true }: { children: ReactNode; alert?: boolean }) {
	const styles = useThemedStyles(makeStyles);
	return <View accessibilityRole={alert ? "alert" : undefined} style={styles.center}>{children}</View>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	conversation: { flex: 1 },
	center: { flex: 1, justifyContent: "center", backgroundColor: t.bgBase },
	bar: {
		borderTopWidth: rowDividerWidth,
		borderTopColor: t.borderSubtle,
		backgroundColor: t.bgBase,
		paddingLeft: space.lg,
		paddingRight: space.md,
		paddingTop: space.sm,
	},
	barRow: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: touchTarget },
	barCopy: { flex: 1, minWidth: 0, gap: space.hair },
	barTitle: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontWeight: "500" },
	barError: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
