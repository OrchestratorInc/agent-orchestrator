import { LoadingState } from "../../lib/LoadingState";
import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MachineOfflineState } from "../../lib/MachineOfflineState";
import { hostRouteMatches } from "../../lib/hostRoute";
import { useOrchestratorNames, useOrchestratorPresentation } from "../../lib/orchestrator/useOrchestratorPresentation";
import { useFleetProjectWords, useProjectWords } from "../../lib/orchestrator/useProjectWords";
import { PROJECT_WORDS } from "../../lib/orchestrator/words";
import { orchestratorProjectSections, projectDetailSessions, projectPageStats } from "../../lib/orchestratorView";
import { ProjectMachineIndicator, ProjectPageHeader } from "../../lib/project-card";
import { FreshnessLine } from "../../lib/FreshnessLine";
import { useMachineFreshness } from "../../lib/useMachineFreshness";
import { rememberLastProject } from "../../lib/lastProject";
import { HostScope, useApp } from "../../lib/store";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { CLOUD_HOST_ID, isCloudHost } from "../../lib/cloud/mapping";
import { useSharedProjects } from "../../lib/cloud/useSharedProjects";
import type { Theme } from "../../lib/theme";
import { useThemedStyles } from "../../lib/ThemeProvider";
import { useBoardTabBeneath } from "../../lib/useBoardTabBeneath";
import { useOrchestratorLauncher } from "../../lib/useOrchestratorLauncher";
import { useRefreshActions } from "../../lib/useRefreshActions";
import { Button, EmptyState, ListSectionHeader } from "../../lib/ui";
import { WorkerBoardList } from "../../lib/worker-board-list";
import type { ArchiveSource } from "../../lib/archive/useArchivedSessions";
import { hostedRowKey } from "../../lib/hostedRows";
import { useFabExpanded } from "../../lib/useFabExpanded";
import { useGlassBarInset } from "../../lib/useHeaderOverlap";
import { AddFab, addFabClearance } from "../../lib/AddFab";
import { space } from "../../lib/tokens";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/**
 * One project: its orchestrator on top, and below it that project's workers
 * exactly as the Workers board shows them — same sections, same row actions,
 * archive included — so nothing here has to be relearned.
 */
export default function ProjectScreen() {
	const { hostId, orgId } = useLocalSearchParams<{ hostId?: string; orgId?: string }>();
	const { watch: watchCloud, org } = useCloud();
	// A cloud project's workers refresh at the live rate while its page is open.
	useFocusEffect(useCallback(() => (isCloudHost(hostId) ? watchCloud() : undefined), [hostId, watchCloud]));
	// A project someone in another organization shared with this person names
	// that organization; its page reads the shared list rather than the
	// organization the phone works in.
	const shared = isCloudHost(hostId) && typeof orgId === "string" && orgId !== "" && orgId !== org?.id;
	if (shared) return <HostScope key={CLOUD_HOST_ID} hostId={CLOUD_HOST_ID}><SharedProjectScreenContent orgId={orgId} /></HostScope>;
	return hostId ? <HostScope key={hostId} hostId={hostId}><ProjectScreenContent /></HostScope> : <ProjectScreenContent />;
}

/**
 * A project shared with this person, as its owner's page reads less what only
 * the owner does: its orchestrator (opened while it runs, never started) and
 * the workers their grants reach, each tagged with what they may do in it. No
 * new task and no archive: the project is its organization's.
 */
function SharedProjectScreenContent({ orgId }: { orgId: string }) {
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const navigation = useNavigation();
	const insets = useSafeAreaInsets();
	const glassInset = useGlassBarInset();
	const { id } = useLocalSearchParams<{ id: string }>();
	const { refreshShared } = useCloud();
	const { entries, loaded, error } = useSharedProjects();
	const entry = entries.find((item) => item.shared.orgId === orgId && item.shared.project.id === id);
	const words = useProjectWords(CLOUD_HOST_ID);
	const title = entry?.shared.project.displayName ?? words.One;
	useLayoutEffect(() => navigation.setOptions({ title }), [navigation, title]);
	useBoardTabBeneath("(projects)");
	const sessions = useMemo(() => entry ? projectDetailSessions(id ?? "", entry.sessions) : [], [entry, id]);
	const stats = useMemo(() => projectPageStats(sessions, entry?.row.link, 0), [entry?.row.link, sessions]);
	const { refreshing, onRefresh, retry, retrying } = useRefreshActions(refreshShared);
	const openOrchestrator = useCallback(() => {
		const link = entry?.row.link;
		if (!entry || !link || entry.row.action !== "open") return;
		router.push({ pathname: "/session/[id]", params: { id: link.id, projectId: entry.shared.project.id, hostId: CLOUD_HOST_ID, orgId } });
	}, [entry, orgId, router]);

	return (
		<View style={styles.screen}>
			{!entry ? (
				!loaded ? (
					<View style={styles.center}>
						<LoadingState label={`Loading ${words.one}`} />
					</View>
				) : error ? (
					<EmptyState icon="warning" title={`Couldn't load shared ${words.many}`} message={error} action={<Button title="Retry" icon="refresh-cw" variant="secondary" loading={retrying} onPress={retry} />} />
				) : (
					<EmptyState icon={words.symbol} title="No longer shared with you" message="Ask its owner to share it again." />
				)
			) : (
				<WorkerBoardList
					contentInsetAdjustmentBehavior="automatic"
					sessions={sessions}
					showProject={false}
					contentBottomInset={insets.bottom + space.xxl}
					overlayTopInset={glassInset}
					refreshing={refreshing}
					onRefresh={onRefresh}
					ListHeaderComponent={
						<ProjectPageHeader row={entry.row} stats={stats} busy={false} onPress={openOrchestrator} shared={{ lines: entry.lines }} />
					}
					ListEmptyComponent={
						<View>
							<ListSectionHeader label="Workers" count={0} />
							<EmptyState icon="moon" title="No shared workers" />
						</View>
					}
				/>
			)}
		</View>
	);
}

