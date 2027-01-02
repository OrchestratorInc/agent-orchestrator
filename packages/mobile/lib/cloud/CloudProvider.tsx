import * as Crypto from "expo-crypto";
import Constants from "expo-constants";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { getAccountAccessToken, getAccountState, loadAccountState, onAccountChange, signInToAccount, signOutOfAccount, type Account } from "../account";
import { clearAccountHosts, syncAccountHosts } from "../accountHosts";
import { shouldPoll } from "../appStatePoll";
import { fetch as expoFetch } from "expo/fetch";
import { router } from "expo-router";
import { deniedProject, missingChats, missingSharedProjects, missingShares } from "../../../shared/cloud/saved-chat";
import { forgetCloudPages } from "./savedChats";
import { forgetCloudAccountCaches } from "./accountCaches";
import { cloudAgentOffered } from "./agents";
import { cloudBoardSaver, loadCloudBoard } from "./cloudBoard";
import { forgetCloudDrafts } from "./drafts";
import { forgetAccountState } from "../forgetLocalState";
import { collectPages, createCloudClient, requestOrgId, type CloudClient } from "./client";
import { CLOUD_API_BASE_URL } from "./config";
import { CloudAuthError, cloudErrorMessage } from "./errors";
import { resolveOrganization, selectActiveOrganization } from "./org";
import { mergeCloudProjectLists, upsertCloudProject } from "./standaloneAgents";
import { presentPlanRefusal } from "./planRefusal";
import { registerCloudPush, registerCloudPushUntilTaken, unregisterCloudPush } from "./push";
import { onPushPermissionGranted } from "../push";
import { loadSharedProjects, type SharedCloudProject, type SharedRead, type SharedSessionAccess } from "./shared";
import { needsLivePeople, readSessionPeople, setPeopleViewer } from "./peopleStore";
import { CLOUD_HOST_ID } from "./mapping";
import { useNotificationPreferences } from "../notificationPreferences";
import { withDeadline } from "../request";
import { keepUnchanged } from "../keepUnchanged";
import type { CloudMe, CloudOrganization, CloudPage, CloudProject, CloudProviderConnection, CloudSession } from "./types";

export type CloudStatus = "loading" | "signed-out" | "connecting" | "ready" | "error";

/** List writes bound to the account and organization they were taken under. */
export type CloudScopedWrites = {
	upsertSession(session: CloudSession): void;
	upsertProject(project: CloudProject): void;
};

export type CloudState = {
	status: CloudStatus;
	account: Account | null;
	me: CloudMe | null;
	org: CloudOrganization | null;
	/** Why the workspace could not load; null while it is fine. */
	error: string | null;
	client: CloudClient;
	projects: CloudProject[];
	projectsLoaded: boolean;
	/** Why the last project read failed, apart from the workspace's error, which another read can clear. */
	projectsError: string | null;
	sessions: CloudSession[];
	sessionsLoaded: boolean;
	/** Why the last session read failed. */
	sessionsError: string | null;
	/** The saved logins of the agents Cloud offers: what can run a session. */
	connections: CloudProviderConnection[];
	/** Every saved login, one of an agent Cloud stopped offering included: for the pages that remove them. */
	savedConnections: CloudProviderConnection[];
	connectionsLoaded: boolean;
	/** Why the last connection read failed. */
	connectionsError: string | null;
	notificationsUnread: number;
	/**
	 * Projects and sessions people in other organizations shared with this
	 * person, most recently active first. Each session opens with its own
	 * organization's id (see CloudSessionScreen).
	 */
	shared: SharedCloudProject[];
	sharedLoaded: boolean;
	/** Why the last read of the shared list failed. */
	sharedError: string | null;
	/** Each shared session's role (once read) and the team it came through, by session id. */
	sharedAccess: Record<string, SharedSessionAccess>;
	/** Harnesses that can start in Chat; the rest start in the terminal. */
	chatHarnesses: readonly string[];
	/** `resume` reopens a sign-in still open in the browser (Android). */
	signIn(options?: { resume?: boolean }): Promise<Account | null>;
	/**
	 * Stops Orchestrator Cloud pushing to this phone, then signs out. Throws
	 * CloudPushRemovalError, still signed in, when the push registration
	 * could not be removed, unless `keepPush` says to sign out anyway.
	 */
	signOut(options?: { keepPush?: boolean }): Promise<void>;
	refresh(): Promise<void>;
	refreshProjects(): Promise<void>;
	refreshSessions(): Promise<void>;
	refreshConnections(): Promise<void>;
	refreshNotifications(): Promise<void>;
	refreshShared(): Promise<void>;
	/** Put a session the phone just created or changed into the list without waiting for the poll. */
	upsertSession(session: CloudSession): void;
	/** Put a project the phone just created (a standalone agent's) into the list without waiting for a read. */
	upsertProject(project: CloudProject): void;
	/**
	 * The list writes for a request starting now. They do nothing once the
	 * account or organization has changed, so a late answer can't land in
	 * another organization's lists.
	 */
	scoped(): CloudScopedWrites;
	/** A cloud screen is on view: poll at the live rate until the returned release runs. */
	watch(): () => void;
};

