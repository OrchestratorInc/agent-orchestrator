import AsyncStorage from "@react-native-async-storage/async-storage";
import { AoError } from "../../shared/telemetry/ao-error";
import { createContext, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
// Aliased: this file already declares its own `AppState` type for the
// provider's context value, so the React Native app-lifecycle API imports
// under a different name to avoid colliding with it.
import { AppState as RNAppState } from "react-native";
import { addNetworkStateListener, getNetworkStateAsync, type NetworkState } from "expo-network";
import { setAppStateForPolling, shouldPoll } from "./appStatePoll";
import {
	ApiError,
	delegateTask,
	getNotifications,
	getSessions,
	killSession,
	launchOrchestrator as apiLaunchOrchestrator,
	mergePR as apiMergePR,
	pinSession as apiPinSession,
	markSessionRead as apiMarkSessionRead,
	markSessionUnread as apiMarkSessionUnread,
	renameSession as apiRenameSession,
	restoreSession,
	resumeSessionAgent,
	sendMessage,
	spawnSession,
	unpinSession as apiUnpinSession,
	type DashboardPR,
	type DashboardSession,
	type DashboardStats,
	type OrchestratorLink,
	type ProjectInfo,
	type SessionMode,
	type SpawnAttachmentInput,
} from "./api";
import { hostMachineIdentity, isConfigured, loadConfig, machineIdentity, type ServerConfig } from "./config";
import { createBoardSaver, loadBoard } from "./boardSnapshot";
import { resolveActiveConfig, runtimeResolveDeps } from "./resolveConfig";
import { pollIntervalFor } from "./pollInterval";
import { endpointStillAnswers, fetchAdvertisedEndpoints, rejectedEndpointNeedsRace, type ConnectOptions } from "./connectRuntime";
import type { Endpoint } from "./endpoints";
import { activeHost, loadHosts, sameHostConnections, setActiveHost, updateHostEndpoints, type Host } from "./hosts";
import { createLaunchConnect } from "./launchConnect";
import { knowsRemoteAddress, learnRemoteAddress, LEARN_REMOTE_EVERY_MS, LEARN_REMOTE_FOR_MS } from "./learnRemoteAddress";
import { loadAccount } from "./account";
import { cancelAccountHostSync, syncAccountHosts } from "./accountHosts";
import { RE_RACE_COOLDOWN_MS, recoveryDelayMs, shouldReRace } from "./reRace";
import { shouldRaceForUpgrade, UPGRADE_RACE_CHECK_MS } from "./upgradeRace";
import { pollResultIsCurrent, sameServerConfig } from "./sameConfig";
import { isDesktopUnreachable, NOT_PAIRED_ACTION_COPY, RECONNECTING_ACTION_COPY, shouldKeepPolling, userFacingError } from "./connectionError";
import {
	ANSWER_TRUSTED_FOR_MS,
	classifyLink,
	EMPTY_LINK_TRACKER,
	failedPollOutcome,
	isPhoneOffline,
	networkChangeNeedsRace,
	recordPoll,
	SLOW_POLL_MS,
	trustedPhoneNetwork,
	UNKNOWN_PHONE_NETWORK,
	worthProbingForRecovery,
	type LinkHealth,
	type PhoneNetwork,
	type PollOutcome,
} from "./linkHealth";
import { IncompatibleHostVersionError } from "./race";
import { lastAnsweredRequestAt, onRequestAnswered } from "./answeredRequests";
import { primeInstallId } from "./installId";
import { syncSharedDictationLanguage } from "./voice/dictationSettings";
import { collectPRs } from "./prView";
import { rememberLastProject } from "./lastProject";
import { ALL_PROJECTS, NO_PROJECTS_KNOWN, STANDALONE_PROJECT, projectsForMachine, resolveActiveProject, retainProjects, sessionRowsForMachine, type KnownProjects } from "./projectFilter";
import { MOBILE_EVENTS } from "./telemetry/events";
import { mobileTelemetry, trackFeature } from "./telemetry/runtime";
import { useConversationEventTransport } from "./chat/conversationEvents";
import { commitHostSwitch, hostRouteMatches, promotableHostConfig } from "./hostRoute";
import { emptyHostSnapshot, useOtherHosts, type HostSnapshot } from "./otherHosts";
import { sameArchiveSummary, type ArchiveSummary } from "./archive/archiveSummary";
import { createHostedRowsCache, type HostedOrchestrator, type HostedProject, type HostedSession } from "./hostedRows";
import { reconcileRows } from "./rowSharing";
import { machineAppearance } from "./machineAppearance";
import { createResumeTimer } from "./resumeTiming";
import { createConnectionWaiters, MachineUnreachableError, nextReach, reachConnection, reachIsLoading, UNKNOWN_REACH, type MachineReach, type ReachEvent } from "./machineConnection";
import { useCloud } from "./cloud/CloudProvider";
import { CLOUD_HOST_ID, CLOUD_HOST_NAME, createCloudEnvironment, isCloudHost, type CloudEnvironment } from "./cloud/mapping";
import { phoneFileStartDeps } from "./cloud/fileStartDeps";
import { archiveCloudSession, type CloudFileStartProgress, launchCloudOrchestrator, renameCloudSession, restoreCloudSession, resumeCloudAgent, sendCloudMessage, setCloudSessionPinned, spawnCloudWorker, unsupportedCloudAction, type CloudActionContext } from "./cloud/actions";
import { useEmulatedHostSnapshots } from "./emulatedMachines";
import type { ApprovalMode } from "./spawnApproval";
import { viewMachine } from "./viewMachine";

const ACTIVE_PROJECT_KEY = "ao.activeProject";

// The dictation preference is shared, so a change made on the desktop must
// reach a phone that is already connected. Refreshing it on every poll would
// be wasteful; this keeps normal use within a minute without a settings visit.
const DICTATION_SYNC_MS = 60_000;

// Board-level connection state is derived from the REST poll. The session screen
// tracks its own terminal mux connection separately.
export type ConnStatus = "closed" | "connecting" | "open";

// An options object rather than four optional positionals: `spawn(a, b, c, d)`
// with every argument optional and same-typed is where call-site mistakes live.
export type SpawnOptions = {
	/** Prevent a stale composer from posting a same-ID project to a new machine. */
	hostId: string;
	/** Falls back to the active project, or the only project. The standalone picker value skips that fallback. */
	projectId?: string;
	prompt?: string;
	harness?: string;
	model?: string;
	/** The model's effort level; omitted runs the model's default. */
	effort?: string;
	/**
	 * Start the Chat on the model's faster tier. A machine's own tasks only: a
	 * Cloud worker has no Fast mode, so it is never sent there.
	 */
	fastMode?: boolean;
	/** The worker's starting approval mode; omitted keeps the project's. */
	approvalMode?: ApprovalMode;
	/** The subscription account the agent starts on; omitted uses the machine's default. */
	accountId?: string;
	attachments?: SpawnAttachmentInput[];
	/** Mobile defaults to Chat; TUI remains an explicit compatibility choice. */
	mode?: SessionMode;
	clientRequestId?: string;
	/** Told as a Cloud task's files go up, so a slow link shows progress. */
	onUploadProgress?: (progress: CloudFileStartProgress) => void;
};

type AppState = {
	/**
	 * The verified endpoint and credential for this machine: what requests use.
	 * Null in the background and while endpoints are raced, so a LAN address
	 * that now belongs to another machine never receives the bearer. Never
	 * decide what to render, or key display state, on it: see `machine`.
	 */
	config: ServerConfig | null;
	configured: boolean;
	/**
	 * Which machine this view is about, as `machineIdentity` spells it. Unlike
	 * `config` it survives backgrounding and endpoint races, and changes only
	 * when the user pairs, forgets or switches machines. Screens, caches and
	 * component keys belong to this. "" when no machine is selected.
	 */
	machine: string;
	/**
	 * Whether this view has a paired machine, independent of whether it is
	 * reachable right now. Null only until the first resolution says.
	 */
	paired: boolean | null;
	/** Paired machine owning this view, even while its endpoint is offline. */
	currentHostId: string | undefined;
	selectedHostName: string | null;
	/** One independently connected snapshot per paired machine. */
	hostStates: HostSnapshot[];
	allSessions: HostedSession[];
	allProjects: HostedProject[];
	allOrchestrators: HostedOrchestrator[];
	/**
	 * Orchestrator Cloud as an environment beside the paired machines, while signed in.
	 * Its rows are already in allSessions/allProjects/allOrchestrators under
	 * CLOUD_HOST_ID; screens that list environments add this entry.
	 */
	cloud: CloudEnvironment | null;
	/** Whether the first config resolution has finished. Until it has, an
	 *  unconfigured store means "still finding the machine", not "unpaired". */
	configResolved: boolean;
	/** Every way the active machine says it can be reached, for telling a
	 *  rotated tunnel hostname apart from being simply out of range. */
	activeEndpoints: Endpoint[];
	projects: ProjectInfo[];
	/** Whether the current projects value came from the latest daemon response. */
	projectsKnown: boolean;
	sessions: DashboardSession[];
	/**
	 * This machine's archive size when it pages its archive, which `sessions`
	 * then leaves out. Null for a daemon that still sends the archive inline.
	 */
	archive: ArchiveSummary | null;
	orchestrators: OrchestratorLink[];
	orchestratorId: string | null;
	stats: DashboardStats;
	activeProjectId: string; // 'all' or a projectId
	/** What is known about reaching the machine in scope (see machineConnection). */
	reach: MachineReach;
	connection: ConnStatus;
	/** Unread notification count, for the board's bell badge. 0 when unknown. */
	notificationsUnread: number;
	loading: boolean;
	error: string | null;
	// HTTP status behind `error`, or null when the server was never reached.
	errorStatus: number | null;
	/**
	 * The last poll failed because nothing answered, so a reconnect can clear it.
	 * False for rejections (401/403/429), which stop the poll, and for 5xx.
	 */
	unreachable: boolean;
	/**
	 * How the link to this machine is doing, which tells a phone without
	 * network and a link still recovering from a blip apart from a machine
	 * that has stopped answering. Only "unreachable" means the machine is down.
	 */
	linkHealth: LinkHealth;
	/** The phone's OS reports no network at all. Independent of any machine. */
	phoneOffline: boolean;
	/** The phone's own network, for classifying a machine's link (see HostScope). */
	phoneNetwork: PhoneNetwork;
	/**
	 * When the last successful poll landed, in epoch milliseconds. 0 if none has.
	 *
	 * Deliberately a getter rather than a value: a timestamp that changed on every
	 * successful tick would re-render every consumer of this store once per poll.
	 * Read it through useMachineFreshness or FreshnessLine, which own the clock.
	 */
	getLastSyncAt: () => number;
	/**
	 * The selected machine's last sync, when `hostId` is the machine that sync
	 * belongs to; undefined for any other machine, whose snapshot is current.
	 *
	 * Unscoped: HostScope and Cloud repoint `currentHostId` and `getLastSyncAt`
	 * at the machine their screen is about, while freshness is judged for every
	 * machine at once, and the selected one's snapshot trails its polls. Keyed by
	 * the owner rather than paired with a host id in the context value, because
	 * FrozenAppScope holds an old value on a tab off screen: after a switch it
	 * would name the old machine while the getter read the new one's time.
	 */
	getPrimaryLastSyncAt: (hostId: string) => number | undefined;
	// actions
	/**
	 * Races the selected machine's endpoints. Null means none passed the host
	 * identity check, so a cached address must not receive its credential.
	 */
	reloadConfig: (options?: ConnectOptions) => Promise<ServerConfig | null>;
	/**
	 * A machine's verified route (default: the one in scope), waiting for the
	 * attempt that is checking it rather than failing while it does. Rejects
	 * when that attempt settles without a route. See machineConnection.
	 */
	waitForConnection: (hostId?: string) => Promise<ServerConfig>;
	switchHost: (id: string) => Promise<void>;
	refresh: () => Promise<void>;
	refreshHost: (hostId: string) => Promise<void>;
	refreshAll: () => Promise<void>;
	/**
	 * A pull to refresh: settles once the board is in. What the board does not
	 * show (unread counts, Cloud's other lists) and machines that are not
	 * connected finish behind it. After an action, or for a Retry, use refresh.
	 */
	pull: () => Promise<void>;
	pullHost: (hostId: string) => Promise<void>;
	pullAll: () => Promise<void>;
	reloadHostMetadata: () => Promise<void>;
	configForHost: (hostId: string) => ServerConfig | null;
	setActiveProject: (id: string) => void;
	spawn: (opts: SpawnOptions) => Promise<DashboardSession>;
	launchConductor: (projectId: string, clean?: boolean, mode?: SessionMode, hostId?: string) => Promise<OrchestratorLink>;
	merge: (pr: DashboardPR, hostId?: string) => Promise<void>;
	kill: (id: string, hostId?: string) => Promise<void>;
	renameWorker: (id: string, displayName: string, hostId?: string) => Promise<void>;
	setWorkerPinned: (id: string, pinned: boolean, hostId?: string) => Promise<void>;
	/** Marks a worker's last reply read (up to `replyAt`, the one shown) or unread. Cloud keeps no read state. */
	setWorkerRead: (id: string, read: boolean, replyAt?: string | null, hostId?: string) => Promise<void>;
	restore: (id: string, hostId?: string) => Promise<void>;
	/** Restart a stopped agent without restoring a terminated AO session. */
	resumeAgent: (id: string, hostId?: string) => Promise<void>;
	send: (id: string, message: string, hostId?: string) => Promise<void>;
};

const AppContext = createContext<AppState | null>(null);

type AppStoreChannel = {
	getSnapshot(): AppState;
	subscribe(listener: () => void): () => void;
};

const AppStoreContext = createContext<AppStoreChannel | null>(null);

function AppStoreChannelProvider({ value, children }: { value: AppState; children: ReactNode }) {
	const valueRef = useRef(value);
	const listenersRef = useRef<Set<() => void>>(new Set());
	const [channel] = useState<AppStoreChannel>(() => ({
		getSnapshot: () => valueRef.current,
		subscribe: (listener) => {
			listenersRef.current.add(listener);
			return () => {
				listenersRef.current.delete(listener);
			};
		},
	}));
	useLayoutEffect(() => {
		valueRef.current = value;
		listenersRef.current.forEach((listener) => listener());
	}, [value]);
	return <AppStoreContext.Provider value={channel}>{children}</AppStoreContext.Provider>;
}

const launchConnect = createLaunchConnect({
	activeHost: () => activeHost(),
	storedConfig: () => loadConfig(),
	answers: (route) => endpointStillAnswers(route),
	sessions: (route, signal) => getSessions(route, "all", { signal }),
	now: Date.now,
});

/**
 * Starts the launch's first look for the selected machine. Called by the root
 * layout as the bundle loads, so it runs beside the fonts and the first render
 * instead of after them. A launch in the background (a notification woke the
 * app) asks nothing until the app is in front, as the poll does.
 */
export function startLaunchConnect(): void {
	if (!shouldPoll(RNAppState.currentState)) return;
	launchConnect.start();
	// Its read is this stay in front's alone: it stops with it, as the poll's own
	// does, even after the store has taken it.
	const sub = RNAppState.addEventListener("change", (state) => {
		if (shouldPoll(state)) return;
		launchConnect.leftFront();
		sub.remove();
	});
}

export function useApp(): AppState {
	const ctx = useContext(AppContext);
	if (!ctx) throw new Error("useApp must be used within <AppProvider>");
	return ctx;
}

export function useAppSnapshot(): () => AppState {
	const channel = useContext(AppStoreContext);
	if (!channel) throw new AoError("APP_SNAPSHOT_OUTSIDE_PROVIDER", "useAppSnapshot must be used within <AppProvider>");
	return channel.getSnapshot;
}

/** The connection to `hostId`, or to the current machine when none is named. */
export function hostConfig(state: AppState, hostId?: string): ServerConfig | null {
	return hostId ? state.hostStates.find((host) => host.hostId === hostId)?.config ?? null : state.config;
}

export function useAppSelector<T>(selector: (state: AppState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
	const channel = useContext(AppStoreContext);
	if (!channel) throw new AoError("APP_SELECTOR_OUTSIDE_PROVIDER", "useAppSelector must be used within <AppProvider>");
	const selectorRef = useRef(selector);
	selectorRef.current = selector;
	const isEqualRef = useRef(isEqual);
	isEqualRef.current = isEqual;
	const cacheRef = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as T });
	const subscribe = useCallback((listener: () => void) => channel.subscribe(listener), [channel]);
	const getSnapshot = useCallback((): T => {
		const next = selectorRef.current(channel.getSnapshot());
		if (cacheRef.current.has && isEqualRef.current(cacheRef.current.value, next)) {
			return cacheRef.current.value;
		}
		cacheRef.current = { has: true, value: next };
		return next;
	}, [channel]);
	return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Reuse the normal session/project screens with a different daemon behind them. */
export function HostScope({ hostId, children }: { hostId: string; children: ReactNode }) {
	const app = useApp();
	const host = app.hostStates.find((item) => item.hostId === hostId);
	const isSelected = app.currentHostId === hostId;
	const scoped = useMemo<AppState>(() => {
		if (isCloudHost(hostId)) return cloudScope(app);
		if (isSelected) return app;
		const config = host?.config ?? null;
		const projects = host?.projects ?? [];
		const linkHealth = classifyLink(host?.linkTracker ?? EMPTY_LINK_TRACKER, app.phoneNetwork, Date.now());
		return {
			...app,
			config,
			configured: !!config && isConfigured(config),
			// Named as the selected machine is (viewMachine), so what a screen keys
			// on the phone for a machine is the same whichever machine is selected:
			// a New task keeps its chat's Ultracode under this.
			machine: viewMachine({ config, selectedHostId: host?.hostId ?? null, configResolved: app.configResolved }).machine,
			paired: host ? true : app.configResolved ? false : null,
			currentHostId: host?.hostId,
			selectedHostName: host?.name ?? null,
			activeEndpoints: host?.endpoints ?? [],
			projects,
			projectsKnown: host?.projectsKnown ?? false,
			sessions: host?.sessions ?? [],
			archive: host?.archive ?? null,
			orchestrators: host?.orchestrators ?? [],
			orchestratorId: host?.orchestratorId ?? null,
			stats: host?.stats ?? {},
			activeProjectId: resolveActiveProject(app.activeProjectId, projects, host?.projectsKnown ?? false),
			reach: host?.reach ?? UNKNOWN_REACH,
			connection: host?.connection ?? "closed",
			notificationsUnread: host?.notificationsUnread ?? 0,
			loading: host?.loading ?? false,
			error: host?.error ?? null,
			errorStatus: host?.errorStatus ?? null,
			// Classified from this machine's own poll and race outcomes, so its
			// chat and project views get the same grace period as the selected one.
			unreachable: linkHealth === "unreachable" && isDesktopUnreachable({ connection: host?.connection ?? "closed", error: host?.error ?? null, errorStatus: host?.errorStatus ?? null }),
			linkHealth,
			getLastSyncAt: () => host?.lastSyncAt ?? 0,
			refresh: () => app.refreshHost(hostId),
			pull: () => app.pullHost(hostId),
			waitForConnection: () => app.waitForConnection(hostId),
			spawn: (opts) => app.spawn({ ...opts, hostId }),
			launchConductor: (projectId, clean, mode) => app.launchConductor(projectId, clean, mode, hostId),
			merge: (pr) => app.merge(pr, hostId),
			kill: (id) => app.kill(id, hostId),
			renameWorker: (id, name) => app.renameWorker(id, name, hostId),
			setWorkerPinned: (id, pinned) => app.setWorkerPinned(id, pinned, hostId),
			setWorkerRead: (id, read, replyAt) => app.setWorkerRead(id, read, replyAt, hostId),
			restore: (id) => app.restore(id, hostId),
			resumeAgent: (id) => app.resumeAgent(id, hostId),
			send: (id, message) => app.send(id, message, hostId),
		};
	}, [app, host, hostId, isSelected]);
	return <AppContext.Provider value={scoped}><AppStoreChannelProvider value={scoped}>{children}</AppStoreChannelProvider></AppContext.Provider>;
}

/**
 * The project and board screens with Orchestrator Cloud behind them: its projects,
 * workers and orchestrators, every action routed to the control plane by the
 * cloud host id. Cloud has no daemon config, pairing endpoints or archive pages.
 */
function cloudScope(app: AppState): AppState {
	const cloud = app.cloud;
	return {
		...app,
		config: null,
		configured: false,
		currentHostId: CLOUD_HOST_ID,
		selectedHostName: CLOUD_HOST_NAME,
		activeEndpoints: [],
		projects: cloud?.projects ?? [],
		projectsKnown: Boolean(cloud),
		sessions: cloud?.sessions ?? [],
		archive: null,
		orchestrators: cloud?.orchestrators ?? [],
		orchestratorId: null,
		stats: {},
		activeProjectId: ALL_PROJECTS,
		reach: cloud ? { phase: "connected", attempting: false } : UNKNOWN_REACH,
		connection: cloud ? "open" : "connecting",
		notificationsUnread: 0,
		loading: !cloud,
		error: null,
		errorStatus: null,
		unreachable: false,
		linkHealth: "ok",
		getLastSyncAt: () => Date.now(),
		refresh: () => app.refreshHost(CLOUD_HOST_ID),
		pull: () => app.pullHost(CLOUD_HOST_ID),
		waitForConnection: () => Promise.reject(new AoError("MACHINE_RECONNECTING", RECONNECTING_ACTION_COPY)),
		spawn: (opts) => app.spawn({ ...opts, hostId: CLOUD_HOST_ID }),
		launchConductor: (projectId, clean, mode) => app.launchConductor(projectId, clean, mode, CLOUD_HOST_ID),
		merge: (pr) => app.merge(pr, CLOUD_HOST_ID),
		kill: (id) => app.kill(id, CLOUD_HOST_ID),
		renameWorker: (id, name) => app.renameWorker(id, name, CLOUD_HOST_ID),
		setWorkerPinned: (id, pinned) => app.setWorkerPinned(id, pinned, CLOUD_HOST_ID),
		setWorkerRead: (id, read, replyAt) => app.setWorkerRead(id, read, replyAt, CLOUD_HOST_ID),
		restore: (id) => app.restore(id, CLOUD_HOST_ID),
		resumeAgent: (id) => app.resumeAgent(id, CLOUD_HOST_ID),
		send: (id, message) => app.send(id, message, CLOUD_HOST_ID),
	};
}

/**
 * While `frozen`, everything below sees the state as it was when it froze, so a
 * poll does not re-render it. It catches up as soon as it thaws.
 *
 * The board's tabs all stay mounted, each keeping its list and scroll position,
 * but only the one on screen has to follow the store. Unlike react-freeze, which
 * hides what it freezes, the content stays drawn: a tab the platform switches
 * to natively shows what it had until the switch reaches JS.
 */
export function FrozenAppScope({ frozen, background = false, children }: { frozen: boolean; background?: boolean; children: ReactNode }) {
	const app = useApp();
	// In the `background` a tab still follows the store, as a render React can
	// break up and set aside for the frames of the page over it. Rendered at once,
	// the board under a chat held the JS thread for a third of a second at a
	// poll, and the reply streaming above it stopped while it did.
	const deferred = useDeferredValue(app);
	// What the scope last committed, written only once a render commits: a
	// deferred render React sets aside never becomes what a frozen tab holds.
	const held = useRef(app);
	const value = frozen ? held.current : background ? deferred : app;
	useLayoutEffect(() => {
		held.current = value;
	}, [value]);
	return <AppContext.Provider value={value}><AppStoreChannelProvider value={value}>{children}</AppStoreChannelProvider></AppContext.Provider>;
}

function HostConversationTransport({ config }: { config: ServerConfig }) {
	useConversationEventTransport(config);
	return null;
}

// Convenience selectors -------------------------------------------------------

function useVisibleSessions(): DashboardSession[] {
	const { sessions, activeProjectId } = useApp();
	return useMemo(
		() => (activeProjectId === "all" ? sessions : sessions.filter((s) => s.projectId === activeProjectId)),
		[sessions, activeProjectId],
	);
}

export function usePRs() {
	const sessions = useVisibleSessions();
	return useMemo(() => collectPRs(sessions), [sessions]);
}

// Provider --------------------------------------------------------------------

export function AppProvider({ children }: { children: ReactNode }) {
	const cloudState = useCloud();
	const [buildCloudEnvironment] = useState(() => createCloudEnvironment());
	const cloud = useMemo(
		() => cloudState.org ? buildCloudEnvironment(cloudState.projects, cloudState.sessions) : null,
		[buildCloudEnvironment, cloudState.org, cloudState.projects, cloudState.sessions],
	);
	// Actions read the latest cloud state through a ref so their identities stay stable.
	const cloudActionsRef = useRef<CloudActionContext>(null as unknown as CloudActionContext);
	cloudActionsRef.current = {
		client: cloudState.client, org: cloudState.org, projects: cloudState.projects, connections: cloudState.connections,
		chatHarnesses: cloudState.chatHarnesses, sessions: cloudState.sessions, upsertSession: cloudState.upsertSession, refreshSessions: cloudState.refreshSessions,
		upsertProject: cloudState.upsertProject, scoped: cloudState.scoped, files: phoneFileStartDeps,
	};
	const refreshCloudRef = useRef(cloudState.refresh);
	refreshCloudRef.current = cloudState.refresh;
	const pullCloudRef = useRef(cloudState.refreshBoard);
	pullCloudRef.current = cloudState.refreshBoard;
	const [pairedHosts, setPairedHosts] = useState<Host[]>([]);
	const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
	const [config, setConfig] = useState<ServerConfig | null>(null);
	// Whether resolution has finished at least once. Distinguishes "no config
	// yet" from "no machine paired" — identical as state, opposite to the user.
	const [configResolved, setConfigResolved] = useState(false);
	const [selectedHostName, setSelectedHostName] = useState<string | null>(null);
	const [activeEndpoints, setActiveEndpoints] = useState<Endpoint[]>([]);
	const [knownProjects, setKnownProjects] = useState<KnownProjects>(NO_PROJECTS_KNOWN);
	// Read by a poll to save the projects it kept when /projects did not answer.
	const knownProjectsRef = useRef(knownProjects);
	knownProjectsRef.current = knownProjects;
	const [sessions, setSessions] = useState<DashboardSession[]>([]);
	const [archive, setArchive] = useState<ArchiveSummary | null>(null);
	const [orchestrators, setOrchestrators] = useState<OrchestratorLink[]>([]);
	const [sessionMachine, setSessionMachine] = useState("");
	const [orchestratorId, setOrchestratorId] = useState<string | null>(null);
	const [stats, setStats] = useState<DashboardStats>({});
	const [chosenProjectId, setChosenProjectId] = useState<string>(ALL_PROJECTS);
	// What is known about reaching the selected machine (see machineConnection).
	// `connection` and `loading` are derived from it, never set on their own.
	const [reach, setReach] = useState<MachineReach>(UNKNOWN_REACH);
	const reachRef = useRef(reach);
	const moveReach = useCallback((event: ReachEvent) => {
		setReach((current) => {
			const next = nextReach(current, event);
			reachRef.current = next;
			return next;
		});
	}, []);
	reachRef.current = reach;
	// Actions waiting for the selected machine's verified route (waitForConnection).
	const [connectionWaiters] = useState(() => createConnectionWaiters());
	const connection = reachConnection(reach, config && isConfigured(config) ? config : null);
	// With no machine selected there is nothing to reach: loading only until the
	// stored selection has been read (see configLoading).
	const loading = selectedHostId || config ? reachIsLoading(reach) : !configResolved;
	const [notificationsUnread, setNotificationsUnread] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const [errorStatus, setErrorStatus] = useState<number | null>(null);
	const cfgRef = useRef<ServerConfig | null>(null);
	const mountedRef = useRef(true);
	const primaryLoadRef = useRef<{
		config: ServerConfig;
		controller: AbortController;
		promise: Promise<boolean>;
		/** Settles once this load's board is published, or the load ends without one. */
		board: Promise<void>;
		published: boolean;
		queued?: Promise<boolean>;
		/** Set by restartLoad: callers of this load get the replacement's result. */
		replacedBy?: Promise<boolean>;
		replacedBoard?: Promise<void>;
	} | null>(null);
	const promotedConfigRef = useRef<ServerConfig | null>(null);
	const primarySnapshotRef = useRef<HostSnapshot | null>(null);
	const configResolution = useRef(0);
	// The selected machine as of the last commit. reloadConfig compares the
	// newly read selection with it: the same machine coming back from the
	// background (or a re-race) keeps its rows, a different one clears them.
	const selectedHostIdRef = useRef<string | null>(null);
	useLayoutEffect(() => {
		selectedHostIdRef.current = selectedHostId;
	}, [selectedHostId]);
	// Gate for the connected event: emit only on the not-open -> open transition,
	// never on every poll tick. openRef tracks the current state; everConnectedRef
	// tells a fresh launch apart from a later reconnect.
	const openRef = useRef(false);
	// The selected machine's last board (and through useOtherHosts every other
	// machine's), saved on the phone after polls and shown
	// at launch until the first poll answers (see boardSnapshot). `publishedFor`
	// names the machine a poll has already filled the board for: a saved board
	// never replaces a live one.
	const [boardSaver] = useState(() => createBoardSaver());
	const publishedFor = useRef("");
	// The unread count last published, for a board saved before this poll's count answers.
	const unreadRef = useRef(0);
	// Whether the most recent poll reached the daemon. Distinct from openRef,
	// which latches on first connect and never clears.
	const lastTickOkRef = useRef(false);
	// When the last successful poll landed, for the stale-data banner. 0 means
	// "never synced".
	//
	// A ref rather than state, and read through a stable getter below, because a
	// fresh timestamp in the context value on every successful tick would
	// re-render every consumer of this store once per poll — which is precisely
	// what "re-render the board on a change, not on the poll tick" removed. Only
	// the banner subscribes to the passage of time; the board does not.
	const lastSyncAtRef = useRef(0);
	// The machine lastSyncAtRef belongs to, so getPrimaryLastSyncAt never hands
	// one machine's time to a reader asking about another.
	const lastSyncOwnerRef = useRef<string | null>(null);
	// Whether the last failure had no HTTP status — nothing answered at all,
	// which is what leaving a network looks like.
	const lastFailUnreachableRef = useRef(false);
	// Recent poll outcomes and the phone's own network, read by classifyLink.
	// Refs because the poll and the network listener run outside render; the
	// classified result is the only part screens see.
	const linkTrackerRef = useRef(EMPTY_LINK_TRACKER);
	// phoneNetworkRef is the OS's raw report; phoneNetworkReportedAtRef is when
	// that report last changed. Everything that decides whether the phone is
	// offline reads trustedNetwork(), which lets an answered request overrule
	// an OS that wrongly says there is no network (#8282).
	const phoneNetworkRef = useRef<PhoneNetwork & { type?: string }>(UNKNOWN_PHONE_NETWORK);
	const phoneNetworkReportedAtRef = useRef(0);
	// Set while the offline reconnect loop runs: restarts its short retry steps
	// after a network change the listener does not race for itself.
	const wakeRecoveryRef = useRef<(() => void) | null>(null);
	const trustedNetwork = useCallback(
		() => trustedPhoneNetwork(phoneNetworkRef.current, phoneNetworkReportedAtRef.current, lastAnsweredRequestAt(), Date.now()),
		[],
	);
	// Wakes publishLink when the answer overruling the OS stops counting, in
	// case no poll or answer comes along to do it.
	const answerExpiryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [linkHealth, setLinkHealth] = useState<LinkHealth>("ok");
	const [phoneNetwork, setPhoneNetwork] = useState<PhoneNetwork>(UNKNOWN_PHONE_NETWORK);
	const phoneOffline = isPhoneOffline(phoneNetwork);
	const publishLink = useCallback(() => {
		const trusted = trustedNetwork();
		setPhoneNetwork((current) => current.connected === trusted.connected && current.internet === trusted.internet ? current : trusted);
		setLinkHealth(classifyLink(linkTrackerRef.current, trusted, Date.now()));
		if (answerExpiryRef.current) clearTimeout(answerExpiryRef.current);
		answerExpiryRef.current = null;
		const os = phoneNetworkRef.current;
		if (trusted.connected !== os.connected || trusted.internet !== os.internet) {
			const left = lastAnsweredRequestAt() + ANSWER_TRUSTED_FOR_MS - Date.now();
			answerExpiryRef.current = setTimeout(() => { if (mountedRef.current) publishLink(); }, Math.max(0, left));
		}
	}, [trustedNetwork]);
	const recordLink = useCallback((outcome: PollOutcome) => {
		linkTrackerRef.current = recordPoll(linkTrackerRef.current, outcome, Date.now());
		publishLink();
	}, [publishLink]);
	const resetLink = useCallback(() => {
		linkTrackerRef.current = EMPTY_LINK_TRACKER;
		publishLink();
	}, [publishLink]);
	const everConnectedRef = useRef(false);
	// Mirrors appActive for code that runs mid-flight, where reading the state
	// value would see a stale closure. fetchAll consults it between requests so a
	// poll interrupted by backgrounding does not fire its remaining calls — each
	// would carry the install-id header and keep the device "live" on the desktop
	// past the point the user left the app.
	const pollActiveRef = useRef(shouldPoll(RNAppState.currentState));

	useEffect(() => {
		mountedRef.current = true;
		pollActiveRef.current = shouldPoll(RNAppState.currentState);
		setAppStateForPolling(RNAppState.currentState);
		return () => {
			mountedRef.current = false;
			pollActiveRef.current = false;
			primaryLoadRef.current?.controller.abort();
			cfgRef.current = null;
			configResolution.current++;
		};
	}, []);

	// The poll is the daemon's liveness signal (see shouldPoll), so it must stop
	// while backgrounded rather than rely on the OS suspending the JS timer
	// whenever it feels like it.
	const [appActive, setAppActive] = useState(() => shouldPoll(RNAppState.currentState));
	// Every other machine's board is kept the same way as the selected one's, so
	// a machine that is off at launch still shows its last rows.
	const otherHostBoards = useMemo(() => ({ load: loadBoard, save: boardSaver.schedule }), [boardSaver]);
	// One set of waits for every machine (see useOtherHosts): a machine's waits
	// go with it when it stops or starts being the selected one.
	const otherHosts = useOtherHosts(pairedHosts, selectedHostId, appActive, otherHostBoards, connectionWaiters);
	const reloadHostMetadata = useCallback(async () => {
		const hosts = await loadHosts();
		setPairedHosts((previous) => sameHostConnections(previous, hosts) ? previous : hosts);
	}, []);

	// Warm the install id cache as early as possible so the first REST poll tick
	// (fired from the config effect below) can send X-AO-Install-Id synchronously
	// via cachedInstallId() in api.ts's req(). A module-load side effect would run
	// this before React Native's AsyncStorage native module is guaranteed ready;
	// a mount-time effect matches this file's existing pattern (see the active
	// project load just below) and keeps the async I/O inside the component
	// lifecycle instead of hidden at import time.
	useEffect(() => {
		void primeInstallId();
	}, []);

	const lastDictationSyncRef = useRef(0);
	useEffect(() => {
		lastDictationSyncRef.current = Date.now();
		void syncSharedDictationLanguage(config, selectedHostId ?? undefined);
	}, [config, selectedHostId]);

	// Load persisted active project once.
	useEffect(() => {
		AsyncStorage.getItem(ACTIVE_PROJECT_KEY).then((v) => {
			if (v) setChosenProjectId(v);
		});
	}, []);

	// Tracks a run of failed polls so a dead endpoint can trigger another race.
	const failStreak = useRef(0);
	const lastReRaceAt = useRef(0);
	// Set when the app returns to the foreground, consumed by the upgrade check.
	const resumedRef = useRef(false);
	// The verified route in use when the app left the foreground, and when it
	// left. The return checks that route on its own beside the race (see
	// reloadConfig's `resumeFrom`), and times the return (resumeTiming.ts).
	const resumeRouteRef = useRef<ServerConfig | null>(null);
	const backgroundedAtRef = useRef<number | null>(null);
	// The resolution of the race a return (or the launch) started, while it runs.
	const resumeRaceRef = useRef(0);
	// Whether the launch has asked its stored route; only the first look does.
	const launchRouteAsked = useRef(false);
	const [resumeTimer] = useState(() => createResumeTimer({
		now: Date.now,
		capture: (props) => { mobileTelemetry()?.capture(MOBILE_EVENTS.resumeTimed, props); },
	}));

	const reloadConfig = useCallback(async (options?: ConnectOptions, resumeFrom?: ServerConfig | null): Promise<ServerConfig | null> => {
		if (!mountedRef.current) return null;
		const resolution = ++configResolution.current;
		// Races the active machine's endpoints rather than reading one stored
		// address, so the app lands on LAN at home and the tunnel from anywhere
		// else without the user choosing. Failed identity probes leave the
		// selected machine offline instead of reusing an unverified address.
		// Marked resolved whatever happens below. An unhandled failure here would
		// otherwise leave the loader up forever, which is a worse failure than
		// the blank screen this flag exists to prevent.
		// Whether this resolution moved the machine's reach to an outcome; a
		// failure that skipped every branch below must not leave it attempting.
		let settled = false;
		let attemptedHostId: string | null = null;
		// The route from before leaving is asked who it is before anything is read
		// from storage: the question carries no credential, and its answer is only
		// used below once the selected machine is known to be the one it names.
		const resumeAnswers = resumeFrom ? endpointStillAnswers(resumeFrom) : null;
		try {
			const selected = await activeHost();
			if (resolution !== configResolution.current) return null;
			setSelectedHostName(selected?.name ?? null);
			setSelectedHostId(selected?.id ?? null);
			const currentHostId = cfgRef.current ? cfgRef.current.hostId : selectedHostIdRef.current;
			if ((selected?.id ?? "") !== (currentHostId ?? "")) {
				// Hide the previous machine's board and stop its in-flight polls
				// before waiting for the newly selected machine to answer.
				cfgRef.current = null;
				primaryLoadRef.current?.controller.abort();
				setConfig(null);
				setConfigResolved(false);
				setSessions([]);
				setArchive(null);
				setOrchestrators([]);
				setSessionMachine("");
				setOrchestratorId(null);
				setStats({});
				setNotificationsUnread(0);
				unreadRef.current = 0;
				lastSyncAtRef.current = 0;
				lastSyncOwnerRef.current = null;
				// Nothing live is on the board now: coming back to a machine shows
				// its saved board again until a poll answers.
				publishedFor.current = "";
				// Another machine: nothing is known about it yet. Anything waiting
				// for the previous one is now its own runner's to settle (the waits
				// are shared with useOtherHosts), or fails if it was forgotten.
				moveReach("reset");
				resumeTimer.cancel();
			}
			if (selected) {
				attemptedHostId = selected.id;
				moveReach("attempt");
			}
			// The route from before leaving, once its own check below put it in
			// use; null when it did not answer or was not wanted.
			let previousRoute: Promise<ServerConfig | null> | null = null;
			// A launch has no route from before leaving. Its first look for the
			// machine takes the route the last launch stored instead, rebuilt from
			// the machine as it is paired now and already asked who it is since the
			// bundle loaded (see launchConnect). Beside the race, never ahead of it.
			const launching = !launchRouteAsked.current && !resumeFrom && !cfgRef.current && selected !== null;
			if (selected) launchRouteAsked.current = true;
			const askFirst: Promise<ServerConfig | null> | null = launching
				? launchConnect.route(selected)
				: resumeFrom && resumeAnswers && selected && resumeFrom.hostId === selected.id
					? resumeAnswers.then((answers) => answers ? resumeFrom : null)
					: null;
			if (askFirst && selected) {
				resumeRaceRef.current = resolution;
				// The race below asks every endpoint, keeps the best for a grace
				// window, then refreshes the advertised endpoints before handing a
				// route back: on a slow link, seconds after the machine first
				// answered. The route in use before leaving is asked who it is on
				// its own meanwhile, and used as soon as it answers as this machine.
				// That identity check is the one the race makes, so a LAN address
				// that is now another machine's still gets nothing. The race goes on
				// and can still move to a better route; its result replaces this one.
				previousRoute = askFirst.then((route) => {
					if (!route || !mountedRef.current || !pollActiveRef.current) return null;
					// Superseded (another machine, leaving the app again), or the race
					// already verified a route: that one stands.
					if (resolution !== configResolution.current || cfgRef.current || selected.id !== route.hostId) return null;
					cfgRef.current = route;
					setConfig(route);
					// Set with the config so the poll starts once, not again when the
					// race's `finally` marks the resolution done.
					setConfigResolved(true);
					resumeTimer.connected(selected.id, "previous", route.endpointKind);
					return route;
				});
			}
			// Let every other paired machine connect while the selected one's
			// endpoint race is still waiting for an unreachable LAN or tunnel.
			const hosts = await loadHosts().catch(() => null);
			if (resolution !== configResolution.current) return null;
			if (hosts) setPairedHosts((previous) => sameHostConnections(previous, hosts) ? previous : hosts);
			let c = await resolveActiveConfig(runtimeResolveDeps(options), (stale) => {
				// The machine refused the token this config carries and the kept
				// password now stands in for it: connect again while the refused
				// token is still in use, whichever resolution kept it (one that
				// found nothing keeps the working config, see endpointStillAnswers),
				// or while this resolution's config was dropped for it.
				if (!mountedRef.current) return;
				const live = cfgRef.current;
				const refusedInUse = live !== null && live.hostId === stale.hostId && live.password === stale.password;
				if (refusedInUse || (live === null && resolution === configResolution.current)) void reloadConfig(options);
			});
			if (resolution !== configResolution.current) return null;
			// The race found nothing while the route from before leaving is still
			// being asked: its answer decides, or a send waiting for this return
			// would fail just before that route went into use.
			if (!(c && isConfigured(c)) && previousRoute) {
				const answered = await previousRoute;
				if (resolution !== configResolution.current) return null;
				if (answered && cfgRef.current === answered) c = answered;
			}
			// A re-check (a network change, the look for a better address) that
			// found nothing must not cost a connection that still works: the one in
			// use is asked once more, with the slow-link limit, before it goes.
			const working = cfgRef.current;
			if (!(c && isConfigured(c)) && working?.hostId && working.hostId === selected?.id) {
				const stillAnswers = await endpointStillAnswers(working);
				// Superseded while the probe ran, whatever it found: a newer
				// resolution (another machine above all) owns the config now.
				if (resolution !== configResolution.current) return null;
				if (stillAnswers) c = working;
			}
			// Every endpoint was tried and none answered. The poll stops without a
			// config, so this race (and the reconnect timer's next ones) is what
			// moves the link from "reconnecting" to "unreachable".
			if (selected && !(c && isConfigured(c))) {
				recordLink("no-answer");
				settled = true;
				moveReach("unanswered");
				connectionWaiters.reject(selected.id, new MachineUnreachableError(selected.name));
				resumeTimer.unreachable(selected.id);
			} else if (selected) {
				settled = true;
				moveReach("routed");
				resumeTimer.connected(selected.id, "raced", c?.endpointKind);
			}
		// Keep the previous object when the endpoint has not actually changed.
		// Resolution builds a fresh one every time, and the live conversation
		// stream, the poll loop and the terminal mux all key on this value's
		// identity — handing them a new object for the same endpoint tears them
		// down and rebuilds them, which showed up as chat replies arriving only
		// on the next poll instead of streaming in.
		// Stamped here so every race counts towards the cooldown, however it was
		// triggered — otherwise a failure race and an upgrade race can fire back
		// to back and thrash the connection.
			lastReRaceAt.current = Date.now();
			const prev = cfgRef.current;
			const next = sameServerConfig(prev, c) ? (prev as typeof c) : c;
			if (next !== prev) primaryLoadRef.current?.controller.abort();
			cfgRef.current = next;
			setConfig(next);
			// Set with the config, not a storage read later in `finally`: the poll
			// keys on both, so setting them apart started its first read, aborted
			// it and sent it again on every launch.
			setConfigResolved(true);
			// Read alongside the config so a failure can be explained: a stored
			// tunnel that no longer answers is a rotated hostname, not a machine
			// that is merely out of range.
			const active = await activeHost().catch(() => selected);
			if (resolution !== configResolution.current) return null;
			setActiveEndpoints(active?.endpoints ?? []);
			setSelectedHostId(active?.id ?? null);
			return next;
		} catch (cause) {
			if (!(cause instanceof IncompatibleHostVersionError)) throw cause;
			if (resolution !== configResolution.current) return null;
			cfgRef.current = null;
			setConfig(null);
			setError(cause.message);
			setErrorStatus(426);
			// The machine answered, so the link is fine. Without this a link left
			// "reconnecting" by an earlier failure would keep saying so over the
			// upgrade guidance, since no poll runs again while the config is null.
			recordLink("answered-error");
			settled = true;
			moveReach("unanswered");
			if (attemptedHostId) {
				connectionWaiters.reject(attemptedHostId, new AoError("HOST_INCOMPATIBLE", cause.message, { cause }));
				resumeTimer.unreachable(attemptedHostId);
			}
			return null;
		} finally {
			if (resumeRaceRef.current === resolution) resumeRaceRef.current = 0;
			if (resolution === configResolution.current) {
				if (attemptedHostId && !settled) {
					moveReach("unanswered");
					connectionWaiters.reject(attemptedHostId, new MachineUnreachableError());
					resumeTimer.unreachable(attemptedHostId);
				}
				setConfigResolved(true);
				// An unreachable selected host must not hide other paired hosts.
				const hosts = await loadHosts().catch(() => null);
				if (resolution === configResolution.current && hosts) {
					setPairedHosts((previous) => sameHostConnections(previous, hosts) ? previous : hosts);
				}
			}
		}
	}, [recordLink, moveReach, connectionWaiters, resumeTimer]);

	useEffect(() => {
		const sub = RNAppState.addEventListener("change", (state) => {
			setAppStateForPolling(state);
			const active = shouldPoll(state);
			if (active === pollActiveRef.current) return;
			pollActiveRef.current = active;
			if (!active) {
				// Leaving the app is when the phone may close it: the newest board is
				// written now (see boardSnapshot).
				void boardSaver.flush();
				primaryLoadRef.current?.controller.abort();
				cancelAccountHostSync();
				// A LAN address can point at a different machine when the phone wakes,
				// so the verified connection goes and resume races again. The machine
				// does not: `machine` stays put, so its rows and every screen keyed on
				// it stay mounted instead of falling back to a loader.
				configResolution.current++;
				// Kept to be asked again on return (see reloadConfig's `resumeFrom`),
				// never used before it answers as this machine.
				const route = cfgRef.current;
				resumeRouteRef.current = route && isConfigured(route) && route.hostId && route.hostId === selectedHostIdRef.current ? route : null;
				backgroundedAtRef.current = Date.now();
				resumeTimer.backgrounded();
				promotedConfigRef.current = null;
				cfgRef.current = null;
				setConfig(null);
				setConfigResolved(false);
				// The machine itself is what it was: connected stays connected until
				// the check on return says otherwise. An action still waiting is
				// failed now; its text goes back to the composer.
				moveReach("suspend");
				if (selectedHostIdRef.current) connectionWaiters.reject(selectedHostIdRef.current, new MachineUnreachableError());
			} else {
				resumedRef.current = true;
				// Failures from before the app went away say nothing about now.
				resetLink();
				const previous = resumeRouteRef.current;
				resumeRouteRef.current = null;
				const selected = selectedHostIdRef.current;
				if (selected) {
					const awayMs = backgroundedAtRef.current === null ? 0 : Date.now() - backgroundedAtRef.current;
					resumeTimer.start(selected, { awayMs, hadPreviousRoute: previous !== null });
				}
				void reloadConfig(undefined, previous);
			}
			setAppActive(active);
		});
		return () => sub.remove();
	}, [reloadConfig, resetLink, resumeTimer]);

	// Anything waiting for the selected machine goes once the race verifies a route.
	useEffect(() => {
		if (config && isConfigured(config) && config.hostId) connectionWaiters.resolve(config.hostId, config);
	}, [config, connectionWaiters]);

	/**
	 * A machine's verified route: at once when there is one, else once the
	 * attempt running for it finds one (the check after a resume, a re-race).
	 * A machine with no attempt running gets one now. Fails when that attempt
	 * settles without a route, the app leaves the foreground, or another
	 * machine is selected; never because a route is merely being re-checked.
	 */
	const selectedHostNameRef = useRef(selectedHostName);
	selectedHostNameRef.current = selectedHostName;
	const waitForConnection = useCallback((hostId?: string): Promise<ServerConfig> => {
		const selected = selectedHostIdRef.current;
		if (hostId && hostId !== selected) {
			if (isCloudHost(hostId)) return Promise.reject(new AoError("MACHINE_RECONNECTING", RECONNECTING_ACTION_COPY));
			return otherHosts.waitForConnection(hostId);
		}
		const current = cfgRef.current;
		if (current && isConfigured(current) && (!selected || current.hostId === selected)) return Promise.resolve(current);
		if (!selected) return Promise.reject(new AoError("MACHINE_NOT_PAIRED", NOT_PAIRED_ACTION_COPY));
		const waiting = connectionWaiters.wait(selected, () => new MachineUnreachableError(selectedHostNameRef.current));
		if (!reachRef.current.attempting && pollActiveRef.current) void reloadConfig().catch(() => {});
		return waiting;
	}, [connectionWaiters, otherHosts.waitForConnection, reloadConfig]);

	const switchHost = useCallback(async (id: string) => {
		const snapshot = otherHosts.snapshots[id];
		const promotedConfig = promotableHostConfig(id, snapshot);
		if (snapshot && promotedConfig) {
			// This host already passed the identity probe and its REST poll is open.
			// Persist first so a failed storage write leaves the current primary
			// untouched; then transfer the verified state atomically instead of
			// presenting a healthy machine as offline while racing it again.
			const incoming = await commitHostSwitch(id, {
				persist: setActiveHost,
				claim: otherHosts.claimPrimary,
			});
			if (!incoming) {
				await reloadConfig();
				return;
			}
			configResolution.current++;
			primaryLoadRef.current?.controller.abort();
			cfgRef.current = incoming.config;
			const outgoing = primarySnapshotRef.current;
			if (outgoing) otherHosts.adoptPrimary(outgoing);
			promotedConfigRef.current = incoming.config;
			setSelectedHostId(id);
			setSelectedHostName(incoming.name);
			setActiveEndpoints(incoming.endpoints);
			setConfig(incoming.config);
			setConfigResolved(true);
			setKnownProjects({
				machine: machineIdentity(incoming.config),
				projects: incoming.projectsKnown ? incoming.projects : [],
				known: incoming.projectsKnown,
			});
			setSessions(incoming.sessions);
			setArchive(incoming.archive ?? null);
			setOrchestrators(incoming.orchestrators);
			setSessionMachine(machineIdentity(incoming.config));
			setOrchestratorId(incoming.orchestratorId);
			setStats(incoming.stats);
			setNotificationsUnread(incoming.notificationsUnread);
			unreadRef.current = incoming.notificationsUnread;
			// A live board: the saved one must not be laid over it.
			publishedFor.current = machineIdentity(incoming.config);
			lastSyncAtRef.current = incoming.lastSyncAt;
			lastSyncOwnerRef.current = incoming.hostId;
			setReach({ phase: "connected", attempting: false });
			setError(null);
			setErrorStatus(null);
			return;
		}

		// Stop A's in-flight polls before the persisted selection changes. A
		// response that lands after this point must not repopulate B's screen.
		configResolution.current++;
		primaryLoadRef.current?.controller.abort();
		promotedConfigRef.current = null;
		cfgRef.current = null;
		setConfig(null);
		setConfigResolved(false);
		try {
			await setActiveHost(id);
		} catch (error) {
			await reloadConfig();
			throw error;
		}
		await reloadConfig();
	}, [otherHosts.adoptPrimary, otherHosts.claimPrimary, otherHosts.snapshots, reloadConfig]);

	useEffect(() => {
		void reloadConfig();
	}, [reloadConfig]);

	useEffect(() => {
		if (!appActive) return;
		let current = true;
		const sync = () => {
			void loadAccount().then(async (account) => {
				if (!current || !account) return;
				const previousSelected = await activeHost();
				await syncAccountHosts(account);
				if (!current) return;
				const hosts = await loadHosts();
				if (!current) return;
				setPairedHosts((previous) => sameHostConnections(previous, hosts) ? previous : hosts);
				const selected = await activeHost();
				if (!current) return;
				// Reconcile removal and credential/route rotation, but do not tear
				// down a working connection on unchanged directory polls. A selected
				// host with no config yet is either mid-race (launch, resume) or
				// offline; the reconnect timer below owns that, and racing again here
				// would discard the in-flight attempt.
				if (!sameHostConnections(previousSelected ? [previousSelected] : [], selected ? [selected] : []) ||
					(cfgRef.current?.hostId && !hosts.some((host) => host.id === cfgRef.current?.hostId))) void reloadConfig();
			}).catch(() => {});
		};
		sync();
		const timer = setInterval(sync, 30_000);
		return () => { current = false; clearInterval(timer); cancelAccountHostSync(); };
	}, [appActive, reloadConfig]);

	// An offline selected host still needs to reconnect when its network returns.
	// Without this, a failed initial endpoint race leaves it closed until a tap.
	useEffect(() => {
		if (!appActive || !configResolved || selectedHostId === null || config) return;
		// Pointless while the phone has no network at all: the network listener
		// races the moment it comes back. On a network the OS wrongly calls
		// offline, its report never changes, so this probe is the only way back.
		// Often at first, then less often as the outage goes on (see
		// recoveryDelayMs), one attempt at a time: a race on a slow link can take
		// 15 s, and starting another would throw that one away. Any change in the
		// phone's network report counts as a fresh outage: otherwise the quick
		// tries were spent while the phone had no network at all, and the network
		// that finally came up waited the full 15 s.
		let stopped = false;
		let running = false;
		let outageSince = Date.now();
		let reportedAt = phoneNetworkReportedAtRef.current;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const schedule = () => {
			if (phoneNetworkReportedAtRef.current !== reportedAt) {
				reportedAt = phoneNetworkReportedAtRef.current;
				outageSince = Date.now();
			}
			// A machine that answered (an incompatible version) is not out, and
			// trying sooner cannot change its answer. If it stops answering later
			// (restarting to update), that is a new outage.
			const answered = linkTrackerRef.current.recent.at(-1) === "answered-error";
			if (answered) outageSince = Date.now();
			const delay = answered ? RE_RACE_COOLDOWN_MS : recoveryDelayMs(Date.now() - outageSince);
			timer = setTimeout(async () => {
				if (stopped) return;
				if (worthProbingForRecovery(phoneNetworkRef.current, phoneNetworkReportedAtRef.current, lastAnsweredRequestAt(), Date.now())) {
					running = true;
					await reloadConfig().catch(() => null);
					running = false;
				}
				if (!stopped) schedule();
			}, delay);
		};
		// A try in flight reschedules from the new report once it settles.
		const wake = () => {
			if (stopped || running) return;
			clearTimeout(timer);
			schedule();
		};
		wakeRecoveryRef.current = wake;
		schedule();
		return () => {
			stopped = true;
			clearTimeout(timer);
			if (wakeRecoveryRef.current === wake) wakeRecoveryRef.current = null;
		};
	}, [appActive, configResolved, selectedHostId, config, reloadConfig]);

	// Nothing re-picks a path while the current one answers, so once the app
	// fell to the tunnel it stayed there even after Wi-Fi came back — observed
	// on device, holding a Cloudflare connection with a working LAN unused.
	// This is the only thing that moves the app back up the preference order.
	useEffect(() => {
		if (!config || !isConfigured(config) || !appActive) return;
		let stopped = false;
		const check = async () => {
			if (stopped) return;
			// Offline, the race can only fail, and a failed race clears the config
			// and with it the rows "You're offline" promises to keep. Checked before
			// the resume flag is consumed so a resume still counts once back online.
			if (isPhoneOffline(trustedNetwork())) return;
			const resumed = resumedRef.current;
			resumedRef.current = false;
			// Set early by the route from before leaving: the return's own race is
			// still running and is already trying every better route.
			if (resumeRaceRef.current !== 0) return;
			let known: Endpoint[] = [];
			try {
				known = (await activeHost())?.endpoints ?? [];
			} catch {
				return; // Storage unavailable: leave the working connection alone.
			}
			if (stopped) return;
			if (
				shouldRaceForUpgrade({
					currentKind: config.endpointKind,
					known,
					lastRaceAt: lastReRaceAt.current,
					now: Date.now(),
					resumed,
				})
			) {
				// Racing is safe even when nothing better answers: reloadConfig
				// keeps the previous config object when the endpoint is unchanged,
				// so the streams keyed on it are not torn down for nothing.
				void reloadConfig();
			}
		};
		void check();
		const id = setInterval(check, UPGRADE_RACE_CHECK_MS);
		return () => {
			stopped = true;
			clearInterval(id);
		};
	}, [config, appActive, reloadConfig]);

	// A code scanned before the machine's internet address was ready holds only
	// this network's addresses. While connected, ask the machine every
	// LEARN_REMOTE_EVERY_MS until the phone knows one that works from anywhere,
	// so leaving the network keeps working without scanning again. A failed ask
	// stops it: the request carries the password, so repeated refusals would
	// count toward the machine's lockout, and off its network nothing answers.
	useEffect(() => {
		if (!config || !isConfigured(config) || !appActive) return;
		let stopped = false;
		let id: ReturnType<typeof setInterval> | undefined;
		const started = Date.now();
		const stop = () => {
			stopped = true;
			clearInterval(id);
		};
		const tick = async () => {
			if (stopped) return;
			const host = await activeHost().catch(() => null);
			if (stopped) return;
			// The active machine can change before this config does; its
			// addresses must not be saved into another machine.
			if (!host || (config.hostId && host.id !== config.hostId) || knowsRemoteAddress(host.endpoints) || Date.now() - started > LEARN_REMOTE_FOR_MS) {
				stop();
				return;
			}
			const learned = await learnRemoteAddress(
				host.endpoints,
				() => fetchAdvertisedEndpoints(config),
				(endpoints) => updateHostEndpoints(host.id, endpoints),
			).catch(() => null);
			if (learned === null) {
				stop();
				return;
			}
			if (!learned || stopped) return;
			stop();
			const hosts = await loadHosts().catch(() => null);
			if (hosts) setPairedHosts((previous) => sameHostConnections(previous, hosts) ? previous : hosts);
		};
		// The first ask waits one interval: connecting just read the addresses.
		id = setInterval(() => void tick(), LEARN_REMOTE_EVERY_MS);
		return stop;
	}, [config, appActive]);

	// fetchAll returns false when it hit an auth failure (missing/wrong password
	// or a 429 lockout). The poll loop uses that to STOP hammering: a phone that
	// keeps polling with a bad password would otherwise rack up a failed attempt
	// every few seconds and keep the daemon's brute-force lockout armed forever.
	// Polling resumes when the config changes (the user fixes the password and
	// reconnects), which re-runs the effect below.
	const loadAll = useCallback(async (c: ServerConfig, controller: AbortController, onBoard: () => void, together: boolean): Promise<boolean> => {
		const isCurrent = () => mountedRef.current && !controller.signal.aborted && pollActiveRef.current && pollResultIsCurrent(c, cfgRef.current);
		try {
			// getSessions returns projects, so don't fetch /projects again alongside
			// it — that duplicate doubled the auth attempts spent per failing tick.
			const startedAt = Date.now();
			// The launch's first read may already be on its way (see launchConnect).
			const sess = await (launchConnect.takeSessions(c) ?? (together
				? getSessions(c, "all", { signal: controller.signal }, { together })
				: getSessions(c, "all", { signal: controller.signal })));
			// A poll that started against the previous pairing must not publish any
			// of its board state after the user has moved to another machine.
			if (!isCurrent()) return false;
			const machine = machineIdentity(c);
			// /projects failed with no list from this machine known yet (the
			// first poll since launch): the saved board's list stands in. This
			// poll publishes the board, so the saved one is never shown after it,
			// and saving null would wipe that list for the next launch too. A
			// successful [] stays what this machine has.
			const known = knownProjectsRef.current;
			const savedProjects = sess.projects === null && !(known.machine === machine && known.known) && c.hostId
				? (await loadBoard(hostMachineIdentity(c.hostId)))?.projects ?? null
				: null;
			if (!isCurrent()) return false;
			const answer = { machine, projects: sess.projects ?? savedProjects };
			setKnownProjects((prev) => retainProjects(prev, answer, machine));
			// What the board shows: a list /projects failed to send this time is
			// the one this machine sent before, so that one is what gets saved.
			const shownProjects = retainProjects(knownProjectsRef.current, answer, machine);
			setSessions((previous) => reconcileRows(previous, sess.sessions));
			setArchive((previous) => (sameArchiveSummary(previous, sess.archive) ? previous : sess.archive ?? null));
			setOrchestrators((previous) => reconcileRows(previous, sess.orchestrators));
			setSessionMachine(machineIdentity(c));
			setOrchestratorId(sess.orchestratorId);
			setStats(sess.stats);
			setError(null);
			setErrorStatus(null);
			moveReach("answered");
			recordLink(Date.now() - startedAt > SLOW_POLL_MS ? "slow" : "ok");
			lastTickOkRef.current = true;
			lastSyncAtRef.current = Date.now();
			lastSyncOwnerRef.current = c.hostId ?? null;
			if (!openRef.current) {
				openRef.current = true;
				const trigger = everConnectedRef.current ? "reconnect" : "launch";
				everConnectedRef.current = true;
				mobileTelemetry()?.capture(MOBILE_EVENTS.connected, { trigger });
			}
			// Badge count for the board's bell. Deliberately after the session fetch
			// and separately caught: an older daemon without /notifications must not
			// knock the board offline. limit:1 because we only read unreadCount.
			// The app may have gone to the background while the sessions request was
			// in flight. Stop here rather than spending another request that would
			// re-mark this device live after the user left.
			if (!isCurrent()) return false;
			publishedFor.current = machineIdentity(c);
			// Saved now, not after the unread count: the app can go to the
			// background while that request runs, and its flush must find this
			// board. The count updates it once it answers. Saved under the paired
			// machine's id, the key it is shown and forgotten by: a connection
			// that names no machine has no board kept, rather than one that
			// would never be shown or deleted.
			const saved = c.hostId ? {
				machine: hostMachineIdentity(c.hostId),
				savedAt: Date.now(),
				sessions: sess.sessions,
				orchestrators: sess.orchestrators,
				projects: shownProjects.known ? shownProjects.projects : null,
				archive: sess.archive ?? null,
				stats: sess.stats,
				notificationsUnread: unreadRef.current,
			} : null;
			if (saved) boardSaver.schedule(saved);
			onBoard();
			try {
				const page = await getNotifications(c, { status: "unread", limit: 1 }, { signal: controller.signal });
				if (!isCurrent()) return false;
				unreadRef.current = page.unreadCount;
				setNotificationsUnread(page.unreadCount);
			} catch {
				if (!isCurrent()) return false;
				unreadRef.current = 0;
				setNotificationsUnread(0);
			}
			if (saved && saved.notificationsUnread !== unreadRef.current) boardSaver.schedule({ ...saved, notificationsUnread: unreadRef.current });
			return true;
		} catch (e) {
			if (!isCurrent()) return false;
			lastTickOkRef.current = false;
			const msg = userFacingError(e, "Failed to load");
			setError(msg);
			// Keep the HTTP status alongside the raw message so screens can render
			// human copy via describeConnectionFailure instead of surfacing strings
			// like "401 - missing or invalid connection password". Null means the
			// server was never reached (DNS failure, refused, timeout).
			const status = e instanceof ApiError ? e.status : undefined;
			recordLink(failedPollOutcome(e, status));
			// No status means the server was never reached. That is the signal to
			// race again immediately rather than ride out another poll.
			lastFailUnreachableRef.current = status === undefined;
			setErrorStatus(status ?? null);
			openRef.current = false;
			moveReach("unanswered");
			// Auth failures are not transient — don't keep polling into a lockout.
			// Network/other errors are transient, so keep polling for recovery.
			// Decided from the status, not the message text: see shouldKeepPolling.
			const keepPolling = shouldKeepPolling(status);
			if (status === 426) {
				cfgRef.current = null;
				setConfig(null);
			}
			if (await rejectedEndpointNeedsRace(c, status) && isCurrent()) {
				// A different machine can acquire the same LAN address while the app
				// stays foregrounded. Drop that URL before racing verified endpoints.
				cfgRef.current = null;
				setConfig(null);
				void reloadConfig().catch(() => {});
			}
			return keepPolling;
		}
	}, [reloadConfig, recordLink, boardSaver, moveReach]);

	// At launch (and on switching machines), the machine's saved board shows
	// until a poll answers, instead of an empty board and a loader. Only while
	// nothing live has been published for it; the first poll reconciles over it.
	useEffect(() => {
		if (!selectedHostId) return;
		const machine = hostMachineIdentity(selectedHostId);
		if (publishedFor.current === machine) return;
		let active = true;
		void loadBoard(machine).then((saved) => {
			if (!active || !saved || publishedFor.current === machine || selectedHostIdRef.current !== selectedHostId) return;
			setSessions((current) => current.length ? current : saved.sessions);
			setOrchestrators((current) => current.length ? current : saved.orchestrators);
			setArchive((current) => current ?? saved.archive);
			setStats(saved.stats);
			setNotificationsUnread(saved.notificationsUnread);
			unreadRef.current = saved.notificationsUnread;
			// Only this machine's live list wins over its saved one: another
			// machine's must not keep this one's from showing.
			setKnownProjects((current) => current.machine === machine && current.known ? current : { machine, projects: saved.projects ?? [], known: saved.projects !== null });
			setSessionMachine((current) => current || machine);
			// The freshness line says how old it is: this machine's sync time, read
			// through getPrimaryLastSyncAt, which answers only for its owner.
			if (!lastSyncAtRef.current) {
				lastSyncAtRef.current = saved.savedAt;
				lastSyncOwnerRef.current = selectedHostId;
			}
		});
		return () => { active = false; };
	}, [selectedHostId]);

	const fetchAll = useCallback((afterCurrent = false, together = false): Promise<boolean> => {
		const c = cfgRef.current;
		if (!mountedRef.current || !c || !isConfigured(c) || !pollActiveRef.current) return Promise.resolve(false);
		const existing = primaryLoadRef.current;
		if (existing && !existing.controller.signal.aborted && sameServerConfig(existing.config, c)) {
			// A poll joins the load. A mutation/manual refresh requires one newer
			// load after it, shared by all callers instead of racing old responses.
			if (!afterCurrent) return existing.promise;
			existing.queued ??= existing.promise.then((keepGoing) =>
				keepGoing && !existing.controller.signal.aborted && pollResultIsCurrent(c, cfgRef.current)
					? fetchAll() : false);
			return existing.queued;
		}
		existing?.controller.abort();
		const controller = new AbortController();
		let settleBoard: (board?: Promise<void>) => void = () => {};
		const board = new Promise<void>((resolve) => { settleBoard = (next) => resolve(next); });
		const load: NonNullable<typeof primaryLoadRef.current> = { config: c, controller, promise: Promise.resolve(false), board, published: false };
		primaryLoadRef.current = load;
		load.promise = loadAll(c, controller, () => {
			load.published = true;
			settleBoard();
		}, together)
			.finally(() => {
				if (primaryLoadRef.current === load) primaryLoadRef.current = null;
				settleBoard(load.replacedBoard);
			})
			.then((keepGoing) => load.replacedBy ?? keepGoing);
		return load.promise;
	}, [loadAll]);

	// Replaces a load that may be stuck on a link that is gone. fetchAll would
	// join it instead, leaving recovery to wait out the old request's timeout
	// even after a race found a working endpoint. Whoever is still waiting on the
	// old load (the poll loop) gets the replacement's result rather than the
	// abort's false, which would otherwise stop the poll for good.
	const restartLoad = useCallback((together = false): Promise<boolean> => {
		const existing = primaryLoadRef.current;
		if (!existing || existing.controller.signal.aborted) return fetchAll(false, together);
		existing.controller.abort();
		primaryLoadRef.current = null;
		const replacement = fetchAll(false, together);
		existing.replacedBy = replacement;
		existing.replacedBoard = (primaryLoadRef.current as typeof existing | null)?.board;
		return replacement;
	}, [fetchAll]);

	const pullPrimary = useCallback(async (): Promise<void> => {
		const existing = primaryLoadRef.current;
		if (existing && !existing.published && !existing.controller.signal.aborted) {
			// The board already on its way ends the pull; one asked for after the
			// pull follows it, for what changed since that request was answered.
			void fetchAll(true).catch(() => {});
			await existing.board;
			return;
		}
		void restartLoad(openRef.current).catch(() => {});
		await primaryLoadRef.current?.board;
	}, [fetchAll, restartLoad]);

	// (Re)start the REST poll whenever the config changes. Stops polling on an
	// auth failure so the phone can't lock itself out by hammering a bad password.
	useEffect(() => {
		// A config change (unpair / re-pair / new host) restarts polling; reset the
		// connected gate so the first open of the new session is a real transition.
		const preserveVerifiedOpen = promotedConfigRef.current === config;
		promotedConfigRef.current = null;
		openRef.current = preserveVerifiedOpen;
		// No verified route: nothing to poll. Whether that reads as loading,
		// connecting or offline is the machine's reach, which the race sets.
		if (!config || !isConfigured(config)) return;
		if (!appActive) return; // backgrounded: stop polling, stop heartbeating
		let stopped = false;
		let poll: ReturnType<typeof setTimeout> | undefined;
		const tick = async () => {
			if (stopped) return;
			const keepGoing = await fetchAll();
			if (stopped) return;
			if (!keepGoing) {
				stopped = true;
				return;
			}
			// fetchAll reports success by opening the connection. A run of
			// failures means the endpoint we raced onto is gone — the usual cause
			// is leaving the Wi-Fi network the LAN address belonged to — so race
			// the candidates again and pick up the tunnel.
			if (lastTickOkRef.current) {
				failStreak.current = 0;
				if (Date.now() - lastDictationSyncRef.current >= DICTATION_SYNC_MS) {
					lastDictationSyncRef.current = Date.now();
					void syncSharedDictationLanguage(config, selectedHostIdRef.current ?? undefined);
				}
			} else {
				failStreak.current += 1;
				const now = Date.now();
				if (
					!isPhoneOffline(trustedNetwork()) &&
					shouldReRace({
						consecutiveFailures: failStreak.current,
						lastReRaceAt: lastReRaceAt.current,
						now,
						unreachable: lastFailUnreachableRef.current,
					})
				) {
					lastReRaceAt.current = now;
					failStreak.current = 0;
					void reloadConfig();
				}
			}
			// Pace from completion, not start time: slow hosts must not accumulate
			// overlapping full-history loads while the user scrolls or switches tabs.
			if (!stopped) poll = setTimeout(() => void tick(), pollIntervalFor(config));
		};
		void tick();
		// Paced by which endpoint won: the event stream cannot deliver over the
		// tunnel, so the poll is the only live signal there and has to be quick.
		// The effect re-runs whenever the config changes, so switching paths
		// re-paces this without anything extra.
		return () => {
			clearTimeout(poll);
			// Stop the timer and its in-flight requests together. Every request
			// carries the install-id header; it must not keep the phone live after
			// backgrounding or keep publishing after ownership changes.
			stopped = true;
			if (primaryLoadRef.current?.config === config) primaryLoadRef.current.controller.abort();
		};
	}, [config, fetchAll, appActive, reloadConfig, configResolved]);

	// The phone's own network. Before this the app had no way to tell "this
	// phone has no signal" from "the machine is down", and blamed the machine
	// for both. It also had to wait for a poll to fail before noticing that the
	// phone had moved networks; now a change races the endpoints straight away.
	useEffect(() => {
		let live = true;
		const apply = (state: NetworkState) => {
			if (!live) return;
			const next = { connected: state.isConnected, internet: state.isInternetReachable, type: state.type };
			const previous = phoneNetworkRef.current;
			phoneNetworkRef.current = next;
			// Only a change resets the clock: Android repeats an unchanged report,
			// and each repeat would otherwise discard the answers that overrule it.
			const changed = previous.connected !== next.connected || previous.internet !== next.internet || previous.type !== next.type;
			if (changed) phoneNetworkReportedAtRef.current = Date.now();
			publishLink();
			if (!networkChangeNeedsRace(previous, next) || !pollActiveRef.current) {
				// A network the OS never calls connected (an unvalidated Wi-Fi after
				// airplane mode) races nothing here; the reconnect loop's short
				// first step is its quickest way back.
				if (changed) wakeRecoveryRef.current?.();
				return;
			}
			// reloadConfig keeps the same config object when the winning endpoint
			// is unchanged, which would leave the poll waiting out its interval, or
			// on a request still hanging on the network the phone left. Start a
			// fresh load once the race settles.
			void reloadConfig().then(() => restartLoad()).catch(() => {});
		};
		void getNetworkStateAsync().then(apply).catch(() => {});
		const sub = addNetworkStateListener(apply);
		// An answer from any machine or from Cloud can overrule the OS. Cheap on
		// the poll's pace: publishLink only re-renders when the result changes.
		const unsubscribeAnswered = onRequestAnswered(publishLink);
		return () => {
			live = false;
			sub.remove();
			unsubscribeAnswered();
			if (answerExpiryRef.current) clearTimeout(answerExpiryRef.current);
		};
	}, [publishLink, reloadConfig, restartLoad]);

	// Another machine's failures say nothing about this one.
	useEffect(() => {
		resetLink();
	}, [selectedHostId, resetLink]);

	const setActiveProject = useCallback((id: string) => {
		setChosenProjectId(id);
		AsyncStorage.setItem(ACTIVE_PROJECT_KEY, id).catch(() => {});
		if (id !== ALL_PROJECTS) rememberLastProject(selectedHostIdRef.current, id);
	}, []);

	// Which machine this view is about. Rows are keyed to it, so after a re-pair
	// the previous machine's retained list stays hidden until the new one
	// answers, while the same machine coming back from the background, or
	// racing to another of its endpoints, keeps what is already on screen.
	const { configured, machine: activeMachine, paired } = viewMachine({ config, selectedHostId, configResolved });
	const visibleSessions = useMemo(
		() => sessionRowsForMachine(sessions, sessionMachine, activeMachine),
		[sessions, sessionMachine, activeMachine],
	);
	// Like the rows: one machine's archive size is not evidence about another's.
	const visibleArchive = sessionMachine === activeMachine ? archive : null;
	const visibleOrchestrators = useMemo(
		() => sessionRowsForMachine(orchestrators, sessionMachine, activeMachine),
		[orchestrators, sessionMachine, activeMachine],
	);
	const { projects, known: projectsKnown } = projectsForMachine(
		knownProjects,
		activeMachine,
	);
	const activeProjectId = useMemo(
		() => resolveActiveProject(chosenProjectId, projects, projectsKnown),
		[chosenProjectId, projects, projectsKnown],
	);
	const hostStates = useMemo<HostSnapshot[]>(() => pairedHosts.map((host) => {
		if (host.id !== selectedHostId) return otherHosts.snapshots[host.id] ?? emptyHostSnapshot(host);
		return {
			hostId: host.id,
			name: host.name,
			appearance: machineAppearance(host),
			endpoints: activeEndpoints,
			config,
			reach,
			connection,
			loading,
			error,
			errorStatus,
			projects,
			projectsKnown,
			sessions: visibleSessions,
			archive: visibleArchive,
			orchestrators: visibleOrchestrators,
			orchestratorId,
			stats,
			notificationsUnread,
			lastSyncAt: lastSyncAtRef.current,
			// Travels with the snapshot when this machine stops being the selected one.
			linkTracker: linkTrackerRef.current,
		};
		// linkHealth is listed so the tracker (a ref) is re-read when it changes.
	}), [pairedHosts, selectedHostId, otherHosts.snapshots, activeEndpoints, config, reach, connection, loading, error, errorStatus, projects, projectsKnown, visibleSessions, visibleArchive, visibleOrchestrators, orchestratorId, stats, notificationsUnread, linkHealth]);
	// Published after commit, never during render: an interrupted or replayed
	// render must not hand switchHost a snapshot that never reached the screen.
	// A layout effect runs before any user event can call switchHost.
	useLayoutEffect(() => {
		primarySnapshotRef.current = selectedHostId
			? hostStates.find((host) => host.hostId === selectedHostId) ?? null
			: null;
	}, [hostStates, selectedHostId]);
	// A dev build's fake machines join only the fleet the UI reads: nothing
	// polls, refreshes, spawns on or streams from them.
	const emulatedHosts = useEmulatedHostSnapshots();
	const shownHostStates = useMemo(
		() => emulatedHosts.length ? [...hostStates, ...emulatedHosts] : hostStates,
		[emulatedHosts, hostStates],
	);
	const [sessionRows] = useState(() => createHostedRowsCache<DashboardSession>());
	const [projectRows] = useState(() => createHostedRowsCache<ProjectInfo>());
	const [orchestratorRows] = useState(() => createHostedRowsCache<OrchestratorLink>());
	// Orchestrator Cloud's rows join each machine's, tagged with the cloud environment.
	const allSessions = useMemo(() => sessionRows([
		...hostStates.map((host) => ({ ...host, rows: host.sessions })),
		...(cloud ? [{ ...cloud, rows: cloud.sessions }] : []),
	]), [cloud, hostStates, sessionRows]);
	const allProjects = useMemo(() => projectRows([
		...hostStates.map((host) => ({ ...host, rows: host.projects })),
		...(cloud ? [{ ...cloud, rows: cloud.projects }] : []),
	]), [cloud, hostStates, projectRows]);
	const allOrchestrators = useMemo(() => orchestratorRows([
		...hostStates.map((host) => ({ ...host, rows: host.orchestrators })),
		...(cloud ? [{ ...cloud, rows: cloud.orchestrators }] : []),
	]), [cloud, hostStates, orchestratorRows]);
	const configForHost = useCallback((hostId: string): ServerConfig | null => {
		if (hostId === selectedHostId) return cfgRef.current;
		return otherHosts.configForHost(hostId);
	}, [selectedHostId, otherHosts.configForHost]);
	const requireConfig = useCallback((hostId?: string): ServerConfig => {
		const c = hostId === undefined ? cfgRef.current : configForHost(hostId);
		if (!c || (hostId !== undefined && !hostRouteMatches(hostId, c.hostId))) throw new Error("Host is not connected");
		return c;
	}, [configForHost]);
	const refreshHost = useCallback(async (hostId: string) => {
		if (!mountedRef.current) return;
		if (isCloudHost(hostId)) await refreshCloudRef.current();
		else if (hostId === selectedHostId) {
			// No verified config means its endpoint race failed and its poll has
			// stopped, so a fetch would return at once and a Retry do nothing. Race
			// again instead: a config that answers restarts the poll.
			if (cfgRef.current) await fetchAll(true);
			else await reloadConfig();
		}
		else await otherHosts.refreshHost(hostId);
	}, [selectedHostId, fetchAll, reloadConfig, otherHosts.refreshHost]);
	const hasCloud = Boolean(cloud);
	const refreshAll = useCallback(async () => {
		await Promise.all([
			...hostStates.map((host) => refreshHost(host.hostId)),
			...(hasCloud ? [refreshCloudRef.current()] : []),
		]);
	}, [hasCloud, hostStates, refreshHost]);

	const { pullHost: pullOtherHost } = otherHosts;
	const pullHost = useCallback(async (hostId: string) => {
		if (!mountedRef.current) return;
		if (isCloudHost(hostId)) await pullCloudRef.current();
		else if (hostId !== selectedHostId) await pullOtherHost(hostId);
		else if (cfgRef.current) await pullPrimary();
		else await reloadConfig();
	}, [selectedHostId, pullPrimary, reloadConfig, pullOtherHost]);
	const pullAll = useCallback(async () => {
		const answering = hostStates.filter((host) => host.connection === "open");
		// With nothing connected, finding a machine is what the pull is for.
		const awaited = answering.length || hasCloud ? answering : hostStates;
		for (const host of hostStates) if (!awaited.includes(host)) void pullHost(host.hostId).catch(() => {});
		await Promise.all([
			...awaited.map((host) => pullHost(host.hostId)),
			...(hasCloud ? [pullCloudRef.current()] : []),
		]);
	}, [hasCloud, hostStates, pullHost]);

	// Pick a sensible project for actions that need one (spawn / conductor).
	const targetProject = useCallback((): string | null => {
		if (activeProjectId !== ALL_PROJECTS) return activeProjectId;
		if (projects.length === 1) return projects[0].id;
		return null;
	}, [activeProjectId, projects]);

	const spawn = useCallback(
		async ({ hostId, projectId, prompt, harness, model, effort, fastMode, approvalMode, accountId, mode, attachments, clientRequestId, onUploadProgress }: SpawnOptions) => {
			const resolvedMode = mode ?? "chat";
			return trackFeature("spawn", async () => {
				// Standalone on Cloud starts a standalone agent, which brings its own project.
				if (isCloudHost(hostId)) return spawnCloudWorker(cloudActionsRef.current, { ...(projectId === STANDALONE_PROJECT ? { standalone: true } : { projectId }), prompt, harness, model, effort, approvalMode, mode: resolvedMode, attachments, clientRequestId, onProgress: onUploadProgress });
				const c = requireConfig(hostId);
				if (projectId === STANDALONE_PROJECT) {
					const session = await spawnSession(c, { prompt, harness, model, effort, fastMode, approvalMode, accountId, mode: resolvedMode, attachments, clientRequestId });
					await refreshHost(hostId);
					return session;
				}
				const hostProjects = hostStates.find((host) => host.hostId === hostId)?.projects ?? [];
				const proj = projectId ?? (hostId === selectedHostId ? targetProject() : hostProjects.length === 1 ? hostProjects[0].id : null);
				if (!proj) throw new Error("Pick a project first");
				const session = await delegateTask(c, {
					projectId: proj,
					brief: prompt ?? "",
					agent: harness,
					model,
					effort,
					fastMode,
					approvalMode,
					accountId,
					mode: resolvedMode,
					attachments,
					clientRequestId,
				});
				await refreshHost(hostId);
				return session;
			}, { mode: resolvedMode });
		},
		[targetProject, requireConfig, hostStates, selectedHostId, refreshHost],
	);

	const launchConductor = useCallback(
		// No mode means "Chat where this machine can run it": see apiLaunchOrchestrator.
		async (projectId: string, clean = false, mode?: SessionMode, hostId?: string) =>
			trackFeature("conductor", async () => {
				if (isCloudHost(hostId)) return launchCloudOrchestrator(cloudActionsRef.current, projectId, mode);
				const c = requireConfig(hostId);
				const link = await apiLaunchOrchestrator(c, projectId, clean, mode);
				await refreshHost(c.hostId ?? "");
				return link;
			}),
		[requireConfig, refreshHost],
	);

	const merge = useCallback(
		async (pr: DashboardPR, hostId?: string) =>
			trackFeature("merge", async () => {
				if (isCloudHost(hostId)) unsupportedCloudAction("merge");
				const c = requireConfig(hostId);
				await apiMergePR(c, pr);
				await refreshHost(c.hostId ?? "");
			}),
		[requireConfig, refreshHost],
	);

	const kill = useCallback(
		async (id: string, hostId?: string) =>
			trackFeature("kill", async () => {
				if (isCloudHost(hostId)) return archiveCloudSession(cloudActionsRef.current, id);
				const c = requireConfig(hostId);
				await killSession(c, id);
				await refreshHost(c.hostId ?? "");
			}),
		[requireConfig, refreshHost],
	);

	const renameWorker = useCallback(
		async (id: string, displayName: string, hostId?: string) => {
			if (isCloudHost(hostId)) return renameCloudSession(cloudActionsRef.current, id, displayName);
			const c = requireConfig(hostId);
			await apiRenameSession(c, id, displayName);
			await refreshHost(c.hostId ?? "");
		},
		[requireConfig, refreshHost],
	);

	const setWorkerPinned = useCallback(
		async (id: string, pinned: boolean, hostId?: string) => {
			if (isCloudHost(hostId)) return setCloudSessionPinned(cloudActionsRef.current, id, pinned);
			const c = requireConfig(hostId);
			await (pinned ? apiPinSession(c, id) : apiUnpinSession(c, id));
			await refreshHost(c.hostId ?? "");
		},
		[requireConfig, refreshHost],
	);

	const setWorkerRead = useCallback(
		async (id: string, read: boolean, replyAt?: string | null, hostId?: string) => {
			if (isCloudHost(hostId)) return;
			if (read && !replyAt) return;
			const c = requireConfig(hostId);
			await (read && replyAt ? apiMarkSessionRead(c, id, replyAt) : apiMarkSessionUnread(c, id));
			await refreshHost(c.hostId ?? "");
		},
		[requireConfig, refreshHost],
	);

	const restore = useCallback(
		async (id: string, hostId?: string) =>
			trackFeature("restore", async () => {
				if (isCloudHost(hostId)) return restoreCloudSession(cloudActionsRef.current, id);
				const c = requireConfig(hostId);
				await restoreSession(c, id);
				await refreshHost(c.hostId ?? "");
			}),
		[requireConfig, refreshHost],
	);

	// Distinct from restore, and the chat screen already relies on the
	// difference: a terminated AO session is restored, a merely stopped
	// agent/controller is resumed without resurrecting the session around it.
	const resumeAgent = useCallback(
		async (id: string, hostId?: string) =>
			trackFeature("restore", async () => {
				if (isCloudHost(hostId)) return resumeCloudAgent(cloudActionsRef.current, id);
				const c = requireConfig(hostId);
				await resumeSessionAgent(c, id);
				await refreshHost(c.hostId ?? "");
			}),
		[requireConfig, refreshHost],
	);

	const send = useCallback(async (id: string, message: string, hostId?: string) => {
		await trackFeature("send", () => isCloudHost(hostId) ? sendCloudMessage(cloudActionsRef.current, id, message) : sendMessage(requireConfig(hostId), id, message));
	}, [requireConfig]);
	const refresh = useCallback(async () => {
		await fetchAll(true);
	}, [fetchAll]);
	const pull = useCallback(async () => {
		if (selectedHostId) await pullHost(selectedHostId);
	}, [pullHost, selectedHostId]);

	// Memoized so the provider doesn't hand every useApp() consumer a brand-new
	// object (causing re-renders) on each render. Re-renders now track real state changes.
	// Stable for the life of the provider, which is what lets it sit in the memo's
	// dependency list below without ever busting it.
	const getLastSyncAt = useCallback(() => lastSyncAtRef.current, []);
	const getPrimaryLastSyncAt = useCallback(
		(hostId: string) => (lastSyncOwnerRef.current === hostId ? lastSyncAtRef.current : undefined),
		[],
	);

	const value = useMemo<AppState>(
		() => ({
			config,
			configured,
			machine: activeMachine,
			paired,
			currentHostId: selectedHostId ?? undefined,
			selectedHostName,
			hostStates: shownHostStates,
			allSessions,
			allProjects,
			allOrchestrators,
			cloud,
			configResolved,
			activeEndpoints,
			projects,
			projectsKnown,
			sessions: visibleSessions,
			archive: visibleArchive,
			orchestrators: visibleOrchestrators,
			orchestratorId: sessionMachine === activeMachine ? orchestratorId : null,
			stats: sessionMachine === activeMachine ? stats : {},
			activeProjectId,
			reach,
			connection,
			notificationsUnread: sessionMachine === activeMachine ? notificationsUnread : 0,
			loading,
			error,
			errorStatus,
			// A failed poll alone is not enough: the phone may be offline, or the
			// link may still be recovering from a blip. See classifyLink.
			unreachable: linkHealth === "unreachable" && isDesktopUnreachable({ connection, error, errorStatus }),
			linkHealth,
			phoneOffline,
			phoneNetwork,
			getLastSyncAt,
			getPrimaryLastSyncAt,
			waitForConnection,
			reloadConfig,
			switchHost,
			refresh,
			refreshHost,
			refreshAll,
			pull,
			pullHost,
			pullAll,
			reloadHostMetadata,
			configForHost,
			setActiveProject,
			spawn,
			launchConductor,
			merge,
			kill,
			renameWorker,
			setWorkerPinned,
			setWorkerRead,
			restore,
			resumeAgent,
			send,
		}),
		[
			config,
			configured,
			paired,
			selectedHostId,
			selectedHostName,
			shownHostStates,
			allSessions,
			allProjects,
			allOrchestrators,
			cloud,
			configResolved,
			projects,
			projectsKnown,
			visibleSessions,
			visibleArchive,
			visibleOrchestrators,
			sessionMachine,
			activeMachine,
			orchestratorId,
			stats,
			activeProjectId,
			reach,
			connection,
			notificationsUnread,
			loading,
			error,
			errorStatus,
			linkHealth,
			phoneOffline,
			phoneNetwork,
			getLastSyncAt,
			waitForConnection,
			reloadConfig,
			switchHost,
			refresh,
			refreshHost,
			refreshAll,
			pull,
			pullHost,
			pullAll,
			reloadHostMetadata,
			configForHost,
			setActiveProject,
			spawn,
			launchConductor,
			merge,
			kill,
			renameWorker,
			setWorkerPinned,
			setWorkerRead,
			restore,
			resumeAgent,
			send,
		],
	);

	return <AppContext.Provider value={value}>
		<AppStoreChannelProvider value={value}>
			{/* Exactly one live CDC stream per connected host, independent of which
			    routes remain mounted in the navigation stack. */}
			{hostStates.map((host) => host.config && host.connection === "open"
				? <HostConversationTransport key={host.hostId} config={host.config} />
				: null)}
			{children}
		</AppStoreChannelProvider>
	</AppContext.Provider>;
}
