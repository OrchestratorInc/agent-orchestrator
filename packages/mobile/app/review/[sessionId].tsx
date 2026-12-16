import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { isAppActive } from "../../lib/appStatePoll";
import { buildReviewBlocks } from "../../../shared/review/review-comments";
import { sessionTitle, type DashboardSession, type SessionPRSummary, type SessionReviews } from "../../lib/api";
import { canRestore } from "../../lib/sessionStatus";
import { AoError } from "../../../shared/telemetry/ao-error";
import { RECONNECTING_ACTION_COPY, userFacingError } from "../../lib/connectionError";
import { AppSymbol } from "../../lib/AppSymbol";
import { haptics } from "../../lib/haptics";
import { Feather } from "../../lib/icons";
import { hostRouteMatches } from "../../lib/hostRoute";
import { ItemActionsMenu } from "../../lib/item-actions-menu";
import type { ItemAction } from "../../lib/item-actions-menu.types";
import { openGitHub } from "../../lib/openGitHub";
import { useOpenPage } from "../../lib/pageNavigation";
import { mergeReadiness, type MergeTone } from "../../lib/prMerge";
import { prMergeKey, trackPRMerge, usePRMerge } from "../../lib/prMergeTracker";
import { usePressFeedback } from "../../lib/pressFeedback";
import { refreshControlColors } from "../../lib/refreshControlColors";
import { useReviewBackend, type ReviewBackend } from "../../lib/reviewBackend";
import { ReviewActionButton } from "../../lib/review-action-button";
import { ReviewCommentsSection, type ReviewReplyTarget } from "../../lib/ReviewCommentsSection";
import { reviewerStatusLine, reviewNowAction, reviewNowLabels } from "../../lib/reviewCommentView";
import { ReviewReplyDock } from "../../lib/ReviewReplyDock";
import { sentScope } from "../../lib/reviewSent";
import { fileRoute } from "../../lib/files/navigation";
import { latestAutoReviewFailure, previousRouteIsWorker, pullRequestSummaryForURL, reviewerControls, reviewerDestination, reviewForPullRequest, workerRouteForSession } from "../../lib/reviewView";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { isCloudHost } from "../../lib/cloud/mapping";
import { HostScope, useApp } from "../../lib/store";
import { statusVisual, type Theme } from "../../lib/theme";
import { useTheme, useThemedStyles } from "../../lib/ThemeProvider";
import { AgentLogo } from "../../lib/AgentLogo";
import { rowDividerWidth } from "../../lib/divider";
import { Spinner } from "../../lib/Spinner";
import { SwipeToMerge } from "../../lib/SwipeToMerge";
import { symbols } from "../../lib/symbols";
import { toolbarIcon } from "../../lib/toolbarIcon";
import { iconSize, space, touchTarget, type } from "../../lib/tokens";
import { Button, Dot, EmptyState, ListSectionHeader } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

export default function ReviewDetailScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><ReviewDetailContent /></HostScope> : <ReviewDetailContent />;
}

