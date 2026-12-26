import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useLayoutEffect } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { hostRouteMatches, machineState } from "../../../lib/hostRoute";
import { MachineOfflineState } from "../../../lib/MachineOfflineState";
import { MachineRejectedState } from "../../../lib/MachineRejectedState";
import { Spinner } from "../../../lib/Spinner";
import { HostScope, useAppSelector } from "../../../lib/store";
import type { Theme } from "../../../lib/theme";
import { useThemedStyles } from "../../../lib/ThemeProvider";
import { ToastHost } from "../../../lib/Toast";
import { space } from "../../../lib/tokens";
import { Button, EmptyState } from "../../../lib/ui";
import { useToast } from "../../../lib/useToast";
import type { FileRowAction } from "../../../lib/files/FileRowMenu.types";
import { FileSearchBar, useFileSearch } from "../../../lib/files/FileSearch";
import { FolderList, SearchResults } from "../../../lib/files/FolderList";
import { splitPath } from "../../../lib/files/model";
import { REVIEW_BUTTON_CLEARANCE, REVIEW_BUTTON_RISE } from "../../../lib/files/ReviewButton.types";
import { ReviewButton } from "../../../lib/files/ReviewButton";
import { reviewKey } from "../../../lib/files/reviewStore";
import { useFileActions } from "../../../lib/files/useFileActions";
import { useReviewSender } from "../../../lib/files/useReviewSender";
import { useFilesBackend } from "../../../lib/files/useFilesBackend";
import { useBranchBackend, useRouteSelection } from "../../../lib/files/useChangeList";
import type { SelectionParams } from "../../../lib/files/selection";

export { RouteErrorBoundary as ErrorBoundary } from "../../../lib/RouteErrorBoundary";

/**
 * One folder of the session's worktree, titled with its name. Each folder is
 * its own page, so going back climbs a level and the back button's history
 * lists the way down. The header's search still reaches the whole worktree.
 */
export default function SessionFolderScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><SessionFolderContent /></HostScope> : <SessionFolderContent />;
}

function SessionFolderContent() {
	const params = useLocalSearchParams<{ sessionId: string; hostId?: string; dir?: string } & SelectionParams>();
	const { sessionId, hostId: routeHostId, dir: dirParam } = params;
	// The branch the Files screen was comparing, whose tip this folder lists.
	const selection = useRouteSelection(params);
	const id = String(sessionId ?? "");
	// A trailing slash would name no folder.
	const dir = String(dirParam ?? "").replace(/\/+$/, "");
	const router = useRouter();
	const navigation = useNavigation();
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const appLoading = useAppSelector((state) => state.loading);
	const appMachine = useAppSelector(machineState);
	const { backend, cloud, signedOut, unreachable } = useFilesBackend();
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const styles = useThemedStyles(makeStyles);
	const review = useReviewSender(backend, reviewKey(currentHostId, id), id);
	const toast = useToast();
	const { openFile, openFolder, openReview, act } = useFileActions({ sessionId: id, hostId: routeHostId, toast, selection });
	const branchBackend = useBranchBackend(hostMatches ? backend : null, selection.branch);
	const search = useFileSearch(hostMatches ? branchBackend : null, id);
	const insets = useSafeAreaInsets();
	const name = splitPath(dir).name || "Worktree";

	useLayoutEffect(() => {
		navigation.setOptions({ title: name });
	}, [name, navigation]);

	const openPath = useCallback((path: string, changed: boolean) => openFile(path, changed ? "diff" : "file"), [openFile]);
	const pathAction = useCallback((action: FileRowAction, path: string) => act(action, { path }), [act]);

	if (!hostMatches) return <View style={styles.center}><EmptyState icon="monitor" title="These files belong to another machine" message="Open them from that machine's session." action={<Button title="Open board" icon="workers" onPress={() => router.dismissTo("/")} />} /></View>;
	// A cold start (a deep link, a notification) lands before the saved pairing
	// loads; that is not "offline" yet.
	if (signedOut) return <View style={styles.center}><EmptyState icon="cloud" title="Signed out of Orchestrator Cloud" message="Sign in from Settings to see this session's files." /></View>;
	if (unreachable) return <View style={styles.center}><EmptyState icon="cloud" title="Can't reach Orchestrator Cloud" message={unreachable.message} action={<Button title="Retry" icon="refresh" loading={unreachable.retrying} onPress={unreachable.retry} />} /></View>;
	if (!backend && (appLoading || cloud)) return <View style={styles.center}><Spinner size="large" accessibilityLabel="Connecting" /></View>;
	// Not for a connection an app switch closed: that one reconnects. A machine
	// that refused this phone says so rather than spinning (see machineState).
	const machine = !backend ? appMachine : "ok";
	if (machine === "rejected") return <View style={styles.center}><MachineRejectedState /></View>;
	if (machine === "offline") return <View style={styles.center}><MachineOfflineState message="Files load once the app reconnects." /></View>;

	const bottomInset = review.comments.length ? REVIEW_BUTTON_CLEARANCE : space.xxl;
	return (
		<View style={styles.screen}>
			<FileSearchBar search={search} />
			{search.active ? (
				<SearchResults query={search.query} results={search.results} searching={search.searching} bottomInset={bottomInset} onOpenFile={openPath} onAction={pathAction} />
			) : (
				<FolderList
					backend={branchBackend}
					sessionId={id}
					dir={dir}
					bottomInset={bottomInset}
					onOpenFile={openPath}
					onOpenFolder={openFolder}
					onAction={pathAction}
				/>
			)}
			<ReviewButton count={review.comments.length} onPress={openReview} />
			<ToastHost toast={toast} bottomOffset={review.comments.length ? insets.bottom + REVIEW_BUTTON_RISE : undefined} />
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, padding: space.xxl, backgroundColor: t.bgBase },
});
