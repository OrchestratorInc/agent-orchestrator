import { useCallback, useEffect, useRef, useState } from "react";
import { reconcileRows } from "./rowSharing";
import { ApiError, getNotifications, getSessions, type DashboardSession, type DashboardStats, type OrchestratorLink, type ProjectInfo } from "./api";
import { sameArchiveSummary, type ArchiveSummary } from "./archive/archiveSummary";
import type { SavedBoard } from "./boardSnapshot";
import { hostMachineIdentity, isConfigured, type ServerConfig } from "./config";
import { connectToHost } from "./connectRuntime";
import { shouldKeepPolling, userFacingError } from "./connectionError";
import type { Endpoint } from "./endpoints";
import { findHost, type Host } from "./hosts";
import { EMPTY_LINK_TRACKER, failedPollOutcome, recordPoll, SLOW_POLL_MS, type LinkTracker, type PollOutcome } from "./linkHealth";
import { machineAppearance, type MachineAppearance } from "./machineAppearance";
import { createConnectionWaiters, MachineUnreachableError, nextReach, reachConnection, reachIsLoading, UNKNOWN_REACH, type ConnectionWaiters, type MachineReach, type ReachEvent } from "./machineConnection";
import { pollIntervalFor } from "./pollInterval";
import { RE_RACE_COOLDOWN_MS, recoveryDelayMs } from "./reRace";
import { sameServerConfig } from "./sameConfig";
import { shouldRaceForUpgrade, UPGRADE_RACE_CHECK_MS } from "./upgradeRace";

export type HostSnapshot = {
	hostId: string;
	name: string;
	appearance: MachineAppearance;
	endpoints: Endpoint[];
	config: ServerConfig | null;
	/**
	 * What is known about reaching this machine (see machineConnection). The
	 * labels and spinners read this; `connection` and `loading` are derived
	 * from it, for the readers that only need "open" or "still loading".
	 */
	reach: MachineReach;
	connection: "closed" | "connecting" | "open";
	loading: boolean;
	error: string | null;
	errorStatus: number | null;
	projects: ProjectInfo[];
	projectsKnown: boolean;
	sessions: DashboardSession[];
	/**
	 * The size of the archive the poll left out of `sessions`, when this machine
	 * pages it. Null before the first answer and for a daemon that predates
	 * paging, whose `sessions` still holds every archived worker.
	 */
	archive?: ArchiveSummary | null;
	orchestrators: OrchestratorLink[];
	orchestratorId: string | null;
	stats: DashboardStats;
	notificationsUnread: number;
	lastSyncAt: number;
	/**
	 * Recent poll and race outcomes, classified with the phone's network by
	 * classifyLink, so this machine gets the same grace period as the selected
	 * one instead of reading as offline after a single unanswered poll.
	 */
	linkTracker?: LinkTracker;
};

export type VerifiedHostSnapshot = HostSnapshot & {
	config: ServerConfig;
	connection: "open";
};

export function emptyHostSnapshot(host: Host): HostSnapshot {
	return {
		hostId: host.id,
		name: host.name,
		appearance: machineAppearance(host),
		endpoints: host.endpoints,
		config: null,
		reach: UNKNOWN_REACH,
		connection: "connecting",
		loading: true,
		error: null,
		errorStatus: null,
		projects: [],
		projectsKnown: false,
		sessions: [],
		archive: null,
		orchestrators: [],
		orchestratorId: null,
		stats: {},
		notificationsUnread: 0,
		lastSyncAt: 0,
	};
}

type Runner = {
	config: ServerConfig | null;
	refresh: () => Promise<void>;
	/** A refresh settled once the board is in, without waiting for the unread count. */
	pull: () => Promise<void>;
	stop: () => void;
};
type Publish = (patch: Partial<HostSnapshot>) => void;
type RunnerSeed = { config: ServerConfig; connected: true };