function ReviewDetailContent() {
	const t = useTheme();
	const insets = useSafeAreaInsets();
	const styles = useThemedStyles(makeStyles);
	const navigation = useNavigation();
	const router = useRouter();
	const openPage = useOpenPage();
	const { sessionId, prUrl, prNumber, hostId: routeHostId } = useLocalSearchParams<{ sessionId: string; prUrl?: string; prNumber?: string; hostId?: string }>();
	const { sessions, currentHostId, restore, refresh: refreshBoard } = useApp();
	// The paired machine's daemon, or Orchestrator Cloud for a cloud worker.
	const { backend, signedOut } = useReviewBackend();
	// A guest in a shared Cloud session reads the review and asks the owner to merge; the rest is the owner's.
	const guest = Boolean(backend?.guest);
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const listedWorker = sessions.find((session) => session.id === sessionId);
	// The board poll holds live workers only on a daemon that pages its archive,
	// so an archived worker is read from its machine. The listed copy wins, so the
	// row flips to Open once a restore refreshes the host. The read is fresh each
	// time the worker leaves the poll, not readSession's cached answer: a worker
	// first read while live and later archived would otherwise keep its old status.
	const [readWorker, setReadWorker] = useState<DashboardSession | null>();
	const listed = Boolean(listedWorker);
	useEffect(() => {
		if (listed) { setReadWorker(undefined); return; }
		if (!hostMatches || !backend || !sessionId) return;
		let current = true;
		void backend.worker(sessionId).then((read) => read, () => null).then((read) => { if (current) setReadWorker(read); });
		return () => { current = false; };
	}, [backend, hostMatches, listed, sessionId]);
	const worker = listedWorker ?? readWorker ?? undefined;
	const autoReviewEnabled = worker?.autoReviewEnabled === true;
	const [data, setDataState] = useState<SessionReviews>();
	const [prs, setPRsState] = useState<SessionPRSummary[]>([]);
	// The page polls every 2 s while a review runs or auto-review is on. An answer
	// matching what is shown keeps the objects on screen, so the comment list is
	// not rebuilt and its rows do not re-render for it.
	const shown = useRef({ data: "", prs: "" });
	const setData = useCallback((next: SessionReviews | undefined) => {
		const json = next ? JSON.stringify(next) : "";
		if (next && json === shown.current.data) return;
		shown.current.data = json;
		setDataState(next);
	}, []);
	const setPRs = useCallback((next: SessionPRSummary[]) => {
		const json = JSON.stringify(next);
		if (json === shown.current.prs) return;
		shown.current.prs = json;
		setPRsState(next);
	}, []);
	// The comment the reply dock answers, docked where the merge bar sits.
	const [replyTarget, setReplyTarget] = useState<ReviewReplyTarget>();
	const [error, setError] = useState("");
	// Kept apart from `error`: a quiet poll clears that, and it renders far below the row.
	const [workerError, setWorkerError] = useState("");
	const [reviewNotice, setReviewNotice] = useState("");
	const [dismissedAutoFailureId, setDismissedAutoFailureId] = useState<string>();
	const [refreshing, setRefreshing] = useState(false);
	// Bumped by a pull to refresh, so what the page reads beside the review is read again too.
	const [refreshCount, setRefreshCount] = useState(0);
	const [pageMutation, setMutation] = useState<"review" | "restore" | string>();
	// The reviewer row keeps clear of the button and menu laid over its end,
	// whose width follows the label and the text size.
	const [trailingWidth, setTrailingWidth] = useState<number>();
	const rowFeedback = usePressFeedback("row");
	const dismissFeedback = usePressFeedback("icon");
	const latestLoad = useRef(0);
	// A Cloud review belongs to one account and organization: another one
	// (a sign-out, a switch) clears what this page shows and drops its loads still out.
	const { account: cloudAccount, org: cloudOrg } = useCloud();
	const scope = isCloudHost(currentHostId) ? `${cloudAccount?.id ?? ""}/${cloudOrg?.id ?? ""}` : "";
	const shownScope = useRef(scope);
	useEffect(() => {
		if (shownScope.current === scope) return;
		shownScope.current = scope;
		latestLoad.current++;
		setData(undefined);
		setPRs([]);
		setReadWorker(undefined);
	}, [scope]);

	// The backend on screen: a reload started by an earlier scope's action (a
	// review requested, a merge) finishing later must not show that scope's review.
	const shownBackend = useRef(backend);
	shownBackend.current = backend;
	// What an action runs over: the connection as of now, not the render that made
	// it (a confirmation can stay open across a reconnect). Without one, while the
	// app re-races the machine's endpoints, the action says so instead of nothing.
	const connection = () => {
		if (!shownBackend.current) setError(RECONNECTING_ACTION_COPY);
		return shownBackend.current;
	};
	const load = useCallback(async (quiet = false) => {
		if (!hostMatches || !backend || !sessionId || shownBackend.current !== backend) return;
		const request = ++latestLoad.current;
		if (!quiet) setError("");
		try {
			const [next, nextPRs] = await Promise.all([backend.reviews(sessionId), backend.pullRequests(sessionId).catch(() => undefined)]);
			if (request === latestLoad.current && shownBackend.current === backend) {
				setData(next);
				if (nextPRs) setPRs(nextPRs);
				setError("");
			}
		} catch (value) {
			if (!quiet && request === latestLoad.current && shownBackend.current === backend) setError(userFacingError(value, "Could not load this review."));
		}
	}, [backend, hostMatches, sessionId]);

	useFocusEffect(useCallback(() => { void load(); }, [load]));
	// After a change on the provider (a reply, a resolve, its threads read): quiet, so a failed read keeps what shows.
	const reload = useCallback(() => load(true), [load]);
	const review = reviewForPullRequest(data?.reviews ?? [], prUrl, Number(prNumber) || undefined);
	const autoReviewFailure = latestAutoReviewFailure(data?.reviews ?? [], autoReviewEnabled);
	const autoReviewFailureId = autoReviewFailure?.id;
	useEffect(() => {
		if (!autoReviewFailureId || autoReviewFailureId === dismissedAutoFailureId) return;
		const timer = setTimeout(() => setDismissedAutoFailureId(autoReviewFailureId), 10_000);
		return () => clearTimeout(timer);
	}, [autoReviewFailureId, dismissedAutoFailureId]);
	useLayoutEffect(() => navigation.setOptions({
		title: review?.title || "Pull request",
		headerTitleStyle: { color: t.textPrimary, fontFamily: "DMSans_600SemiBold", fontWeight: "600" },
	}), [navigation, review?.title, t.textPrimary]);
	// Memoized: each new element re-registers the header's items, and the page
	// re-renders on every poll while a review runs.
	const reviewPRUrl = review?.prUrl;
	const reviewPRNumber = review?.prNumber;
	const harness = data?.reviewerHarness;
	const headerItems = useMemo(() => reviewPRUrl ? (
		<Stack.Toolbar placement="right">
			<Stack.Toolbar.Button icon={toolbarIcon("openExternal")} accessibilityLabel={`Open pull request ${reviewPRNumber} in GitHub`} onPress={() => void openGitHub(reviewPRUrl)} />
			{guest ? null : <Stack.Toolbar.Button icon={toolbarIcon("more")} accessibilityLabel="More review actions" onPress={() => router.push({ pathname: "/sheets/review-actions", params: { sessionId, prUrl: reviewPRUrl, reviewer: harness ?? "", hostId: routeHostId } })} />}
		</Stack.Toolbar>
	) : null, [guest, harness, reviewPRNumber, reviewPRUrl, routeHostId, router, sessionId]);
	const observedPR = review ? pullRequestSummaryForURL(prs, review.prUrl) : undefined;
	// The PR's comments, the Orchestrator's and the provider's in one list, as the desktop's Reviews tab builds them.
	const reviewTitle = review?.title;
	const reviews = data?.reviews;
	const runs = data?.runs;
	const block = useMemo(() => reviewPRUrl && reviewPRNumber !== undefined ? buildReviewBlocks({
		openPRs: [{ url: reviewPRUrl, number: reviewPRNumber, title: reviewTitle }],
		providerPRs: observedPR ? [observedPR] : [],
		reviewStates: reviews ?? [],
		runs: runs ?? [],
	})[0] : undefined, [observedPR, reviewPRNumber, reviewPRUrl, reviewTitle, reviews, runs]);
	// Stable, with the list above, so the Comments section skips the page's other renders.
	const cloudHost = isCloudHost(currentHostId);
	const viewInFile = useCallback((file: string, line?: number) => openPage(fileRoute(sessionId, file, routeHostId, undefined, line)), [openPage, routeHostId, sessionId]);
	// The merge is kept for the app, not this page: one started here and still
	// running, or finished, after a trip back to the list is shown on return.
	const mergeKey = observedPR ? prMergeKey(currentHostId, observedPR.url) : undefined;
	const trackedMerge = usePRMerge(mergeKey);
	const merging = trackedMerge?.status === "merging";
	// Blocks the page's other actions while the merge runs, as each of them does.
	const mutation = pageMutation ?? (merging ? "merge" : undefined);
	// Whoever reads the PR may still say open just after the merge returns. Show
	// the merge at once and poll until it agrees; the tracker stops holding it
	// after a minute.
	const awaitingMerge = trackedMerge?.status === "merged" && observedPR?.state !== "merged";
	useEffect(() => {
		if (!awaitingMerge) return;
		void load(true);
		const timer = setInterval(() => { if (isAppActive()) void load(true); }, 2_000);
		return () => clearInterval(timer);
	}, [awaitingMerge, load]);
	useEffect(() => {
		if (review?.status !== "running" && !autoReviewEnabled) return;
		const timer = setInterval(() => { if (isAppActive()) void load(true); }, 2_000);
		return () => clearInterval(timer);
	}, [autoReviewEnabled, load, review?.status]);

	const refresh = async () => {
		if (!connection()) return;
		setRefreshCount((count) => count + 1);
		setRefreshing(true);
		await load();
		setRefreshing(false);
	};

	if (!hostMatches) return <View style={styles.center}><EmptyState icon="git-pull-request" title="Review belongs to another machine" message="Open it from that machine's session." /></View>;
	if (signedOut) return <View style={styles.center}><EmptyState icon="git-pull-request" title="Signed out of Orchestrator Cloud" message="Sign in from Settings to see this pull request." /></View>;
	if (!data && !error) return <View style={styles.center}><Spinner size="large" accessibilityLabel="Loading review" /></View>;
	if (!data || !review) return <EmptyState icon={error ? "warning" : "git-pull-request"} iconColor={error ? t.red : undefined} title={error ? "Could not load review" : "No review found"} message={error || "Orchestrator has no review state for this pull request yet."} action={<Button title="Try again" icon="refresh" onPress={() => void load()} />} />;
	// One button for the whole session, as on desktop. Automatic review does not lock it.
	const primaryAction = reviewNowAction(data, review);
	const status = reviewerStatusLine(data, review);
	const openReviewer = () => {
		const destination = reviewerDestination(data, review, sessionId, routeHostId);
		if (!destination) return;
		openPage(destination);
	};
	const restoreReviewer = async () => {
		if (mutation) return;
		const restoreSession = connection()?.restoreReviewer;
		if (!restoreSession) return;
		haptics.tap();
		setMutation("restore");
		setError("");
		try {
			await restoreSession(sessionId);
			await load();
		} catch (value) {
			setError(userFacingError(value, "Could not restore the reviewer."));
		} finally {
			setMutation(undefined);
		}
	};
	const openWorker = () => {
		if (!worker) return;
		const state = navigation.getState();
		if (state && previousRouteIsWorker(state.routes, state.index, worker.id) && router.canGoBack()) router.back();
		else openPage(workerRouteForSession(worker, routeHostId ?? currentHostId ?? undefined));
	};
	const restoreWorker = async () => {
		if (!worker || mutation) return;
		setMutation("restoreWorker");
		setWorkerError("");
		try {
			await restore(worker.id, routeHostId ?? currentHostId ?? undefined);
		} catch (value) {
			setWorkerError(userFacingError(value, "Could not restore the worker."));
		} finally {
			setMutation(undefined);
		}
	};
	const confirmKillReviewer = () => {
		if (mutation || !data.reviewerHandleId || autoReviewEnabled || !connection()?.killReviewer) return;
		Alert.alert("Stop reviewer session?", "This closes the persistent reviewer and cancels any review it is currently running. Review history is preserved.", [
			{ text: "Keep reviewer", style: "cancel" },
			{ text: "Stop reviewer", style: "destructive", onPress: () => void (async () => {
				const kill = connection()?.killReviewer;
				if (!kill) return;
				setMutation("kill"); setError("");
				try { setData(await kill(sessionId)); haptics.success(); }
				catch (value) { setError(userFacingError(value, "Could not stop the reviewer session.")); }
				finally { setMutation(undefined); }
			})() },
		]);
	};
	const runPrimaryAction = async () => {
		if (primaryAction === "none" || mutation) return;
		const live = connection();
		if (!live) return;
		haptics.tap();
		setMutation("review");
		setError("");
		setReviewNotice("");
		try {
			if (primaryAction === "stop") await live.cancel(sessionId);
			else {
				const result = await live.trigger(sessionId);
				if (!result.created) setReviewNotice("This commit has already been reviewed. Push a new commit to run another review.");
			}
			await load();
		} catch (value) {
			setError(userFacingError(value, "The review action failed."));
		} finally {
			setMutation(undefined);
		}
	};
	const providerPR = observedPR ?? { number: review.prNumber, url: review.prUrl };
	const reply = async (target: ReviewReplyTarget, body: string) => {
		// Thrown, not skipped: the dock keeps the text and says why it did not post.
		const live = shownBackend.current;
		if (!live) throw new AoError("REVIEW_BACKEND_RECONNECTING", RECONNECTING_ACTION_COPY);
		const post = live.reply;
		if (!post) return;
		const { comment } = target;
		await post({ number: providerPR.number, url: providerPR.url }, body, comment.kind === "inline" ? comment.threadId : undefined);
		setReplyTarget(undefined);
		await reload();
	};
	const hostKey = routeHostId ?? currentHostId ?? "";

	// Cloud has no reviewer session to restore or stop: its reviewers run as
	// conversations, opened while there is one.
	const daemonControls = reviewerControls(data, review, sessionId);
	const controls = isCloudHost(currentHostId) ? { open: daemonControls.open === "chat" ? "chat" as const : undefined, restore: false, stop: false } : daemonControls;
	const pr = observedPR && awaitingMerge ? { ...observedPR, state: "merged" as const } : observedPR;
	const merge = pr ? mergeReadiness(pr) : undefined;
	const closedPR = pr?.state === "merged" || pr?.state === "closed";
	// Kept with the merge, so a page opened after it failed still says why.
	const mergeError = trackedMerge?.status === "failed" && pr ? userFacingError(trackedMerge.error, `Could not merge PR #${pr.number}.`) : "";
	// The swipe itself is the confirmation; only the screen reader path asks again.
	// Everything after the call runs whether or not this page is still shown.
	const runMerge = async (): Promise<boolean> => {
		if (!pr || !mergeKey || !merge?.canMerge || mutation) return false;
		const live = connection();
		if (!live) return false;
		setError("");
		try { await trackPRMerge(mergeKey, async () => { await live.merge(sessionId, pr); }); }
		catch { return false; }
		haptics.success();
		// The board, and the PR list and worker rows drawn from it, show the merge now.
		void refreshBoard().catch(() => {});
		return true;
	};
	const confirmMerge = () => {
		if (!pr || !merge?.canMerge || mutation || !connection()) return;
		Alert.alert(`Merge PR #${pr.number}?`, `This will squash-merge PR #${pr.number} in the remote repository.`, [
			{ text: "Cancel", style: "cancel" },
			{ text: "Merge", onPress: () => void runMerge() },
		]);
	};

	const reviewerHarness = data.reviewerSurface?.harness || data.reviewerHarness || "";
	// The reviewer session's controls, in one menu beside Review now.
	const reviewerActions: ItemAction[] = [
		...(controls.open ? [{ id: "open", label: controls.open === "chat" ? "Open reviewer chat" : "Open reviewer terminal", icon: controls.open === "chat" ? "chat" as const : "terminal" as const, onPress: openReviewer }] : []),
		...(controls.restore ? [{ id: "restore", label: "Restore reviewer", icon: "refresh" as const, onPress: () => void restoreReviewer() }] : []),
		...(controls.stop && !autoReviewEnabled ? [{ id: "stop", label: "Stop reviewer session", icon: "stop" as const, destructive: true, onPress: confirmKillReviewer }] : []),
	];
	const statusColor = status.kind === "working" ? t.orange : status.kind === "failed" ? t.red : t.textTertiary;
	const closedNote = closedPR ? `No new reviews: this pull request is ${pr?.state}.` : undefined;

	return (
		<View style={styles.screen}>
		{headerItems}
		<ScrollView style={styles.scroll} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} {...refreshControlColors(t)} />}>
			{/* Flat rows under section labels, like the worker board and project pages. */}
			<ListSectionHeader label="Pull request" />
			<View style={styles.row}>
				<View style={styles.main}>
					<View style={styles.eyebrow}>
						<Feather name="git-pull-request" size={iconSize.sm} color={t.textSecondary} />
						<Text style={styles.eyebrowText} numberOfLines={1}>PR #{review.prNumber}{pr?.targetBranch ? ` into ${pr.targetBranch}` : ""}</Text>
					</View>
					<Text style={styles.title} numberOfLines={2}>{review.title}</Text>
					{merge ? <View style={styles.statusLine}>
						<Dot color={toneColor(t, merge.tone)} size={6} />
						<Text style={[styles.statusStrong, { color: toneColor(t, merge.tone) }]}>{merge.label}</Text>
					</View> : null}
					{merge?.reason ? <Text style={styles.detail}>{merge.reason}</Text> : null}
				</View>
			</View>

			{worker ? <>
				<ListSectionHeader label="Worker" />
				<WorkerRow worker={worker} restorable={!guest} restoring={mutation === "restoreWorker"} disabled={Boolean(mutation)} onOpen={openWorker} onRestore={() => void restoreWorker()} />
				{workerError ? <Text accessibilityRole="alert" style={[styles.note, styles.noteError]}>{workerError}</Text> : null}
			</> : null}

			<ListSectionHeader label="Reviewer" />
			{/* The row opens the reviewer; Review now and the menu are laid over its
			    end rather than inside its Pressable, so a tap on them never also opens it.
			    The verdict lives on the review in Comments, as on the desktop. */}
			<View>
			<Pressable accessibilityRole={controls.open ? "button" : undefined} accessibilityLabel={controls.open ? `Open reviewer ${controls.open}. ${status.label}` : undefined} disabled={!controls.open || Boolean(mutation)} onPress={openReviewer} android_ripple={rowFeedback.android_ripple} style={({ pressed }) => [styles.row, { paddingRight: trailingWidth === undefined ? OVERLAY_RESERVE : trailingWidth + OVERLAY_INSET + space.md }, pressed && rowFeedback.pressed]}>
				<View style={styles.main}>
					<View style={styles.eyebrow}>
						{reviewerHarness ? <AgentLogo harness={reviewerHarness} size={iconSize.sm} /> : <AppSymbol name="account" size={iconSize.sm} />}
						<Text style={styles.eyebrowText} numberOfLines={1}>Orchestrator reviewer</Text>
					</View>
					<Text style={styles.title} numberOfLines={1}>{reviewerName(reviewerHarness)}</Text>
					{/* The label beside its dot, and the commit and time on a line of their own
					    under it: beside Review now there is no room for both on one line. */}
					<View accessibilityRole={status.kind === "working" ? "text" : undefined}>
						<View style={styles.statusLine}>
							<Dot color={statusColor} size={STATUS_DOT} breathing={status.kind === "working"} />
							<Text style={[styles.statusStrong, styles.statusWrap, { color: status.kind === "quiet" ? t.textSecondary : statusColor }]} numberOfLines={1}>{status.label}</Text>
						</View>
						{status.facts.length ? <Text style={[styles.detail, styles.mono, styles.statusFacts]} numberOfLines={1}>{status.facts.join(" · ")}</Text> : null}
					</View>
				</View>
			</Pressable>
				<View style={styles.overlaySlot} pointerEvents="box-none">
				<View style={styles.trailing} onLayout={(event) => setTrailingWidth(event.nativeEvent.layout.width)}>
					{primaryAction !== "none" && !closedPR && !guest
						? <ReviewActionButton label={reviewNowLabels[primaryAction]} icon={primaryAction === "stop" ? symbols.close : PLAY} tone={primaryAction === "stop" ? "destructive" : "filled"} busy={mutation === "review"} disabled={Boolean(mutation)} onPress={() => void runPrimaryAction()} />
						: null}
					<ItemActionsMenu accessibilityLabel="Reviewer session actions" actions={reviewerActions} loading={mutation === "kill" || mutation === "restore"} disabled={Boolean(mutation)} />
				</View>
				</View>
			</View>
			{closedNote ? <Text style={styles.note}>{closedNote}</Text> : null}
			{controls.stop && autoReviewEnabled ? <Text style={styles.note}>Turn off automatic review before stopping its reviewer session.</Text> : null}
			{data.reviewerSurface?.controllerError ? <Text accessibilityRole="alert" style={[styles.note, styles.noteError]}>{data.reviewerSurface.controllerError}</Text> : null}
			{reviewNotice ? <View style={styles.inlineNote}><AppSymbol name="checkmark" size={iconSize.sm} color={t.green} /><Text style={[styles.inlineNoteText, { color: t.green }]}>{reviewNotice}</Text></View> : null}
			{autoReviewFailure && autoReviewFailure.id !== dismissedAutoFailureId ? <View accessibilityRole="alert" style={styles.inlineNote}>
				<AppSymbol name="error" size={iconSize.sm} color={t.red} />
				<Text style={[styles.inlineNoteText, { color: t.red }]}><Text style={styles.inlineNoteStrong}>Automatic review failed. </Text>{autoReviewFailure.body.trim()}</Text>
				<Pressable accessibilityRole="button" accessibilityLabel="Dismiss automatic review failure" android_ripple={dismissFeedback.android_ripple} onPress={() => setDismissedAutoFailureId(autoReviewFailure.id)} style={({ pressed }) => [styles.dismiss, pressed && dismissFeedback.pressed]}><AppSymbol name="close" size={iconSize.md} color={t.red} /></Pressable>
			</View> : null}
			{error || mergeError ? <Text accessibilityRole="alert" style={[styles.note, styles.noteError]}>{error || mergeError}</Text> : null}

			{/* On while the machine reconnects (backend null after an app switch), so
			    its Open/Resolved choice and open rows survive; requests wait for it. */}
			{block ? <ReviewCommentsSection
				block={block}
				backend={backend}
				sessionId={sessionId}
				sentScope={sentScope(hostKey, sessionId)}
				runs={runs ?? NO_RUNS}
				onChanged={reload}
				onReply={setReplyTarget}
				onViewInFile={cloudHost ? undefined : viewInFile}
				readOnly={guest}
			/> : null}
		</ScrollView>
		{/* The reply dock takes the bottom while it is open; otherwise the merge bar,
		    docked within thumb reach like a checkout's slide-to-pay. It stays after
		    the merge as a purple "Merged" bar rather than vanishing. */}
		{replyTarget ? <ReviewReplyDock key={replyTarget.comment.key} target={replyTarget} bottomInset={insets.bottom} connected={Boolean(backend)} onSend={(body) => reply(replyTarget, body)} onClose={() => setReplyTarget(undefined)} />
		: guest && pr && pr.state !== "merged" ? merge?.canMerge && backend?.requestMerge ? <View style={[styles.mergeFooter, styles.requestFooter, { paddingBottom: Math.max(insets.bottom, space.md) }]}>
			<RequestMerge backend={backend} sessionId={sessionId} pr={pr} refreshKey={refreshCount} />
		</View> : null
		: pr && (merge?.canMerge || merging || pr.state === "merged") ? <View style={[styles.mergeFooter, { paddingBottom: Math.max(insets.bottom, space.md) }]}>
			<SwipeToMerge label={`Swipe to merge PR #${pr.number}`} busyLabel="Merging…" merged={pr.state === "merged"} mergedLabel={`Merged PR #${pr.number}`} busy={merging} disabled={Boolean(pageMutation)} onMerge={runMerge} onAccessibilityActivate={confirmMerge} />
		</View> : null}
		</View>
	);
}

