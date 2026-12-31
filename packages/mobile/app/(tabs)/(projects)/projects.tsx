import { LoadingState } from "../../../lib/LoadingState";
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import { memo, useCallback, useMemo, useRef } from "react";
import { FlatList, Platform, RefreshControl, StyleSheet, View } from "react-native";
import { BoardHeaderItems } from "../../../lib/BoardHeaderItems";
import { useCloud } from "../../../lib/cloud/CloudProvider";
import { cloudAgentsOffered, freeHourOffer, freeHourPitch } from "../../../lib/cloud/plan";
import { useCloudPlan } from "../../../lib/cloud/planStore";
import { useCloudPlanWatch } from "../../../lib/cloud/useCloudPlanWatch";
import { CLOUD_HOST_ID } from "../../../lib/cloud/mapping";
import type { SharedProjectEntry } from "../../../lib/cloud/sharedRows";
import { useSharedProjects } from "../../../lib/cloud/useSharedProjects";
import { boardTitle } from "../../../lib/board-tabs";
import { useScrollToTopOnReselect } from "../../../lib/boardTabReselect";
import { hostedProjectKey, hostedProjectSections, type HostedProjectRow } from "../../../lib/hostedRows";
import { connectedSpawnHosts } from "../../../lib/hostRoute";
import { TitleActionButton, useInlineLargeTitle } from "../../../lib/inlineLargeTitle";
import { useTabBarFrost } from "../../../lib/frost";
import type { OrchestratorProjectRow } from "../../../lib/orchestratorView";
import { ProjectCard } from "../../../lib/project-card";
import { refreshControlColors } from "../../../lib/refreshControlColors";
import { ListAge } from "../../../lib/ListAge";
import { useMachineFreshness, useMachineIssues } from "../../../lib/useMachineFreshness";
import { useApp } from "../../../lib/store";
import { UnpairedState } from "../../../lib/UnpairedState";
import type { Theme } from "../../../lib/theme";
import { useTheme, useThemedStyles } from "../../../lib/ThemeProvider";
import { useOrchestratorLauncher } from "../../../lib/useOrchestratorLauncher";
import { useRefreshActions } from "../../../lib/useRefreshActions";
import { useBoardFailure, useBoardFailureKind } from "../../../lib/useBoardFailure";
import { useErrorShown } from "../../../lib/telemetry/useErrorShown";
import { TabPageScroll } from "../../../lib/TabPageScroll";
import { space } from "../../../lib/tokens";
import { Button, EmptyState, ListSectionHeader } from "../../../lib/ui";
import { reachIsLoading } from "../../../lib/machineConnection";
import { useExperiment } from "../../../lib/experiments/store";
import { useOrchestratorModes } from "../../../lib/orchestratorMode";
import { ORCHESTRATOR_V2_EXPERIMENT } from "../../../lib/orchestrator/useOrchestratorPresentation";
import { orchestratorListSections, orchestratorRows, type OrchestratorListRow as OrchestratorEntry } from "../../../lib/orchestrator/orchestratorList";
import { OrchestratorListRow } from "../../../lib/orchestrator/OrchestratorListRow";
import { useCloudReadMarks } from "../../../lib/orchestrator/unreadReplies";
import { useLatestMessages } from "../../../lib/orchestrator/useLatestMessages";
import { useCloudOrchestratorOffer } from "../../../lib/orchestrator/useOrchestratorPlaces";

export { RouteErrorBoundary as ErrorBoundary } from "../../../lib/RouteErrorBoundary";

// On a V2 machine its orchestrators come first, as a messaging list, then the
// projects every other machine shows.
type ListItem =
	| { kind: "header"; key: string; label: string; count: number }
	| { kind: "orchestrator"; key: string; entry: OrchestratorEntry }
	| { kind: "project"; key: string; row: HostedProjectRow }
	| { kind: "shared-header"; key: string; count: number }
	| { kind: "shared"; key: string; entry: SharedProjectEntry };