/**
 * Where every other machine's last board is kept on the phone: the same store,
 * key and saver as the selected machine's (see boardSnapshot), so leaving the
 * app writes them all and forgetting a machine deletes its board.
 */
export type OtherHostBoards = {
	load(machine: string): Promise<SavedBoard | null>;
	save(board: Omit<SavedBoard, "v">): void;
};

/** The board to save for a machine whose poll just answered. */
function boardToSave(snapshot: HostSnapshot): Omit<SavedBoard, "v"> {
	return {
		machine: hostMachineIdentity(snapshot.hostId),
		savedAt: snapshot.lastSyncAt,
		sessions: snapshot.sessions,
		orchestrators: snapshot.orchestrators,
		projects: snapshot.projectsKnown ? snapshot.projects : null,
		archive: snapshot.archive ?? null,
		stats: snapshot.stats,
		notificationsUnread: snapshot.notificationsUnread,
	};
}

/**
 * A machine's saved board laid under the snapshot of one that has not answered
 * since launch, so a machine that is off still shows its last rows, its dot
 * aged by when they were saved. Once a poll has answered, a saved board never
 * replaces its rows: it only stands in for a project list that poll could not
 * send (a list it did send, even an empty one, is what the machine has). Null
 * when there is nothing to take from it.
 */
export function withSavedBoard(snapshot: HostSnapshot, saved: SavedBoard): HostSnapshot | null {
	if (snapshot.lastSyncAt > 0) {
		if (snapshot.projectsKnown || saved.projects === null) return null;
		return { ...snapshot, projects: saved.projects, projectsKnown: true };
	}
	return {
		...snapshot,
		sessions: saved.sessions,
		orchestrators: saved.orchestrators,
		archive: saved.archive,
		stats: saved.stats,
		notificationsUnread: saved.notificationsUnread,
		...(snapshot.projectsKnown ? {} : { projects: saved.projects ?? [], projectsKnown: saved.projects !== null }),
		lastSyncAt: saved.savedAt,
	};
}

export function verifiedHostSnapshot(hostId: string, snapshot: HostSnapshot | undefined): VerifiedHostSnapshot | null {
	if (snapshot?.hostId !== hostId || snapshot.connection !== "open" || snapshot.config?.hostId !== hostId) return null;
	return snapshot as VerifiedHostSnapshot;
}

/** A snapshot moved by one connection event, with the fields derived from its reach. */
export function reachPatch(reach: MachineReach, config: ServerConfig | null): Pick<HostSnapshot, "reach" | "loading" | "connection"> {
	return { reach, loading: reachIsLoading(reach), connection: reachConnection(reach, config) };
}

