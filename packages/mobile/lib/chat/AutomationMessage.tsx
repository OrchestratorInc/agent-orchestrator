/**
 * AO's automation messages and worker reports, each drawn as what it is, the
 * way the desktop chat draws them:
 *
 * - What the user did through AO (file feedback, a diff selection, a git button,
 *   browser annotations) is the user's own bubble: their words under a chip
 *   naming what they pointed at.
 * - What GitHub reported on a PR is one right-aligned line per PR, however many
 *   messages it came in, that opens onto the detail when there is any.
 * - AO's own notices are one quiet line.
 * - A worker's report is a quiet row (agent, task, state, headline, time) that
 *   opens to the full text.
 *
 * Text that matches none of them keeps the generic card.
 */

import { router } from "expo-router";
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent, type StyleProp, type TextStyle } from "react-native";
import { scmUserAvatarUrl } from "../../../product-ui/src/scm-avatar";
import { AccountAvatar } from "../AccountAvatar";
import { AgentLogo } from "../AgentLogo";
import { AppSymbol } from "../AppSymbol";
import type { DashboardSession } from "../api";
import { CLOUD_HOST_ID } from "../cloud/mapping";
import type { ServerConfig } from "../config";
import { haptics } from "../haptics";
import { sessionHostId } from "../hostedRows";
import { Feather, type FeatherIconName } from "../icons";
import { openGitHub } from "../openGitHub";
import { useOrchestratorSessions, useWorkerOwners } from "../orchestrator/useWorkerOwners";
import { useAppSelector } from "../store";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, iconSize, prose, radius, space, type } from "../tokens";
import { useFilesNavigation } from "../files/navigation";
import { userMessageSurfaceStyle } from "./chatChrome";
import { ChatMarkdown } from "./ChatMarkdown";
import { useCloudChat } from "./cloudRenderSource";
import { githubSegments, type GitHubSegment } from "./githubHtml";
import { formatReplyTime } from "./replyTime";
import { readSession, sessionReadKey } from "./sessionLookup";
import {
	artifactEntry,
	artifactLink,
	automationOf,
	forgeURL,
	GIT_ACTION_LABELS,
	inlineRuns,
	isBotLogin,
	loginName,
	NOTICE_LABELS,
	pullRequestEventSummary,
	pullRequestFeedbackSummary,
	reportBlocks,
	safeLink,
	safeMarkdown,
	sessionLink,
	splitArtifacts,
	splitHeadline,
	workerUpdatesOf,
	type Automation,
	type BrowserFeedback,
	type FailedCheck,
	type FileFeedback,
	type GitAction,
	type PullRequestFeedbackSummary,
	type PullRequestState,
	type ReviewComment,
	type WorkerUpdate,
} from "./automationMessages";
import { OrchestratorBubble } from "./OrchestratorBubble";
import type { ConversationItem, ConversationMessage, SenderHost } from "./types";