/**
 * The worker that owns this pull request, so the PR page leads back to its chat
 * the way the chat leads to the PR page. Built like the reviewer row below it.
 */
function WorkerRow({ worker, restorable, restoring, disabled, onOpen, onRestore }: { worker: DashboardSession; restorable: boolean; restoring: boolean; disabled: boolean; onOpen: () => void; onRestore: () => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const rowFeedback = usePressFeedback("row");
	// The row keeps clear of the button laid over its end.
	const [trailingWidth, setTrailingWidth] = useState<number>();
	const title = sessionTitle(worker);
	// A worker whose spawn failed before it had a workspace cannot be restored: it only opens.
	const terminated = restorable && canRestore(worker);
	const visual = statusVisual(t, worker.status);
	// The daemon's phrase ("Fixing CI failures") when it says more than the status.
	const phrase = worker.displayStatus?.trim();
	const detail = phrase && phrase.toLowerCase() !== visual.label.toLowerCase() ? ` · ${phrase}` : "";
	return <View>
		<Pressable accessibilityRole="button" accessibilityLabel={`Open worker ${title}. ${visual.label}.`} disabled={disabled} onPress={onOpen} android_ripple={rowFeedback.android_ripple} style={({ pressed }) => [styles.row, { paddingRight: trailingWidth === undefined ? WORKER_RESERVE : trailingWidth + OVERLAY_INSET + space.md }, pressed && rowFeedback.pressed]}>
			<View style={styles.main}>
				<View style={styles.eyebrow}>
					{worker.harness ? <AgentLogo harness={worker.harness} size={iconSize.sm} /> : <AppSymbol name="account" size={iconSize.sm} />}
					<Text style={styles.eyebrowText} numberOfLines={1}>{worker.harness ? reviewerName(worker.harness) : "Worker"}</Text>
				</View>
				<Text style={styles.title} numberOfLines={1}>{title}</Text>
				<View style={styles.statusLine}>
					<Dot color={visual.color} size={6} breathing={visual.breathing} />
					<Text style={[styles.statusStrong, { color: visual.color }]}>{visual.label}</Text>
					<Text style={styles.statusDetail} numberOfLines={1}>{detail}</Text>
				</View>
			</View>
		</Pressable>
		{/* Laid over the row, like the reviewer's, so the button is its own target. */}
		<View style={styles.overlaySlot} pointerEvents="box-none">
			<View onLayout={(event) => setTrailingWidth(event.nativeEvent.layout.width)}>
				{terminated
					? <ReviewActionButton label="Restore" accessibilityLabel="Restore worker" icon={symbols.refresh} tone="outlined" busy={restoring} disabled={disabled} onPress={onRestore} />
					: <ReviewActionButton label="Open" accessibilityLabel="Open worker" icon={symbols.chat} tone="filled" disabled={disabled} onPress={onOpen} />}
			</View>
		</View>
	</View>;
}

/** How often a guest's "Merge requested" is read again while the page is open, as the desktop does. */
const MERGE_REQUESTS_REFRESH_MS = 60_000;

/**
 * A guest's merge button: the owner merges, so the guest asks them to, as the
 * desktop's Request merge. It reads "Merge requested" while the owner hasn't
 * decided, from the project's requests.
 */
function RequestMerge({ backend, sessionId, pr, refreshKey }: { backend: ReviewBackend; sessionId: string; pr: { number: number; url: string }; refreshKey: number }) {
	const styles = useThemedStyles(makeStyles);
	const [requested, setRequested] = useState(false);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState("");
	useEffect(() => {
		let current = true;
		const read = () => void backend.mergeRequested?.(sessionId, pr.url).then((pending) => { if (current) setRequested(pending); }, () => undefined);
		read();
		const timer = setInterval(read, MERGE_REQUESTS_REFRESH_MS);
		return () => { current = false; clearInterval(timer); };
	}, [backend, pr.url, refreshKey, sessionId]);
	const ask = async () => {
		if (!backend.requestMerge || busy || requested) return;
		setBusy(true);
		setFailure("");
		try {
			await backend.requestMerge(sessionId, pr);
			haptics.success();
			setRequested(true);
		} catch (cause) {
			setFailure(userFacingError(cause, `Could not ask to merge PR #${pr.number}.`));
		} finally {
			setBusy(false);
		}
	};
	return <>
		<ReviewActionButton label={requested ? "Merge requested" : "Request merge"} accessibilityLabel={`Ask the owner to merge #${pr.number}`} icon={symbols.send} tone="filled" busy={busy} disabled={requested} onPress={() => void ask()} />
		{failure ? <Text accessibilityRole="alert" style={[styles.note, styles.noteError]}>{failure}</Text> : null}
	</>;
}

// The review row's run glyph, in each platform's set.
const PLAY = { ios: "play.fill", android: "play_arrow" } as const;

// Where the reviewer row's button and menu sit, and the room the row keeps for
// them until their width is known.
const OVERLAY_INSET = space.lg - space.xxs;
const NO_RUNS: SessionReviews["runs"] = [];
/** The status dot's size; the facts line under the label is indented past it. */
const STATUS_DOT = 6;
const OVERLAY_RESERVE = 150;
// The worker row has its button only, no menu.
const WORKER_RESERVE = 110;

function reviewerName(harness: string): string {
	if (!harness) return "Not selected";
	return harness.split("-").map(capitalize).join(" ");
}

function capitalize(value: string): string {
	return value ? value[0].toUpperCase() + value.slice(1) : value;
}

function toneColor(t: Theme, tone: MergeTone, tint = false): string {
	switch (tone) {
		case "green": return tint ? t.tintGreen : t.green;
		case "purple": return tint ? t.tintPurple : t.purple;
		case "amber": return tint ? t.tintAmber : t.amber;
		case "red": return tint ? t.tintRed : t.red;
		default: return tint ? t.bgSubtle : t.textSecondary;
	}
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	scroll: { flex: 1 },
	content: { paddingBottom: space.huge },
	center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.bgBase },
	// A worker row's metrics: eyebrow, title, status line, divider underneath.
	row: { minHeight: 76, flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle, backgroundColor: t.bgBase },
	requestFooter: { alignItems: "center", gap: space.sm },
	mergeFooter: { paddingHorizontal: space.lg, paddingTop: space.md, backgroundColor: t.bgBase, borderTopWidth: rowDividerWidth, borderTopColor: t.borderDefault },
	overlaySlot: { position: "absolute", right: OVERLAY_INSET, top: 0, bottom: 0, justifyContent: "center" },
	main: { flex: 1, minWidth: 0, gap: space.hair },
	trailing: { flexDirection: "row", alignItems: "center", gap: space.xxs },
	eyebrow: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 17 },
	eyebrowText: { fontFamily: "DMSans_500Medium", flex: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	title: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight, fontWeight: "600", letterSpacing: -0.15 },
	statusLine: { flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 },
	statusStrong: { fontFamily: "DMSans_600SemiBold", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "600" },
	statusWrap: { flexShrink: 1 },
	statusFacts: { paddingLeft: STATUS_DOT + space.xs },
	statusDetail: { fontFamily: "DMSans_400Regular", flexShrink: 1, marginLeft: -space.xs, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	detail: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	mono: { fontFamily: t.fontMono },
	note: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, paddingHorizontal: space.lg, paddingVertical: space.sm },
	noteError: { color: t.red },
	inlineNote: { flexDirection: "row", alignItems: "flex-start", gap: space.xs, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle },
	inlineNoteText: { flex: 1, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	// The close glyph keeps its place at the row's end; its touch target spills past it.
	dismiss: { width: touchTarget, height: touchTarget, marginVertical: -space.md, marginRight: -space.md, alignItems: "center", justifyContent: "center" },
	inlineNoteStrong: { fontFamily: "DMSans_600SemiBold", fontWeight: "600" },
	runRow: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.xxs, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderSubtle },
	runHead: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: touchTarget },
	runVerdict: { flex: 1, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	markdown: { marginTop: space.xs },
});