const CloudContext = createContext<CloudState | null>(null);

function withSession(current: CloudSession[], session: CloudSession): CloudSession[] {
	return [session, ...current.filter((item) => item.id !== session.id)];
}

export function useCloud(): CloudState {
	const value = useContext(CloudContext);
	if (!value) throw new Error("useCloud must be used within <CloudProvider>");
	return value;
}

// While a cloud screen is open the board is live; otherwise a slow tick keeps
// the unread badge and the sidebar honest without spending battery.
const LIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 30_000;
// The shared list costs a read per shared project, so the poll reads it at
// most this often, as the desktop does.
const SHARED_POLL_MS = 15_000;
const NO_SHARED_ACCESS: Record<string, SharedSessionAccess> = {};
const NO_SHARED_PROJECTS: SharedCloudProject[] = [];
// How long sign-out lets a push registration still out land before removing it.
// Bounded: the token comes from FCM/APNs, and Sign out is the person's action.
const PUSH_REGISTRATION_WAIT_MS = 5_000;
// A control plane that doesn't say which harnesses run in Chat starts every
// session in the terminal, as the desktop reads it.
const NO_CHAT_HARNESSES: readonly string[] = [];

/** Sign-out stopped because Orchestrator Cloud would have kept pushing to this phone. */
export class CloudPushRemovalError extends Error {
	readonly code: string = "CLOUD_PUSH_REMOVAL_ERROR";
	/** The session expired: there is no token to remove the registration with until the person signs in again. */
	readonly expired: boolean;
	constructor({ expired = false }: { expired?: boolean } = {}) {
		super("Orchestrator Cloud couldn't be told to stop sending this account's notifications to this phone.");
		this.name = "CloudPushRemovalError";
		this.expired = expired;
	}
}