/** `HH:MM` in the device's zone, written by hand: Hermes' Intl is partial. */
export function clockTime(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Keys of each worker's newest report; an older "needs you" has been overtaken. */
export const LatestWorkerUpdates = createContext<ReadonlySet<string> | null>(null);

/* -------------------------------------------------------------------------- */
/* entry points                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A non-human user message: a worker's report or message, an automation drawn
 * as what it is, or `fallback` when AO cannot tell what it is.
 */
export function OriginMessageView({ message, fallback }: { message: ConversationItem; fallback: ReactNode }) {
	const updates = workerUpdatesOf(message);
	if (updates.length > 0) {
		// A direct message (no state) reads as prose from that agent; reports are quiet rows.
		if (updates.length === 1 && !updates[0]!.state) return <FromAgent update={updates[0]!} />;
		return <WorkerUpdateRows updates={updates} />;
	}
	const automation = automationOf(message);
	if (!automation) return <>{fallback}</>;
	return <AutomationView automation={automation} createdAt={message.createdAt} />;
}

/** An automation drawn as what it is: a notice line, a PR's event, or the user's own action. */
export function AutomationView({ automation, createdAt }: { automation: Automation; createdAt: string }) {
	if (automation.kind === "notice") return <NoticeLine label={NOTICE_LABELS[automation.notice]} />;
	if ("pr" in automation) return <PullRequestLine summary={pullRequestEventSummary(automation, createdAt)} />;
	return <YourAction action={automation} />;
}

/* -------------------------------------------------------------------------- */
/* worker reports                                                              */
/* -------------------------------------------------------------------------- */

const STATES: Record<string, { label: string; attention?: boolean }> = {
	needs_input: { label: "needs you", attention: true },
	stuck: { label: "stuck", attention: true },
	done: { label: "done" },
};

const BARE_SESSION_LINK = /<?(ao:\/\/sessions\/[^\s<>()*`|'"「」『』（）。，、！？；：…]*[^\s<>()*`|'"「」『』（）。，、！？；：…_~.,;:!?])>?/g;

type WorkerDirectory = { sessions: ReadonlyMap<string, DashboardSession>; config: ServerConfig | null; hostId?: string };
const WorkerSessions = createContext<WorkerDirectory | null>(null);

// What a row reads from a session; a poll that changes nothing here changes no row.
const directoryEntry = (session: DashboardSession) =>
	[session.id, session.projectId, session.harness ?? "", session.displayName ?? "", session.kind ?? "", sessionHostId(session) ?? ""].join("\u0000");

/**
 * The sessions and pairing the worker rows read, taken from the store once for
 * the whole timeline. The store changes on every poll, notification and
 * connection tick; reading it here, and handing rows a value that only changes
 * when something they show changes, keeps settled rows from redrawing.
 */
export function WorkerSessionsProvider({ children }: { children: ReactNode }) {
	const sessions = useAppSelector((state) => state.sessions);
	const machine = useAppSelector((state) => state.config);
	const cloud = useCloudChat();
	const config = cloud ? null : machine;
	const hostId = cloud ? CLOUD_HOST_ID : machine?.hostId;
	const signature = sessions.map(directoryEntry).join("\n");
	// Keyed on the signature, not the array: a poll returns a new array with the same sessions.
	const directory = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [signature]);
	const value = useMemo(() => ({ sessions: directory, config, hostId }), [directory, config, hostId]);
	return <WorkerSessions.Provider value={value}>{children}</WorkerSessions.Provider>;
}

function useWorkerDirectory(): WorkerDirectory {
	const directory = useContext(WorkerSessions);
	if (!directory) throw new Error("Worker rows render inside a WorkerSessionsProvider");
	return directory;
}

/** The agent this chat runs, the logo a worker gets when its own session cannot be read. */
export const ConversationHarness = createContext<string | undefined>(undefined);


/**
 * The worker's session: from the live board, or read once from the daemon when the
 * board leaves it out (a daemon that pages its archive omits finished workers,
 * and those are most of the workers that report).
 */
export function useSession(sessionId: string | undefined): DashboardSession | undefined {
	const { sessions, config } = useWorkerDirectory();
	const live = sessionId ? sessions.get(sessionId) : undefined;
	const key = config && sessionId && !live ? sessionReadKey(config, sessionId) : undefined;
	const [read, setRead] = useState<{ key: string; session: DashboardSession | null }>();
	useEffect(() => {
		if (!key || !config || !sessionId) return;
		let current = true;
		void readSession(config, sessionId).then((session) => { if (current) setRead({ key, session }); });
		return () => { current = false; };
	}, [config, key, sessionId]);
	return live ?? (read && read.key === key ? read.session ?? undefined : undefined);
}

/** The worker's harness mark; until its session is read, or if it cannot be, the chat's own agent. */
export function WorkerLogo({ session, harness }: { session: DashboardSession | undefined; harness?: string }) {
	const fallback = useContext(ConversationHarness);
	return <AgentLogo harness={session?.harness || harness || fallback} size={16} />;
}

export function useOpenSession(update: Pick<WorkerUpdate, "sessionId" | "projectId">) {
	const { hostId } = useWorkerDirectory();
	const session = useSession(update.sessionId);
	const projectId = update.projectId ?? session?.projectId;
	if (!update.sessionId || !projectId) return undefined;
	const id = update.sessionId;
	return () => {
		haptics.tap();
		router.push({ pathname: "/session/[id]", params: { id, projectId, hostId: (session && sessionHostId(session)) ?? hostId } });
	};
}

/**
 * Opens a link in text an agent or a reviewer wrote, when `safeLink` allows it: a
 * session's chat for `ao://sessions/…`, the in-app browser for a forge page.
 */
function useOpenSafeLink() {
	const { hostId, sessions } = useWorkerDirectory();
	return (href: string) => {
		const target = safeLink(href);
		if (!target) return;
		haptics.tap();
		if (target.kind === "web") {
			void openGitHub(target.href);
			return;
		}
		const session = sessions.get(target.sessionId);
		router.push({ pathname: "/session/[id]", params: { id: target.sessionId, projectId: target.projectId, hostId: (session && sessionHostId(session)) ?? hostId } });
	};
}

/** One line of a report: its links, code and emphasis drawn, only safe links live. */
function ReportInline({ text, style }: { text: string; style: StyleProp<TextStyle> }) {
	const styles = useThemedStyles(makeStyles);
	const openSafeLink = useOpenSafeLink();
	const { sessions } = useWorkerDirectory();
	return (
		<Text style={style}>
			{inlineRuns(text).map((run, index) => {
				const target = run.href ? safeLink(run.href) : undefined;
				if (target) {
					// A label that is not its own URL could name any page; the host says where it goes.
					const host = target.kind === "web" && run.text !== run.href ? <Text style={styles.linkHost}>{` (${target.host})`}</Text> : null;
					// A bare session link reads as the session it names, never as its address.
					const label = target.kind === "session" && run.text === run.href ? sessions.get(target.sessionId)?.displayName || "a session" : run.text;
					return <Text key={index}><Text accessibilityRole="link" onPress={() => openSafeLink(run.href!)} suppressHighlighting style={styles.link}>{label}</Text>{host}</Text>;
				}
				if (run.code) return <Text key={index} style={styles.inlineCode}>{run.text}</Text>;
				if (run.strong) return <ReportInline key={index} text={run.text} style={styles.strong} />;
				return run.text;
			})}
		</Text>
	);
}

/** A report's prose at the row's quiet size: headings, list items and code fences drawn as blocks. */
function ReportText({ text, style }: { text: string; style: StyleProp<TextStyle> }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.reportBlocks}>
			{reportBlocks(text).map((block, index) => {
				switch (block.kind) {
					case "heading":
						return <ReportInline key={index} text={block.text} style={[style, styles.strong]} />;
					case "item":
						return (
							<View key={index} style={styles.reportItem}>
								<Text style={[style, styles.reportMarker]}>{block.marker}</Text>
								<View style={styles.shrink}><ReportInline text={block.text} style={style} /></View>
							</View>
						);
					case "code":
						return (
							<ScrollView key={index} horizontal style={styles.reportCode}>
								<Text selectable style={styles.logText}>{block.text}</Text>
							</ScrollView>
						);
					default:
						return <ReportInline key={index} text={block.text} style={style} />;
				}
			})}
		</View>
	);
}

export function WorkerUpdateRows({ updates }: { updates: readonly WorkerUpdate[] }) {
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.updates}>{updates.map((update) => <WorkerUpdateRow key={update.key} update={update} />)}</View>;
}

/**
 * One worker report, a quiet row like the desktop's. Tapping anywhere on it opens
 * the full report beneath, with its links live and a way into the worker's chat;
 * its artifacts open in a viewer.
 */
