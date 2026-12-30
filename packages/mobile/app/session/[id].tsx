import { LoadingState } from "../../lib/LoadingState";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { shouldPoll } from "../../lib/appStatePoll";
import { ArchivedChatScreen } from "../../lib/chat/ArchivedChatScreen";
import { ChatSessionScreen } from "../../lib/chat/ChatSessionScreen";
import { useReportSessionViewed } from "../../lib/chat/useChatViewLease";
import { CloudSessionScreen } from "../../lib/cloud/CloudSessionScreen";
import { isCloudHost } from "../../lib/cloud/mapping";
import { hostRouteMatches } from "../../lib/hostRoute";
import { forgetSessionPageOpening, noteSessionPageOpening } from "../../lib/launchFrame";
import { rememberLastProject } from "../../lib/lastProject";
import { MachineRejectedState } from "../../lib/MachineRejectedState";
import { lookUpSession } from "../../lib/session/sessionLookup";
import TerminalSessionScreen from "../../lib/session/TerminalSessionScreen";
import {
	archivedRouteSession,
	currentSessionLookup,
	sessionLookupDue,
	sessionLookupKey,
	sessionRouteView,
	showsArchivedChat,
	type KeyedSessionLookup,
} from "../../lib/session/sessionRoute";
import { HostScope, useAppSelector, useAppSnapshot } from "../../lib/store";
import { useSessionLoading, useSessionSurface } from "../../lib/telemetry/useSessionSurface";
import { useThemedStyles } from "../../lib/ThemeProvider";
import type { Theme } from "../../lib/theme";
import { Button, EmptyState } from "../../lib/ui";
import { PUSH_SETTLE_FALLBACK_MS } from "../../lib/usePushSettled";

/**
 * The committed session mode is daemon-authoritative, including after an
 * explicit controller handoff, for every session the board lists: the lists are
 * refreshed on every poll. A missing row is looked up rather than guessing
 * Terminal and briefly attaching a nonexistent PTY. What each outcome shows is
 * `sessionRouteView`, and when the route asks is `sessionLookupDue`.
 */
export default function MobileSessionRoute() {
	const { id, hostId, orgId, made } = useLocalSearchParams<{ id: string; hostId?: string; orgId?: string; made?: string }>();
	const justMade = useJustMade(made);
	// A page a link or a notification opens before the app's first frame is
	// under the launch, though its chat mounts only after that frame (see
	// launchFrame). Noted on the first render, which is before that frame.
	const sessionId = String(id ?? "");
	useState(() => noteSessionPageOpening(sessionId));
	useEffect(() => () => forgetSessionPageOpening(sessionId), [sessionId]);
	// Unknown until Cloud's list has the session, as after a push that starts the app.
	const cloudKind = useAppSelector((state) => !isCloudHost(hostId) ? undefined
		: state.cloud?.orchestrators.some((item) => item.id === id) ? "orchestrator" as const
			: state.cloud?.sessions.some((item) => item.id === id) ? "worker" as const : undefined);
	useSessionSurface(isCloudHost(hostId) ? "cloud" : null, `${hostId ?? ""}|${id ?? ""}`, cloudKind);
	// Orchestrator Cloud sessions open the same route with the cloud host: their chat and
	// terminal come from the control plane rather than a paired daemon.
	// A session shared from another organization names it (`orgId`).
	if (isCloudHost(hostId)) return <CloudSessionScreen key={String(id ?? "")} sessionId={String(id ?? "")} orgId={typeof orgId === "string" && orgId ? orgId : undefined} justMade={justMade} />;
	return hostId ? <HostScope key={hostId} hostId={hostId}><SessionRouteContent justMade={justMade} /></HostScope> : <SessionRouteContent justMade={justMade} />;
}

/** The page took the place of the one that made its orchestrator, with no slide; dropped once it shows, so Back slides. */
function useJustMade(made: string | undefined): boolean {
	const router = useRouter();
	const [justMade] = useState(Boolean(made));
	useEffect(() => {
		if (!made) return;
		const timer = setTimeout(() => router.setParams({ made: undefined }), PUSH_SETTLE_FALLBACK_MS);
		return () => clearTimeout(timer);
	}, [made, router]);
	return justMade;
}