const listItemKey = (item: ListItem) => item.key;

export default function ProjectsScreen() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const {
		configured,
		loading,
		error,
		allProjects,
		hostStates,
		cloud,
		notificationsUnread,
		refreshAll,
		refreshHost,
	} = useApp();
	// Each card's machine dot. Changes only when some machine's state does.
	const freshness = useMachineFreshness();
	const issues = useMachineIssues();
	const { status: cloudStatus, notificationsUnread: cloudUnread, watch: watchCloud, projectsLoaded: cloudProjectsLoaded, projectsError: cloudProjectsError, refreshProjects: refreshCloudProjects, client: cloudClient, org: cloudOrg } = useCloud();
	// A Free organization runs no cloud agents, so a new cloud project could never run anything.
	const cloudPlan = useCloudPlan(cloudClient, cloud ? cloudOrg?.id : undefined);
	const canCreateCloudProject = Boolean(cloud) && cloudAgentsOffered(cloudPlan, cloudOrg?.offering) === true;
	// A new person's free first hour, said where they start: an empty list.
	const freeHourLead = canCreateCloudProject ? freeHourPitch(cloudPlan?.summary) : undefined;
	// Read again while it is offered here, so an hour used elsewhere stops showing.
	const pageFocused = useIsFocused();
	useCloudPlanWatch(cloudClient, cloud ? cloudOrg?.id : undefined, pageFocused && Boolean(freeHourOffer(cloudPlan?.summary)));
	const cloudReady = Boolean(cloud) && cloudProjectsLoaded;
	const cloudPending = !cloud && (cloudStatus === "loading" || cloudStatus === "connecting");
	// Signed in to Cloud with its first list not in yet: still loading, not
	// "No projects". A first read that failed says so, with Retry.
	const cloudLoading = Boolean(cloud) && !cloudProjectsLoaded && !cloudProjectsError;
	const cloudFailed = Boolean(cloud) && !cloudProjectsLoaded && Boolean(cloudProjectsError);
	useFocusEffect(useCallback(() => watchCloud(), [watchCloud]));
	useFocusEffect(useCallback(() => { void refreshCloudProjects(); }, [refreshCloudProjects]));
	// A project goes on a connected machine, from one of its folders or a
	// clone, or in Orchestrator Cloud; the sheet offers whichever can be made.
	const canCreateLocalProject = useMemo(() => connectedSpawnHosts(hostStates).length > 0, [hostStates]);
	// On an Orchestrator V2 machine a new project is a new orchestrator.
	const orchestratorsOn = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const modeOf = useOrchestratorModes();
	const cloudOrchestrators = useCloudOrchestratorOffer();
	const newOrchestrator = orchestratorsOn && (cloudOrchestrators || hostStates.some((host) => (host.connection === "open" || issues.get(host.hostId)?.kind === "reconnecting") && modeOf(host.hostId) === "v2"));
	const canCreate = canCreateCloudProject || canCreateLocalProject || newOrchestrator;
	const newProject = useCallback(() => router.push(newOrchestrator ? "/orchestrator/new" : "/cloud/new-project"), [newOrchestrator, router]);
	// With no machine connected the sheet can only make a cloud project, so it says so.
	const newProjectLabel = newOrchestrator ? "New orchestrator" : canCreateLocalProject ? "New project" : "New cloud project";
	// No haptic of its own: each platform's refresh control gives the feedback
	// it gives everywhere, and the Retry buttons that run it too buzz once.
	// Retry never drives the pull spinner: see useRefreshActions.
	const { refreshing, onRefresh, retrying, retry } = useRefreshActions(refreshAll);
	const cloudRetry = useRefreshActions(refreshCloudProjects);
	const unpaired = !configured && hostStates.length === 0 && !cloud && !cloudPending;
	// On iOS, New project sits at the end of the page's own title line, so
	// the bar keeps the board's items as they are. Android's large title is the
	// bar's own, on the row its actions sit on, so there it is the bar's "+".
	const largeTitle = useInlineLargeTitle(boardTitle("(projects)"), {
		action: canCreate ? <TitleActionButton icon="add" accessibilityLabel={newProjectLabel} onPress={newProject} testID="new-project-title" /> : undefined,
	});
	const tabBar = useTabBarFrost();
	const listRef = useRef<FlatList<ListItem>>(null);
	useScrollToTopOnReselect("(projects)", listRef);
	const fleetLoading = hostStates.length ? hostStates.some((host) => reachIsLoading(host.reach)) : loading;
	const fleetError = hostStates.length > 1
		? hostStates.every((host) => host.reach.phase === "offline")
		: Boolean(error);
	const unreadCount = (hostStates.length > 1
		? hostStates.reduce((count, host) => count + host.notificationsUnread, 0)
		: notificationsUnread) + (cloud ? cloudUnread : 0);
	const { busyProjects, openOrchestrator } = useOrchestratorLauncher();
	// One list of rows, no status headers: each row already says how its
	// orchestrator is doing. The sections' order is kept, so projects that need
	// attention still come first.
	// Orchestrator Cloud's projects sit beside each machine's, marked by the cloud environment.
	const rows = useMemo(
		() => hostedProjectSections(cloud ? [...hostStates, cloud] : hostStates).flatMap((section) => section.data),
		[cloud, hostStates],
	);
	const latestMessages = useLatestMessages(useMemo(() => (orchestratorsOn ? orchestratorRows(rows, modeOf) : []), [modeOf, orchestratorsOn, rows]));
	const cloudReadMarks = useCloudReadMarks();
	const ownItems = useMemo((): ListItem[] => {
		const plain = (list: readonly HostedProjectRow[]) => list.map((row): ListItem => ({ kind: "project", key: hostedProjectKey(row.project), row }));
		if (!orchestratorsOn) return plain(rows);
		const { orchestrators, projects } = orchestratorListSections(rows, modeOf, latestMessages, cloudReadMarks, (hostId, sessionId) =>
			(cloud?.hostId === hostId ? cloud : hostStates.find((host) => host.hostId === hostId))?.sessions.find((session) => session.id === sessionId)?.displayName || undefined);
		if (orchestrators.length === 0) return plain(rows);
		return [
			{ kind: "header", key: "header:orchestrators", label: "Orchestrators", count: orchestrators.length },
			...orchestrators.map((entry): ListItem => ({ kind: "orchestrator", key: `orchestrator:${hostedProjectKey(entry.row.project)}`, entry })),
			...(projects.length > 0 ? [{ kind: "header", key: "header:projects", label: "Projects", count: projects.length } as ListItem, ...plain(projects)] : []),
		];
	}, [cloud, cloudReadMarks, hostStates, latestMessages, modeOf, orchestratorsOn, rows]);
	// Projects people in other organizations shared with this person, after
	// the person's own, as the desktop lists them below its own projects.
	const { entries: sharedEntries } = useSharedProjects();
	const items = useMemo((): ListItem[] => {
		if (sharedEntries.length === 0) return ownItems;
		return [
			...ownItems,
			{ kind: "shared-header", key: "header:shared", count: sharedEntries.length },
			...sharedEntries.map((entry): ListItem => ({ kind: "shared", key: `shared:${entry.shared.key}`, entry })),
		];
	}, [ownItems, sharedEntries]);
	const failure = useBoardFailure();
	const failureKind = useBoardFailureKind();
	// The same guards as the render below: nothing while unpaired or while the
	// spinner stands in for the list.
	const spinnerShown = (fleetLoading || cloudPending || cloudLoading) && allProjects.length === 0 && !cloudReady;
	useErrorShown(unpaired || spinnerShown || rows.length > 0 || sharedEntries.length > 0 ? null
		: cloudFailed ? "cloud_unavailable"
			: fleetError && !cloud ? (hostStates.length > 1 ? "unreachable" : failureKind)
				: null);

	const showMachine = hostStates.length + (cloud ? 1 : 0) > 1;
	const openProject = useCallback((row: OrchestratorProjectRow) => {
		const hostId = "hostId" in row.project && typeof row.project.hostId === "string" ? row.project.hostId : undefined;
		if (!hostId) return;
		router.push({ pathname: "/project/[id]", params: { id: row.project.id, hostId } });
	}, [router]);
	const retryMachine = useCallback(
		async (row: OrchestratorProjectRow) => { if ("hostId" in row.project && typeof row.project.hostId === "string") await refreshHost(row.project.hostId); },
		[refreshHost],
	);
	const openEntry = useCallback((entry: OrchestratorEntry) => openOrchestrator(entry.row), [openOrchestrator]);
	const openDetails = useCallback((entry: OrchestratorEntry) => {
		router.push({ pathname: "/orchestrator/[projectId]", params: { projectId: entry.row.project.id, hostId: entry.row.project.hostId } });
	}, [router]);
	const ageHostId = !cloud && hostStates.length === 1 ? hostStates[0].hostId : undefined;
	const aged = ageHostId ? issues.has(ageHostId) : [...issues.values()].some(({ kind }) => kind === "offline");
	const listAge = useMemo(() => aged ? <View style={styles.age}><ListAge hostId={ageHostId} onRetry={retry} /></View> : undefined, [aged, ageHostId, retry, styles]);
	// Without the Orchestrators heading it sits above the rows, unless the page's failure view already says it.
	const looseAge = listAge && items[0]?.kind !== "header" && (items.length > 0 || !fleetError || cloud)
		? <View style={styles.looseAge}>{listAge}</View>
		: undefined;
	const renderItem = useCallback(({ item }: { item: ListItem }) => {
		if (item.kind === "header") return <ListSectionHeader label={item.label} count={item.count} trailing={item.key === "header:orchestrators" ? listAge : undefined} />;
		if (item.kind === "shared-header") return <View testID="shared-with-you"><ListSectionHeader label="Shared with you" count={item.count} icon="shared" /></View>;
		if (item.kind === "shared") return <SharedProjectCard entry={item.entry} />;
		if (item.kind === "orchestrator") return <OrchestratorListRow entry={item.entry} showMachine={showMachine} busy={busyProjects.has(hostedProjectKey(item.entry.row.project))} freshness={showMachine ? freshness.get(item.entry.row.project.hostId) : undefined} issue={issues.get(item.entry.row.project.hostId)} onOpen={openEntry} onLongPress={openDetails} />;
		return (
			<ProjectCard
				row={item.row}
				busy={busyProjects.has(hostedProjectKey(item.row.project))}
				showMachine={showMachine}
				freshness={showMachine ? freshness.get(item.row.project.hostId) : undefined}
				issue={issues.get(item.row.project.hostId)}
				onOpenProject={openProject}
				onOrchestrator={openOrchestrator}
				onRetry={retryMachine}
			/>
		);
	}, [busyProjects, freshness, issues, listAge, openDetails, openEntry, openOrchestrator, openProject, retryMachine, showMachine]);

	if (unpaired) {
		return (
			<View style={styles.screen}>
				<TabPageScroll>
					{largeTitle.header}
					<UnpairedState />
				</TabPageScroll>
				<BoardHeaderItems unread={0} notifications={false} />
				{largeTitle.edge}
				{tabBar.frost}
			</View>
		);
	}

	return (
		<View style={styles.screen}>
			{(fleetLoading || cloudPending || cloudLoading) && allProjects.length === 0 && !cloudReady ? (
				<TabPageScroll>
					{largeTitle.header}
					<View style={styles.center}>
						<LoadingState label="Loading projects" />
					</View>
				</TabPageScroll>
			) : (
				<FlatList
					ref={listRef}
					data={items}
					keyExtractor={listItemKey}
					initialNumToRender={10}
					maxToRenderPerBatch={8}
					windowSize={7}
					contentInsetAdjustmentBehavior="automatic"
					// Android's tab bar is clear and the list runs on under it.
					contentContainerStyle={{ flexGrow: 1, paddingBottom: space.xxl + tabBar.inset }}
					refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} progressViewOffset={largeTitle.topInset} {...refreshControlColors(t)} />}
					ListHeaderComponent={largeTitle.header || looseAge ? <>{largeTitle.header}{looseAge}</> : undefined}
					onScroll={largeTitle.onScroll}
					scrollEventThrottle={largeTitle.onScroll ? 16 : undefined}
					renderItem={renderItem}
					ListEmptyComponent={
						cloudFailed ? (
							<EmptyState
								icon="cloud"
								title="Couldn't load cloud projects"
								message={cloudProjectsError ?? undefined}
								action={<Button title="Retry" icon="refresh-cw" variant="secondary" loading={cloudRetry.retrying} onPress={cloudRetry.retry} />}
							/>
						) : fleetError && !cloud ? (
							<EmptyState
								icon={hostStates.length > 1 ? "unplug" : failure.icon}
								title={hostStates.length > 1 ? "No machines connected" : failure.title}
								message={hostStates.length > 1 ? undefined : failure.hint}
								action={<Button title="Retry" icon="refresh-cw" variant="secondary" loading={retrying} onPress={retry} />}
							/>
						) : (
							<EmptyState
								icon="folder"
								title="No projects"
								message={[freeHourLead, canCreateLocalProject ? (canCreateCloudProject ? "Add a folder from your computer, clone a repository, or start a cloud project." : "Add a folder from your computer or clone a repository.") : canCreateCloudProject ? "Create a cloud project from a GitHub repository, or add one in Orchestrator on your computer." : "Add a project in Orchestrator to get started."].filter(Boolean).join(" ")}
								action={canCreateLocalProject || canCreateCloudProject ? <Button title={newProjectLabel} icon={canCreateLocalProject ? "plus" : "cloud"} onPress={newProject} /> : undefined}
							/>
						)
					}
				/>
			)}
			<BoardHeaderItems unread={unreadCount} onAdd={Platform.OS === "android" && canCreate ? newProject : undefined} addLabel={newProjectLabel} />
			{largeTitle.edge}
			{tabBar.frost}
		</View>
	);
}