const WorkerUpdateRow = memo(function WorkerUpdateRow({ update }: { update: WorkerUpdate }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [open, setOpen] = useState(false);
	const session = useSession(update.sessionId);
	const openSession = useOpenSession(update);
	const latest = useContext(LatestWorkerUpdates);
	const { text, artifacts } = splitArtifacts(update.body);
	const { sessions } = useWorkerDirectory();
	const split = splitHeadline(text);
	const headline = split.headline.replace(BARE_SESSION_LINK, (_match, href: string) => {
		const target = sessionLink(href);
		return (target ? sessions.get(target.sessionId)?.displayName : artifactLink(href)?.path.split("/").pop()) || "a session";
	});
	const detail = split.detail;
	const state = update.state ? STATES[update.state] : undefined;
	const attention = state?.attention && (!latest || latest.has(update.key));
	// An older report names its sender only by session id; the session supplies its title.
	const name = update.name === update.sessionId ? session?.displayName || update.name : update.name;
	// The headline is a cut of the report. A short first line is cut off whole, so
	// opened, the rest follows it; a first sentence is not, so opened, the report
	// replaces it rather than repeating it.
	const sentence = detail === text;
	const more = detail && detail !== headline ? detail : "";
	return (
		<View testID="worker-update">
			<Pressable
				accessibilityRole="button"
				accessibilityState={{ expanded: open }}
				accessibilityLabel={[name, state?.label, headline].filter(Boolean).join(", ")}
				onPress={() => { haptics.tap(); setOpen((value) => !value); }}
				style={({ pressed }) => [styles.updateRow, pressed && styles.pressed]}
			>
				<View style={styles.updateTop}>
					<View style={styles.lead}><WorkerLogo session={session} /></View>
					<Text numberOfLines={1} style={styles.updateName}>{name}</Text>
					{state ? <Text style={[styles.updateState, attention && styles.updateAttention]}>{state.label}</Text> : null}
					<View style={styles.spacer} />
					<Text style={styles.time}>{clockTime(update.createdAt)}</Text>
					<AppSymbol name={open ? "chevronDown" : "chevronForward"} size={iconSize.xs} color={t.textFaint} weight="semibold" />
				</View>
				{headline && !(open && sentence && more) ? <Text numberOfLines={open ? undefined : 2} style={styles.updateHeadline}>{headline}</Text> : null}
			</Pressable>
			{artifacts.map((path) => <ArtifactLine key={path} path={path} update={update} hostId={session ? sessionHostId(session) : undefined} />)}
			{open ? (
				<View style={styles.opened}>
					{/* Muted and small, as the desktop opens it: the row stays a quiet aside. */}
					{more ? <ReportText text={more} style={styles.updateDetail} /> : null}
					{openSession ? (
						<Pressable accessibilityRole="button" hitSlop={8} onPress={openSession} style={({ pressed }) => [styles.openChat, pressed && styles.pressed]}>
							<Text style={styles.openChatText}>Open chat</Text>
							<AppSymbol name="chevronForward" size={iconSize.xs} color={t.textSecondary} weight="semibold" />
						</Pressable>
					) : null}
				</View>
			) : null}
		</View>
	);
});