function sameSessionItem<T>(a: T | undefined, b: T | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

function SessionRouteContent({ justMade }: { justMade: boolean }) {
	// `archived` is set by an archived row: the session opens read-only, with Restore.
	const { id: rawId, hostId: routeHostId, archived } = useLocalSearchParams<{ id: string; hostId?: string; archived?: string }>();
	const id = String(rawId ?? "");
	const router = useRouter();
	// `machine` and `paired`, not `config`: the verified connection drops on every
	// app switch and endpoint race, and this screen must stay mounted through
	// both (see viewMachine.ts).
	const getAppState = useAppSnapshot();
	const config = useAppSelector((state) => state.config);
	const machine = useAppSelector((state) => state.machine);
	const paired = useAppSelector((state) => state.paired);
	const unreachable = useAppSelector((state) => state.unreachable);
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const connection = useAppSelector((state) => state.connection);
	const error = useAppSelector((state) => state.error);
	const errorStatus = useAppSelector((state) => state.errorStatus);
	const loading = useAppSelector((state) => state.loading);
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const inLists = useAppSelector(
		(state) => (hostMatches ? state.sessions.find((item) => item.id === id) ?? state.orchestrators.find((item) => item.id === id) : undefined),
		sameSessionItem,
	);
	const isListed = Boolean(inLists);
	const key = sessionLookupKey(machine, id);
	const [stored, setStored] = useState<KeyedSessionLookup | null>(null);
	const [attempt, setAttempt] = useState(0);
	const lookup = currentSessionLookup(stored, key);
	const styles = useThemedStyles(makeStyles);

	// Read by the lookup effect, not dependencies of it. An answer landing must not
	// itself cause another request, or a persistent failure would loop; and the
	// config object changes identity when a re-race lands on a different endpoint
	// for the same machine, which restarts the store's poll and so re-runs the
	// effect through `connection` anyway. Declared first, so it has run by the time
	// that effect does.
	const latest = useRef({ config, paired, lookup });
	useEffect(() => {
		latest.current = { config, paired, lookup };
	});
	const machineRef = useRef(machine);

	// A notification can deep-link into a session before the board's next poll has
	// populated it, and the board never lists an orchestrator it dropped. Ask the
	// daemon directly instead of reading the miss as "not found".
	useEffect(() => {
		if (!hostMatches) {
			machineRef.current = machine;
			setStored(null);
			return;
		}
		const machineChanged = machineRef.current !== machine;
		machineRef.current = machine;
		if (isListed) {
			// Drop the last answer so a later miss starts from a fresh question
			// instead of briefly showing what the lookup said before it was listed.
			setStored(null);
			return;
		}
		const now = latest.current;
		if (
			!now.config ||
			!sessionLookupDue({
				listed: isListed,
				paired: now.paired,
				connection,
				// Read, not a dependency: a foreground restarts the store's poll, which
				// re-runs this effect through `connection` once it opens.
				appActive: shouldPoll(AppState.currentState),
				machineChanged,
				lookup: now.lookup,
			})
		) {
			return;
		}
		if (!now.config || getAppState().config !== now.config) return;
		// A failure from before the reconnect would otherwise stay on screen, Retry
		// and all, while this request is in flight.
		setStored(null);
		let cancelled = false;
		void lookUpSession(now.config, id).then((answer) => {
			if (!cancelled) setStored({ key, lookup: answer });
		});
		return () => {
			cancelled = true;
		};
		// `attempt` is read only through this list: bumping it is how Retry asks
		// again. `connection` turning "open" is how a lookup that failed, or was
		// rejected, gets asked again once the board has reconnected.
	}, [attempt, connection, getAppState, hostMatches, id, isListed, key, machine]);

	// The board is already under this page, so this goes back down to its Workers
	// tab; navigating there from a pushed page stacked a second board on top.
	const openBoard = useCallback(() => router.dismissTo("/"), [router]);

	const retry = useCallback(() => {
		// Clearing first swaps the button for the spinner, so a second tap cannot
		// land while the retry is in flight.
		setStored(null);
		setAttempt((n) => n + 1);
	}, []);

	// An archived row is in neither list: until the daemon answers (never, offline)
	// the row it was opened from stands in. `isListed` stays the lists' alone, so
	// the lookup is still asked.
	const listed = inLists ?? (hostMatches ? archivedRouteSession(archived, routeHostId, id, lookup) : undefined);
	const view = sessionRouteView({ listed, paired, unreachable, connection, error, errorStatus, loading, lookup, routeHostId, currentHostId: currentHostId ?? undefined });
	// The session on screen, listed or looked up. A session can outlive its
	// project; only a project still listed is worth starting in.
	const shownProjectId = view.kind === "screen" ? view.session.projectId : undefined;
	const projectListed = useAppSelector((state) => Boolean(shownProjectId && state.projects.some((project) => project.id === shownProjectId)));
	const rememberedProjectId = projectListed ? shownProjectId : undefined;
	useFocusEffect(useCallback(() => { rememberLastProject(currentHostId, rememberedProjectId); }, [currentHostId, rememberedProjectId]));
	// A listed orchestrator is a link, which has no `kind` and names its project.
	const orchestrator = view.kind === "screen" && ("projectName" in view.session || view.session.kind === "orchestrator");
	const surfaceHostId = routeHostId ?? currentHostId;
	const surfaceKey = `${surfaceHostId ?? ""}|${id}`;
	useSessionSurface(view.kind === "screen" ? view.session.mode : null, surfaceKey, orchestrator ? "orchestrator" : "worker");
	useReportSessionViewed(hostMatches ? config : null, view.kind === "screen" ? id : undefined);
	useSessionLoading(view.kind !== "screen" && surfaceHostId ? surfaceKey : null);

	switch (view.kind) {
		case "screen":
			return (
				<View style={styles.screen}>
					{showsArchivedChat(view.session, archived) ? (
						<ArchivedChatScreen session={view.session} />
					) : view.session.mode === "chat" ? (
						<ChatSessionScreen session={view.session} justMade={justMade} />
					) : (
						<TerminalSessionScreen session={view.session} />
					)}
				</View>
			);
		case "loading":
			return (
				<View style={styles.center}>
					<LoadingState label="Loading session" />
				</View>
			);
		case "wrongHost":
			return (
				<View style={styles.center}>
					<EmptyState
						icon="server"
						title="Session belongs to another machine"
						message="Open it from that machine's session list."
						action={<Button title="Open board" icon="workers" onPress={openBoard} />}
					/>
				</View>
			);
		case "unpaired":
			// The board's own unpaired state, word for word.
			return (
				<View style={styles.center}>
					<EmptyState
						icon="monitor-smartphone"
						title="No machine paired"
						action={<Button title="Scan pairing code" icon="qrScanner" onPress={() => router.push("/pair")} />}
					/>
				</View>
			);
		case "offline":
			return (
				<View style={styles.center}>
					<EmptyState
						icon="unplug"
						title="This machine is offline"
						action={<Button title="Open board" icon="workers" variant="secondary" onPress={openBoard} />}
					/>
				</View>
			);
		case "rejected":
			// The board's own copy for the refusal, with its repair; no Retry, which
			// would only spend another attempt toward the daemon's lockout.
			return (
				<View style={styles.center}>
					<MachineRejectedState action={<Button key="board" title="Open board" icon="workers" variant="secondary" onPress={openBoard} />} />
				</View>
			);
		case "ended":
			return (
				<View style={styles.center}>
					<EmptyState
						icon="archive"
						title="This session has ended"
						action={<Button title="Open board" icon="workers" variant="secondary" onPress={openBoard} />}
					/>
				</View>
			);
		case "missing":
			return (
				<View style={styles.center}>
					<EmptyState
						icon="search"
						title="Session not found"
						message="It may have been deleted on that machine."
						action={<Button title="Open board" icon="workers" variant="secondary" onPress={openBoard} />}
					/>
				</View>
			);
		case "failed":
			return (
				<View style={styles.center}>
					<EmptyState
						icon="alert-circle"
						title="Couldn't load this session"
						action={<Button title="Retry" icon="refresh-cw" variant="secondary" onPress={retry} />}
					/>
				</View>
			);
	}
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		screen: { flex: 1 },
		center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.bgBase },
	});

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