/** One daemon's independent endpoint race and REST poll. */
function createOtherHostRunner(host: Host, previous: HostSnapshot | undefined, publish: Publish, seed: RunnerSeed | null): Runner {
	let stopped = false;
	// A machine adopted with a verified connection has answered; otherwise
	// whatever was known before this runner (a resume keeps it) stands.
	let reach: MachineReach = seed ? { phase: "connected", attempting: false } : previous?.reach ?? UNKNOWN_REACH;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let upgradeTimer: ReturnType<typeof setInterval> | undefined;
	let upgrading = false;
	let connected = seed?.connected ?? false;
	let lastRaceAt = seed ? Date.now() : 0;
	let lastProjects = previous?.projects ?? [];
	let projectsKnown = previous?.projectsKnown ?? false;
	let busy: Promise<void> | null = null;
	// Settles once the refresh in flight has its board in; null when there is none to wait for.
	let board: Promise<void> | null = null;
	let settleBoard = () => {};
	let lastUnreadRead = 0;
	let tracker = previous?.linkTracker ?? EMPTY_LINK_TRACKER;
	// When this machine stopped answering, or 0 while it answers. Tries are paced
	// by how long it has been out (see recoveryDelayMs), so one that comes back
	// after a short outage is found within seconds.
	let outageSince = 0;
	const runner: Runner = {
		config: seed?.config ?? null,
		refresh: () => busy ?? start(false),
		pull: async () => {
			if (stopped) return;
			// A refresh with its board in only waits for the unread count: read again beside it.
			if (!board) void start(connected).catch(() => {});
			await board;
		},
		stop: () => { stopped = true; if (timer) clearTimeout(timer); if (upgradeTimer) clearInterval(upgradeTimer); },
	};
	const start = (together: boolean): Promise<void> => {
		let settle = () => {};
		const own = new Promise<void>((resolve) => { settle = resolve; });
		const settleOwn = () => {
			if (board === own) board = null;
			settle();
		};
		board = own;
		settleBoard = settleOwn;
		const run = (runner.config ? poll(together) : connect()).finally(() => {
			if (busy === run) busy = null;
			settleOwn();
		});
		busy = run;
		return run;
	};
	const update = (patch: Partial<HostSnapshot>) => { if (!stopped) publish(patch); };
	// Every change to what is known about the machine goes through here, so
	// `reach`, `loading` and `connection` can never disagree. Set runner.config first.
	const move = (event: ReachEvent | null, patch: Partial<HostSnapshot> = {}) => {
		if (event) reach = nextReach(reach, event);
		update({ ...patch, ...reachPatch(reach, runner.config) });
	};
	const record = (outcome: PollOutcome) => {
		tracker = recordPoll(tracker, outcome, Date.now());
		update({ linkTracker: tracker });
	};
	const schedule = (ms: number) => {
		if (timer) clearTimeout(timer);
		if (!stopped) timer = setTimeout(() => void runner.refresh(), ms);
	};
	const retryAfterOutage = () => {
		if (!outageSince) outageSince = Date.now();
		schedule(recoveryDelayMs(Date.now() - outageSince));
	};
	const connect = async () => {
		if (stopped) return;
		// A saved address is not verified after a network change. A mounted chat
		// must not use its old bearer while the identity probe is still running.
		runner.config = null;
		connected = false;
		// A retry of a machine known to be offline stays offline; only one never
		// reached yet reads as connecting (see machineConnection).
		move("attempt", { config: null });
		try {
			lastRaceAt = Date.now();
			const result = await connectToHost(host.id, { recordRecency: false });
			if (stopped) return;
			if (!result.ok || result.hostId !== host.id) {
				runner.config = null;
				const incompatible = !result.ok && result.reason === "incompatible";
				// An incompatible host answered; nothing answering at all is a failed race.
				record(incompatible ? "answered-error" : "no-answer");
				move("unanswered", { config: null, error: incompatible ? "Orchestrator versions are incompatible. Update Orchestrator on this phone and the machine." : "Host is unreachable", errorStatus: incompatible ? 426 : null });
				// An incompatible machine answered: it is not out, and trying sooner
				// cannot change its version. If it stops answering later (restarting
				// to update), that is a new outage.
				if (incompatible) {
					outageSince = 0;
					schedule(RE_RACE_COOLDOWN_MS);
				} else retryAfterOutage();
				return;
			}
			runner.config = result.config;
			reconnectAfterRepair(result);
			move("routed", { config: result.config, endpoints: host.endpoints });
			await poll();
		} catch (cause) {
			if (stopped) return;
			runner.config = null;
			move("unanswered", { config: null, error: userFacingError(cause), errorStatus: null });
			record("no-answer");
			retryAfterOutage();
		}
	};
	// A late fallback to the kept password left `result.config` with the token
	// the machine refused: its first poll gets 401 and the runner stops. Connect
	// again, with the stored password, unless another connection replaced it.
	// `inUse` is the config the runner holds for this result: the result's own,
	// or the one it kept because the result named the same connection.
	const reconnectAfterRepair = (result: { config: ServerConfig; credentialRepair?: Promise<boolean> }, inUse: ServerConfig = result.config) => {
		void result.credentialRepair?.then(async (repaired) => {
			const ours = () => !stopped && (runner.config === inUse || runner.config === null);
			if (!repaired || !ours()) return;
			if (busy) await busy.catch(() => {});
			if (!ours()) return;
			runner.config = null;
			void runner.refresh();
		});
	};
	const checkUpgrade = async () => {
		const current = runner.config;
		if (stopped || upgrading || !connected || !current) return;
		upgrading = true;
		try {
			const known = (await findHost(host.id))?.endpoints ?? host.endpoints;
			if (stopped || runner.config !== current || !shouldRaceForUpgrade({
				currentKind: current.endpointKind,
				known,
				lastRaceAt,
				now: Date.now(),
				resumed: false,
			})) return;
			lastRaceAt = Date.now();
			const result = await connectToHost(host.id, { recordRecency: false });
			if (stopped || !result.ok || result.hostId !== host.id) return;
			if (!connected || runner.config !== current) {
				// A poll refused the token meanwhile and dropped the connection: a
				// late repair from this race is what brings it back.
				if (runner.config === null) reconnectAfterRepair(result, current);
				return;
			}
			if (sameServerConfig(current, result.config)) {
				// Same connection, same refused token: a late repair still applies to it.
				reconnectAfterRepair(result, current);
				return;
			}
			runner.config = result.config;
			reconnectAfterRepair(result);
			connected = false;
			// A better route to a machine that is answering: nothing new to load.
			move("routed", { config: result.config, endpoints: known });
			// An old-endpoint poll may still own `busy`; wait for it to finish
			// before starting the first poll on the verified upgrade path.
			if (busy) await busy;
			if (!stopped && runner.config === result.config) void runner.refresh();
		} catch {
			// A failed upgrade must leave the working endpoint alone.
		} finally {
			upgrading = false;
		}
	};
	upgradeTimer = setInterval(() => void checkUpgrade(), UPGRADE_RACE_CHECK_MS);
	const poll = async (together = false) => {
		const c = runner.config;
		if (!c || !isConfigured(c) || stopped) return;
		try {
			const startedAt = Date.now();
			const answer = await (together ? getSessions(c, "all", undefined, { together }) : getSessions(c, "all"));
			if (stopped || runner.config !== c) return;
			record(Date.now() - startedAt > SLOW_POLL_MS ? "slow" : "ok");
			outageSince = 0;
			if (answer.projects !== null) {
				lastProjects = answer.projects;
				projectsKnown = true;
			}
			move("answered", {
				config: c,
				error: null,
				errorStatus: null,
				// With no list known from this machine yet, a failed /projects leaves
				// the snapshot's (a saved board's) list rather than blanking it.
				...(projectsKnown ? { projects: lastProjects, projectsKnown } : {}),
				sessions: answer.sessions,
				archive: answer.archive ?? null,
				orchestrators: answer.orchestrators,
				orchestratorId: answer.orchestratorId,
				stats: answer.stats,
				lastSyncAt: Date.now(),
			});
			connected = true;
			settleBoard();
			if (stopped || runner.config !== c) return;
			const unreadRead = ++lastUnreadRead;
			try {
				const page = await getNotifications(c, { status: "unread", limit: 1 });
				if (!stopped && runner.config === c && unreadRead === lastUnreadRead) update({ notificationsUnread: page.unreadCount });
			} catch {
				// Older daemons may not serve notifications; the board remains usable.
			}
			if (!stopped && runner.config === c) schedule(pollIntervalFor(c));
		} catch (cause) {
			if (stopped || runner.config !== c) return;
			const status = cause instanceof ApiError ? cause.status : undefined;
			record(failedPollOutcome(cause, status));
			connected = false;
			move("unanswered", { error: userFacingError(cause), errorStatus: status ?? null });
			if (!shouldKeepPolling(status)) {
				runner.config = null;
				update({ config: null }); // Do not leave a rejected bearer available to actions.
				return;
			}
			if (status === undefined || status === 421) {
				runner.config = null;
				update({ config: null }); // An old address is no longer verified for actions.
				if (status === undefined && !outageSince) outageSince = Date.now();
				schedule(2_000); // Race LAN/tunnel again after a network change.
			} else schedule(pollIntervalFor(c));
		}
	};
	return runner;
}

