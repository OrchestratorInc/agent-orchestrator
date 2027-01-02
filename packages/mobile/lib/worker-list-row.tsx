import { useRouter } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, BackHandler, Keyboard, Platform, StyleSheet, Text, TextInput, View } from "react-native";
import type { DashboardSession } from "./api";
import { canRestore } from "./sessionStatus";
import { AgentLogo } from "./AgentLogo";
import { OrchestratorFace } from "./orchestrator/OrchestratorFace";
import { haptics } from "./haptics";
import { sessionHostId } from "./hostedRows";
import { boardOrderAt, workerRowPresentation, workerUnread } from "./agentsView";
import { relativeTime } from "./notificationView";
import { Feather } from "./icons";
import { toneColor } from "./prView";
import { statusVisual, type Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { workerRowIndicator, type WorkerRowIndicator, type WorkerRowMarker } from "./workerRowMarker";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { useReducedMotion } from "./useReducedMotion";
import { workerRowAccessibilityLabel, workerRowPullRequest, type WorkerRowPullRequest } from "./workerRowPullRequest";
import { prMergeKey, usePRMerges } from "./prMergeTracker";
import { textSelectionColors } from "./textSelection";
import { workerActionsDuring, workerContextActions, workerMenuNote, type WorkerActionId } from "./worker-action-model";
import { WorkerRowActions } from "./worker-row-actions";
import { WorkerRowInteraction } from "./worker-row-interaction";
import { Spinner } from "./Spinner";
import { LatticeActiveContext } from "./chat/latticeActivity";
import { BoardRowScope } from "./boardRowVisibility";
import { LatticeCometLoader } from "./chat/LatticeCometLoader";
import { machineBlocks, type MachineIssue } from "./machineFreshness";
import { normalizeConversationTitle } from "./chat/conversationMenuModel";
import { useOpenPage } from "./pageNavigation";
import { iconSize, space, type } from "./tokens";
import { userFacingError } from "./connectionError";
import { reviewRouteForPR } from "./reviewView";
import { peopleViewer, useSessionPeople } from "./cloud/peopleStore";
import { SessionPeopleStack } from "./cloud/SessionPeopleStack";
import { isCloudHost } from "./cloud/mapping";
import { MachineAvatar } from "./MachineIdentity";
import { AppSymbol } from "./AppSymbol";
import { sharedAccessLabel } from "./cloud/shared";
import { previewLine } from "./orchestrator/orchestratorList";
import type { MachineAppearance } from "./machineAppearance";

export const WorkerListRow = memo(
	function WorkerListRow({
	session,
	hostId,
	rowKey,
	projectName,
	ownerLook,
	machine,
	issue,
	isRenaming,
	activeSwipeId,
	updated,
	onSwipeOpen,
	onSwipeClose,
	onRenameStart,
	onRenameCancel,
	onRename,
	onSetPinned,
	onSetRead,
	onDelete,
	onResume,
	onRestore,
}: {
	session: DashboardSession;
	/** Fallback for primary-only rows; hosted sessions carry their own host ID. */
	hostId?: string;
	rowKey?: string;
	projectName?: string;
	/** The look of the V2 orchestrator that started it; `projectName` then reads "by {name}". */
	ownerLook?: string;
	machine?: { name: string; appearance: MachineAppearance };
	/**
	 * What stops the row's machine. Out of reach, the row shows the last thing
	 * heard: dimmed rather than hidden, as it is still worth reading.
	 */
	issue?: MachineIssue;
	isRenaming: boolean;
	activeSwipeId?: string;
	updated: string;
	onSwipeOpen(id: string, close: () => void): void;
	onSwipeClose(id: string): void;
	onRenameStart(): void;
	onRenameCancel(): void;
	onRename(title: string): Promise<void>;
	onSetPinned(pinned: boolean): Promise<void>;
	onSetRead(read: boolean): Promise<void>;
	onDelete(): void;
	/** Restart a stopped agent without resurrecting a terminated session. */
	onResume(): void;
	/** Bring a terminated session back. */
	onRestore(): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const openPage = useOpenPage();
	const closeActionRailRef = useRef<() => void>(() => {});
	const [renameSaving, setRenameSaving] = useState(false);
	// One way out of each rename: Return and the blur that follows it, or a
	// cancel and the blur the dismissed keyboard sends, must not both act.
	const renameSettled = useRef(false);
	const renaming = useRef(isRenaming);
	renaming.current = isRenaming;
	const row = workerRowPresentation(t, session, projectName);
	const blocked = machineBlocks(issue);
	// Starts at the title the effect below keeps it at, so a new row does not
	// render twice: choosing a machine on the board builds every row again.
	const [renameTitle, setRenameTitle] = useState(row.title);
	const preview = useMemo(() => session.latestMessage ? previewLine(session.latestMessage) : "", [session.latestMessage]);
	const visual = statusVisual(t, session.status);
	const indicator = workerRowIndicator(session);
	// The subtitle is project and machine alone (no branch: a long worktree path
	// the session's header still shows), with the pull request in a pill: the
	// live one's number, in its own lifecycle's colour and glyph.
	// A merge started from the PR page shows here too: the user leaves that
	// page for this board while it runs.
	const merges = usePRMerges();
	const mergeHost = sessionHostId(session) ?? hostId;
	const pr = workerRowPullRequest(session, (item) => item.url ? merges.get(prMergeKey(mergeHost, item.url))?.status : undefined);
	useEffect(() => {
		if (isRenaming) renameSettled.current = false;
	}, [isRenaming]);
	useEffect(() => {
		if (isRenaming) return;
		setRenameTitle(row.title);
		setRenameSaving(false);
	}, [isRenaming, row.title]);
	const cancelRename = useCallback(() => {
		if (renameSettled.current) return;
		renameSettled.current = true;
		Keyboard.dismiss();
		onRenameCancel();
	}, [onRenameCancel]);
	// An inline rename commits the way each platform's own lists do: Return, or
	// leaving the field. Android's back and VoiceOver's escape scrub cancel.
	const commitRename = useCallback(async () => {
		if (renameSettled.current) return;
		renameSettled.current = true;
		Keyboard.dismiss();
		const nextTitle = normalizeConversationTitle(renameTitle);
		// Left empty or unchanged, the worker keeps its name.
		if (!nextTitle || nextTitle === row.title) {
			onRenameCancel();
			return;
		}
		setRenameSaving(true);
		try {
			await onRename(nextTitle);
			haptics.success();
		} catch (cause) {
			// With no Cancel button, a field kept open on a failure would have no
			// way out, so the rename ends and says why.
			haptics.error();
			Alert.alert("Couldn't rename this worker", userFacingError(cause, "Please try again."));
		}
		// The board may have moved on to renaming another row meanwhile.
		if (renaming.current) onRenameCancel();
	}, [onRename, onRenameCancel, renameTitle, row.title]);
	useEffect(() => {
		if (!isRenaming) return;
		const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
			cancelRename();
			return true;
		});
		return () => subscription.remove();
	}, [cancelRename, isRenaming]);
	// No haptics on these presses: the pin's result and Archive's confirmation
	// each give their own, and opening a row is navigation.
	const renderRightActions = useCallback(
		() => (
			<WorkerRowActions
				title={row.title}
				pinned={Boolean(session.isPinned)}
				onSetPinned={(pinned) => {
					closeActionRailRef.current();
					void onSetPinned(pinned);
				}}
			/>
		),
		[onSetPinned, row.title, session.isPinned],
	);
	const openSession = useCallback(() => {
		router.push({
			pathname: "/session/[id]",
			// One shared from another organization opens in that organization.
			params: { id: session.id, projectId: session.projectId, hostId: sessionHostId(session) ?? hostId, ...(session.cloudShare ? { orgId: session.cloudShare.orgId } : {}) },
		});
	}, [router, session, hostId]);
	const shared = Boolean(session.cloudShare);
	// What a shared session lets this person do, as the desktop's access tag
	// says it: "Can watch", "Can write", "· via {team}". Nothing on an ended
	// one, which the desktop doesn't tag either.
	const access = session.cloudShare && session.isTerminated !== true ? session.cloudShare : undefined;

	const cloudRow = isCloudHost(sessionHostId(session) ?? hostId);
	// The PR page reads the worker's own host: its machine's daemon, or Orchestrator Cloud.
	// The pull request the pill names, not the first one listed: with #12
	// closed and #15 open, "Open PR" opens #15.
	const reviewRoute = pr ? reviewRouteForPR(session.id, pr.lead, sessionHostId(session) ?? hostId) : undefined;
	const terminated = session.isTerminated === true || session.status === "terminated";
	const contextActions = workerActionsDuring(workerContextActions({
		pinned: Boolean(session.isPinned),
		terminated,
		restorable: canRestore(session),
		// A live session whose agent has stopped: exited or crashed, but the AO
		// session around it is still intact, so resuming is the lighter fix.
		stopped: !terminated && (session.status === "exited" || session.status === "errored"),
		hasPr: Boolean(reviewRoute),
		cloud: cloudRow,
		shared,
		readable: !cloudRow && typeof session.unread === "boolean" && (session.unread || Boolean(session.replyAt)),
		unread: workerUnread(session),
	}), issue);

	const runAction = useCallback((id: WorkerActionId) => {
		switch (id) {
			case "open":
				return openSession();
			case "pin":
				return void onSetPinned(true);
			case "unpin":
				return void onSetPinned(false);
			case "markRead":
				return void onSetRead(true);
			case "markUnread":
				return void onSetRead(false);
			case "rename":
				setRenameTitle(row.title);
				return onRenameStart();
			case "resume":
				return onResume();
			case "restore":
				return onRestore();
			case "openPr":
				if (reviewRoute) openPage(reviewRoute);
				return;
			case "delete":
				return onDelete();
		}
	}, [onDelete, onRenameStart, onResume, onRestore, onSetPinned, onSetRead, openPage, reviewRoute, openSession, row.title]);

	return (
		<WorkerRowInteraction
			sessionId={rowKey ?? session.id}
			enabled={!isRenaming}
			activeSwipeId={activeSwipeId}
			rightActions={shared || blocked ? null : renderRightActions()}
			swipeable={!shared && !blocked}
			shellStyle={styles.shell}
			foregroundStyle={styles.foreground}
			rowStyle={styles.row}
			// No gesture hint: a screen reader reaches pin, rename and archive as
			// the row's actions, and announces that it has them.
			accessibilityLabel={workerRowAccessibilityLabel({
				title: row.title,
				project: row.project,
				indicator,
				displayStatus: session.displayStatus,
				statusLabel: visual.label,
				pr,
				machine: machine?.name,
				updated,
				unreachable: blocked,
				unread: workerUnread(session),
				preview,
			})}
			onPress={openSession}
			actions={contextActions}
			menuNote={workerMenuNote(issue)}
			onAction={runAction}
			onSwipeOpen={onSwipeOpen}
			onSwipeClose={onSwipeClose}
			onReady={(close) => { closeActionRailRef.current = close; }}
		>
			{isRenaming ? (
				<WorkerRowContents
					row={row}
					preview={preview}
					indicator={indicator}
					rowKey={rowKey}
					readState={session.unread}
					pr={pr}
					updated={updated}
					harness={session.harness}
					ownerLook={ownerLook}
					machine={machine}
					unreachable={blocked}
					still={Boolean(issue)}
					isRenaming
					renameTitle={renameTitle}
					renameSaving={renameSaving}
					onRenameTitleChange={setRenameTitle}
					onRenameCancel={cancelRename}
					onRenameCommit={() => void commitRename()}
					styles={styles}
					t={t}
				/>
			) : (
				<WorkerRowContents
					row={row}
					preview={preview}
					indicator={indicator}
					rowKey={rowKey}
					readState={session.unread}
					pr={pr}
					updated={updated}
					harness={session.harness}
					ownerLook={ownerLook}
					machine={machine}
					unreachable={blocked}
					still={Boolean(issue)}
					access={access}
					peopleSessionId={cloudRow ? session.id : undefined}
					styles={styles}
					t={t}
				/>
			)}
		</WorkerRowInteraction>
	);
},
	// Polls retain unchanged session objects. Bound handlers are stable too, but
	// must be compared so a changed connection never leaves stale actions behind.
	(prev, next) =>
		prev.updated === next.updated &&
		prev.rowKey === next.rowKey &&
		prev.projectName === next.projectName &&
		prev.ownerLook === next.ownerLook &&
		prev.hostId === next.hostId &&
		prev.machine?.name === next.machine?.name &&
		prev.machine?.appearance.symbol === next.machine?.appearance.symbol &&
		prev.issue === next.issue &&
		prev.isRenaming === next.isRenaming &&
		prev.activeSwipeId === next.activeSwipeId &&
		prev.session === next.session &&
		prev.onSwipeOpen === next.onSwipeOpen && prev.onSwipeClose === next.onSwipeClose &&
		prev.onRenameStart === next.onRenameStart && prev.onRenameCancel === next.onRenameCancel &&
		prev.onRename === next.onRename && prev.onSetPinned === next.onSetPinned && prev.onSetRead === next.onSetRead &&
		prev.onDelete === next.onDelete && prev.onResume === next.onResume && prev.onRestore === next.onRestore,
);