/** A file the report attached, opened in the artifact viewer when it sits in the worker's artifact folder. */
function ArtifactLine({ path, update, hostId }: { path: string; update: WorkerUpdate; hostId?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const directory = useWorkerDirectory();
	const entry = artifactEntry(path, update.sessionId);
	const name = path.split("/").at(-1);
	const content = (
		<>
			<Feather name="file-text" size={12} color={t.textTertiary} />
			<Text numberOfLines={1} style={[styles.artifactName, entry ? styles.artifactLink : undefined]}>{name}</Text>
		</>
	);
	if (!entry || !update.sessionId) return <View style={styles.artifact}>{content}</View>;
	const sessionId = update.sessionId;
	return (
		<Pressable
			accessibilityRole="link"
			accessibilityLabel={`Open ${name}`}
			onPress={() => { haptics.tap(); router.push({ pathname: "/artifact/[sessionId]", params: { sessionId, path: entry, hostId: hostId ?? directory.hostId } }); }}
			style={({ pressed }) => [styles.artifact, pressed && styles.pressed]}
		>
			{content}
		</Pressable>
	);
}

/** The name and look of the V2 orchestrator that sent something, when the app shows it as one. */
function useOrchestratorSender(session: DashboardSession | undefined, sessionId: string | undefined) {
	const { hostId } = useWorkerDirectory();
	const orchestratorOf = useOrchestratorSessions();
	return orchestratorOf((session && sessionHostId(session)) ?? hostId ?? "", sessionId);
}

/** The task an orchestrator opened this worker's chat with, as its message. `children`, the user's bubble, stays for any other sender. */
export function OpeningBrief({ message, text, note, children }: { message: ConversationMessage; text: string; note?: string; children: ReactNode }) {
	const session = useSession(message.senderSessionId);
	const open = useOpenSession({ sessionId: message.senderSessionId, projectId: message.senderProjectId });
	const orchestrator = useOrchestratorSender(session, message.senderSessionId);
	if (!orchestrator) return <>{children}</>;
	return (
		<OrchestratorBubble testID="opening-brief" {...orchestrator} note={note ?? formatReplyTime(message.createdAt)} onOpen={open}>
			<Folded><ChatMarkdown text={safeMarkdown(text)} fitsText /></Folded>
		</OrchestratorBubble>
	);
}

/** In a worker's chat, a message another agent sent it: who, when, and what it said. */
function FromAgent({ update }: { update: WorkerUpdate }) {
	const styles = useThemedStyles(makeStyles);
	const session = useSession(update.sessionId);
	const openSession = useOpenSession(update);
	const orchestrator = useOrchestratorSender(session, update.sessionId);
	if (orchestrator) {
		return (
			<OrchestratorBubble testID="agent-message" {...orchestrator} note={formatReplyTime(update.createdAt)} onOpen={openSession}>
				<Folded><ChatMarkdown text={safeMarkdown(update.body)} fitsText /></Folded>
			</OrchestratorBubble>
		);
	}
	const name = session?.kind === "orchestrator" ? "Orchestrator" : session?.displayName || update.name;
	return (
		<View style={styles.event} testID="agent-message">
			<View style={styles.lead}><WorkerLogo session={session} /></View>
			<View style={styles.eventBody}>
				<View style={styles.eventHeading}>
					<Text numberOfLines={1} onPress={openSession} suppressHighlighting style={[styles.headingText, styles.strong]}>{name}</Text>
					<Text style={styles.time}>{clockTime(update.createdAt)}</Text>
				</View>
				<Folded><ChatMarkdown text={safeMarkdown(update.body)} /></Folded>
			</View>
		</View>
	);
}

/**
 * What a session on another of the user's machines sent here, named by that
 * machine's host id: its orchestrator's face and name (a worker's is its
 * orchestrator's face), with the machine's current name, opening it there.
 * A machine this phone is not paired with keeps `fallback`.
 */
export function HostSenderMessage({ sender, body, createdAt, fallback }: { sender: SenderHost; body: string; createdAt: string; fallback: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	const hostName = useAppSelector((state) => state.hostStates.find((host) => host.hostId === sender.hostId)?.name);
	const session = useAppSelector((state) => state.allSessions.find((entry) => entry.hostId === sender.hostId && entry.id === sender.sessionId));
	const orchestratorOf = useOrchestratorSessions();
	const ownerOf = useWorkerOwners(sender.hostId);
	if (hostName === undefined) return <>{fallback}</>;
	const projectId = sender.projectId || session?.projectId;
	const open = () => {
		haptics.tap();
		router.push({ pathname: "/session/[id]", params: { id: sender.sessionId, hostId: sender.hostId, ...(projectId ? { projectId } : {}) } });
	};
	const orchestrator = orchestratorOf(sender.hostId, sender.sessionId);
	const face = orchestrator ?? (session ? ownerOf(session) : undefined);
	const name = orchestrator?.name || session?.displayName || sender.sessionId;
	const place = [hostName, formatReplyTime(createdAt)].filter(Boolean).join(" · ");
	if (face) {
		return (
			<OrchestratorBubble testID="agent-message" look={face.look} name={name} note={place} onOpen={open}>
				<Folded><ChatMarkdown text={safeMarkdown(body)} fitsText /></Folded>
			</OrchestratorBubble>
		);
	}
	return (
		<View style={styles.event} testID="agent-message">
			<View style={styles.lead}><WorkerLogo session={session} /></View>
			<View style={styles.eventBody}>
				<View style={styles.eventHeading}>
					<Text numberOfLines={1} onPress={open} suppressHighlighting style={[styles.headingText, styles.strong]}>{name}</Text>
					<Text numberOfLines={1} style={styles.time}>{[hostName, clockTime(createdAt)].filter(Boolean).join(" · ")}</Text>
				</View>
				<Folded><ChatMarkdown text={safeMarkdown(body)} /></Folded>
			</View>
		</View>
	);
}

/* -------------------------------------------------------------------------- */
/* pull request events                                                         */
/* -------------------------------------------------------------------------- */

function openForge(url: string | undefined) {
	const href = forgeURL(url);
	if (!href) return undefined;
	return () => { haptics.tap(); void openGitHub(href); };
}

type LineLabel = { icon: FeatherIconName; tone: "green" | "purple" | "red" | "amber" | "textSecondary"; strong: string; join: string };

// `<strong> <join> #12`.
const STATE_LABELS: Record<PullRequestState, LineLabel> = {
	ciPassed: { icon: "check-circle", tone: "green", strong: "CI passed", join: "on" },
	noChecks: { icon: "minus-circle", tone: "textSecondary", strong: "No CI checks ran", join: "on" },
	approved: { icon: "check-circle", tone: "green", strong: "Review approved", join: "on" },
	readyToMerge: { icon: "git-pull-request", tone: "green", strong: "Ready to merge", join: "" },
	newCommits: { icon: "git-commit", tone: "textSecondary", strong: "New commits", join: "on" },
	merged: { icon: "git-merge", tone: "purple", strong: "Merged", join: "" },
	closed: { icon: "git-pull-request-closed", tone: "red", strong: "Closed without merging", join: "" },
	superseded: { icon: "refresh-cw", tone: "textSecondary", strong: "Watched commit replaced", join: "on" },
};
const CI_FAILING: LineLabel = { icon: "x-circle", tone: "red", strong: "CI failing", join: "on" };
const MERGE_CONFLICTS: LineLabel = { icon: "x-circle", tone: "red", strong: "Merge conflicts", join: "on" };
const CHANGES_REQUESTED: LineLabel = { icon: "git-pull-request", tone: "amber", strong: "Changes requested", join: "on" };

function lineLabel({ last }: PullRequestFeedbackSummary): LineLabel {
	if (last.kind === "pullRequestUpdate") return STATE_LABELS[last.state];
	return last.kind === "mergeConflict" ? MERGE_CONFLICTS : last.kind === "changesRequested" ? CHANGES_REQUESTED : CI_FAILING;
}

/**
 * A reviewer's picture on the PR's forge; their initial until it loads, or when
 * there is none. On GitHub, `github.com/<login>.png`, as the desktop draws it:
 * it redirects to a bot's or organization's own picture, where
 * `avatars.githubusercontent.com/<login>` answers with the default one.
 */
function reviewerAvatarUrl(author: string, prUrl?: string): string | undefined {
	const url = forgeURL(prUrl);
	const login = loginName(author);
	if (url && new URL(url).hostname === "gitlab.com") return scmUserAvatarUrl("gitlab", url, login);
	// GitHub Actions has no profile picture under its login.
	if (login === "github-actions") return "https://avatars.githubusercontent.com/in/15368?s=64&v=4";
	return /^[A-Za-z0-9-]+$/.test(login) ? `https://github.com/${login}.png?size=64` : undefined;
}

function ReviewerAvatar({ author, prUrl, size }: { author: string; prUrl?: string; size: number }) {
	const login = loginName(author);
	return <AccountAvatar account={{ name: login, email: author, avatarUrl: reviewerAvatarUrl(author, prUrl) }} size={size} />;
}

export const SharedChat = createContext(false);

const SHOWN_AVATARS = 3;
const AVATAR = 16;

/**
 * What AO reported of a PR as one right-aligned line, as the desktop draws it:
 * "3 comments from [avatars] coderabbitai on #9120". While the agent is busy,
 * AO holds it until its turn ends, and the line says so; once sent, it shows
 * when the feedback came in. Tapping it opens every review and comment, file by
 * file, then the failing checks and the agent's notes. `messages` are the PR's
 * nudges that came in back to back; `queued` means the agent has not been sent
 * them yet.
 */
export function PullRequestFeedbackLine({ messages, queued }: { messages: readonly ConversationItem[]; queued?: boolean }) {
	const summary = pullRequestFeedbackSummary(messages);
	return summary ? <PullRequestLine summary={summary} queued={queued} /> : null;
}

function PullRequestLine({ summary, queued }: { summary: PullRequestFeedbackSummary; queued?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [open, setOpen] = useState(false);
	// Where the PR part and the time part sit: when the time wraps onto its own
	// line, the dot that separates them would lead that line.
	const [rows, setRows] = useState<{ pr?: number; state?: number }>({});
	const placeRow = (part: "pr" | "state") => (event: LayoutChangeEvent) => {
		const y = Math.round(event.nativeEvent.layout.y);
		setRows((current) => current[part] === y ? current : { ...current, [part]: y });
	};
	const wrapped = rows.pr !== undefined && rows.state !== undefined && rows.state > rows.pr;
	const { pr, at, comments, checks, reviews, notes } = summary;
	const hasDetails = comments.length + checks.length + reviews.length + notes.length > 0;
	const commentCount = `${summary.commentCount} ${summary.commentCount === 1 ? "comment" : "comments"}`;
	const checkCount = `${summary.checkCount} failing ${summary.checkCount === 1 ? "check" : "checks"}`;
	const counted = summary.commentCount > 0;
	const people = counted ? summary.authors : summary.approvers.length > 0 ? summary.approvers : summary.reviewers;
	const pictured = people.filter(Boolean);
	const names = people.length > 2 ? `${people.length} reviewers` : people.map((login) => login ? loginName(login) : "Built-in reviewer").join(" and ");
	const more = pictured.length - SHOWN_AVATARS;
	const verb = counted ? "" : summary.approvers.length > 0 ? "approved" : "requested changes";
	const plain = !counted && summary.checkCount === 0 && people.length === 0 ? lineLabel(summary) : undefined;
	// A review's verb already leads to the number, except where the checks come between.
	const join = plain ? plain.join : verb === "approved" ? "" : "on";
	// Written as the chat writes a reply's time, so the line reads with the rows around it.
	const shared = useContext(SharedChat);
	const state = queued ? (shared ? "after this turn" : "Queued") : formatReplyTime(at);
	const openPR = openForge(pr.url);
	const label = [
		plain ? plain.strong : counted ? [commentCount, names && `from ${names}`].filter(Boolean).join(" ") : names && `${names} ${verb}`,
		summary.checkCount > 0 ? checkCount : "",
	].filter(Boolean).join(" and ") + ` ${join ? `${join} ` : ""}#${pr.number}, ${state}`;
	return (
		<View testID="pull-request-feedback">
			<Pressable
				accessibilityRole={hasDetails ? "button" : "text"}
				accessibilityState={hasDetails ? { expanded: open } : undefined}
				accessibilityLabel={label}
				// The row reads as one control, so the PR link inside it is an action.
				accessibilityActions={openPR ? [{ name: "openPullRequest", label: "Open pull request" }] : undefined}
				onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "openPullRequest") openPR?.(); }}
				onPress={hasDetails ? () => { haptics.tap(); setOpen((value) => !value); } : undefined}
				style={({ pressed }) => [styles.feedbackLine, pressed && hasDetails && styles.pressed]}
			>
				{/* Parts wrap whole, right-aligned, when the line is wider than the phone. */}
				{plain ? (
					<View style={styles.feedbackPart}>
						<Feather name={plain.icon} size={13} color={t[plain.tone]} />
						<Text style={[styles.feedbackText, styles.strong]}>{plain.strong}</Text>
					</View>
				) : null}
				{counted || people.length > 0 ? (
					<View style={styles.feedbackPart}>
						{counted ? <Text style={styles.feedbackText}><Text style={styles.strong}>{commentCount}</Text>{people.length > 0 ? " from" : ""}</Text> : null}
						{pictured.length > 0 ? (
							<View style={styles.avatars}>
								{pictured.slice(0, SHOWN_AVATARS).map((author) => <ReviewerAvatar key={author} author={author} prUrl={pr.url} size={AVATAR} />)}
								{more > 0 ? <View style={styles.moreAvatars}><Text allowFontScaling={false} style={styles.moreAvatarsText}>+{more}</Text></View> : null}
							</View>
						) : null}
						{names ? <Text numberOfLines={1} style={[styles.feedbackText, styles.strong, styles.shrink]}>{names}</Text> : null}
						{verb ? <Text style={styles.feedbackText}>{verb}</Text> : null}
					</View>
				) : null}
				{summary.checkCount > 0 ? (
					<View style={styles.feedbackPart}>
						{counted || people.length > 0 ? <Text style={styles.feedbackText}>and</Text> : null}
						<Feather name="x-circle" size={13} color={t.red} />
						<Text style={[styles.feedbackText, styles.strong]}>{checkCount}</Text>
					</View>
				) : null}
				<View style={styles.feedbackPart} onLayout={placeRow("pr")}>
					{join ? <Text style={styles.feedbackText}>{join}</Text> : null}
					<Feather name="git-pull-request" size={13} color={t.textSecondary} />
					<Text onPress={openPR} suppressHighlighting style={[styles.feedbackText, styles.strong]}>#{pr.number}</Text>
				</View>
				<View style={styles.feedbackPart} onLayout={placeRow("state")}>
					{/* Faded, not removed, when wrapped: the part keeps its width, so the line cannot flip back and forth. */}
					<Text style={[styles.feedbackFaint, wrapped && styles.hidden]}>·</Text>
					<Text style={[styles.feedbackText, !queued && styles.tabular]}>{state}</Text>
					{hasDetails ? <AppSymbol name={open ? "chevronDown" : "chevronForward"} size={iconSize.xs} color={t.textFaint} weight="semibold" /> : null}
				</View>
			</Pressable>
			{open && hasDetails ? (
				// One surface under the line: a review or comment per row, then the failing checks, then the notes.
				<View style={styles.feedbackSurface}>
					{[...reviews, ...comments].map((comment, index) => <FeedbackComment key={comment.key} comment={comment} prUrl={pr.url} first={index === 0} />)}
					{checks.length > 0 ? (
						<View style={[styles.feedbackChecks, reviews.length + comments.length > 0 && styles.feedbackDivider]}>
							{checks.map((check, index) => <FailedCheckLine key={index} check={check} />)}
						</View>
					) : null}
					{notes.length > 0 ? (
						<View style={[styles.feedbackChecks, reviews.length + comments.length + checks.length > 0 && styles.feedbackDivider]}>
							<Text style={styles.feedbackText}>Agent's note</Text>
							{notes.map((note) => <Text key={note} selectable style={styles.feedbackNote}>{note}</Text>)}
						</View>
					) : null}
				</View>
			) : null}
		</View>
	);
}