export function startOtherHost(host: Host, previous: HostSnapshot | undefined, publish: Publish): Runner {
	return createOtherHostRunner(host, previous, publish, null);
}

export function startVerifiedOtherHost(host: Host, snapshot: HostSnapshot, publish: Publish): Runner | null {
	const verified = verifiedHostSnapshot(host.id, snapshot);
	if (!verified) return null;
	return createOtherHostRunner(host, verified, publish, { config: verified.config, connected: true });
}

/** The selected host keeps its existing store/poll. These runners own every other paired host. */
export function useOtherHosts(hosts: Host[], selectedHostId: string | null, appActive: boolean, boards: OtherHostBoards, sharedWaiters?: ConnectionWaiters) {
	const [snapshots, setSnapshots] = useState<Record<string, HostSnapshot>>({});
	const snapshotsRef = useRef<Record<string, HostSnapshot>>({});
	const runners = useRef(new Map<string, { generation: number; runner: Runner; host: Host }>());
	const generations = useRef(new Map<string, number>());
	// Actions waiting for a machine's verified route (see waitForConnection),
	// shared with the selected machine's store: a wait belongs to its machine,
	// so it is settled by whichever of them owns the machine when its check
	// ends, and survives the machine being promoted or demoted.
	const [ownWaiters] = useState(() => createConnectionWaiters());
	const waiters = sharedWaiters ?? ownWaiters;
	// The machines paired at the last update, to fail the waits of one that is
	// forgotten: nothing will ever check it again.
	const pairedHostIds = useRef(new Set<string>());
	const hostsRef = useRef(hosts);
	const appActiveRef = useRef(appActive);
	const boardsRef = useRef(boards);
	hostsRef.current = hosts;
	appActiveRef.current = appActive;
	boardsRef.current = boards;

	const commitSnapshots = useCallback((update: (current: Record<string, HostSnapshot>) => Record<string, HostSnapshot>) => {
		const next = update(snapshotsRef.current);
		snapshotsRef.current = next;
		setSnapshots(next);
	}, []);

	const stopRunner = useCallback((hostId: string) => {
		generations.current.set(hostId, (generations.current.get(hostId) ?? 0) + 1);
		runners.current.get(hostId)?.runner.stop();
		runners.current.delete(hostId);
	}, []);

	const installRunner = useCallback((host: Host, build: (publish: Publish) => Runner | null): boolean => {
		stopRunner(host.id);
		const generation = (generations.current.get(host.id) ?? 0) + 1;
		generations.current.set(host.id, generation);
		let entry: { generation: number; runner: Runner; host: Host };
		const publish = (patch: Partial<HostSnapshot>) => {
			if (generations.current.get(host.id) !== generation || runners.current.get(host.id) !== entry) return;
			commitSnapshots((current) => {
				const previous = current[host.id] ?? emptyHostSnapshot(host);
				const next = { ...previous, ...patch };
				if (patch.sessions) next.sessions = reconcileRows(previous.sessions, patch.sessions);
				if (patch.projects) next.projects = reconcileRows(previous.projects, patch.projects);
				if (patch.orchestrators) next.orchestrators = reconcileRows(previous.orchestrators, patch.orchestrators);
				if ("archive" in patch && sameArchiveSummary(previous.archive, patch.archive)) next.archive = previous.archive;
				if (Object.keys(patch).every((key) => next[key as keyof HostSnapshot] === previous[key as keyof HostSnapshot])) return current;
				return { ...current, [host.id]: next };
			});
			// Actions waiting for this machine: a verified route lets them go; an
			// attempt that settled without one fails them.
			const shown = snapshotsRef.current[host.id];
			if (shown?.config && shown.config.hostId === host.id) waiters.resolve(host.id, shown.config);
			else if (patch.reach && shown?.reach.phase === "offline" && !shown.reach.attempting) waiters.reject(host.id, new MachineUnreachableError(host.name));
			// A poll that answered (or its unread count after it): kept for the next
			// launch, when this machine may not answer at all.
			const saved = snapshotsRef.current[host.id];
			if (("lastSyncAt" in patch || "notificationsUnread" in patch) && saved?.lastSyncAt) boardsRef.current.save(boardToSave(saved));
		};
		const runner = build(publish);
		if (!runner) return false;
		entry = { generation, runner, host };
		runners.current.set(host.id, entry);
		void runner.refresh();
		return true;
	}, [commitSnapshots, stopRunner, waiters]);

	// Each machine's saved board is read once, for the first runner started
	// before it has answered.
	const restoreSavedBoard = useCallback((host: Host) => {
		void boardsRef.current.load(hostMachineIdentity(host.id)).catch(() => null).then((saved) => {
			if (!saved) return;
			const outcome: { restored: HostSnapshot | null; live: boolean } = { restored: null, live: false };
			commitSnapshots((current) => {
				// Gone (forgotten, or the selected machine now), or nothing to take.
				const snapshot = current[host.id];
				outcome.restored = snapshot && runners.current.has(host.id) ? withSavedBoard(snapshot, saved) : null;
				outcome.live = Boolean(snapshot?.lastSyncAt);
				return outcome.restored ? { ...current, [host.id]: outcome.restored } : current;
			});
			// A poll answered first and saved its board without the project list it
			// could not send: saved again, with the list, for the next launch.
			if (outcome.restored && outcome.live) boardsRef.current.save(boardToSave(outcome.restored));
		});
	}, [commitSnapshots]);

	const startColdRunner = useCallback((host: Host): boolean => {
		const neverSynced = !snapshotsRef.current[host.id]?.lastSyncAt;
		commitSnapshots((current) => {
			const previous = current[host.id] ?? emptyHostSnapshot(host);
			// Its route is checked again; what is known about the machine stands.
			const reach = nextReach(previous.reach, "attempt");
			return {
				...current,
				[host.id]: {
					...previous,
					name: host.name,
					appearance: machineAppearance(host),
					endpoints: host.endpoints,
					config: null,
					...reachPatch(reach, null),
				},
			};
		});
		const started = installRunner(host, (publish) => startOtherHost(host, snapshotsRef.current[host.id], publish));
		if (started && neverSynced) restoreSavedBoard(host);
		return started;
	}, [commitSnapshots, installRunner, restoreSavedBoard]);

	const startSeededRunner = useCallback((host: Host, snapshot: VerifiedHostSnapshot): boolean => (
		installRunner(host, (publish) => startVerifiedOtherHost(host, snapshot, publish))
	), [installRunner]);

	useEffect(() => {
		const desiredBackgroundIds = new Set(
			appActive ? hosts.filter((host) => host.id !== selectedHostId).map((host) => host.id) : [],
		);
		for (const hostId of [...runners.current.keys()]) {
			if (!desiredBackgroundIds.has(hostId)) stopRunner(hostId);
		}
		const paired = new Set(hosts.map((host) => host.id));
		for (const hostId of pairedHostIds.current) {
			if (!paired.has(hostId)) waiters.reject(hostId, new MachineUnreachableError());
		}
		pairedHostIds.current = paired;

		if (!appActive) {
			// The route must be checked again on return (a LAN address may then be
			// another machine's), but a machine that was connected stays connected.
			commitSnapshots((current) => Object.fromEntries(hosts.map((host) => {
				const previous = current[host.id] ?? emptyHostSnapshot(host);
				const reach = nextReach(previous.reach, "suspend");
				return [host.id, { ...previous, name: host.name, appearance: machineAppearance(host), endpoints: host.endpoints, config: null, ...reachPatch(reach, null) }];
			})));
			for (const host of hosts) waiters.reject(host.id, new MachineUnreachableError(host.name));
			return;
		}

		commitSnapshots((current) => Object.fromEntries(hosts.map((host) => [
			host.id,
			{ ...(current[host.id] ?? emptyHostSnapshot(host)), name: host.name, appearance: machineAppearance(host), endpoints: host.endpoints },
		])));
		for (const host of hosts) {
			const entry = runners.current.get(host.id);
			// Keep live connections for display-only edits, but never retain a
			// stale credential or route after an edit/account-directory refresh.
			if (entry && (entry.host.token !== host.token || JSON.stringify(entry.host.endpoints) !== JSON.stringify(host.endpoints))) {
				stopRunner(host.id);
			}
			if (desiredBackgroundIds.has(host.id) && !runners.current.has(host.id)) startColdRunner(host);
		}
	}, [hosts, selectedHostId, appActive, commitSnapshots, startColdRunner, stopRunner, waiters]);

	useEffect(() => {
		return () => {
			for (const hostId of [...runners.current.keys()]) stopRunner(hostId);
		};
	}, [stopRunner]);

	const refreshHost = useCallback(async (hostId: string) => {
		await runners.current.get(hostId)?.runner.refresh();
	}, []);
	const pullHost = useCallback(async (hostId: string) => {
		await runners.current.get(hostId)?.runner.pull();
	}, []);
	/**
	 * This machine's verified route, now or once its running attempt finds one.
	 * With no attempt running (an offline machine between retries) one starts
	 * now, so a waiting action learns the answer in one attempt, not the next retry.
	 */
	const waitForConnection = useCallback((hostId: string): Promise<ServerConfig> => {
		const entry = runners.current.get(hostId);
		const snapshot = snapshotsRef.current[hostId];
		const config = entry?.runner.config;
		// The runner holds a route only once the identity race has verified it, so
		// it is usable before the machine's first poll answers (as the selected
		// machine's is).
		if (config && config.hostId === hostId) return Promise.resolve(config);
		if (!entry) return Promise.reject(new MachineUnreachableError(snapshot?.name));
		const waiting = waiters.wait(hostId, () => new MachineUnreachableError(snapshot?.name));
		if (!snapshot?.reach.attempting && !config) void entry.runner.refresh();
		return waiting;
	}, [waiters]);
	const configForHost = useCallback((hostId: string) => runners.current.get(hostId)?.runner.config ?? null, []);
	const claimPrimary = useCallback((hostId: string): VerifiedHostSnapshot | null => {
		const entry = runners.current.get(hostId);
		const verified = verifiedHostSnapshot(hostId, snapshotsRef.current[hostId]);
		if (!entry || !verified || entry.runner.config !== verified.config) return null;
		stopRunner(hostId);
		return verified;
	}, [stopRunner]);
	const adoptPrimary = useCallback((snapshot: HostSnapshot): boolean => {
		const host = hostsRef.current.find((candidate) => candidate.id === snapshot.hostId);
		if (!host) return false;
		stopRunner(host.id);
		commitSnapshots((current) => ({
			...current,
			[host.id]: { ...snapshot, name: host.name, appearance: machineAppearance(host), endpoints: host.endpoints },
		}));
		const verified = verifiedHostSnapshot(host.id, snapshot);
		if (!verified || !appActiveRef.current) return false;
		return startSeededRunner(host, verified);
	}, [commitSnapshots, startSeededRunner, stopRunner]);
	return { snapshots, refreshHost, pullHost, configForHost, claimPrimary, adoptPrimary, waitForConnection };
}
