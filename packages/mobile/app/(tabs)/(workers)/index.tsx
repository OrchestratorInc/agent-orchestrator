import { Stack, useFocusEffect, useNavigation, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Keyboard, Platform, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { useLargeTitle } from "../../../lib/largeTitle";
import { useBoardSidebar } from "../../../lib/BoardSidebar";
import { WorkerSearchField } from "../../../lib/WorkerSearchField";
import { SYSTEM_GLASS_HEADER } from "../../../lib/stackScreenOptions";
import { useTabBarFrost } from "../../../lib/frost";
import { boardTitle } from "../../../lib/board-tabs";
import { FreshnessLine } from "../../../lib/FreshnessLine";
import { useMachineFreshness } from "../../../lib/useMachineFreshness";
import { useApp } from "../../../lib/store";
import { useCloud } from "../../../lib/cloud/CloudProvider";
import { CLOUD_HOST_ID } from "../../../lib/cloud/mapping";
import { createSharedBoardRows } from "../../../lib/cloud/sharedRows";
import { useSharedProjects } from "../../../lib/cloud/useSharedProjects";
import { BoardHeaderItems } from "../../../lib/BoardHeaderItems";
import { useBoardFailure, useBoardFailureKind } from "../../../lib/useBoardFailure";
import { useErrorShown } from "../../../lib/telemetry/useErrorShown";
import { UnpairedState } from "../../../lib/UnpairedState";
import { AccountExpiredBanner } from "../../../lib/AccountExpiredBanner";
import type { Theme } from "../../../lib/theme";
import { useTheme, useThemedStyles } from "../../../lib/ThemeProvider";
import { useHeaderOverlap } from "../../../lib/useHeaderOverlap";
import { setNewTaskHandler } from "../../../lib/newTaskAction";
import { useScrollToTopOnReselect } from "../../../lib/boardTabReselect";
import { Button, EmptyState } from "../../../lib/ui";
import { WorkerBoardList, type BoardRow } from "../../../lib/worker-board-list";
import { useMenuRowWidths } from "../../../lib/useMenuRowWidth";
import type { ArchiveSource } from "../../../lib/archive/useArchivedSessions";
import { isArchived } from "../../../lib/agentsView";
import { latestEventAt } from "../../../lib/archive/archiveOrder";
import { useLatestArchivedAt } from "../../../lib/archive/useLatestArchivedAt";
import { idleFleet } from "../../../lib/workers-idle-copy";
import { WorkersIdleState } from "../../../lib/workers-idle-state";
import { hostedProjectKey } from "../../../lib/hostedRows";
import { workerFilterMenu } from "../../../lib/worker-filter-menu";
import { workerProjectMenu } from "../../../lib/worker-project-menu";
import { classifyLink, EMPTY_LINK_TRACKER } from "../../../lib/linkHealth";
import { WorkerMachineState } from "../../../lib/worker-machine-state";
import { useRefreshActions } from "../../../lib/useRefreshActions";
import { WorkerEnvironmentFilter } from "../../../lib/worker-environment-filter";
import {
	ALL_WORKER_ENVIRONMENTS,
	ALL_WORKER_PROJECTS,
	filterWorkersByEnvironmentAndProject,
	showsEnvironmentFilter,
	sortWorkerEnvironments,
	spawnProjectParam,
	workerBoardTitle,
	workerProjectForEnvironment,
	workerProjectLabel,
	workerProjectOptions,
} from "../../../lib/worker-controls";
import { space } from "../../../lib/tokens";
import { hostedProjectSections } from "../../../lib/hostedRows";
import { OrchestratorStrip } from "../../../lib/orchestrator-strip";
import { useOrchestratorLauncher } from "../../../lib/useOrchestratorLauncher";
import { reachIsLoading } from "../../../lib/machineConnection";

export { RouteErrorBoundary as ErrorBoundary } from "../../../lib/RouteErrorBoundary";

export default function FleetScreen() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);

	const router = useRouter();
	const tabBar = useTabBarFrost();
	const headerOverlap = useHeaderOverlap();
	const { config, configured, configResolved, connection, loading, error, refreshAll, refreshHost, allSessions, allProjects, hostStates, cloud, notificationsUnread, phoneNetwork } = useApp();
	const { status: cloudStatus, notificationsUnread: cloudUnread, watch: watchCloud, sessionsLoaded: cloudSessionsLoaded, sessionsError: cloudSessionsError, refreshSessions: refreshCloudSessions } = useCloud();
	// Cloud's own list answering is enough to draw the board: offline machines
	// re-racing in the background must not hold it on a spinner.
	const cloudReady = Boolean(cloud) && cloudSessionsLoaded;
	// Signed in, with Orchestrator Cloud still answering: not unpaired yet.
	const cloudPending = !cloud && (cloudStatus === "loading" || cloudStatus === "connecting");
	// Signed in to Cloud with its first list not in yet: still loading, not
	// idle. A first read that failed says so; the poll also tries again.
	const cloudLoading = Boolean(cloud) && !cloudSessionsLoaded && !cloudSessionsError;
	const cloudFailed = Boolean(cloud) && !cloudSessionsLoaded && Boolean(cloudSessionsError);
	// Cloud workers on this board refresh at the live rate while it is in front.
	useFocusEffect(useCallback(() => watchCloud(), [watchCloud]));
	const fleetLoading = hostStates.length ? hostStates.some((host) => reachIsLoading(host.reach)) : loading;
	const fleetError = hostStates.length > 1
		? hostStates.every((host) => host.reach.phase === "offline")
		: Boolean(error);
	const unreadCount = (hostStates.length > 1
		? hostStates.reduce((count, host) => count + host.notificationsUnread, 0)
		: notificationsUnread) + (cloud ? cloudUnread : 0);
	const [workerEnvironmentId, setWorkerEnvironmentId] = useState(ALL_WORKER_ENVIRONMENTS);
	const [workerProjectId, setWorkerProjectId] = useState(ALL_WORKER_PROJECTS);
	// hostStates is replaced on every poll (each machine stamps lastSyncAt), but
	// the memoised header menu only needs who the machines are. Rebuilding this on
	// every tick would register the header again mid-tap, the bug the stable
	// handlers below avoid.
	// Orchestrator Cloud is one more environment while signed in: its workers are on this board.
	const environmentsKey = JSON.stringify([...hostStates, ...(cloud ? [cloud] : [])].map((host) => [host.hostId, host.name, host.appearance.symbol]));
	// Each machine's dot on its chip. Changes only when some machine's state does.
	const freshness = useMachineFreshness();
	const environments = useMemo(
		() => sortWorkerEnvironments([...hostStates, ...(cloud ? [cloud] : [])].map((host) => ({ id: host.hostId, name: host.name, appearance: host.appearance, freshness: freshness.get(host.hostId) }))),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- environmentsKey and freshness cover every field read here
		[environmentsKey, freshness],
	);
	// Experiment: every project's orchestrator as a row of squares, scoped like
	// the board: to the machine chip, and to the project the filter picked.
	// Rows follow the Projects page's order (needs attention first).
	const { busyProjects, openOrchestrator } = useOrchestratorLauncher();
	const orchestratorRows = useMemo(
		() => hostedProjectSections(cloud ? [...hostStates, cloud] : hostStates)
			.flatMap((section) => section.data)
			.filter((row) => workerEnvironmentId === ALL_WORKER_ENVIRONMENTS || row.project.hostId === workerEnvironmentId)
			.filter((row) => workerProjectId === ALL_WORKER_PROJECTS || hostedProjectKey(row.project) === workerProjectId),
		[cloud, hostStates, workerEnvironmentId, workerProjectId],
	);
	// One square is a strip only when a project was picked: unfiltered, a lone
	// project's orchestrator is the Projects page's.
	const projectPicked = workerProjectId !== ALL_WORKER_PROJECTS;
	const projectOptions = useMemo(
		() => workerProjectOptions(allProjects, workerEnvironmentId),
		[allProjects, workerEnvironmentId],
	);
	// The machine the app reaches first, as a value: hostStates itself is new on
	// every poll, and the spawn action is a header item.
	const openHostId = hostStates.find((host) => host.connection === "open")?.hostId;
	const signedInToCloud = Boolean(cloud);
	const spawnWorker = useCallback(() => {
		Keyboard.dismiss();
		const project = spawnProjectParam(workerProjectId, allProjects);
		// With no machine connected, Orchestrator Cloud (signed in) is where a task
		// can run, rather than the default machine that is offline; New task names
		// the machine it runs on, so the choice is visible before it starts.
		const connectedHostId = (connection === "open" ? config?.hostId : openHostId) ?? (signedInToCloud ? CLOUD_HOST_ID : undefined);
		const selectedHostId = workerEnvironmentId === ALL_WORKER_ENVIRONMENTS ? undefined : workerEnvironmentId;
		router.push({ pathname: "/spawn", params: { hostId: project?.hostId ?? selectedHostId ?? connectedHostId ?? config?.hostId, ...project } });
	}, [allProjects, config?.hostId, connection, openHostId, router, signedInToCloud, workerEnvironmentId, workerProjectId]);
	// The tab bar's New task button starts a task on the board's own machine
	// and project filters while the board is the page in front.
	useFocusEffect(useCallback(() => setNewTaskHandler(spawnWorker), [spawnWorker]));
	const listRef = useRef<FlatList<BoardRow>>(null);
	useScrollToTopOnReselect("(workers)", listRef);

	// Sessions people shared with this person work here as their own Cloud
	// workers do: under Cloud and All machines, in any project filter that
	// isn't one of the person's own projects.
	const { entries: sharedEntries } = useSharedProjects();
	const sharedRows = useRef<ReturnType<typeof createSharedBoardRows> | null>(null);
	sharedRows.current ??= createSharedBoardRows();
	const { sessions: sharedSessions, projects: sharedProjects } = useMemo(() => sharedRows.current!(sharedEntries, allSessions), [sharedEntries, allSessions]);
	const boardSessions = useMemo(() => sharedSessions.length ? [...allSessions, ...sharedSessions] : allSessions, [allSessions, sharedSessions]);
	const projectSessions = useMemo(
		() => filterWorkersByEnvironmentAndProject(boardSessions, workerEnvironmentId, workerProjectId, allProjects),
		[boardSessions, allProjects, workerEnvironmentId, workerProjectId],
	);
	// Each machine that pages its archive, narrowed by the same machine and
	// project filters as the live list. Keyed on the facts it reads, because
	// hostStates is a new array on every poll.
	const archiveSourcesKey = JSON.stringify(hostStates.map((host) => [host.hostId, host.name, host.appearance.symbol, host.archive ?? null]))
		+ `|${workerEnvironmentId}|${workerProjectId}|${JSON.stringify(allProjects.map(hostedProjectKey))}`;
	const archiveSources = useMemo<ArchiveSource[]>(() => {
		const project = workerProjectId === ALL_WORKER_PROJECTS ? undefined : allProjects.find((item) => hostedProjectKey(item) === workerProjectId);
		return hostStates.flatMap((host): ArchiveSource[] => {
			if (!host.archive) return [];
			if (workerEnvironmentId !== ALL_WORKER_ENVIRONMENTS && host.hostId !== workerEnvironmentId) return [];
			if (workerProjectId !== ALL_WORKER_PROJECTS && project?.hostId !== host.hostId) return [];
			return [{ hostId: host.hostId, projectId: project?.id, host: { name: host.name, appearance: host.appearance }, summary: host.archive }];
		});
		// eslint-disable-next-line react-hooks/exhaustive-deps -- archiveSourcesKey covers every field read here
	}, [archiveSourcesKey]);
	const boardIdentityKey = `${workerEnvironmentId}|${workerProjectId}`;
	const rowWidths = useMenuRowWidths();
	const selectedProjectLabel = workerProjectLabel(allProjects, workerProjectId, workerEnvironmentId);
	const selectedEnvironmentLabel = environments.find((environment) => environment.id === workerEnvironmentId)?.name;
	const selectedHost = hostStates.find((host) => host.hostId === workerEnvironmentId);
	// The one machine every row is on: the one the board is filtered to, or the
	// only one paired. The rows leave its name off, since it would say the same
	// on every row; the filter names a chosen machine.
	const cloudSelected = workerEnvironmentId === CLOUD_HOST_ID;
	const onlyEnvironment = environments.length === 1 ? environments[0] : undefined;
	const boardMachine = selectedHost ?? (cloudSelected ? cloud ?? undefined : onlyEnvironment);
	// The idle state's facts: which machines in scope are quiet, and when anything
	// in this scope last happened. Older machines send their archive inline with
	// the poll; newer ones page it, so their newest finish is read only while the
	// idle board is on screen.
	// Orchestrator Cloud counts as one more machine while signed in, so an idle
	// Cloud is named rather than the board saying the offline machines alone.
	const fleet = idleFleet(selectedHost ? [selectedHost] : [...hostStates, ...(cloud ? [cloud] : [])], connection);
	const boardIdle = projectSessions.every(isArchived);
	const inlineFinishedAt = useMemo(() => latestEventAt(projectSessions), [projectSessions]);
	const pagedFinishedAt = useLatestArchivedAt(archiveSources, boardIdle);
	const lastFinishedAt = pagedFinishedAt && (!inlineFinishedAt || Date.parse(pagedFinishedAt) > Date.parse(inlineFinishedAt))
		? pagedFinishedAt
		: inlineFinishedAt;
	const selectEnvironment = useCallback((environmentId: string) => {
		// Resolve both selectors in one React event. Letting the project reset in the
		// effect below creates an intermediate empty board and a second board change.
		setWorkerEnvironmentId(environmentId);
		setWorkerProjectId((projectId) => workerProjectForEnvironment(allProjects, environmentId, projectId));
	}, [allProjects]);
	// The board's sidebar, around the tabs: the menu button opens it.
	const sidebar = useBoardSidebar();
	// Search narrows the board (and its archive) to what is typed. On iOS it is
	// the system's own: a glass button in the bar that opens into a field. On
	// Android the header's button opens a field over the rows.
	const nativeSearch = Platform.OS === "ios";
	const [searching, setSearching] = useState(false);
	const [query, setQuery] = useState("");
	const openSearch = useCallback(() => setSearching(true), []);
	const closeSearch = useCallback(() => { setSearching(false); setQuery(""); }, []);
	// The header's filter is the projects alone; machines are the chip row's. One
	// project leaves nothing for it to narrow the board to.
	const filterable = allProjects.length > 1;
	// The projects as one native menu. iOS sets it beside the system's search,
	// where iOS 26 joins the two in one glass capsule (./worker-project-menu);
	// Android's is its Compose dropdown in the bar.
	const filterMenu = useMemo(() => filterable ? (Platform.OS === "ios" ? workerProjectMenu : workerFilterMenu)({
		selectedEnvironmentId: workerEnvironmentId,
		projects: allProjects,
		selectedProjectId: workerProjectId,
		onSelectProject: setWorkerProjectId,
		badgeColor: t.accent,
	}) : null, [filterable, allProjects, t.accent, workerEnvironmentId, workerProjectId]);

	useEffect(() => {
		if (
			workerEnvironmentId !== ALL_WORKER_ENVIRONMENTS &&
			!environments.some((environment) => environment.id === workerEnvironmentId)
		) {
			setWorkerEnvironmentId(ALL_WORKER_ENVIRONMENTS);
		}
	}, [environments, workerEnvironmentId]);

	useEffect(() => {
		if (
			workerProjectId !== ALL_WORKER_PROJECTS &&
			!projectOptions.some((project) => project.id === workerProjectId)
		) {
			setWorkerProjectId(ALL_WORKER_PROJECTS);
		}
	}, [projectOptions, workerProjectId]);

	// The poll's failure as the same human copy the pairing screens use.
	const failure = useBoardFailure();

	// No haptic of its own: each platform's refresh control gives the feedback
	// it gives everywhere, and the Retry actions that run it too buzz once.
	// Retry never drives the pull spinner: see useRefreshActions.
	//
	// Both belong to the board they started on: a pull or Retry on a machine
	// that is not answering must not keep spinning on the next chip.
	const { refreshing, onRefresh, retrying, retry } = useRefreshActions(async () => {
		if (selectedHost) await refreshHost(selectedHost.hostId);
		else if (cloudSelected) await refreshHost(CLOUD_HOST_ID);
		else await refreshAll();
	}, { scope: boardIdentityKey });

	// Unpaired only once the stored config has been read: until then an empty
	// store means "still finding the machine", and the board shows its spinner.
	const unpaired = configResolved && !configured && hostStates.length === 0 && !cloud && !cloudPending;
	const resolving = !configured && hostStates.length === 0 && !cloud && (!configResolved || cloudPending);
	// Which empty state the board shows when it has no rows; only the idle one
	// offers its own way to start a task (New agent).
	// Cloud's state counts where its rows can be on the board in view (all
	// machines or Cloud alone, and no machine's project as the filter), judged
	// by that board's rows: machine workers elsewhere don't make Cloud loaded.
	const filteredProject = workerProjectId === ALL_WORKER_PROJECTS ? undefined : allProjects.find((item) => hostedProjectKey(item) === workerProjectId);
	const cloudInView = !selectedHost && (!filteredProject || filteredProject.hostId === CLOUD_HOST_ID) && projectSessions.length === 0;
	const emptyView = unpaired ? "unpaired"
		: resolving || (!selectedHost && fleetLoading && allSessions.length === 0 && !cloudReady) || (cloudInView && cloudLoading) ? "loading"
			: cloudInView && cloudFailed ? "cloud"
			: selectedHost && selectedHost.reach.phase !== "connected" ? "machine"
				: fleetError && !cloud ? "error"
					: query.trim() ? "search"
					: workerProjectId !== ALL_WORKER_PROJECTS ? "project"
						: workerEnvironmentId !== ALL_WORKER_ENVIRONMENTS ? "environment"
							: "idle";
	// Kept with the board it came from: a new filter re-keys the list, and until
	// that list reports, the last board's answer must not stand for this one.
	const [emptyBoard, setEmptyBoard] = useState<{ key: string; empty: boolean } | null>(null);
	const boardEmpty = emptyBoard?.key === boardIdentityKey && emptyBoard.empty;
	const onEmptyChange = useCallback((empty: boolean) => {
		setEmptyBoard((prev) => (prev?.key === boardIdentityKey && prev.empty === empty ? prev : { key: boardIdentityKey, empty }));
	}, [boardIdentityKey]);
	const failureKind = useBoardFailureKind();
	// The selected machine's own state, classified as WorkerMachineState does;
	// reconnecting is not shown as a failure.
	const selectedLink = emptyView === "machine" && selectedHost
		? classifyLink(selectedHost.linkTracker ?? EMPTY_LINK_TRACKER, phoneNetwork, Date.now())
		: null;
	useErrorShown(!boardEmpty ? null
		: emptyView === "cloud" ? "cloud_unavailable"
			: emptyView === "error" ? (hostStates.length > 1 ? "unreachable" : failureKind)
				: selectedLink === "unreachable" ? "unreachable"
					: selectedLink === "phone-offline" ? "phone_offline"
						: null);
	// The one machine every row is on, when it is a paired machine: the line under
	// the title speaks for it, since a dot on every row would say the same thing.
	// With several machines on the board their chips and rows carry the dots.
	// A project filter puts every row on its machine even with All machines chosen;
	// a Cloud project matches no paired machine and leaves the line to the phone.
	const projectHostId = hostStates.some((host) => host.hostId === filteredProject?.hostId) ? filteredProject?.hostId : undefined;
	const lineHostId = selectedHost?.hostId ?? projectHostId ?? (!cloudSelected && !cloud && hostStates.length === 1 ? hostStates[0].hostId : undefined);

	// Above the rows rather than inside ListEmptyComponent (on iOS in the list's
	// header, under the large title), because the case the line exists
	// for is a populated board whose machine has stopped answering. An empty board's
	// own state says why it is empty, so there the line keeps to the phone being
	// offline (no host), which a project or idle empty state would not mention; the
	// machine's own empty state already says that too, so it takes no line at all.
	const freshnessLine = boardEmpty && emptyView === "machine"
		? null
		: <FreshnessLine hostId={boardEmpty ? undefined : lineHostId} onRetry={retry} />;
	// Experiment: with the orchestrator strip up, the strip is the page's
	// header and Android's board has no title at rest ("Workers" over the
	// squares read as if orchestrators were workers; the tab bar already names
	// the page). The title comes into the bar once the strip has scrolled under
	// it, when only workers are on screen. iOS's bar is centred and names only
	// the project the board is narrowed to.
	const barHeight = useHeaderHeight();
	const stripShown = !unpaired && orchestratorRows.length >= (projectPicked ? 1 : 2);
	// Where the strip ends in the list's content, measured.
	const [stripEnd, setStripEnd] = useState(0);
	const measureStrip = useCallback((event: LayoutChangeEvent) => {
		const end = Math.round(event.nativeEvent.layout.y + event.nativeEvent.layout.height);
		setStripEnd((previous) => (previous === end ? previous : end));
	}, []);
	// The title's accessory: under the large title on iOS, pinned under the bar
	// on Android.
	// The project the board is narrowed to, if any. iOS centres it in the bar,
	// in place of the large title, with the project menu beside the search, and
	// leaves the bar bare for the whole board; Android's large title is the
	// bar's own ("Workers" for the whole board), and its filter the bar's menu.
	const projectTitle = unpaired ? undefined : workerBoardTitle(projectOptions, workerProjectId);
	const titleText = projectTitle ?? boardTitle("(workers)");
	const largeTitle = useLargeTitle(titleText, undefined, {
		accessory: unpaired ? null : freshnessLine,
		resetKey: boardIdentityKey,
		titleAtRest: !stripShown,
		// Android's list runs under the bar from offset 0, so the strip is under
		// the bar once it has scrolled the bar's height short of its end.
		...(stripShown && stripEnd > 0 ? { collapseAt: Math.max(0, stripEnd - barHeight) } : null),
	});
	const navigation = useNavigation();
	useLayoutEffect(() => {
		if (Platform.OS !== "ios") return;
		navigation.setOptions({
			headerLargeTitleEnabled: false,
			headerTitleAlign: "center",
			// The rows still scroll up under iOS 26's clear glass bar.
			...(SYSTEM_GLASS_HEADER ? { headerTransparent: true, headerStyle: undefined } : null),
			// An empty title view, as the native bar ignores an empty `title` and
			// keeps the one it had.
			headerTitle: projectTitle ?? (unpaired ? titleText : emptyTitle),
		});
	}, [navigation, projectTitle, titleText, unpaired]);
	// The expired-session banner shows on the unpaired board too: an account
	// that only used Cloud has no machine left to keep the board paired.
	const listHeader = unpaired ? <>{largeTitle.header}<AccountExpiredBanner /></> : (
		<>
			{largeTitle.header}
			{searching ? <WorkerSearchField query={query} onQuery={setQuery} onCancel={closeSearch} /> : null}
			{largeTitle.accessory}
			<AccountExpiredBanner />
			{showsEnvironmentFilter(environments) ? (
				<WorkerEnvironmentFilter
					environments={environments}
					selectedEnvironmentId={workerEnvironmentId}
					onSelectEnvironment={selectEnvironment}
				/>
			) : null}
			<View collapsable={false} onLayout={measureStrip}>
				<OrchestratorStrip
					rows={orchestratorRows}
					busyProjects={busyProjects}
					selectedProjectKey={projectPicked ? workerProjectId : undefined}
					minRows={projectPicked ? 1 : 2}
					scope={`${workerEnvironmentId}\n${workerProjectId}`}
					onOpen={openOrchestrator}
				/>
			</View>
		</>
	);

	return (
		<View style={styles.screen}>
			{/* The board is the page's one scroll view in every state, unpaired and
			    loading included: the large title binds to the first scroll view the
			    page shows, and a placeholder swapped out for the list left the title
			    tracking a view that was gone, so it stayed expanded over the rows. */}
			<WorkerBoardList
				onScroll={largeTitle.onScroll}
				// Not keyed by the filters: rows on both boards stay as they are,
				// and the board starts over for a new identity (see identityKey).
				// Held here so the rows a new filter adds start at the width the
				// board's rows measured.
				rowWidths={rowWidths}
				sessions={projectSessions}
				query={query}
				extraProjects={sharedProjects}
				archiveSources={archiveSources}
				archiveFooter
				identityKey={boardIdentityKey}
				showMachine={!boardMachine}
				listRef={listRef}
				// iOS insets the list by the tab bar already. Android pads it clear
				// of the floating New button, and of the clear tab bar it runs
				// on under.
				contentBottomInset={space.xxl + tabBar.inset}
				contentInsetAdjustmentBehavior="automatic"
				overlayTopInset={headerOverlap + largeTitle.topInset}
				refreshing={refreshing}
				onRefresh={onRefresh}
				ListHeaderComponent={listHeader}
				onEmptyChange={onEmptyChange}
				ListEmptyComponent={
					emptyView === "unpaired" ? (
						<UnpairedState />
					) : emptyView === "loading" ? (
						<View style={styles.center}>
							<ActivityIndicator color={t.accent} />
						</View>
					) : emptyView === "cloud" ? (
						<EmptyState
							icon="cloud"
							title="Couldn't load cloud workers"
							message={cloudSessionsError ?? undefined}
							action={<Button title="Retry" icon="refresh-cw" variant="secondary" onPress={() => void refreshCloudSessions()} />}
						/>
					) : emptyView === "machine" && selectedHost ? (
						<WorkerMachineState
							host={selectedHost}
							linkHealth={classifyLink(selectedHost.linkTracker ?? EMPTY_LINK_TRACKER, phoneNetwork, Date.now())}
							environments={environments}
							onSelectEnvironment={selectEnvironment}
							onRetry={retry}
							retrying={retrying}
						/>
					) : emptyView === "error" ? (
						<EmptyState
							icon={hostStates.length > 1 ? "unplug" : failure.icon}
							title={hostStates.length > 1 ? "No machines connected" : failure.title}
							message={hostStates.length > 1 ? undefined : failure.hint}
							action={
								<View style={styles.errorActions}>
									<Button title="Retry" icon="refresh-cw" variant="secondary" loading={retrying} onPress={retry} />
									{/* Re-scanning is the only fix for a rotated password, and the
									    fastest one for a moved/renamed host — so it belongs beside
									    Retry rather than three taps away in Settings. */}
									<Button title="Scan" icon="qrScanner" variant="primary" onPress={() => router.push("/pair")} />
								</View>
							}
						/>
					) : emptyView === "search" ? (
						<EmptyState icon="search" title="No matching workers" message={`Nothing on the board matches “${query.trim()}”.`} />
					) : emptyView === "project" ? (
						<EmptyState
							icon="folder"
							title={`No workers in ${selectedProjectLabel}`}
							message="Choose another project from the filter menu."
						/>
					) : emptyView === "environment" ? (
						<EmptyState
							icon="monitor"
							title={`No workers on ${selectedEnvironmentLabel ?? "this machine"}`}
							message="Choose another machine from the filter menu."
						/>
					) : (
						<WorkersIdleState
							machines={fleet.machines}
							connection={fleet.connection}
							lastFinishedAt={lastFinishedAt}
							onNewAgent={spawnWorker}
						/>
					)
				}
			/>

			{/* Over the rows and under what floats: the bars' frost. */}
			{largeTitle.edge}
			{tabBar.frost}
			{unpaired ? (
				// Settings is where pairing starts; there is nothing yet to filter
				// or spawn.
				<BoardHeaderItems unread={0} notifications={false} onMenu={sidebar.open} />
			) : (
				// New task is the round button beside the tab bar (see
				// app/(tabs)/_layout), which starts it on this page's filters through
				// `setNewTaskHandler`; the header keeps settings and alerts.
				<BoardHeaderItems unread={unreadCount} filter={filterMenu} onMenu={sidebar.open} menuBadge={unreadCount} onSearch={nativeSearch || searching ? undefined : openSearch} />
			)}
			{nativeSearch && !unpaired ? (
				// Kept in the bar beside the menu, not moved to the bottom toolbar.
				<Stack.SearchBar
					placement="integratedButton"
					allowToolbarIntegration={false}
					placeholder="Search workers"
					hideWhenScrolling={false}
					onChangeText={(event) => setQuery(event.nativeEvent.text)}
					onCancelButtonPress={closeSearch}
				/>
			) : null}
		</View>
	);
}

const emptyTitle = () => <View />;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		// No background of its own: the stack's contentStyle paints the page. A
		// coloured view that is not a stacking context is mounted empty with its
		// children hoisted after it, which put it ahead of the list as the page's
		// first native view, so the large title and the tab bar found no scroll
		// view to follow and stayed expanded over the rows.
		screen: { flex: 1 },
		center: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 60 },
		errorActions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, alignItems: "center" },
	});