function ProjectScreenContent() {
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const navigation = useNavigation();
	const insets = useSafeAreaInsets();
	const glassInset = useGlassBarInset();
	const fab = useFabExpanded();
	const { id, hostId: routeHostId } = useLocalSearchParams<{ id: string; hostId?: string }>();
	const { config, currentHostId, hostStates: machineStates, cloud, connection, loading, refresh, projects, sessions, orchestrators, archive, linkHealth } = useApp();
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const { busyProjects, openOrchestrator } = useOrchestratorLauncher();

	const row = useMemo(
		() => hostMatches
			? orchestratorProjectSections(projects, sessions, orchestrators)
				.flatMap((section) => section.data)
				.find((candidate) => candidate.project.id === id)
			: undefined,
		[projects, sessions, orchestrators, id, hostMatches],
	);
	const listedProjectId = row?.project.id;
	// On focus, not mount: coming back here from a task started elsewhere makes this the last project again.
	useFocusEffect(useCallback(() => { if (hostMatches) rememberLastProject(currentHostId, listedProjectId); }, [currentHostId, hostMatches, listedProjectId]));
	const nameOf = useOrchestratorNames();
	const hostWords = useProjectWords(routeHostId ?? currentHostId);
	const boardWords = useFleetProjectWords();
	const shown = useOrchestratorPresentation(currentHostId, row?.project.name ?? "", row?.project.identity);
	const knownMachine = hostMatches || routeHostId === CLOUD_HOST_ID || machineStates.some((host) => host.hostId === routeHostId);
	const words = row && shown.kind === "project" ? PROJECT_WORDS : knownMachine ? hostWords : boardWords;
	const title = row ? nameOf({ ...row.project, hostId: currentHostId ?? undefined }) : words.One;
	// The native header's title, and this page's name in the back-history menu
	// of a page opened from here.
	useLayoutEffect(() => navigation.setOptions({ title }), [navigation, title]);
	// Back always lands on Projects, the list this page is opened from, even when
	// a cold link opened it over the board's Workers tab.
	useBoardTabBeneath("(projects)");
	const projectSessions = useMemo(() => hostMatches ? projectDetailSessions(id ?? "", sessions) : [], [hostMatches, id, sessions]);
	// The archive is counted, not listed, by a machine that pages it.
	const pagedArchived = hostMatches && id ? archive?.byProject[id] ?? 0 : 0;
	const stats = useMemo(() => projectPageStats(projectSessions, row?.link, pagedArchived), [projectSessions, row?.link, pagedArchived]);
	const archiveSources = useMemo<ArchiveSource[]>(
		() => hostMatches && id && archive && currentHostId ? [{ hostId: currentHostId, projectId: id, summary: archive }] : [],
		[hostMatches, id, archive, currentHostId],
	);

	// No haptic of its own: each platform's refresh control gives the feedback
	// it gives everywhere, and the Retry banner that runs it too buzzes once.
	// Retry never drives the pull spinner: see useRefreshActions.
	const { refreshing, onRefresh, retry, retrying } = useRefreshActions(refresh);

	const startTask = useCallback(() => {
		if (!hostMatches) return;
		router.push({ pathname: "/spawn", params: { projectId: id, hostId: routeHostId } });
	}, [hostMatches, id, routeHostId, router]);
	const canStartTask = hostMatches && !!row;
	// One way to start a task at a time: while "No workers yet" offers Start
	// task, the floating New task (Android) and the bottom compose (iOS) stay
	// out; they come back once the list has a worker to show. Unknown (null)
	// until the list first says which: starting from "has workers" put the
	// compose button up on every empty project only to take it down again.
	const [noWorkersShown, setNoWorkersShown] = useState<boolean | null>(null);
	const offerNewTask = canStartTask && noWorkersShown === false;

	// Memoized on what the items show. hostStates is replaced on every poll, and
	// each new toolbar element would register the header's options again.
	// Orchestrator Cloud counts as one more machine here, named by its cloud mark.
	const hostStates = cloud ? [...machineStates, cloud] : machineStates;
	const machine = hostStates.find((host) => host.hostId === currentHostId);
	// With one machine paired, every project is on it: naming it says nothing.
	const machineName = hostStates.length > 1 ? machine?.name : undefined;
	const machineSymbol = machine?.appearance.symbol;
	// The header's machine label wears its dot too, so the page says which
	// machine is behind even after the line under the title scrolls away.
	const machineFreshness = useMachineFreshness().get(currentHostId ?? "");
	// iOS has no floating action button. New task is the compose button at the
	// bottom right, as the board's tab bar sets it apart and as Notes and Mail
	// place it: a bottom toolbar's trailing item, on the system's glass. Android
	// floats Material's FAB there instead.
	const bottomCompose = Platform.OS === "ios" && offerNewTask ? (
		<Stack.Toolbar placement="bottom">
			<Stack.Toolbar.Spacer />
			{/* The label is VoiceOver's name for it: beside an icon, a bottom
			    toolbar shows no title and ignores accessibilityLabel, so the
			    symbol's own "compose" was read instead. */}
			<Stack.Toolbar.Button icon="square.and.pencil" accessibilityLabel="New task" onPress={startTask}>New task</Stack.Toolbar.Button>
		</Stack.Toolbar>
	) : null;
	const headerItems = useMemo(
		() => machineName ? (
			<Stack.Toolbar placement="right">
				{/* Which machine this project is on: a label, not a control, so it
				    stays off the bar items' shared glass. */}
				{machineName ? (
					<Stack.Toolbar.View hidesSharedBackground>
						<ProjectMachineIndicator hostId={currentHostId} hosts={hostStates} freshness={machineFreshness} />
					</Stack.Toolbar.View>
				) : null}
			</Stack.Toolbar>
		) : null,
		// eslint-disable-next-line react-hooks/exhaustive-deps -- the indicator reads only the machine's name and symbol from hostStates
		[currentHostId, machineName, machineSymbol, machineFreshness],
	);

	return (
		<View style={styles.screen}>
			{headerItems}
			{bottomCompose}

			{!hostMatches ? (
				loading && !config ? (
					<View style={styles.center}>
						<LoadingState label={`Loading ${words.one}`} />
					</View>
				) : (
					<EmptyState
						icon="server"
						title={`${words.One} belongs to another machine`}
						message={`Open it from that machine's ${words.one} list.`}
						// Back down to the board already beneath this page: navigating from
						// here would stack a second board on top of it.
						action={<Button title={`Open ${boardWords.many}`} icon={boardWords.symbol} onPress={() => router.dismissTo("/projects")} />}
					/>
				)
			) : !row ? (
				loading ? (
					<View style={styles.center}>
						<LoadingState label={`Loading ${words.one}`} />
					</View>
				) : connection !== "open" ? (
					linkHealth === "phone-offline" ? (
						<EmptyState icon="wifi-off" title="You're offline" message={`This ${words.one} loads once this phone is back online.`} />
					) : linkHealth === "reconnecting" ? (
						<EmptyState icon="refresh-cw" title="Reconnecting…" message={`This ${words.one} loads once the app reconnects.`} />
					) : (
						<MachineOfflineState message={`This ${words.one} loads once the app reconnects.`} />
					)
				) : (
					<EmptyState icon={words.symbol} title={`${words.One} not found`} message="It may have been removed from Orchestrator." action={<Button title={`Open ${boardWords.many}`} icon={boardWords.symbol} onPress={() => router.dismissTo("/projects")} />} />
				)
			) : (
				<WorkerBoardList
					onScroll={fab.onScroll}
					contentInsetAdjustmentBehavior="automatic"
					sessions={projectSessions}
					archiveSources={archiveSources}
					onEmptyChange={setNoWorkersShown}
					showProject={false}
					contentBottomInset={insets.bottom + addFabClearance + space.xxl}
					// Android's refresh spinner starts below the glass header.
					overlayTopInset={glassInset}
					refreshing={refreshing}
					onRefresh={onRefresh}
					ListHeaderComponent={
						<>
						{/* In the list, under the title: a line with no fill of its own
						    can't float over rows the way the old banner did. */}
						<FreshnessLine hostId={currentHostId} retrying={retrying} onRetry={retry} />
						<ProjectPageHeader
							row={row}
							stats={stats}
							busy={busyProjects.has(hostedRowKey(currentHostId ?? "", row.project.id))}
							onPress={openOrchestrator}
						/>
						</>
					}
					ListEmptyComponent={
						<View>
							<ListSectionHeader label="Workers" count={0} />
							<EmptyState
								icon="moon"
								title="No workers yet"
								message={`Start a task to put this ${words.one} to work.`}
								action={<Button title="Start task" icon="plus" onPress={startTask} />}
							/>
						</View>
					}
				/>
			)}
			{offerNewTask ? <AddFab expanded={fab.expanded} label="New task" onPress={startTask} bottomInset={insets.bottom} testID="project-spawn-worker" /> : null}
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		screen: { flex: 1, backgroundColor: t.bgBase },
		center: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 60 },
	});