const SharedProjectCard = memo(function SharedProjectCard({ entry }: { entry: SharedProjectEntry }) {
	const router = useRouter();
	const openSharedProject = () => {
		router.push({ pathname: "/project/[id]", params: { id: entry.shared.project.id, hostId: CLOUD_HOST_ID, orgId: entry.shared.orgId } });
	};
	// A guest opens a running orchestrator, in its own organization; it never starts one.
	const openSharedOrchestrator = () => {
		const link = entry.row.link;
		if (!link || entry.row.action !== "open") return;
		router.push({ pathname: "/session/[id]", params: { id: link.id, projectId: entry.shared.project.id, hostId: CLOUD_HOST_ID, orgId: entry.shared.orgId } });
	};
	return (
		<ProjectCard
			row={entry.row}
			busy={false}
			showMachine={false}
			shared={{ lines: entry.lines }}
			onOpenProject={openSharedProject}
			onOrchestrator={openSharedOrchestrator}
		/>
	);
});

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		// No background of its own: the stack's contentStyle paints the page. A
		// coloured view that is not a stacking context is mounted empty with its
		// children hoisted after it, which put it ahead of the list as the page's
		// first native view, so the large title and the tab bar found no scroll
		// view to follow and stayed expanded over the rows.
		screen: { flex: 1 },
		// Over the heading's rule.
		looseAge: { paddingHorizontal: space.lg },
		age: { paddingLeft: space.sm, backgroundColor: t.bgBase },
		center: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 60 },
	});
