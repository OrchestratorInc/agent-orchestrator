import { LoadingState } from "../../../lib/LoadingState";
import { useFocusEffect, useNavigation, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FlatList, Keyboard, Platform, StyleSheet, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type ViewInstance } from "react-native";
import { useLargeTitle } from "../../../lib/largeTitle";
import { useTabBarFrost } from "../../../lib/frost";
import { boardTitle } from "../../../lib/board-tabs";
import { FreshnessLine } from "../../../lib/FreshnessLine";
import { useMachineOrder } from "../../../lib/machineOrder";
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
import { inlineTitleCollapsed, TitleRow } from "../../../lib/inlineLargeTitle";
import { useHeaderOverlap } from "../../../lib/useHeaderOverlap";
import { SYSTEM_GLASS_HEADER } from "../../../lib/stackScreenOptions";
import { setNewTaskHandler } from "../../../lib/newTaskAction";
import { useScrollToTopOnReselect } from "../../../lib/boardTabReselect";
import { Button, EmptyState } from "../../../lib/ui";
import { WorkerBoardList, type BoardRow } from "../../../lib/worker-board-list";
import { useMenuRowWidths } from "../../../lib/useMenuRowWidth";
import type { ArchiveSource } from "../../../lib/archive/useArchivedSessions";
import { latestEventAt } from "../../../lib/archive/archiveOrder";
import { idleFleet } from "../../../lib/workers-idle-copy";
import { WorkersIdleState } from "../../../lib/workers-idle-state";
import { hostedProjectKey, type HostedProjectRow } from "../../../lib/hostedRows";
import { sameJson } from "../../../lib/keepUnchanged";
import { workerFilterMenu } from "../../../lib/worker-filter-menu";
import { useWorkerSearch, WorkerSearchBackdrop, WorkerSearchField, WorkerSearchSpacer } from "../../../lib/worker-search-bar";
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
	workerProjectForEnvironment,
	workerProjectLabel,
	workerProjectOptions,
} from "../../../lib/worker-controls";
import { space } from "../../../lib/tokens";
import { hostedProjectSections } from "../../../lib/hostedRows";
import { useExperiment } from "../../../lib/experiments/store";
import { orchestratorRows as v2OrchestratorRows } from "../../../lib/orchestrator/orchestratorList";
import { useReadLatestMessages } from "../../../lib/orchestrator/useLatestMessages";
import { ORCHESTRATOR_V2_EXPERIMENT, useOrchestratorNames } from "../../../lib/orchestrator/useOrchestratorPresentation";
import { useOrchestratorModes } from "../../../lib/orchestratorMode";
import { OrchestratorStrip } from "../../../lib/orchestrator-strip";
import { useStripOrderLoaded } from "../../../lib/stripOrder";
import { useOrchestratorLauncher } from "../../../lib/useOrchestratorLauncher";
import { reachIsLoading } from "../../../lib/machineConnection";

export { RouteErrorBoundary as ErrorBoundary } from "../../../lib/RouteErrorBoundary";