/**
 * One comment under the feedback line. Its file label opens where it points: the
 * file at its line in this session's Files, else the PR's changed files on the forge.
 */
function FeedbackComment({ comment, prUrl, first }: { comment: ReviewComment; prUrl?: string; first: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const files = useFilesNavigation();
	const pr = forgeURL(prUrl);
	const changes = comment.path && pr ? `${pr.replace(/\/+$/, "")}/${new URL(pr).hostname === "gitlab.com" ? "diffs" : "files"}` : undefined;
	const where = comment.path ? `${comment.path.slice(comment.path.lastIndexOf("/") + 1)}${comment.line ? `:${comment.line}` : ""}` : undefined;
	const path = comment.path;
	const open = path && files
		? () => { haptics.tap(); files.openFile(path, undefined, comment.line); }
		: changes
			? () => { haptics.tap(); void openGitHub(changes); }
			: undefined;
	return (
		<View testID="pull-request-feedback-comment" style={[styles.feedbackComment, !first && styles.feedbackDivider]}>
			<View style={styles.chipRow}>
				{comment.author ? <ReviewerAvatar author={comment.author} prUrl={prUrl} size={AVATAR} /> : null}
				<Text numberOfLines={1} style={[styles.feedbackText, styles.strong]}>{comment.author ? loginName(comment.author) : "Built-in reviewer"}</Text>
				{isBotLogin(comment.author) ? <Text style={styles.feedbackFaint}>bot</Text> : null}
				{where ? (
					<>
						<Text style={styles.feedbackFaint}>·</Text>
						{open ? (
							<Pressable accessibilityRole="button" accessibilityLabel={`Open ${comment.path}`} hitSlop={8} onPress={open} style={({ pressed }) => [styles.shrink, pressed && styles.pressed]}>
								<Text numberOfLines={1} style={styles.feedbackWhere}>{where}</Text>
							</Pressable>
						) : (
							<Text numberOfLines={1} style={[styles.feedbackWhere, styles.shrink]}>{where}</Text>
						)}
					</>
				) : null}
			</View>
			<View style={styles.feedbackBody}>
				<Folded><GitHubComment body={comment.body} /></Folded>
			</View>
		</View>
	);
}

/**
 * A GitHub comment or review body, drawn as GitHub draws it: bots write much of
 * theirs in HTML (hidden markers, icons, `<details>` sections), which reads as
 * its words, each section folded under its summary as on the desktop.
 */
export function GitHubComment({ body }: { body: string }) {
	const segments = useMemo(() => githubSegments(body), [body]);
	return <GitHubSegments segments={segments} />;
}

const drawMarkdown = (text: string): ReactNode => <ChatMarkdown text={safeMarkdown(text)} />;

/** `draw` draws each Markdown run, which the author wrote: it must make the text safe itself. */
export function GitHubSegments({ segments, draw = drawMarkdown }: { segments: readonly GitHubSegment[]; draw?: (text: string) => ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.github}>
			{segments.map((segment, index) => segment.kind === "markdown"
				? <Fragment key={index}>{draw(segment.text)}</Fragment>
				: <GitHubSection key={index} section={segment} draw={draw} />)}
		</View>
	);
}