/** What a screen reader says for a worker's row, as the board says it. */
export function workerRowLabel(t: Theme, session: DashboardSession, projectName?: string, machine?: { name: string }, unreachable?: boolean): string {
	const row = workerRowPresentation(t, session, projectName);
	return workerRowAccessibilityLabel({
		title: row.title,
		project: row.project,
		indicator: workerRowIndicator(session),
		displayStatus: session.displayStatus,
		statusLabel: statusVisual(t, session.status).label,
		pr: workerRowPullRequest(session, () => undefined),
		machine: machine?.name,
		updated: relativeTime(boardOrderAt(session)),
		unreachable: unreachable ?? false,
		unread: workerUnread(session),
	});
}

/**
 * A worker's row as the board draws it, with nothing to swipe, rename or press:
 * for lists that pick a worker rather than open one.
 */
export function WorkerRowBody({ session, projectName, machine, unreachable, trailing, showAge = true }: {
	session: DashboardSession;
	projectName?: string;
	machine?: { name: string; appearance: MachineAppearance };
	unreachable?: boolean;
	trailing?: ReactNode;
	showAge?: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const row = workerRowPresentation(t, session, projectName);
	const pr = workerRowPullRequest(session, () => undefined);
	return (
		<WorkerRowContents
			row={row}
			indicator={workerRowIndicator(session)}
			readState={session.unread}
			pr={pr}
			updated={showAge ? relativeTime(boardOrderAt(session)) : ""}
			trailing={trailing}
			harness={session.harness}
			machine={machine}
			unreachable={unreachable}
			styles={styles}
			t={t}
		/>
	);
}

function WorkerRowContents({
	rowKey,
	row,
	preview = "",
	indicator,
	readState,
	pr,
	updated,
	trailing,
	harness,
	ownerLook,
	machine,
	unreachable = false,
	still = false,
	access,
	peopleSessionId,
	isRenaming = false,
	renameTitle = "",
	renameSaving = false,
	onRenameTitleChange,
	onRenameCancel,
	onRenameCommit,
	styles,
	t,
}: {
	rowKey?: string;
	row: ReturnType<typeof workerRowPresentation>;
	/** The chat's latest message on one line; it takes the place of "Standalone", which says less. */
	preview?: string;
	indicator: WorkerRowIndicator;
	/** The machine's read state: true while a reply waits, false once read, absent where none is kept (Cloud, older machines). */
	readState?: boolean;
	pr: WorkerRowPullRequest | null;
	updated: string;
	/** Takes the age's place at the title line's end, as a picked row's check. */
	trailing?: ReactNode;
	harness: DashboardSession["harness"];
	ownerLook?: string;
	machine?: { name: string; appearance: MachineAppearance };
	unreachable?: boolean;
	/** Nothing has confirmed the state lately, so a working mark rests. */
	still?: boolean;
	access?: { role?: "viewer" | "editor"; via?: string };
	/** A Cloud session's id: someone else in it shows as circles, as on the desktop's board. */
	peopleSessionId?: string;
	isRenaming?: boolean;
	renameTitle?: string;
	renameSaving?: boolean;
	onRenameTitleChange?(title: string): void;
	onRenameCancel?(): void;
	onRenameCommit?(): void;
	styles: ReturnType<typeof makeStyles>;
	t: Theme;
}) {
	// One quiet line under the title: project, then the pull request, and the
	// machine at its far end. The state is the lead mark's alone; the row's accessibility label
	// still says it in words.
	const unread = readState === true;
	// A read worker with nothing to ask of the person steps back, so the unread
	// ones stand out. A spinner, an alert or a pull request ready to merge keeps
	// its row at full strength.
	const quiet = readState === false && (indicator === null || indicator === "merged");
	const lead = (
		<View style={styles.lead}>
			{indicator === "working" && still ? <LatticeActiveContext.Provider value={false}><LatticeCometLoader color={t.textFaint} /></LatticeActiveContext.Provider>
			: indicator === "working" ? <LatticeCometLoader color={t.orange} />
			: indicator ? <WorkerMarkerIcon marker={indicator} t={t} />
			: <View testID="worker-status-ring" style={styles.ring} />}
		</View>
	);
	return (
		// The mark leads the title's line; the subtitle runs out to the row's edge
		// under it rather than indented under the title, so the line has room.
		<View style={[styles.stack, unreachable && styles.lastKnown]}>
			<View style={styles.line}>
				{/* The row's state at a glance, as the desktop sidebar draws it: the
				    lattice while the agent works, an icon only for what asks something
				    of the user, and a quiet ring for everything else. */}
				{indicator === "working" && rowKey ? <BoardRowScope rowKey={rowKey}>{lead}</BoardRowScope> : lead}
				<View style={styles.body}>
					{isRenaming ? (
						<View style={styles.titleEditor}>
							<TextInput
								autoFocus
								accessibilityLabel="Worker name"
								accessibilityHint="Saves when you press Return or leave the field."
								// VoiceOver's escape scrub backs out of the rename.
								onAccessibilityEscape={onRenameCancel}
								value={renameTitle}
								onChangeText={onRenameTitleChange}
								editable={!renameSaving}
								placeholder="Worker name"
								placeholderTextColor={t.textFaint}
								{...textSelectionColors(t)}
								maxLength={120}
								returnKeyType="done"
								onSubmitEditing={onRenameCommit}
								onBlur={onRenameCommit}
								style={styles.renameInput}
							/>
							{renameSaving ? <Spinner size={iconSize.md} accessibilityLabel="Saving worker name" /> : null}
							{/* At the line's end, where it sits before the age. */}
							{unread ? <View testID="worker-unread-dot" style={styles.unreadDot} /> : null}
						</View>
					) : (
						<View style={styles.titleLine}>
							<Text style={[styles.title, unread && styles.titleUnread, quiet && styles.titleQuiet, styles.shrink]} numberOfLines={1}>
								{row.title}
							</Text>
							{/* When it last changed, quiet at the line's end, as a mail list dates
							    its rows. The unread dot stays where a picker hides the time or
							    puts its check there. */}
							{trailing !== undefined ? (
								<View style={styles.age}>
									{unread ? <View testID="worker-unread-dot" style={styles.unreadDot} /> : null}
									{trailing}
								</View>
							) : updated || unread ? (
								<View testID="worker-age" style={styles.age}>
									{unread ? <View testID="worker-unread-dot" style={styles.unreadDot} /> : null}
									{updated ? <Text testID="worker-updated" style={[styles.updated, unread && styles.updatedUnread]} numberOfLines={1}>{updated}</Text> : null}
								</View>
							) : null}
						</View>
					)}
				</View>
			</View>
			<View style={styles.subtitle}>
				<AgentLogo harness={harness} size={12} />
				{ownerLook ? <OrchestratorFace look={ownerLook} size={14} /> : null}
				{/* Shrinks after the machine, before the pill. */}
				{preview && row.standalone ? null : <Text style={[styles.meta, styles.project]} numberOfLines={1}>{row.project}</Text>}
				{/* The pull request right after its project: number, glyph and colour. */}
				{pr ? <PullRequestPill pr={pr} t={t} styles={styles} /> : null}
				{preview ? <Text testID="worker-preview" style={[styles.meta, styles.preview]} numberOfLines={1}>{row.standalone || pr ? preview : `· ${preview}`}</Text> : null}
				{access ? <SharedAccessTag access={access} t={t} styles={styles} /> : null}
				{peopleSessionId ? <RowPeople sessionId={peopleSessionId} styles={styles} /> : null}
				{/* The machine, its glyph leading, at the line's far end, as the age
				    ends the title's line. */}
				{machine ? (
					// On a shared row it is always Cloud, a word: the access tag gives way instead.
					<View testID="worker-machine-identity" accessibilityLabel={`Machine ${machine.name}`} style={[styles.machineChip, preview ? styles.machineChipBesidePreview : null, access && styles.machineChipWhole]}>
						<MachineAvatar testID="machine-identity-symbol" appearance={machine.appearance} size={14} color={t.textTertiary} />
						<Text testID="machine-identity-name" style={[styles.meta, styles.shrink]} numberOfLines={1}>{machine.name}</Text>
					</View>
				) : null}
			</View>
		</View>
	);
}

/**
 * The desktop sidebar's marker icons. Each state has its own glyph, so colour is
 * never the only difference: a red alert needs you now, an orange alert is a
 * person's review next, a green pull request is ready to merge, and a merged
 * one sits a step below, dimmed.
 */
const MARKER_ICONS: Record<WorkerRowMarker, { name: "alert-circle" | "git-pull-request" | "git-merge"; tone: (t: Theme) => string; opacity: number }> = {
	attention: { name: "alert-circle", tone: (t) => t.red, opacity: 1 },
	review: { name: "alert-circle", tone: (t) => t.orange, opacity: 1 },
	ready: { name: "git-pull-request", tone: (t) => t.green, opacity: 1 },
	merged: { name: "git-merge", tone: (t) => t.purple, opacity: 0.7 },
};

/**
 * A marker that appears while the row is on screen pops in once, as on the
 * desktop; one already there when the row mounts does not.
 */
export function WorkerMarkerIcon({ marker, t }: { marker: WorkerRowMarker; t: Theme }) {
	const { name, tone, opacity } = MARKER_ICONS[marker];
	const [initialMarker, setInitialMarker] = useState<WorkerRowMarker | null>(marker);
	const icon = <Feather name={name} size={15} color={tone(t)} strokeWidth={2.25} />;
	if (initialMarker === marker) return <View testID="worker-status-marker" style={{ opacity }}>{icon}</View>;
	if (initialMarker !== null) setInitialMarker(null);
	return <MarkerPop key={marker} opacity={opacity}>{icon}</MarkerPop>;
}

function MarkerPop({ opacity, children }: { opacity: number; children: ReactNode }) {
	const reduceMotion = useReducedMotion();
	const scale = useSharedValue(reduceMotion ? 1 : 0.6);
	useEffect(() => {
		scale.value = reduceMotion ? 1 : withSpring(1, { damping: 9, stiffness: 260, mass: 0.6 });
	}, [reduceMotion, scale]);
	const popStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
	return <Animated.View testID="worker-status-marker" style={[{ opacity }, popStyle]}>{children}</Animated.View>;
}

/** `#1253`, or `#1253 +1` for a worker with more than one; null with none. */
export function pullRequestLabel(session: DashboardSession): string | null {
	return workerRowPullRequest(session)?.label ?? null;
}

/**
 * Who else is in a shared Cloud session, as circles: whoever is writing to its
 * agent wears the ring, with no name beside it to crowd the line.
 */
function RowPeople({ sessionId, styles }: { sessionId: string; styles: ReturnType<typeof makeStyles> }) {
	const participants = useSessionPeople(sessionId);
	const me = peopleViewer();
	if (!participants?.length) return null;
	return (
		<View style={styles.people}>
			<SessionPeopleStack people={participants} me={me} size={16} />
		</View>
	);
}

/**
 * On a session someone shared with this person, what they can do in it, as
 * its symbol alone: an eye to watch, a pencil to write. The words ("Can watch
 * · via Platform") are its accessibility label. Nothing until the role is
 * read, rather than a guess.
 */
function SharedAccessTag({ access, t, styles }: { access: { role?: "viewer" | "editor"; via?: string }; t: Theme; styles: ReturnType<typeof makeStyles> }) {
	const label = sharedAccessLabel(access);
	if (!label) return null;
	return (
		<View testID="worker-access-tag" accessible accessibilityLabel={label} style={[styles.pill, styles.accessTag]}>
			<AppSymbol name={access.role === "viewer" ? "canWatch" : "canWrite"} size={12} color={t.textTertiary} />
		</View>
	);
}

/**
 * The worker's live pull request as an icon-and-number pill, in its own
 * lifecycle's hue over the matching tint and glyph: open, draft, merged or
 * closed reads by colour and shape at a glance. The worker's state is the
 * lead mark's, so the two never disagree about the same thing. The `+N` for
 * its other pull requests takes their tone, not the lead's, so three merged
 * ones beside an open lead read purple rather than green.
 */
function PullRequestPill({ pr, t, styles }: { pr: WorkerRowPullRequest; t: Theme; styles: ReturnType<typeof makeStyles> }) {
	const color = toneColor(t, pr.tone);
	return (
		<View testID="worker-pr-pill" style={[styles.pill, { backgroundColor: statusTint(t, color) }]}>
			<Feather name={pr.glyph} size={iconSize.xs} color={color} />
			<Text style={[styles.pillText, { color }]} numberOfLines={1}>
				{pr.merging ? `#${pr.number} · Merging…` : `#${pr.number}`}
				{pr.more > 0 ? <Text style={pr.moreTone ? { color: toneColor(t, pr.moreTone) } : undefined}>{` +${pr.more}`}</Text> : null}
			</Text>
		</View>
	);
}

/** The tint that goes under a hue; a neutral surface for the grey states. */
function statusTint(t: Theme, color: string): string {
	if (color === t.green) return t.tintGreen;
	if (color === t.red) return t.tintRed;
	if (color === t.purple) return t.tintPurple;
	return t.bgElevated;
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		shell: {
			minHeight: 64,
			overflow: "hidden",
		},
		foreground: { backgroundColor: t.bgBase },
		row: {
			minHeight: 64,
			paddingLeft: space.lg,
			paddingRight: Platform.OS === "android" ? space.sm : space.lg,
			paddingVertical: space.md,
			justifyContent: "center",
		},
		stack: { gap: 4 },
		line: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
		// As tall as the title's line, so the dot or spinner sits level with it.
		lead: { alignSelf: "flex-start", width: 16, height: 22, alignItems: "center", justifyContent: "center" },
		// The desktop's quiet dot for a row with nothing to flag, so every title
		// still starts on the same column.
		ring: { width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.5, borderColor: t.textFaint },
		body: { flex: 1, minWidth: 0 },
		titleEditor: { minHeight: 22, flexDirection: "row", alignItems: "center", gap: space.xs },
		renameInput: { fontFamily: "DMSans_500Medium", flex: 1, minWidth: 0, minHeight: 22, paddingHorizontal: space.none, paddingVertical: space.none, borderWidth: 0, backgroundColor: "transparent", color: t.textPrimary, fontSize: 16, lineHeight: 22, fontWeight: "500", letterSpacing: -0.15, includeFontPadding: false, textAlignVertical: "center" },
		titleLine: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
		// The age (or a picker's check), and the unread dot before it, at the title line's end.
		age: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0, marginLeft: "auto", alignSelf: "center" },
		unreadDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: t.textPrimary },
		updated: { fontFamily: "DMSans_400Regular", flexShrink: 0, color: t.textFaint, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontVariant: ["tabular-nums"] },
		title: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: 16, lineHeight: 22, fontWeight: "500", letterSpacing: -0.15 },
		titleUnread: { fontFamily: "DMSans_600SemiBold", fontWeight: "600" },
		titleQuiet: { fontFamily: "DMSans_400Regular", fontWeight: "400", color: t.textSecondary },
		updatedUnread: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary },
		subtitle: { flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0, overflow: "hidden" },
		meta: { fontFamily: "DMSans_400Regular", flexShrink: 0, color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, fontVariant: ["tabular-nums"] },
		machineChip: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 4, flexShrink: 1000, minWidth: 72, marginLeft: "auto", paddingLeft: space.sm },
		machineChipWhole: { flexShrink: 0 },
		machineChipBesidePreview: { flexShrink: 0, minWidth: 0, maxWidth: "35%" },
		project: { flexShrink: 1, minWidth: 0 },
		// Gives way before the project and the machine: it is the longest and the least exact.
		preview: { flexShrink: 1000, minWidth: 0 },
		shrink: { flexShrink: 1 },
		pill: { flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0, height: 20, paddingHorizontal: 7, borderRadius: 10 },
		// Quiet, as the desktop's muted pill; a square of its height around the symbol.
		accessTag: { backgroundColor: t.bgElevated, width: 20, paddingHorizontal: 0, justifyContent: "center" },
		people: { flexDirection: "row", alignItems: "center", flexShrink: 0 },
		pillText: { fontFamily: "DMSans_500Medium", fontSize: 12, lineHeight: 15, fontWeight: "500", fontVariant: ["tabular-nums"] },
		// A row whose machine can't be reached shows the last thing heard, so it
		// must not read as live: the spinner and status stay, at a lower voice.
		lastKnown: { opacity: 0.5 },
	});