export default function FleetScreen() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);

	const router = useRouter();
	const tabBar = useTabBarFrost();
	const headerOverlap = useHeaderOverlap();
	const { config, configured, configResolved, connection, loading, error, refreshAll, refreshHost, pullAll, pullHost, allSessions, allProjects, hostStates, cloud, notificationsUnread, phoneNetwork } = useApp();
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
	const machinesByName = useMemo(
		() => sortWorkerEnvironments([...hostStates, ...(cloud ? [cloud] : [])].map((host) => ({ id: host.hostId, name: host.name, appearance: host.appearance, freshness: freshness.get(host.hostId) }))),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- environmentsKey and freshness cover every field read here
		[environmentsKey, freshness],
	);
	const environments = useMachineOrder(machinesByName);
	const editMachines = useCallback(() => router.push("/sheets/machines"), [router]);
	// Experiment: every project's orchestrator as a row of squares, scoped like
	// the board: to the machine chip, and to the project the filter picked.
	// Rows follow the Projects page's order (needs attention first).
	const { busyProjects, openOrchestrator } = useOrchestratorLauncher();
	const prevOrchestratorRows = useRef<readonly HostedProjectRow[]>([]);
	const projectRows = useMemo(() => hostedProjectSections(cloud ? [...hostStates, cloud] : hostStates).flatMap((section) => section.data), [cloud, hostStates]);
	const v2On = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const modeOf = useOrchestratorModes();
	const stripRows = useMemo(() => projectRows.filter((row) =>
		(workerEnvironmentId === ALL_WORKER_ENVIRONMENTS || row.project.hostId === workerEnvironmentId)
		&& (workerProjectId === ALL_WORKER_PROJECTS || hostedProjectKey(row.project) === workerProjectId)
	), [projectRows, workerEnvironmentId, workerProjectId]);
	useReadLatestMessages(useMemo(() => v2On
		? v2OrchestratorRows(stripRows, modeOf).filter((row) => row.project.hostId === CLOUD_HOST_ID || row.link?.unread === true)
		: [], [modeOf, stripRows, v2On]));
	const orchestratorRows = useMemo(() => {
		const next = stripRows;
		const prev = prevOrchestratorRows.current;
		if (
			prev.length === next.length &&
			prev.every((row, index) => {
				const other = next[index];
				return (
					hostedProjectKey(row.project) === hostedProjectKey(other.project) &&
					row.project.name === other.project.name &&
					row.project.hostName === other.project.hostName &&
					row.project.repo === other.project.repo &&
					sameJson(row.project.identity, other.project.identity) &&
					row.action === other.action &&
					row.link?.id === other.link?.id &&
					row.link?.status === other.link?.status &&
					row.link?.unread === other.link?.unread &&
					row.link?.readAt === other.link?.readAt &&
					row.link?.hasRuntime === other.link?.hasRuntime &&
					row.link?.isTerminal === other.link?.isTerminal
				);
			})
		) {
			return prev;
		}
		prevOrchestratorRows.current = next;
		return next;
	}, [stripRows]);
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
	const nameOf = useOrchestratorNames();
	const namedProjects = useMemo(() => allProjects.map((project) => ({ ...project, name: nameOf(project) })), [allProjects, nameOf]);
	const selectedProjectLabel = workerProjectLabel(namedProjects, workerProjectId, workerEnvironmentId);
	const selectedEnvironmentLabel = environments.find((environment) => environment.id === workerEnvironmentId)?.name;
	const selectedHost = hostStates.find((host) => host.hostId === workerEnvironmentId);
	// The only machine there is, on a board with nothing else on it: when it is
	// down, the board is about that machine just as if it had been chosen.
	const loneHost = !selectedHost && !cloud && workerEnvironmentId === ALL_WORKER_ENVIRONMENTS && hostStates.length === 1 ? hostStates[0] : undefined;
	// The one machine every row is on: the one the board is filtered to, or the
	// only one paired. The rows leave its name off, since it would say the same
	// on every row; the filter names a chosen machine.
	const cloudSelected = workerEnvironmentId === CLOUD_HOST_ID;
	const onlyEnvironment = environments.length === 1 ? environments[0] : undefined;
	const boardMachine = selectedHost ?? (cloudSelected ? cloud ?? undefined : onlyEnvironment);
	// The idle state's facts: which machines in scope are quiet, and when anything
	// in this scope last happened. Older machines send their archive inline with
	// the poll. Newer ones page it, and nothing is read from an archive until
	// Archive is opened, so their idle line names no finish time.
	// Orchestrator Cloud counts as one more machine while signed in, so an idle
	// Cloud is named rather than the board saying the offline machines alone.
	const fleet = idleFleet(selectedHost ? [selectedHost] : [...hostStates, ...(cloud ? [cloud] : [])], connection);
	const lastFinishedAt = useMemo(() => latestEventAt(projectSessions), [projectSessions]);
	const selectEnvironment = useCallback((environmentId: string) => {
		// Resolve both selectors in one React event. Letting the project reset in the
		// effect below creates an intermediate empty board and a second board change.
		setWorkerEnvironmentId(environmentId);
		setWorkerProjectId((projectId) => workerProjectForEnvironment(allProjects, environmentId, projectId));
	}, [allProjects]);
	const search = useWorkerSearch();
	const openSearch = search.start;
	const searchOpen = search.open;
	// Search scrolls to the field once it has laid out; under iOS's glass bar the list's top is above 0.
	const revealSearch = useCallback(() => {
		const top = Platform.OS === "ios" && SYSTEM_GLASS_HEADER ? -headerOverlap : 0;
		listRef.current?.scrollToOffset({ offset: top, animated: true });
	}, [headerOverlap]);
	const startSearch = useCallback(() => {
		if (searchOpen) revealSearch();
		openSearch();
	}, [openSearch, searchOpen, revealSearch]);
	const endSearch = search.end;
	const filterMenu = useMemo(() => workerFilterMenu({
		selectedEnvironmentId: workerEnvironmentId,
		projects: namedProjects,
		selectedProjectId: workerProjectId,
		onSelectProject: setWorkerProjectId,
		onSearch: startSearch,
		badgeColor: t.accent,
	}), [namedProjects, t.accent, workerEnvironmentId, workerProjectId, startSearch]);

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
	}, {
		scope: boardIdentityKey,
		pull: () => selectedHost ? pullHost(selectedHost.hostId) : cloudSelected ? pullHost(CLOUD_HOST_ID) : pullAll(),
	});
	const cloudRetry = useRefreshActions(refreshCloudSessions, { scope: boardIdentityKey });

	// Unpaired only once the stored config has been read: until then an empty
	// store means "still finding the machine", and the board shows its spinner.
	const unpaired = configResolved && !configured && hostStates.length === 0 && !cloud && !cloudPending;
	useEffect(() => {
		if (unpaired) endSearch();
	}, [unpaired, endSearch]);
	const resolving = !configured && hostStates.length === 0 && !cloud && (!configResolved || cloudPending);
	// Which empty state the board shows when it has no rows; only the idle one
	// offers its own way to start a task (New task).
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
				: loneHost && loneHost.reach.phase !== "connected" ? "machine"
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
	const machineHost = emptyView === "machine" ? selectedHost ?? loneHost : undefined;
	const selectedLink = machineHost
		? classifyLink(machineHost.linkTracker ?? EMPTY_LINK_TRACKER, phoneNetwork, Date.now())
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
		: <FreshnessLine hostId={boardEmpty ? undefined : lineHostId} retrying={retrying} onRetry={retry} />;
	// Experiment: with the orchestrator strip up, the strip is the page's
	// header and the board has no title at rest ("Workers" over the squares read
	// as if orchestrators were workers; the tab bar already names the page). The
	// title comes into the bar once the strip has scrolled under it, when only
	// workers are on screen.
	const navigation = useNavigation();
	const barHeight = useHeaderHeight();
	const stripOrderLoaded = useStripOrderLoaded();
	const stripShown = !unpaired && stripOrderLoaded && orchestratorRows.length > 0;
	// Where the strip ends in the list's content, measured.
	const [stripEnd, setStripEnd] = useState(0);
	const [pastStrip, setPastStrip] = useState(false);
	const stripRef = useRef<ViewInstance>(null);
	const measureStrip = useCallback((event: LayoutChangeEvent) => {
		const end = Math.round(event.nativeEvent.layout.y + event.nativeEvent.layout.height);
		setStripEnd((previous) => (previous === end ? previous : end));
		// iOS, at rest: where the strip is on screen settles it, as the list's first
		// scroll events (offset 0, before iOS insets it by the bar) can't.
		if (Platform.OS !== "ios") return;
		stripRef.current?.measureInWindow((_x, y, _width, height) => {
			if (height > 0) setPastStrip(y + height <= headerOverlap);
		});
	}, [headerOverlap]);
	const onBoardScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
		if (Platform.OS !== "ios" || (stripShown && stripEnd === 0)) return;
		// Under the clear glass bar (iOS 26) the list is inset by the bar, so its
		// top is at -headerOverlap; under an opaque one it starts below the bar, at 0.
		const listTop = SYSTEM_GLASS_HEADER ? headerOverlap : 0;
		const offset = event.nativeEvent.contentOffset.y;
		const past = stripShown ? offset + listTop > stripEnd : inlineTitleCollapsed(offset, -listTop);
		setPastStrip((previous) => (previous === past ? previous : past));
	}, [headerOverlap, stripEnd, stripShown]);
	useLayoutEffect(() => {
		if (Platform.OS !== "ios") return;
		// An empty title view: the native bar ignores an empty `title` and keeps
		// the one it had.
		// Never the system's large title, even with no strip: iOS puts the pull's
		// spinner in that bar and keeps it there once the title is turned off, and a
		// pull then left the bar stretched over the machine chips, taking their taps.
		navigation.setOptions({
			headerLargeTitleEnabled: false,
			headerTransparent: SYSTEM_GLASS_HEADER,
			headerTitle: !pastStrip && !searchOpen ? emptyTitle : undefined,
		});
	}, [navigation, pastStrip, searchOpen]);
	// With no strip to head the page, its title does, as on Projects.
	const titleRow = Platform.OS === "ios" && !stripShown && !searchOpen ? <TitleRow title={boardTitle("(workers)")} /> : null;
	// The title's accessory: under the large title on iOS, pinned under the bar
	// on Android.
	const largeTitle = useLargeTitle(boardTitle("(workers)"), onBoardScroll, {
		accessory: unpaired ? null : freshnessLine,
		resetKey: boardIdentityKey,
		titleAtRest: !stripShown,
		// Android's list runs under the bar from offset 0, so the strip is under
		// the bar once it has scrolled the bar's height short of its end.
		...(stripShown && stripEnd > 0 ? { collapseAt: Math.max(0, stripEnd - barHeight) } : null),
	});
	// The open search's field is pinned at the top of the list's visible part: under
	// the clear glass bar on iOS 26 and later, under the bar and its pinned line on
	// Android. Its spacer rests there in the list, ahead of the freshness line.
	const searchPinTop = Platform.OS === "ios" ? (SYSTEM_GLASS_HEADER ? headerOverlap : 0) : largeTitle.topInset;
	// The expired-session banner shows on the unpaired board too: an account
	// that only used Cloud has no machine left to keep the board paired.
	const listHeader = unpaired ? <>{largeTitle.header}{titleRow}<AccountExpiredBanner /></> : (
		<>
			{largeTitle.header}
			{titleRow}
			<WorkerSearchSpacer search={search} onShown={revealSearch} />
			{largeTitle.accessory}
			<AccountExpiredBanner />
			{showsEnvironmentFilter(environments) ? (
				<WorkerEnvironmentFilter
					environments={environments}
					selectedEnvironmentId={workerEnvironmentId}
					onSelectEnvironment={selectEnvironment}
					onEditMachines={editMachines}
				/>
			) : null}
			<View ref={stripRef} collapsable={false} onLayout={measureStrip}>
				<OrchestratorStrip
					rows={orchestratorRows}
					busyProjects={busyProjects}
					selectedProjectKey={projectPicked ? workerProjectId : undefined}
					scope={`${workerEnvironmentId}\n${workerProjectId}`}
					onOpen={openOrchestrator}
				/>
			</View>
		</>
	);

	return (
		<View style={styles.screen}>
			{/* The board is the page's one scroll view in every state, unpaired and
			    loading included, so the bar never tracks a view that is gone. */}
			<WorkerBoardList
				onScroll={largeTitle.onScroll}
				onScrollEnd={onBoardScroll}
				// Not keyed by the filters: rows on both boards stay as they are,
				// and the board starts over for a new identity (see identityKey).
				// Held here so the rows a new filter adds start at the width the
				// board's rows measured.
				rowWidths={rowWidths}
				sessions={projectSessions}
				query={search.query}
				extraProjects={sharedProjects}
				archiveSources={archiveSources}
				archiveFooter
				identityKey={boardIdentityKey}
				showMachine={!boardMachine}
				listRef={listRef}
				keepWarmOnBlur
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
							<LoadingState label="Loading workers" />
						</View>
					) : emptyView === "cloud" ? (
						<EmptyState
							icon="cloud"
							title="Couldn't load cloud workers"
							message={cloudSessionsError ?? undefined}
							action={<Button title="Retry" icon="refresh-cw" variant="secondary" loading={cloudRetry.retrying} onPress={cloudRetry.retry} />}
						/>
					) : machineHost ? (
						<WorkerMachineState
							host={machineHost}
							linkHealth={selectedLink ?? "ok"}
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
					) : search.query.trim() ? (
						<EmptyState icon="search" title="No workers found" message={`No workers match “${search.query.trim()}”.`} />
					) : emptyView === "project" ? (
						<EmptyState
							icon="folder"
							title={`No workers in ${selectedProjectLabel}`}
							action={<Button title="Show all projects" variant="secondary" onPress={() => setWorkerProjectId(ALL_WORKER_PROJECTS)} />}
						/>
					) : emptyView === "environment" ? (
						<EmptyState
							icon="monitor"
							title={`No workers on ${selectedEnvironmentLabel ?? "this machine"}`}
							action={<Button title="Show all machines" variant="secondary" onPress={() => selectEnvironment(ALL_WORKER_ENVIRONMENTS)} />}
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

			{/* After the list, never before it (see the board's own note on the large
			    title), pinned where its spacer rests at the top of the list. Under the
			    bars' edge, which on Android holds the pinned freshness line and Retry. */}
			<WorkerSearchBackdrop search={search} top={searchPinTop} />
			{/* Over the rows and under what floats: the bars' frost. */}
			{largeTitle.edge}
			<WorkerSearchField search={search} style={[styles.pinnedSearch, { top: searchPinTop }]} />
			{tabBar.frost}
			{unpaired ? (
				// Settings is where pairing starts; there is nothing yet to filter
				// or spawn.
				<BoardHeaderItems unread={0} notifications={false} />
			) : (
				// New task is the round button beside the tab bar (see
				// app/(tabs)/_layout), which starts it on this page's filters through
				// `setNewTaskHandler`; the header keeps settings and alerts.
				<BoardHeaderItems unread={unreadCount} filter={filterMenu} />
			)}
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
		pinnedSearch: { position: "absolute", left: 0, right: 0 },
		center: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 60 },
		errorActions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, alignItems: "center" },
	});