function GitHubSection({ section, draw }: { section: Extract<GitHubSegment, { kind: "details" }>; draw: (text: string) => ReactNode }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const unfold = useContext(Unfold);
	const [open, setOpen] = useState(false);
	return (
		<View>
			<Pressable
				accessibilityRole="button"
				accessibilityState={{ expanded: open }}
				accessibilityLabel={inlineRuns(section.summary).map((run) => run.text).join("")}
				hitSlop={8}
				onPress={() => {
					haptics.tap();
					// What the section opens to is what the reader asked for; the fold around it should not clip it.
					if (!open) unfold?.();
					setOpen(!open);
				}}
				style={({ pressed }) => [styles.section, pressed && styles.pressed]}
			>
				<AppSymbol name={open ? "chevronDown" : "chevronForward"} size={iconSize.xs} color={t.textTertiary} weight="semibold" />
				<ReportInline text={section.summary} style={styles.sectionSummary} />
			</Pressable>
			{open && section.body.length > 0 ? <View style={styles.sectionBody}><GitHubSegments segments={section.body} draw={draw} /></View> : null}
		</View>
	);
}

function FailedCheckLine({ check }: { check: FailedCheck }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [open, setOpen] = useState(false);
	return (
		<View>
			<View style={styles.chipRow}>
				<Feather name="x-circle" size={12} color={t.red} />
				{/* A Pressable, not a pressable Text, so the check name gets a finger-sized target. */}
				<Pressable accessibilityRole={forgeURL(check.url) ? "link" : undefined} disabled={!forgeURL(check.url)} hitSlop={10} onPress={openForge(check.url)} style={({ pressed }) => [styles.shrink, pressed && styles.pressed]}>
					<Text numberOfLines={1} style={[styles.headingText, styles.strong]}>{check.name}</Text>
				</Pressable>
				{check.log ? (
					<Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={8} onPress={() => { haptics.tap(); setOpen((value) => !value); }}>
						<Text style={styles.toggle}>{open ? "Hide log" : "Show log"}</Text>
					</Pressable>
				) : null}
			</View>
			{open && check.log ? (
				<ScrollView nestedScrollEnabled style={styles.log}>
					<ScrollView horizontal nestedScrollEnabled><Text selectable style={styles.logText}>{check.log}</Text></ScrollView>
				</ScrollView>
			) : null}
		</View>
	);
}