export function CloudProvider({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<CloudStatus>("loading");
	const [account, setAccount] = useState<Account | null>(null);
	const [me, setMe] = useState<CloudMe | null>(null);
	const [org, setOrg] = useState<CloudOrganization | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [projects, setProjects] = useState<CloudProject[]>([]);
	const [projectsLoaded, setProjectsLoaded] = useState(false);
	const [projectsError, setProjectsError] = useState<string | null>(null);
	const [sessions, setSessions] = useState<CloudSession[]>([]);
	const sessionsRef = useRef<CloudSession[]>([]);
	const sessionRead = useRef<{ controller: AbortController; updates: CloudSession[] } | null>(null);
	const sessionPages = useRef(new Map<string | undefined, CloudPage<CloudSession>>());
	const [sessionsLoaded, setSessionsLoaded] = useState(false);
	const [sessionsError, setSessionsError] = useState<string | null>(null);
	const [savedConnections, setConnections] = useState<CloudProviderConnection[]>([]);
	const [connectionsLoaded, setConnectionsLoaded] = useState(false);
	const [connectionsError, setConnectionsError] = useState<string | null>(null);
	const [notificationsUnread, setNotificationsUnread] = useState(0);
	const [shared, setShared] = useState<SharedRead | null>(null);
	const [sharedError, setSharedError] = useState<string | null>(null);
	const [watchers, setWatchers] = useState(0);
	const watching = watchers > 0;
	const sharedRef = useRef<SharedRead | null>(null);
	const sharedReadAt = useRef(0);
	const peopleScanAt = useRef(0);
	const sharedReading = useRef<Promise<void> | null>(null);
	const meRef = useRef<CloudMe | null>(null);
	const meReads = useRef(0);
	const appliedMeRead = useRef(0);
	// Every async result checks it still belongs to the account and org that asked.
	const generation = useRef(0);
	const orgRef = useRef<CloudOrganization | null>(null);
	orgRef.current = org;
	const resolveRef = useRef<() => Promise<void>>(async () => {});
	// Cloud push registrations run one at a time, in the order they started
	// (`pushQueue`), so a removal can't overtake an earlier PUT. Sign-out starts
	// no other, stops one still waiting for its token (`cancelled`), and lets
	// every one already sent (`pushAttempts` with `sent`) land before removing
	// the device, so a late PUT can't register the phone again after its removal.
	const pushQueue = useRef<Promise<unknown>>(Promise.resolve());
	const pushAttempts = useRef(new Set<{ done: Promise<unknown>; sent: boolean }>());
	// The registration retrying now; a newer one, an unmount or sign-out stops it.
	const pushRun = useRef<{ cancelled: boolean } | null>(null);
	const signingOut = useRef(false);
	// Projects the phone put in the list itself, by the order they went in: a
	// read that started before one can't know it, so it keeps those; a read that
	// started after one answers for it, deletion included.
	const upsertClock = useRef(0);
	const upsertedProjects = useRef(new Map<string, { project: CloudProject; at: number }>());
	// Project reads in the order they started, and the newest one applied: an
	// older read that lands after a newer one is out of date and is dropped.
	const projectReadClock = useRef(0);
	const appliedProjectRead = useRef(0);
	// The projects as last set, for the session poll to spot one it hasn't read
	// (an agent started on another device), and the ids it already re-read the
	// projects for, so one that never lists (a shared session's) costs one read.
	const projectsRef = useRef<CloudProject[] | null>(null);
	const projectsReadFor = useRef(new Set<string>());
	// Whether this launch's reads have answered: the board is saved only from
	// them, never from the saved board shown while they are out.
	const live = useRef({ projects: false, sessions: false });

	// A request addressed to an organization other than the one the phone works in.
	// A refusal about another organization's session, or a share link (one for
	// other people answers 403), says nothing about this person's own workspace.
	const fromOtherOrg = (url: string) => {
		if (url?.includes("/share-links/")) return true;
		const requested = requestOrgId(url);
		return Boolean(requested && orgRef.current && requested !== orgRef.current.id);
	};
	const client = useMemo(() => createCloudClient({
		baseUrl: CLOUD_API_BASE_URL,
		appVersion: Constants.expoConfig?.version,
		getToken: getAccountAccessToken,
		// The session event stream reads its body as it arrives; uploads send raw bytes.
		nativeFetch: expoFetch as unknown as typeof fetch,
		newKey: () => Crypto.randomUUID(),
		// Membership changed under us: re-resolve the organization.
		// A refusal from a session someone in another organization shared is that
		// session's to say: the phone's own organization is not stale, and the
		// plan that refused is its owner's, which this person can't upgrade.
		onForbidden: (url) => { if (!fromOtherOrg(url)) void resolveRef.current(); },
		// Whatever asked (New task, a paused session, a review, a terminal),
		// one sheet says why the plan refused it, over the plan's usage.
		onPlanRefused: (refusal, url) => {
			if (fromOtherOrg(url)) return;
			presentPlanRefusal(refusal, (params) => router.push({ pathname: "/sheets/cloud-plan", params }));
		},
	}), []);

	// Registers this phone with Orchestrator Cloud as its notification settings
	// say (muted: removed), and tries again while Cloud doesn't take it.
	const syncCloudPush = useCallback(() => {
		if (pushRun.current) pushRun.current.cancelled = true;
		const run = { cancelled: false };
		pushRun.current = run;
		const attempt = () => {
			const entry = { done: Promise.resolve() as Promise<unknown>, sent: false };
			// A newer choice, like sign-out, stops an attempt not yet sent (still
			// waiting for its token), so a stale PUT can't land before the mute.
			const result = pushQueue.current.then(() =>
				registerCloudPush(client, { ask: false, cancelled: () => run.cancelled || signingOut.current, sending: () => { entry.sent = true; } }));
			entry.done = result.catch(() => {}).finally(() => { pushAttempts.current.delete(entry); });
			pushAttempts.current.add(entry);
			pushQueue.current = entry.done;
			return result;
		};
		void registerCloudPushUntilTaken(attempt, { cancelled: () => run.cancelled || signingOut.current }).catch(() => {});
	}, [client]);
	useEffect(() => () => {
		if (pushRun.current) pushRun.current.cancelled = true;
		sessionRead.current?.controller.abort();
	}, []);

	const reset = useCallback(() => {
		generation.current++;
		sessionRead.current?.controller.abort();
		sessionRead.current = null;
		sessionPages.current.clear();
		forgetCloudAccountCaches();
		upsertedProjects.current.clear();
		projectsRef.current = null;
		projectsReadFor.current.clear();
		live.current = { projects: false, sessions: false };
		setMe(null);
		setOrg(null);
		setProjects([]);
		setProjectsLoaded(false);
		setProjectsError(null);
		setSessions([]);
		setSessionsLoaded(false);
		setSessionsError(null);
		setConnections([]);
		setConnectionsLoaded(false);
		setConnectionsError(null);
		setNotificationsUnread(0);
		sharedRef.current = null;
		sharedReadAt.current = 0;
		sharedReading.current = null;
		setShared(null);
		setSharedError(null);
		sessionsRef.current = [];
		peopleScanAt.current = 0;
		setError(null);
	}, []);

	const fail = useCallback((cause: unknown, ownGeneration: number) => {
		if (ownGeneration !== generation.current) return;
		if (cause instanceof CloudAuthError) {
			// The refresh token is gone; the account module already signed out.
			setError(cloudErrorMessage(cause));
			setStatus("error");
			return;
		}
		setError(cloudErrorMessage(cause));
	}, []);

	// True once the projects were read (an out-of-date answer counts: a newer
	// read answered); false when the read failed.
	const readProjects = useCallback(async (): Promise<boolean> => {
		const current = orgRef.current;
		const own = generation.current;
		if (!current) return false;
		const startedAt = upsertClock.current;
		const readId = ++projectReadClock.current;
		try {
			// The caller's standalone agents are each a project of their own, read
			// apart from the projects so many agents can't page the projects out.
			const [listed, agents] = await Promise.all([
				collectPages((cursor) => client.listProjects(current.id, { cursor, standaloneAgents: "exclude" })),
				collectPages((cursor) => client.listProjects(current.id, { cursor, standaloneAgents: "only" })),
			]);
			if (own !== generation.current || readId < appliedProjectRead.current) return true;
			appliedProjectRead.current = readId;
			let next = mergeCloudProjectLists(listed, agents);
			for (const [id, upsert] of upsertedProjects.current) {
				if (upsert.at > startedAt) next = upsertCloudProject(next, upsert.project);
				else upsertedProjects.current.delete(id);
			}
			projectsRef.current = next;
			live.current.projects = true;
			setProjects((current) => keepUnchanged(current, next));
			setProjectsLoaded(true);
			setProjectsError(null);
			return true;
		} catch (cause) {
			// A newer read already answered: this failure is out of date too.
			if (readId < appliedProjectRead.current) return true;
			if (own === generation.current) setProjectsError(cloudErrorMessage(cause));
			fail(cause, own);
			return false;
		}
	}, [client, fail]);
	const refreshProjects = useCallback(async () => { await readProjects(); }, [readProjects]);

	const refreshSessions = useCallback(async () => {
		const current = orgRef.current;
		const own = generation.current;
		if (!current) return;
		sessionRead.current?.controller.abort();
		const controller = new AbortController();
		const updates: CloudSession[] = [];
		const read = { controller, updates };
		sessionRead.current = read;
		try {
			const previous = sessionPages.current;
			const pages = new Map<string | undefined, CloudPage<CloudSession>>();
			const listedSessions = await collectPages(async (cursor) => {
				const page = await client.listSessions(current.id, { cursor, signal: controller.signal, previous: previous.get(cursor) });
				pages.set(cursor, page);
				return page;
			}, 5);
			if (controller.signal.aborted || own !== generation.current) return;
			sessionPages.current = pages;
			const items = updates.reduce(withSession, listedSessions);
			if ([...pages.values()].at(-1)?.page?.hasMore === false) forgetCloudPages(missingChats(current.id, items));
			sessionsRef.current = live.current.sessions ? keepUnchanged(sessionsRef.current, items) : items;
			live.current.sessions = true;
			setSessions(sessionsRef.current);
			// A session in a project the list doesn't hold (a standalone agent
			// started elsewhere) reads as its project only once the projects are read.
			const known = projectsRef.current;
			if (known) {
				const listed = new Set(known.map((project) => project.id));
				const unread = items.map((item) => item.projectId).filter((id) => id && !listed.has(id) && !projectsReadFor.current.has(id));
				if (unread.length > 0) {
					unread.forEach((id) => projectsReadFor.current.add(id));
					// A failed read is tried again on a later poll.
					void readProjects().then((read) => {
						if (!read && own === generation.current) unread.forEach((id) => projectsReadFor.current.delete(id));
					});
				}
			}
			setSessionsLoaded(true);
			setSessionsError(null);
			setError(null);
		} catch (cause) {
			if (controller.signal.aborted || own !== generation.current) return;
			sessionPages.current.clear();
			setSessionsError(cloudErrorMessage(cause));
			fail(cause, own);
		} finally {
			if (sessionRead.current === read) sessionRead.current = null;
		}
	}, [client, fail, readProjects]);

	const readConnections = useCallback(async () => {
		const own = generation.current;
		if (!orgRef.current) return;
		try {
			const { providerConnections } = await client.listProviderConnections();
			if (own !== generation.current) return;
			setConnections(providerConnections ?? []);
			setConnectionsLoaded(true);
			setConnectionsError(null);
		} catch (cause) {
			if (own === generation.current) setConnectionsError(cloudErrorMessage(cause));
			fail(cause, own);
		}
	}, [client, fail]);

	const applyMe = useCallback((next: CloudMe, readId: number) => {
		if (readId < appliedMeRead.current) return;
		appliedMeRead.current = readId;
		meRef.current = next;
		setMe((current) => keepUnchanged(current, next));
	}, []);
	const refreshOffered = useCallback(async () => {
		const own = generation.current;
		if (!orgRef.current) return;
		const readId = ++meReads.current;
		try {
			const next = await client.getMe();
			if (own === generation.current) applyMe(next, readId);
		} catch (cause) {
			fail(cause, own);
		}
	}, [applyMe, client, fail]);
	const refreshConnections = useCallback(async () => { await Promise.all([refreshOffered(), readConnections()]); }, [readConnections, refreshOffered]);

	const refreshNotifications = useCallback(async () => {
		const current = orgRef.current;
		const own = generation.current;
		if (!current) return;
		try {
			const page = await client.listNotifications(current.id, { status: "unread", limit: 1 });
			if (own !== generation.current) return;
			setNotificationsUnread(page.unreadCount ?? 0);
		} catch {
			// The badge is a convenience; a failed read keeps the last count.
		}
	}, [client]);

	// One read at a time: a poll that comes while one runs shares it.
	const refreshShared = useCallback((): Promise<void> => {
		const current = orgRef.current;
		if (!current) return Promise.resolve();
		if (sharedReading.current) return sharedReading.current;
		const own = generation.current;
		sharedReadAt.current = Date.now();
		const userId = adopted.current?.id;
		const reading = loadSharedProjects(client, {
			activeOrgId: current.id, userId: meRef.current?.user.id, previous: sharedRef.current ?? undefined,
			onListed(projects) {
				if (own !== generation.current) return;
				const missing = missingSharedProjects(projects);
				forgetCloudPages(scope => scope[0] === client.baseUrl && scope[1] === userId && missing(scope));
			},
			onDenied(org, project) {
				if (own !== generation.current) return;
				const denied = deniedProject(org, project);
				forgetCloudPages(scope => scope[0] === client.baseUrl && scope[1] === userId && denied(scope));
			},
		})
			.then((read) => {
				if (own !== generation.current) return;
				forgetCloudPages(missingShares(read.projects.flatMap(project => project.sessions.map(s => ({ orgId: project.orgId, id: s.id })))));
				sharedRef.current = keepUnchanged(sharedRef.current, read);
				setShared(sharedRef.current);
				setSharedError(null);
			}, (cause) => {
				// The person's own workspace is fine: only this list says it failed.
				if (own === generation.current) setSharedError(cloudErrorMessage(cause));
			})
			.finally(() => { if (sharedReading.current === reading) sharedReading.current = null; });
		sharedReading.current = reading;
		return reading;
	}, [client]);

	const refreshPeople = useCallback((reason: "live" | "refresh" = "refresh") => {
		const current = orgRef.current;
		if (!current) return Promise.resolve();
		const now = Date.now();
		const scanAll = reason === "refresh" || now - peopleScanAt.current >= IDLE_POLL_MS || now < peopleScanAt.current;
		if (scanAll) peopleScanAt.current = now;
		const byOrg = new Map<string, string[]>();
		const add = (orgId: string, id: string) => {
			const ids = byOrg.get(orgId) ?? [];
			ids.push(id);
			byOrg.set(orgId, ids);
		};
		setPeopleViewer(meRef.current?.user.id);
		for (const session of sessionsRef.current) {
			if (!session.isTerminated && (scanAll || needsLivePeople(session.id))) add(current.id, session.id);
		}
		for (const project of sharedRef.current?.projects ?? []) for (const session of project.sessions) if (!session.isTerminated) add(project.orgId, session.id);
		return readSessionPeople(client, byOrg, { skipPending: reason === "live" });
	}, [client]);

	const resolve = useCallback(async () => {
		let own = generation.current;
		setStatus((previous) => (previous === "ready" ? previous : "connecting"));
		const readId = ++meReads.current;
		try {
			const nextMe = await client.getMe();
			if (own !== generation.current) return;
			const active = selectActiveOrganization(nextMe);
			forgetCloudPages(([, , org, , shared]) => !shared && org !== active?.id);
			const nextOrg = await resolveOrganization(client, nextMe);
			if (own !== generation.current) return;
			await draftsCleared.current;
			if (own !== generation.current) return;
			// Another organization than the one shown (a 403 re-resolved it):
			// what was loaded for the old one goes, and its loads still out are dropped.
			if (orgRef.current && orgRef.current.id !== nextOrg.id) {
				own = ++generation.current;
				sessionPages.current.clear();
				forgetCloudAccountCaches();
				peopleScanAt.current = 0;
				upsertedProjects.current.clear();
				projectsRef.current = null;
				projectsReadFor.current.clear();
				live.current = { projects: false, sessions: false };
				setProjects([]);
				setProjectsLoaded(false);
				sessionsRef.current = [];
				setSessions([]);
				setSessionsLoaded(false);
				setNotificationsUnread(0);
				sharedRef.current = null;
				sharedReading.current = null;
				setShared(null);
				setSharedError(null);
			}
			applyMe(nextMe, readId);
			setOrg(nextOrg);
			orgRef.current = nextOrg;
			setError(null);
			setStatus("ready");
			await Promise.all([refreshProjects(), refreshSessions(), readConnections(), refreshNotifications(), refreshShared()]);
			if (own !== generation.current) return;
			void refreshPeople();
			// Signed out or another account meanwhile: not this account's to register.
			if (own === generation.current && !signingOut.current) syncCloudPush();
		} catch (cause) {
			if (own !== generation.current) return;
			setError(cloudErrorMessage(cause));
			setStatus("error");
		}
	}, [applyMe, client, readConnections, refreshNotifications, refreshPeople, refreshProjects, refreshSessions, refreshShared, syncCloudPush]);
	resolveRef.current = resolve;

	// The account's last board, shown while sign-in and the first reads are
	// out, so Cloud's rows are there from the first frame rather than arriving
	// under the person. Only into a workspace still empty: reads that answered
	// first win, and an organization that resolves to another drops it.
	const restore = useCallback(async (person: Account) => {
		const own = generation.current;
		const board = await loadCloudBoard(person.id);
		if (!board || own !== generation.current || orgRef.current) return;
		orgRef.current = board.org;
		projectsRef.current = board.projects;
		sessionsRef.current = board.sessions;
		setMe(board.me);
		setOrg(board.org);
		setProjects(board.projects);
		setProjectsLoaded(true);
		setSessions(board.sessions);
		setSessionsLoaded(true);
	}, []);

	// Muting or unmuting Orchestrator Cloud in the phone's notification settings
	// reaches the control plane at once, and is tried again while the control
	// plane doesn't take it; a connect later follows the choice too. Push
	// devices belong to the account, so a workspace that didn't load (no
	// organization) doesn't hold the choice back.
	const cloudMuted = useNotificationPreferences().mutedHosts.includes(CLOUD_HOST_ID);
	const cloudMutedSeen = useRef(cloudMuted);
	useEffect(() => {
		if (cloudMutedSeen.current === cloudMuted) return;
		cloudMutedSeen.current = cloudMuted;
		if (!account || signingOut.current) return;
		syncCloudPush();
	}, [account, cloudMuted, syncCloudPush]);

	// The account last adopted. Drafts outlive a restart, so they go only when
	// one account gives way to none or another, never when the app opens.
	const adopted = useRef<Account | null>(null);
	// The last account's drafts going: the next one's workspace waits for it,
	// so no composer (drawn only once Cloud is ready) reads one first.
	const draftsCleared = useRef<Promise<void>>(Promise.resolve());
	// An expired session is no account to use, but it is still the person: what
	// they left goes only when someone else signs in, not when WorkOS ends it.
	const adopt = useCallback((next: Account | null, expired?: Account) => {
		const previous = adopted.current;
		const person = next ?? expired ?? null;
		adopted.current = person;
		if (!next || (previous && previous.id !== next.id)) forgetCloudPages();
		else if (!previous) forgetCloudPages(([, user]) => user !== next.id);
		// So does what the app kept across being closed while it was signed in
		// (the New task draft, Cloud review comments, the last screen).
		if (previous && previous.id !== person?.id) draftsCleared.current = Promise.all([forgetCloudDrafts(), forgetAccountState(previous.id)]).then(() => {}, () => {});
		// A registration still retrying for the last account stops: it must not
		// register the phone for the next one, or for none.
		if (pushRun.current && (!next || previous?.id !== next.id)) pushRun.current.cancelled = true;
		signingOut.current = false;
		reset();
		setAccount(next);
		if (!next) {
			setStatus("signed-out");
			return;
		}
		void restore(next);
		void resolve();
	}, [reset, resolve, restore]);

	// What the reads answered is saved for the next launch, and at once when the app leaves the front.
	useEffect(() => {
		if (!account || !me || !org || !live.current.projects || !live.current.sessions) return;
		cloudBoardSaver.schedule({ account: account.id, savedAt: Date.now(), me, org, projects, sessions });
	}, [account, me, org, projects, sessions]);
	useEffect(() => {
		const sub = AppState.addEventListener("change", (next) => { if (next !== "active") void cloudBoardSaver.flush(); });
		return () => sub.remove();
	}, []);

	useEffect(() => {
		let mounted = true;
		void loadAccountState().then((value) => {
			if (!mounted) return;
			if (value.kind === "expired") adopt(null, value.account);
			else adopt(value.kind === "signed-in" || value.kind === "refreshing" ? value.account : null);
		}).catch(() => { if (mounted) adopt(null); });
		const off = onAccountChange((value, change) => {
			if (!mounted) return;
			adopt(value, change?.expired ? adopted.current ?? undefined : undefined);
			// However the sign-in finished (a callback may even have started the
			// app), the account's machines come in: Settings, onboarding and the
			// store's periodic sync share this one sync.
			if (value) void syncAccountHosts(value).catch(() => {});
		});
		return () => { mounted = false; off(); };
	}, [adopt]);

	// A workspace that failed to load (offline at launch) tries again on its own.
	useEffect(() => {
		if (status !== "error" || !account) return;
		const retry = () => { if (shouldPoll(AppState.currentState)) void resolveRef.current(); };
		const timer = setInterval(retry, IDLE_POLL_MS);
		const sub = AppState.addEventListener("change", (next) => { if (shouldPoll(next)) retry(); });
		return () => { clearInterval(timer); sub.remove(); };
	}, [account, status]);

	// Poll while the app is in front: fast while a cloud screen watches, slow otherwise.
	useEffect(() => {
		if (status !== "ready") return;
		let timer: ReturnType<typeof setInterval> | undefined;
		const tick = (resumed = false) => {
			if (!shouldPoll(AppState.currentState)) return;
			if (resumed || !sessionRead.current) void refreshSessions();
			void refreshNotifications();
			void refreshPeople(watching && !resumed ? "live" : "refresh");
			if (Date.now() - sharedReadAt.current >= SHARED_POLL_MS) void refreshShared();
		};
		const start = () => {
			if (timer) clearInterval(timer);
			timer = setInterval(tick, watching ? LIVE_POLL_MS : IDLE_POLL_MS);
		};
		start();
		const sub = AppState.addEventListener("change", (next) => {
			if (!shouldPoll(next)) return;
			tick(next === "active");
			// Projects change rarely, so they are read on return and not on the timer.
			if (next === "active") {
				void refreshProjects();
				void refreshOffered();
			}
			start();
		});
		return () => { if (timer) clearInterval(timer); sub.remove(); };
	}, [refreshNotifications, refreshOffered, refreshPeople, refreshProjects, refreshSessions, refreshShared, status, watching]);

	useEffect(() => {
		if (watching && !sessionRead.current) void refreshSessions();
	}, [refreshSessions, watching]);
	const watch = useCallback(() => {
		setWatchers((count) => count + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			setWatchers((count) => Math.max(0, count - 1));
		};
	}, []);

	const signIn = useCallback((options?: { resume?: boolean }) => signInToAccount(options), []);

	// Push devices belong to the account, not an organization, so this runs
	// whether or not one was resolved.
	const signOut = useCallback(async ({ keepPush = false }: { keepPush?: boolean } = {}) => {
		signingOut.current = true;
		// A registration still waiting for its token is stopped by `cancelled`,
		// so that wait is bounded. One already sent is waited for (its PUT is
		// bounded by the client's timeout): the DELETE must not overtake it.
		if (pushRun.current) pushRun.current.cancelled = true;
		await withDeadline(Promise.all([...pushAttempts.current].map((a) => a.done)), PUSH_REGISTRATION_WAIT_MS).catch(() => {});
		await Promise.all([...pushAttempts.current].filter((a) => a.sent).map((a) => a.done));
		// An expired session has no token to remove the registration with, so
		// signing out would leave the account's notifications coming: the
		// person signs in again first, or signs out anyway knowing that.
		const expired = getAccountState().kind === "expired";
		const removed = !expired && await unregisterCloudPush(client);
		if (!removed && !keepPush) {
			signingOut.current = false;
			// The removal's token refresh may have found the session ended.
			const now = getAccountState().kind;
			// Still signed in: the sync sign-out stopped starts again, so a Cloud
			// mute keeps being tried until Cloud takes it. An expired session has
			// no token to send it with; signing in again starts it.
			if (now === "signed-in" || now === "refreshing") syncCloudPush();
			throw new CloudPushRemovalError({ expired: expired || now === "expired" });
		}
		await forgetCloudPages();
		await signOutOfAccount();
		await clearAccountHosts().catch(() => {});
	}, [client, syncCloudPush]);

	const statusRef = useRef(status);
	statusRef.current = status;
	// Permission granted after the connect (the notification screen): register now
	// rather than on the next launch.
	useEffect(() => onPushPermissionGranted(() => {
		if (statusRef.current === "ready" && !signingOut.current) syncCloudPush();
	}), [syncCloudPush]);
	const refresh = useCallback(async () => {
		// A workspace in error resolves again: refreshing its lists alone never
		// brings it back to ready.
		if (!orgRef.current || statusRef.current === "error") {
			await resolve();
			return;
		}
		const own = generation.current;
		await Promise.all([refreshProjects(), refreshSessions(), refreshConnections(), refreshNotifications(), refreshShared()]);
		if (own !== generation.current) return;
		void refreshPeople();
		// So does the push registration: notifications just allowed, or a
		// choice Cloud didn't take, goes again. Signed out or another account
		// meanwhile (adopting one clears `signingOut`): not this account's to register.
		if (own === generation.current && !signingOut.current) syncCloudPush();
	}, [refreshConnections, refreshNotifications, refreshPeople, refreshProjects, refreshSessions, refreshShared, resolve, syncCloudPush]);

	const upsertSession = useCallback((session: CloudSession) => {
		sessionRead.current?.updates.push(session);
		sessionsRef.current = withSession(sessionsRef.current, session);
		setSessions(sessionsRef.current);
	}, []);

	const upsertProject = useCallback((project: CloudProject) => {
		upsertedProjects.current.set(project.id, { project, at: ++upsertClock.current });
		setProjects((current) => {
			const next = upsertCloudProject(current, project);
			if (projectsRef.current) projectsRef.current = next;
			return next;
		});
	}, []);

	const scoped = useCallback((): CloudScopedWrites => {
		const own = generation.current;
		return {
			upsertSession: (session) => { if (own === generation.current) upsertSession(session); },
			upsertProject: (project) => { if (own === generation.current) upsertProject(project); },
		};
	}, [upsertProject, upsertSession]);

	const connections = useMemo(() => savedConnections.filter((item) => cloudAgentOffered(item.provider, me?.chatHarnesses)), [me?.chatHarnesses, savedConnections]);
	const value = useMemo<CloudState>(() => ({
		status, account, me, org, error, client,
		projects, projectsLoaded, projectsError, sessions, sessionsLoaded, sessionsError, connections, savedConnections, connectionsLoaded, connectionsError, notificationsUnread,
		shared: shared?.projects ?? NO_SHARED_PROJECTS, sharedLoaded: shared !== null, sharedError, sharedAccess: shared?.access ?? NO_SHARED_ACCESS,
		chatHarnesses: me?.chatHarnesses ?? NO_CHAT_HARNESSES,
		signIn, signOut, refresh, refreshProjects, refreshSessions, refreshConnections, refreshNotifications, refreshShared, upsertSession, upsertProject, scoped, watch,
	}), [account, client, connections, connectionsError, connectionsLoaded, error, me, notificationsUnread, org, projects, projectsError, projectsLoaded, refresh, refreshConnections, refreshNotifications, refreshProjects, refreshSessions, refreshShared, savedConnections, scoped, sessions, sessionsError, sessionsLoaded, shared, sharedError, signIn, signOut, status, upsertProject, upsertSession, watch]);
	return <CloudContext.Provider value={value}>{children}</CloudContext.Provider>;
}