/* -------------------------------------------------------------------------- */
/* the user's own actions                                                      */
/* -------------------------------------------------------------------------- */

type UserAction = Extract<Automation, { kind: "fileFeedback" | "diffSelection" | "gitAction" | "browserFeedback" }>;

/** Something the user did through AO, drawn as the user's own message. */
function YourAction({ action }: { action: UserAction }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.userRow} testID="your-action">
			<View style={styles.userBubble}><UserActionBody action={action} /></View>
		</View>
	);
}

function UserActionBody({ action }: { action: UserAction }) {
	const styles = useThemedStyles(makeStyles);
	switch (action.kind) {
		case "fileFeedback":
			return <FileFeedbackBody comments={action.comments} />;
		case "diffSelection":
			return (
				<View style={styles.actionStack}>
					<FileChip path={action.path} line={action.start} end={action.end} />
					{action.instruction ? <Text style={styles.userText}>{action.instruction}</Text> : null}
				</View>
			);
		case "gitAction":
			return <GitActionBody action={action.action} base={action.base} />;
		case "browserFeedback":
			return <BrowserFeedbackBody annotations={action.annotations} />;
	}
}

function FileChip({ path, line, end }: { path: string; line?: number; end?: number }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const files = useFilesNavigation();
	const name = path.slice(path.lastIndexOf("/") + 1);
	const at = line ? (end && end !== line ? `:${line}–${end}` : `:${line}`) : "";
	return (
		<Pressable
			accessibilityRole={files ? "button" : undefined}
			accessibilityLabel={`Open ${path}`}
			disabled={!files}
			onPress={() => { haptics.tap(); files?.openFile(path, undefined, line); }}
			style={({ pressed }) => [styles.chip, pressed && styles.pressed]}
		>
			<Feather name="file-text" size={12} color={t.textTertiary} />
			<Text numberOfLines={1} style={styles.chipText}>{name}{at}</Text>
		</Pressable>
	);
}

function FileFeedbackBody({ comments }: { comments: readonly FileFeedback[] }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.feedbackList}>
			{comments.map((comment, index) => (
				<View key={index} style={styles.actionStack}>
					<FileChip path={comment.path} line={comment.line} />
					{comment.code || comment.quote ? (
						<Text numberOfLines={1} style={styles.codeLine}>{comment.code ?? comment.quote}</Text>
					) : comment.wholeFile ? (
						<Text style={styles.muted}>Entire file</Text>
					) : null}
					{comment.feedback ? <Text style={styles.userText}>{comment.feedback}</Text> : null}
				</View>
			))}
		</View>
	);
}

const GIT_ICONS: Record<GitAction, FeatherIconName> = {
	createPR: "git-pull-request",
	createDraftPR: "git-pull-request-draft",
	commit: "git-commit",
	commitPush: "git-commit",
	push: "arrow-up-from-line",
};

function GitActionBody({ action, base }: { action: GitAction; base?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.chipRow}>
			<Feather name={GIT_ICONS[action]} size={14} color={t.textTertiary} />
			<Text style={styles.userText}>{GIT_ACTION_LABELS[action]}</Text>
			{base ? (
				<>
					<AppSymbol name="chevronForward" size={iconSize.xs} color={t.textTertiary} weight="semibold" />
					<Text numberOfLines={1} style={[styles.chipText, styles.shrink]}>{base}</Text>
				</>
			) : null}
		</View>
	);
}

function BrowserFeedbackBody({ annotations }: { annotations: BrowserFeedback }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const shots = annotations.screenshotCount;
	return (
		<View style={styles.actionStack}>
			<View style={styles.chip}>
				<Feather name="mouse-pointer" size={12} color={t.textTertiary} />
				<Text numberOfLines={1} style={[styles.chipText, { fontFamily: font.regular }]}>{annotations.pageTitle}</Text>
			</View>
			{annotations.items.map((item) => (
				<View key={item.number} style={styles.annotation}>
					<Text style={styles.annotationNumber}>{item.number}</Text>
					<Text style={[styles.userText, styles.shrink]}>
						{item.comment || `${item.changes.length} visual ${item.changes.length === 1 ? "change" : "changes"}`}
						{item.target ? <Text style={styles.muted}>{"  "}{item.target}</Text> : null}
						{item.text ? <Text style={styles.muted}>{"  "}{item.text}</Text> : null}
					</Text>
				</View>
			))}
			{shots > 0 ? <Text style={styles.muted}>{shots} reference {shots === 1 ? "screenshot" : "screenshots"}</Text> : null}
		</View>
	);
}

/* -------------------------------------------------------------------------- */
/* notices and folding                                                         */
/* -------------------------------------------------------------------------- */

function NoticeLine({ label }: { label: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.notice} testID="automation-notice">
			<Feather name="info" size={13} color={t.textTertiary} />
			<Text style={[styles.muted, styles.shrink]}>{label}</Text>
		</View>
	);
}

// Five whole lines of ChatMarkdown prose: Android clips rather than ellipsizes, so a fold between lines never cuts one in half.
const FOLD_HEIGHT = prose.lineHeight * 5;

/** Opens the fold around a section the reader opened. */
const Unfold = createContext<(() => void) | null>(null);

/** Content folded after five lines, with "Show more" whenever the fold hides something. */
function Folded({ children }: { children: ReactNode }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [open, setOpen] = useState(false);
	const unfold = useCallback(() => setOpen(true), []);
	const [measure, setMeasure] = useState({ width: 0, height: 0 });
	const folds = measure.height > FOLD_HEIGHT + 4;
	const clipped = !open && folds;
	return (
		<View>
			{/* A new width (rotation, split view) can change the natural height; unclip once to measure it again. */}
			<View
				style={clipped ? styles.folded : undefined}
				onLayout={(event) => {
					const { width } = event.nativeEvent.layout;
					// The first width is the one the height was measured at (children lay out first); only a later change re-measures.
					setMeasure((current) => current.width === width ? current : { width, height: current.width === 0 ? current.height : 0 });
				}}
			>
				{/* Yoga lays the content out at the clip's height while clipped, so only an unclipped layout is its natural height. */}
				<View onLayout={(event) => {
					const { height } = event.nativeEvent.layout;
					if (!clipped) setMeasure((current) => current.height === height ? current : { ...current, height });
				}}><Unfold.Provider value={unfold}>{children}</Unfold.Provider></View>
			</View>
			{folds ? (
				<Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={8} onPress={() => { haptics.tap(); setOpen((value) => !value); }} style={styles.more}>
					<Text style={styles.toggle}>{open ? "Show less" : "Show more"}</Text>
					<AppSymbol name={open ? "chevronUp" : "chevronDown"} size={iconSize.xs} color={t.textTertiary} weight="semibold" />
				</Pressable>
			) : null}
		</View>
	);
}

/* -------------------------------------------------------------------------- */
/* styles                                                                      */
/* -------------------------------------------------------------------------- */

const LEAD = 18;

const makeStyles = (t: Theme) => StyleSheet.create({
	pressed: { opacity: 0.6 },
	spacer: { flex: 1 },
	shrink: { flexShrink: 1 },
	lead: { width: LEAD, alignItems: "center", paddingTop: 1 },
	time: { fontFamily: font.regular, color: t.textFaint, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontVariant: ["tabular-nums"] },
	muted: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	strong: { fontFamily: font.medium, color: t.textPrimary },
	toggle: { fontFamily: font.medium, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },

	updates: { paddingVertical: space.xs },
	updateRow: { paddingVertical: space.xs, gap: space.hair },
	updateTop: { flexDirection: "row", alignItems: "center", gap: space.sm },
	updateName: { flexShrink: 1, fontFamily: font.medium, color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	updateState: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	updateAttention: { fontFamily: font.medium, color: t.amber },
	updateHeadline: { marginLeft: LEAD + space.sm, fontFamily: font.regular, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	artifact: { marginLeft: LEAD + space.sm, minHeight: 24, flexDirection: "row", alignItems: "center", gap: space.xs },
	artifactName: { flexShrink: 1, fontFamily: font.mono, color: t.textSecondary, fontSize: type.footnote.fontSize },
	opened: { marginLeft: LEAD + space.sm, paddingTop: space.xxs, paddingBottom: space.sm, gap: space.sm },
	openChat: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: space.xxs },
	openChatText: { fontFamily: font.medium, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	artifactLink: { color: t.textPrimary, textDecorationLine: "underline", textDecorationColor: t.borderStrong },
	link: { color: t.textPrimary, textDecorationLine: "underline" },
	linkHost: { color: t.textTertiary },
	reportBlocks: { gap: space.xs },
	reportItem: { flexDirection: "row", gap: space.xs },
	reportMarker: { minWidth: 12, color: t.textTertiary },
	reportCode: { borderRadius: radius.sm, backgroundColor: t.bgSubtle, padding: space.sm },
	inlineCode: { fontFamily: font.mono, color: t.textPrimary },
	updateDetail: { fontFamily: font.regular, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },

	event: { flexDirection: "row", gap: space.sm, paddingVertical: space.md },
	eventBody: { flex: 1, minWidth: 0, gap: space.sm },
	eventHeading: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
	headingText: { flex: 1, fontFamily: font.regular, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	github: { gap: space.sm },
	section: { alignSelf: "flex-start", maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: space.xxs },
	sectionSummary: { flexShrink: 1, fontFamily: font.medium, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	sectionBody: { marginLeft: space.md, paddingTop: space.xs },
	chipRow: { flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 },
	chip: { alignSelf: "flex-start", maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: space.xxs, borderRadius: radius.xs, backgroundColor: t.bgSubtle, paddingHorizontal: space.xs, paddingVertical: space.hair },
	chipText: { flexShrink: 1, fontFamily: font.mono, color: t.textSecondary, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight },
	log: { maxHeight: 256, marginTop: space.xs, borderRadius: radius.sm, backgroundColor: t.bgSubtle, padding: space.sm },
	logText: { fontFamily: font.mono, color: t.textSecondary, fontSize: type.caption2.fontSize, lineHeight: 16 },

	userRow: { alignItems: "flex-end", paddingTop: space.lg, paddingBottom: space.sm },
	userBubble: { maxWidth: "88%", backgroundColor: userMessageSurfaceStyle(t).backgroundColor, borderRadius: 20, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md },
	userText: { fontFamily: font.regular, color: userMessageSurfaceStyle(t).foregroundColor, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	actionStack: { gap: space.xs },
	feedbackList: { gap: space.md },
	codeLine: { fontFamily: font.mono, color: t.textTertiary, fontSize: type.caption1.fontSize },
	annotation: { flexDirection: "row", alignItems: "baseline", gap: space.sm },
	annotationNumber: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.footnote.fontSize, fontVariant: ["tabular-nums"] },

	feedbackLine: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", columnGap: space.xxs, rowGap: space.hair, minHeight: 28, paddingVertical: space.xs },
	feedbackPart: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space.xxs },
	feedbackText: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	feedbackNote: { fontFamily: font.regular, color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	feedbackFaint: { fontFamily: font.regular, color: t.textFaint, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	feedbackWhere: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	tabular: { fontVariant: ["tabular-nums"] },
	hidden: { opacity: 0 },
	avatars: { flexDirection: "row", alignItems: "center", gap: space.hair },
	moreAvatars: { minWidth: AVATAR, height: AVATAR, borderRadius: AVATAR / 2, paddingHorizontal: space.xxs, alignItems: "center", justifyContent: "center", backgroundColor: t.bgSurface },
	moreAvatarsText: { fontFamily: font.medium, color: t.textTertiary, fontSize: 10, fontVariant: ["tabular-nums"] },
	feedbackSurface: { marginTop: space.hair, marginBottom: space.xs, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: t.bgSubtle, overflow: "hidden" },
	feedbackDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.borderSubtle },
	feedbackComment: { padding: space.sm, gap: space.hair },
	feedbackBody: { marginLeft: AVATAR + space.xs },
	feedbackChecks: { padding: space.sm, gap: space.xs },

	notice: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 28, paddingVertical: space.xs },
	folded: { maxHeight: FOLD_HEIGHT, overflow: "hidden" },
	more: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: space.xxs, paddingTop: space.xs },
});
