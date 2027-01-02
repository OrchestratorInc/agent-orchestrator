/**
 * The orchestrator chat's view of its workers.
 *
 * A worker's message or report is drawn as one quiet row — who, state, a headline,
 * time — that opens to the full text, instead of a full-width card. When the
 * orchestrator's answer asks the user nothing, it hangs under the rows as one line
 * that opens to the work behind it, so the chat reads as the user's conversation
 * rather than a log of worker traffic. The workers a turn spawned hang off its reply
 * as a spawn tree, a row each saying where it is now, until each one answers.
 */

import { Bot, CalendarClock, ChevronDown, ChevronRight, CircleAlert, CornerDownRight, GitPullRequest, Layers, Tag, Terminal } from "@/components/app-icons";
import { QueryClientContext } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import type { Options } from "react-markdown";
import { prQuickStatus } from "../../lib/pr-display";
import { getSessionRowMarker, sessionNeedsInput } from "../../lib/session-presentation";
import { isSessionLink, remarkPlainReferences } from "../../lib/session-links";
import { cn } from "../../lib/utils";
import { isSteer, type BatchedDelivery, type ConversationItem, type ConversationMessage, type SenderHost } from "../../types/conversation";
import type { WorkspaceSession, WorkspaceSummary } from "../../types/workspace";
import { useChatAttachmentSource } from "./chat-image-source";
import { stagedAttachmentParts } from "./messageAttachments";
import { AttachmentStrip, StagedAttachmentItems } from "./StagedAttachmentItems";
import { CloudMessageAttachments } from "./CloudMessageAttachments";
import { ChatFileIcon } from "./ChatFileIcon";
import { ArtifactPathCode, ChatLinkHost, ChatMarkdown, ChatSessionLinkOpener, SessionLabelLink, useChatLinkWorkspaces, UserMarkdown } from "./ChatMarkdown";
import { formatMessageTimestamp, formatTime, humanVisibleText, QueuedNote, ResponseSpinner, stripSteerSenderPrefix, USER_BODY_CLASS, withoutBotContext } from "./ChatTimelineItems";
import { CollapsibleHumanBody } from "./CollapsibleHumanBody";
import { ConversationContentItems } from "./ConversationContentItems";
import { CopyButton } from "./CopyButton";
import { markdownPreviewLines } from "./AsideMarker";
import { REPLY_BUBBLE_CLASS } from "./chatBubble";
import { BotMascot } from "../bots/BotMascot";
import { projectBotTarget, useProjectOrchestratorBot } from "../projectbots/ProjectBotsSidebar";
import { useClipped } from "../../hooks/useClipped";
import { prefetchRemoteHostLists, useLocalSession, useRemoteHostSession, type SenderSource } from "../../hooks/useWorkspaceQuery";
import { useMachineId } from "../../hooks/useHostMove";
import { LOCAL_HOST } from "../../lib/hosts";
import { sessionNavigateTarget } from "../../lib/navigate-to-session";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { AgentAvatar } from "../AgentAvatar";
import { SessionActivityGlyph, SessionMarkerIcon } from "../SessionMarkerGlyph";
import { AGENT_LABELS, agentLabel, type AgentId } from "../../lib/agent-options";
import { Pressable } from "../ui/pressable";
import { isRelayedMention } from "./relayedMention";
import { isSubagentSpawn, type SubagentSession } from "./subagent-team";
import { WorkingSweep } from "./WorkingSweep";

export interface WorkerUpdate {
	key: string;
	/** The report state (`needs_input`, `stuck`, `done`, ...); absent for a direct message. */
	state?: string;
	name: string;
	sessionId?: string;
	projectId?: string;
	body: string;
	paths?: string[];
	names?: Record<string, string>;
	cloudAttachments?: ConversationMessage["cloudAttachments"];
	createdAt: string;
}

function agentParts(text: string, cloudAttachments?: ConversationMessage["cloudAttachments"]) {
	const { body, attachments, names } = stagedAttachmentParts(text);
	return { body, paths: attachments.length ? attachments : undefined, names, cloudAttachments };
}

function AgentFiles({ files }: { files: ReturnType<typeof agentParts> | WorkerUpdate }) {
	const { t } = useTranslation();
	const source = useChatAttachmentSource();
	if (!files.paths?.length && !files.cloudAttachments?.length) return null;
	return (
		<AttachmentStrip className="my-1">
			{source && files.paths ? (
				<StagedAttachmentItems paths={files.paths} names={files.names} sessionId={source.sessionId} apiBaseUrl={source.baseUrl ?? null} ariaLabel={t("chat.attachment.list")} className="contents" />
			) : null}
			<CloudMessageAttachments attachments={files.cloudAttachments} className="contents" />
		</AttachmentStrip>
	);
}

function AgentBody({ files }: { files: ReturnType<typeof agentParts> | WorkerUpdate }) {
	return (
		<>
			<AgentFiles files={files} />
			<Folded watch={files.body}><AgentProse text={files.body} /></Folded>
		</>
	);
}

const REPORTS_HEADER = "Reports since your previous turn:";
// One entry per `[state] [name](ao://sessions/<project>/<session>)`, as report.PreparedBatch.Render writes it,
// or `[state] ao://sessions/<project>/<session>` with no name, as older daemons wrote it.
// ponytail: parses the prompt text the daemon renders, so a worker's note can mimic an entry; structured report rows on the message would end the guess.
const REPORT_ENTRY = /\n\n\[([a-z_]+)\] (?:\[((?:\\.|[^\]\\])*)\]\(ao:\/\/sessions\/([^/)\s]+)\/([^)\s]+)\)|ao:\/\/sessions\/([^/\s]+)\/(\S+))(?: \(repeated \d+ times\))?/g;
// The `artifact: <path>` line a report gets per attached artifact, as report.PreparedBatch.Render writes it.
const ARTIFACT_LINE = /^artifact: (\S+)$/;
// The `[from <session> "<name>"]` prefix `ao send` puts on a worker's message. Messages from before AO
// stored the sender alongside carry only this.
const SENDER_PREFIX = /^\[from (?:worker\s+)?([\w.-]+)(?:\s+"([^"]*)")?\]/;
// The `[via <tool>]` or `[via <tool> #<tag>]` prefix an outside tool puts on what it sends through AO's API,
// as integrations/grok-bot does. The tag only lets the tool find its reply.
const VIA_PREFIX = /^\[via ([^\]#\n]{1,60}?)(?: #[^\]\n]*)?\]\s*/;
// The name `ao send` gives a session sending from another machine: `<session> on <machine>`.
const REMOTE_SENDER = /^(\S+) on (.+)$/;
// The daemon sends an automation run's prompt under the run's own id.
const AUTOMATION_RUN_PREFIX = "automation-run-";
// The prompt AO used to send the orchestrator to name a new task, and the command it answered with.
const TITLE_UPDATE = "AO TASK TITLE UPDATE";
const RENAME_COMMAND = /\bao'?\s+session\s+rename\s+\S+\s+(["'])(.+?)\1/;

const STATES: Record<string, { label: string; attention?: boolean }> = {
	needs_input: { label: "needs you", attention: true },
	stuck: { label: "stuck", attention: true },
	// Orchestrator V2's question or wall, which needs_input was before it.
	blocked: { label: "blocked", attention: true },
	done: { label: "done" },
	waiting: { label: "waiting" },
	silent: { label: "stopped without reporting" },
};

function decode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function parseReports(text: string, createdAt: string, keyPrefix: string): WorkerUpdate[] {
	if (!text.startsWith(REPORTS_HEADER)) return [];
	const entries = [...text.matchAll(REPORT_ENTRY)];
	return entries.map((entry, index) => {
		const sessionId = decode(entry[4] ?? entry[6]!);
		return {
			key: `${keyPrefix}:${index}`,
			state: entry[1],
			name: entry[2]?.replace(/\\(.)/g, "$1") ?? sessionId,
			projectId: decode(entry[3] ?? entry[5]!),
			sessionId,
			body: text.slice(entry.index! + entry[0].length, entries[index + 1]?.index ?? text.length).trim(),
			createdAt,
		};
	});
}

/** Items never change in place, so each is parsed once however often the timeline renders. */
export function cachedBy<T>(read: (item: ConversationItem) => T): (item: ConversationItem) => T {
	const cache = new WeakMap<ConversationItem, T>();
	return (item) => {
		if (!cache.has(item)) cache.set(item, read(item));
		return cache.get(item)!;
	};
}

/**
 * What a worker sent, when this item is one: a direct `ao send` (a message, or a
 * steer when it arrived mid-turn) or a batch of reports.
 */
export const workerUpdatesOf = cachedBy((item): WorkerUpdate[] => {
	if (item.kind === "activity") {
		const sender = isSteer(item) ? item.detail?.senderSessionId?.trim() : undefined;
		if (!sender) return [];
		return [{
			key: item.id,
			name: item.detail?.senderDisplayName?.trim() || sender,
			sessionId: sender,
			projectId: item.detail?.senderProjectId,
			...agentParts(stripSteerSenderPrefix(item.detail?.text ?? item.summary, sender).trim(), item.detail?.cloudAttachments),
			createdAt: item.createdAt,
		}];
	}
	if (item.role !== "user" || item.origin === "human" || isRelayedMention(item) || item.clientMessageId?.startsWith(AUTOMATION_RUN_PREFIX)) return [];
	const prefix = SENDER_PREFIX.exec(item.text);
	const sender = item.senderSessionId?.trim() || prefix?.[1];
	if (sender) {
		return [{
			key: item.id,
			name: item.senderDisplayName?.trim() || prefix?.[2]?.trim() || sender,
			sessionId: sender,
			projectId: item.senderProjectId,
			...agentParts(stripSteerSenderPrefix(item.text, sender).trim(), item.cloudAttachments),
			createdAt: item.createdAt,
		}];
	}
	return parseReports(item.text, item.createdAt, item.id);
});

/** The outside tool a message or steer came through and what it said, when no AO session sent it. */
// ponytail: a row with no stored sender name (an older ao, the bot's prefix) still reads the text prefix, so anyone can type one there.
export const relayedVia = cachedBy((item): { name: string; body: string; automation?: boolean } | null => {
	const [raw, stored] = item.kind === "message"
		? item.role === "user" && !item.senderSessionId ? [item.text, item.senderLabel ? undefined : item.senderDisplayName] : []
		: isSteer(item) && !item.detail?.senderSessionId?.trim()
			? [item.detail?.text ?? item.summary, item.detail?.senderLabel ? undefined : item.detail?.senderDisplayName]
			: [];
	if (raw === undefined) return null;
	// A message's piggybacked reports draw as their own rows, as under a human message.
	const text = humanVisibleText(raw);
	const via = VIA_PREFIX.exec(text);
	const name = stored?.trim() || via?.[1]?.trim();
	const clientMessageId = item.kind === "message" ? item.clientMessageId : item.detail?.clientMessageId;
	const label = item.kind === "message" ? item.senderLabel : item.detail?.senderLabel;
	if (clientMessageId?.startsWith(AUTOMATION_RUN_PREFIX)) return { name: (stored ?? label)?.trim() ?? "", body: text, automation: true };
	if (!name) return null;
	const body = via ? text.slice(via[0].length) : text;
	// The agent may have typed its own header after the one `ao send` wrote.
	const sender = senderHostOf(item)?.sessionId ?? REMOTE_SENDER.exec(name)?.[1];
	return { name, body: sender ? stripSteerSenderPrefix(body, sender) : body };
});

/** The machine, session and project a relayed message's sender named, when it ran on another machine. */
export function senderHostOf(item: ConversationItem): SenderHost | undefined {
	const host = item.kind === "message" ? item.senderHost : item.kind === "activity" ? item.detail?.senderHost : undefined;
	return host?.hostId && host.sessionId ? host : undefined;
}

/** The session and machine a relayed message's label names; null for an agent the user ran outside AO (`codex on <machine>`). */
function remoteSenderIn(name: string): RegExpExecArray | null {
	return Object.hasOwn(AGENT_LABELS, name.split(" ")[0]!) ? null : REMOTE_SENDER.exec(name);
}

/** Whether a session on another machine sent this. One from before senders carried their machine shows only in its label, by a session's numbered id. */
export function sentFromAnotherMachine(item: ConversationItem): boolean {
	if (senderHostOf(item)) return true;
	const via = relayedVia(item);
	return Boolean(via && !via.automation && /-\d+$/.test(remoteSenderIn(via.name)?.[1] ?? ""));
}

/** Reads the lists of every connected machine a chat's relayed senders ran on, so their cards draw resolved. */
export function usePreloadSenderHosts(items: readonly ConversationItem[] | undefined): void {
	const queryClient = useContext(QueryClientContext);
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const hostIds = useMemo(() => [...new Set((items ?? []).flatMap((item) => senderHostOf(item)?.hostId ?? []))].join("\n"), [items]);
	useEffect(() => {
		if (!hostIds || !queryClient) return;
		for (const hostId of hostIds.split("\n")) {
			if (hosts.some((host) => host.hostId === hostId && host.status === "connected")) prefetchRemoteHostLists(queryClient, hostId);
		}
	}, [hostIds, hosts, queryClient]);
}

export function isTaskTitleUpdate(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "user" && item.origin !== "human" && !isRelayedMention(item) && item.text.startsWith(TITLE_UPDATE);
}

/** The title the orchestrator gave a new task, read from its `ao session rename`. */
export function renamedTitle(items: readonly ConversationItem[]): string | undefined {
	for (const item of items) {
		if (item.kind !== "activity" || item.activityKind !== "command") continue;
		const match = RENAME_COMMAND.exec(item.detail?.command ?? item.summary);
		if (match) return match[2];
	}
	return undefined;
}

/** A turn a worker or AO opened rather than the user: worker traffic, or a task-naming prompt. */
export function isWorkerLead(item: ConversationItem | undefined): boolean {
	return item !== undefined && (workerUpdatesOf(item).length > 0 || isTaskTitleUpdate(item));
}

export function finalReply(items: readonly ConversationItem[]): string {
	for (let index = items.length - 1; index >= 0; index -= 1) {
		const item = items[index]!;
		if (item.kind === "message" && item.role === "assistant" && item.text.trim()) return item.text.trim();
	}
	return "";
}

/** Reports the daemon folded into a human message because the orchestrator was busy. */
export const piggybackedUpdates = cachedBy((item): WorkerUpdate[] => {
	const text = item.kind === "message"
		? item.role === "user" && item.origin === "human" ? item.text : undefined
		: isSteer(item) && !item.detail?.senderSessionId?.trim() ? item.detail?.text ?? item.summary : undefined;
	if (text === undefined) return [];
	const withReports = withoutBotContext(text);
	const visible = humanVisibleText(withReports);
	if (visible === withReports) return [];
	const envelope = withReports
		.slice(visible.length)
		.trim()
		.replace(/^<ao-worker-reports>/, "")
		.replace(/<\/ao-worker-reports>$/, "")
		.trim();
	return parseReports(envelope, item.createdAt, `${item.id}:reports`);
});

/** Reports AO batched into another message's provider input, by the message or steer they travelled with. */
export interface BatchedReports {
	/** Updates to draw under a human message (by message id) or a steer (by activity id). */
	under: ReadonlyMap<string, readonly WorkerUpdate[]>;
	/** Queued turns whose report now draws under that message, so the turn draws nothing itself. */
	moved: ReadonlySet<string>;
}

export const BatchedReportsContext = createContext<BatchedReports | null>(null);

/**
 * Where each batched report turn was delivered, from what the daemon recorded.
 * A steer that carried it takes it, when that steer is loaded. A queue drain puts
 * it under the last human message among the drained turns. Anything else, a
 * steer outside the loaded page or a drain with no human message, keeps its
 * reports on their own line.
 */
export function placeBatchedReports(deliveries: readonly BatchedDelivery[], items: readonly ConversationItem[]): BatchedReports {
	const under = new Map<string, WorkerUpdate[]>();
	const moved = new Set<string>();
	if (deliveries.length === 0) return { under, moved };
	// One pass over the timeline: each turn's reports and last human message, and the loaded steers.
	const reportsOf = new Map<string, WorkerUpdate[]>();
	const lastHuman = new Map<string, { id: string; sequence: number }>();
	const steers = new Set<string>();
	for (const item of items) {
		if (item.kind === "activity" && isSteer(item)) steers.add(item.id);
		if (!item.turnId) continue;
		if (item.kind === "message" && item.role === "user" && item.origin === "human") {
			lastHuman.set(item.turnId, { id: item.id, sequence: item.sequence });
			continue;
		}
		const reports = workerUpdatesOf(item).filter((update) => update.state !== undefined);
		if (reports.length > 0) reportsOf.set(item.turnId, [...(reportsOf.get(item.turnId) ?? []), ...reports]);
	}
	// A drain's human message: the latest one among its target and every turn drained with it.
	const drainHuman = new Map<string, { id: string; sequence: number }>();
	const consider = (target: string, turnId: string) => {
		const human = lastHuman.get(turnId);
		const best = drainHuman.get(target);
		if (human && (!best || human.sequence > best.sequence)) drainHuman.set(target, human);
	};
	for (const delivery of deliveries) {
		if (delivery.steerActivityId) continue;
		consider(delivery.deliveredWithTurnId, delivery.deliveredWithTurnId);
		consider(delivery.deliveredWithTurnId, delivery.turnId);
	}
	for (const delivery of deliveries) {
		const reports = reportsOf.get(delivery.turnId);
		if (!reports) continue;
		const target = delivery.steerActivityId
			? steers.has(delivery.steerActivityId) ? delivery.steerActivityId : undefined
			: drainHuman.get(delivery.deliveredWithTurnId)?.id;
		if (!target) continue;
		under.set(target, [...(under.get(target) ?? []), ...reports]);
		moved.add(delivery.turnId);
	}
	return { under, moved };
}

export interface WorkerUpdateIndex {
	/** Keys of each worker's newest update; an older "needs you" has been overtaken. */
	latestKeys: ReadonlySet<string>;
	/** Each worker's newest update, by session. */
	latest: ReadonlyMap<string, WorkerUpdate>;
	/** Workers whose spawn the daemon recorded, so their tree row draws from that record. */
	spawnRecorded: ReadonlySet<string>;
}

export const WorkerUpdateIndexContext = createContext<WorkerUpdateIndex | null>(null);

/** The subagents this chat started, which the workspace session list leaves out. */
export const SubagentSessionsContext = createContext<ReadonlyMap<string, SubagentSession> | null>(null);

/** The reports a bot's chat leaves out of its view, indexed before it does, so its worker cards still know them. */
export const HiddenWorkerReportsContext = createContext<WorkerUpdateIndex | null>(null);

export function indexWorkerUpdates(items: readonly ConversationItem[]): WorkerUpdateIndex {
	const latest = new Map<string, WorkerUpdate>();
	for (const item of items) {
		for (const update of [...piggybackedUpdates(item), ...workerUpdatesOf(item)]) {
			latest.set(update.sessionId ?? update.key, update);
		}
	}
	return {
		latest,
		latestKeys: new Set([...latest.values()].map((update) => update.key)),
		spawnRecorded: new Set(items.flatMap((item) => spawnedBy(item) ?? [])),
	};
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((key) => b.has(key));

/**
 * The index for a timeline, keeping the same object until some worker's newest
 * update changes, so rows in settled turns stay idle while a reply streams.
 */
export function useWorkerUpdateIndex(items: readonly ConversationItem[] | undefined): WorkerUpdateIndex | null {
	const previous = useRef<WorkerUpdateIndex | null>(null);
	return useMemo(() => {
		const next = items ? indexWorkerUpdates(items) : null;
		const before = previous.current;
		const unchanged = before && next && sameSet(before.latestKeys, next.latestKeys) && sameSet(before.spawnRecorded, next.spawnRecorded);
		previous.current = unchanged ? before : next;
		return previous.current;
	}, [items]);
}

function isCurrent(index: WorkerUpdateIndex | null, update: WorkerUpdate): boolean {
	return !index || index.latestKeys.has(update.key);
}

export function needsYouNow(index: WorkerUpdateIndex | null, update: WorkerUpdate): boolean {
	return Boolean(update.state && STATES[update.state]?.attention && isCurrent(index, update));
}

const plain = (text: string) =>
	text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");

function splitArtifacts(body: string): { text: string; artifacts: string[] } {
	const artifacts: string[] = [];
	const lines = body.split("\n").filter((line) => {
		const path = ARTIFACT_LINE.exec(line.trim())?.[1];
		if (path) artifacts.push(path);
		return !path;
	});
	return { text: lines.join("\n").trim(), artifacts };
}

/** A short first line followed by more is the worker's headline; otherwise its first sentence is. */
export function splitHeadline(body: string): { headline: string; detail: string } {
	const newline = body.indexOf("\n");
	const firstLine = (newline < 0 ? body : body.slice(0, newline)).trim();
	if (newline > 0 && firstLine.length <= 100) {
		return { headline: plain(firstLine), detail: body.slice(newline + 1).trim() };
	}
	const sentence = /^.+?[.;](?=\s)/.exec(firstLine)?.[0] ?? firstLine;
	return { headline: plain(sentence.replace(/[.;]$/, "")), detail: body };
}

const sessionHref = (update: Pick<WorkerUpdate, "sessionId" | "projectId">) =>
	update.sessionId && update.projectId
		? `ao://sessions/${encodeURIComponent(update.projectId)}/${encodeURIComponent(update.sessionId)}`
		: undefined;

/** The worker as this chat's links see it: the local daemon's, a remote host's, or Cloud's. */
function useWorkerSource(sessionId: string | undefined, projectId?: string) {
	const workspaces = useChatLinkWorkspaces();
	if (!sessionId) return undefined;
	const scope = projectId ? workspaces.filter((workspace) => workspace.id === projectId) : workspaces;
	for (const workspace of scope) {
		const session = workspace.sessions.find((candidate) => candidate.id === sessionId);
		if (session) return { workspace, session };
	}
	return undefined;
}

function useWorkerSession(sessionId: string | undefined, projectId?: string): WorkspaceSession | undefined {
	return useWorkerSource(sessionId, projectId)?.session;
}

// Keyed on which sessions exist, not on the workspace list: that list changes with every session
// event, and a new plugin list re-parses every message that renders it.
// ponytail: one cached session set; chats on two hosts at once rebuild in turn, key the cache by set if that shows up.
type References = { sessions: string; plugins: Options["remarkPlugins"] };
const referencesByWorkspaces = new WeakMap<object, References>();
let latestReferences: References | undefined;

/**
 * Agents message each other in plain prose; their paths read as code and the
 * sessions they name link to them. Built once per workspace list and shared by
 * every message, and the same list until a session is added or removed.
 */
export function usePlainReferences(): Options["remarkPlugins"] {
	const workspaces = useChatLinkWorkspaces();
	let references = referencesByWorkspaces.get(workspaces);
	if (!references) {
		const sessions = JSON.stringify(workspaces.flatMap((workspace) => workspace.sessions.map((entry) => [entry.id, workspace.id])));
		references = latestReferences?.sessions === sessions
			? latestReferences
			: { sessions, plugins: [[remarkPlainReferences, new Map(JSON.parse(sessions) as [string, string][])]] };
		referencesByWorkspaces.set(workspaces, references);
	}
	latestReferences = references;
	return references.plugins;
}

/** Prose one agent sent another, with its plain references highlighted. Its own component, so only drawn prose reads them. */
export function AgentProse({ text, muted, className }: { text: string; muted?: boolean; className?: string }) {
	const references = usePlainReferences();
	return <ChatMarkdown text={text} muted={muted} safeOrigin remarkPlugins={references} className={className} />;
}

function WorkerUpdateRow({ update, initiallyOpen = false, threaded = false, timeOnly = false }: { update: WorkerUpdate; initiallyOpen?: boolean; threaded?: boolean; timeOnly?: boolean }) {
	const [open, setOpen] = useState(initiallyOpen);
	const session = useWorkerSession(update.sessionId, update.projectId);
	const subagent = useContext(SubagentSessionsContext)?.get(update.sessionId ?? "");
	const provider = session?.provider ?? subagent?.harness;
	const index = useContext(WorkerUpdateIndexContext);
	const { text, artifacts } = splitArtifacts(update.body);
	const { headline, detail } = splitHeadline(text);
	const state = update.state ? STATES[update.state] : undefined;
	const attention = needsYouNow(index, update);
	// An older message names its sender only by session id; the session supplies its project and title.
	const href = sessionHref({ sessionId: update.sessionId, projectId: update.projectId ?? session?.workspaceId });
	const name = <span className="block truncate">{update.name === update.sessionId ? session?.title || update.name : update.name}</span>;
	const details = (
		<>
			<AgentFiles files={update} />
			{artifacts.map((path) => (
				<p key={path} className="ml-6 flex h-6 min-w-0 items-center gap-1.5 text-muted-foreground">
					{/* A listed artifact is a chip onto its preview; one the session no longer lists stays a name. */}
					<span className="min-w-0 truncate" title={path}>
						<ArtifactPathCode
							text={artifactReference(path, update.sessionId)}
							unlisted={<span className="flex min-w-0 items-center gap-1.5"><ChatFileIcon path={path} className="shrink-0" /><span className="min-w-0 truncate">{path.split("/").at(-1)}</span></span>}
						>
							{path.split("/").at(-1)}
						</ArtifactPathCode>
					</span>
				</p>
			))}
			{open ? (
				<div className="mb-2 ml-6 mt-1 min-w-0">
					<AgentProse text={detail} muted className="whitespace-pre-wrap text-xs leading-relaxed" />
				</div>
			) : null}
		</>
	);
	// Under a reports line, a row reads like a subagent's: the sender's mark where the
	// thread's arm lands, its name and state on one line, the headline under them.
	if (threaded) {
		const time = formatMessageTimestamp(update.createdAt);
		return (
			<div className="min-w-0 text-xs" data-testid="worker-update">
				<div data-thread-anchor="" className="group relative flex min-w-0 items-center gap-2 py-1.5 text-muted-foreground">
					<span aria-hidden="true" className="flex shrink-0">
						{provider
							? <AgentAvatar provider={provider} decorative className="size-icon-md" />
							: <Bot className="size-icon-sm" />}
					</span>
					<span className="flex min-w-0 flex-1 flex-col">
						<span className="flex min-w-0 items-baseline gap-2">
							{/* Over the row's toggle, so the sender still opens its session. */}
							{href ? (
								<SessionLabelLink
									href={href}
									className="relative z-10 min-w-0 font-medium text-foreground decoration-foreground/40 underline-offset-2 hover:underline"
								>
									{name}
								</SessionLabelLink>
							) : (
								<span className="min-w-0 font-medium text-foreground">{name}</span>
							)}
							{state ? (
								<span className={cn("shrink-0 text-caption", attention ? "font-medium text-status-needs-you" : "text-passive")}>{state.label}</span>
							) : null}
						</span>
						<span className="block min-w-0 truncate text-caption transition-colors group-hover:text-foreground">{headline}</span>
					</span>
					{/* The toggle is the time and chevron, stretched over the whole row. */}
					<Pressable
						aria-expanded={open}
						aria-label={[state?.label, headline, time].filter(Boolean).join(" ")}
						onClick={() => setOpen((current) => !current)}
						className="flex shrink-0 items-center gap-2 after:absolute after:inset-0 after:content-[''] focus-visible:after:rounded-md focus-visible:after:bg-interactive-hover"
					>
						<span className="text-caption tabular-nums text-passive">{time}</span>
						<ChevronRight
							aria-hidden="true"
							className={cn("size-icon-xs shrink-0 text-passive transition-transform group-hover:text-muted-foreground motion-reduce:transition-none", open && "rotate-90")}
						/>
					</Pressable>
				</div>
				{details}
			</div>
		);
	}
	return (
		<div className="min-w-0 text-xs" data-testid="worker-update">
			<div className="group -mx-1.5 flex h-7 w-[calc(100%+0.75rem)] min-w-0 items-center gap-2 rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-interactive-hover">
				<Bot aria-hidden="true" className="size-icon-sm shrink-0" />
				{/* The sender opens its session, as the "[from …]" label on a worker message does; the rest of the row expands. */}
				{href ? (
					<SessionLabelLink
						href={href}
						className="max-w-[40%] shrink-0 font-medium text-foreground decoration-foreground/40 underline-offset-2 hover:underline"
					>
						{name}
					</SessionLabelLink>
				) : (
					<span className="max-w-[40%] shrink-0 font-medium text-foreground">{name}</span>
				)}
				<Pressable
					aria-expanded={open}
					onClick={() => setOpen((current) => !current)}
					className="flex h-full min-w-0 flex-1 items-center gap-2 rounded"
				>
					{state ? (
						<span className={cn("shrink-0", attention && "font-medium text-status-needs-you")}>{state.label}</span>
					) : null}
					<span className="min-w-0 flex-1 truncate transition-colors group-hover:text-foreground">{headline}</span>
					<span className="shrink-0 tabular-nums">{(timeOnly ? formatTime : formatMessageTimestamp)(update.createdAt)}</span>
					<ChevronRight
						aria-hidden="true"
						className={cn("size-icon-xs shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")}
					/>
				</Pressable>
			</div>
			{details}
		</div>
	);
}

/** A report may name an artifact relative to its session's artifact folder; scope that to the session. */
function artifactReference(path: string, sessionId: string | undefined): string {
	const absolute = path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
	return absolute || !sessionId ? path : `${sessionId}/${path}`;
}

/** `timeOnly` is for rows under a header that already shows their date (BackgroundUpdates). */
export function WorkerUpdateRows({ updates, initiallyOpen, timeOnly }: { updates: readonly WorkerUpdate[]; initiallyOpen?: boolean; timeOnly?: boolean }) {
	return (
		<div className="flex min-w-0 flex-col">
			{updates.map((update) => (
				<WorkerUpdateRow key={update.key} update={update} initiallyOpen={initiallyOpen} timeOnly={timeOnly} />
			))}
		</div>
	);
}

/**
 * Reports AO delivered together, as one line that opens to their rows: a batch
 * that reached the orchestrator on its own, one a worker's steer carried, or
 * those a human message carried that still need the user. It is drawn like a
 * subagent team: the first senders' marks overlapping, the count, then the rows
 * threaded from those marks. A
 * report whose worker still waits on the user (stuck counts too) keeps its count
 * on the closed line; a newer update from that worker clears it.
 */
export function ReportsLine({ updates, open, onOpenChange }: {
	updates: readonly WorkerUpdate[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const index = useContext(WorkerUpdateIndexContext);
	const needsYou = updates.filter((update) => needsYouNow(index, update)).length;
	// One logo per sender, however many reports it sent.
	const senders = [...new Map(updates.map((update) => [update.sessionId ?? update.key, update])).values()];
	const stacked = senders.slice(0, 3);
	return (
		<div className="flex min-w-0 flex-col" data-testid="worker-reports">
			<Pressable
				aria-expanded={open}
				onClick={() => onOpenChange(!open)}
				// The thread under an opened line starts at its first mark (18px wide).
				data-thread-parent={open ? "" : undefined}
				// As tall as the hover actions that float under a message, so opened rows start below them.
				className="group/run inline-flex h-7 max-w-full select-none items-center gap-2 self-start focus-visible:rounded-md focus-visible:bg-interactive-hover [--thread-drop:12px] [--thread-x:9px]"
			>
				<span aria-hidden="true" className="flex shrink-0 items-center -space-x-1">
					{stacked.map((update, position) => (
						<ReportLogo key={update.key} update={update} covered={position < stacked.length - 1} />
					))}
				</span>
				<span className="flex min-w-0 items-baseline gap-2 text-xs">
					<span className="truncate font-medium text-foreground">{t("chat.reports.count", { count: updates.length })}</span>
					{needsYou > 0 ? (
						<span className="shrink-0 font-medium text-status-needs-you">{t("chat.reports.needsYou", { count: needsYou })}</span>
					) : null}
				</span>
				<ChevronRight aria-hidden="true" className={cn("size-icon-xs shrink-0 text-passive transition-transform group-hover/run:text-muted-foreground motion-reduce:transition-none", open && "rotate-90")} />
			</Pressable>
			{open ? (
				<ul className="subagent-thread mt-1 flex min-w-0 flex-col [--thread-lead:0.25rem]">
					{updates.map((update) => (
						<li key={update.key} className="min-w-0">
							<WorkerUpdateRow update={update} threaded />
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

export const senderOf = (update: WorkerUpdate) => update.sessionId ?? update.name;

export type BackgroundTally = Partial<Record<"notHandled" | "neededYou" | "stuck" | "done" | "started" | "stopped" | "reset", number>>;

const TALLY_ORDER = ["notHandled", "neededYou", "stuck", "done", "started", "stopped", "reset"] as const;
const STATE_TALLIES = TALLY_ORDER.slice(0, 4);

function pastState(t: TFunction, state: string | undefined): string | undefined {
	if (state === "needs_input") return t("chat.background.neededYou");
	if (state === "stuck") return t("chat.background.wasStuck");
	return state && (STATES[state]?.label ?? state.replaceAll("_", " "));
}

export function BackgroundUpdates({ turns, tally, failed = false, waiting = false, open, onOpenChange, children }: {
	turns: readonly { at: string; updates: readonly WorkerUpdate[] }[];
	tally?: BackgroundTally;
	failed?: boolean;
	waiting?: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const workers = new Set(turns.flatMap((turn) => turn.updates.map(senderOf))).size;
	const tallies = TALLY_ORDER.filter((name) => tally?.[name]).map((name) => t(`chat.background.tally.${name}`, { count: tally![name] }));
	const times = turns.map((turn) => turn.at).sort((a, b) => Date.parse(a) - Date.parse(b));
	const first = times[0] ?? "";
	const last = times.at(-1) ?? first;
	const start = formatMessageTimestamp(first);
	const span = new Date(first).toDateString() !== new Date(last).toDateString()
		? `${start} – ${formatMessageTimestamp(last)}`
		: formatTime(first) !== formatTime(last) && start.endsWith(formatTime(first)) ? `${start}–${formatTime(last)}` : start;
	return (
		<div className="min-w-0 text-control" data-testid="background-updates">
			<Pressable
				aria-expanded={open}
				onClick={() => onOpenChange(!open)}
				className="-mx-1.5 inline-flex h-7 max-w-full items-center gap-1.5 rounded-md px-1.5 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
			>
				{failed
					? <CircleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-destructive" />
					: <Layers aria-hidden="true" className="size-icon-sm shrink-0" />}
				<span className="min-w-0 truncate">
					<span className="font-medium text-foreground">
						{failed
							? t("chat.background.failedEarlier", { count: turns.length })
							: t(waiting ? "chat.background.waiting" : "chat.background.count", { count: turns.reduce((sum, turn) => sum + Math.max(1, turn.updates.length), 0) })}
					</span>
					{workers > 0 && !STATE_TALLIES.some((name) => tally?.[name]) ? ` · ${t("chat.background.workers", { count: workers })}` : null}
					{tallies.map((label) => ` · ${label}`).join("")} · {span}
				</span>
				<ChevronRight aria-hidden="true" className={cn("size-icon-sm shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
			</Pressable>
			{open ? <div className="chat-tree chat-tree-updates ml-1.5 mt-1 flex min-w-0 flex-col border-l border-border pl-3">{children}</div> : null}
		</div>
	);
}

export function BackgroundWorkerRow({ update, count, at, open, onOpenChange, children }: {
	update: WorkerUpdate;
	count: number;
	at: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const session = useWorkerSession(update.sessionId, update.projectId);
	const name = update.name === update.sessionId ? session?.title || update.name : update.name;
	const stateLabel = pastState(t, update.state);
	return (
		<div className="min-w-0 text-xs" data-testid="background-worker">
			<Pressable
				aria-expanded={open}
				onClick={() => onOpenChange(!open)}
				className="group -mx-1.5 flex h-7 w-[calc(100%+0.75rem)] min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-muted-foreground transition-colors hover:bg-interactive-hover"
			>
				<Bot aria-hidden="true" className="size-icon-sm shrink-0" />
				<span className="max-w-[40%] shrink-0 truncate font-medium text-foreground">{name}</span>
				<span className="shrink-0">
					{stateLabel ? `${stateLabel} · ` : null}
					{t("chat.background.updates", { count })}
				</span>
				<span className="min-w-0 flex-1 truncate group-hover:text-foreground">{splitHeadline(splitArtifacts(update.body).text).headline}</span>
				<span className="shrink-0 tabular-nums">{formatTime(at)}</span>
				<ChevronRight aria-hidden="true" className={cn("size-icon-xs shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
			</Pressable>
			{open ? <div className="mb-1 ml-[22px] flex min-w-0 flex-col">{children}</div> : null}
		</div>
	);
}

export function BackgroundTurnRow({ items, open, onOpenChange, children }: {
	items: readonly ConversationItem[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const lead = items[0];
	const updates = lead ? workerUpdatesOf(lead) : [];
	const top = updates.find((update) => update.state && STATES[update.state]?.attention) ?? updates[0];
	const senders = [...new Set(updates.map(senderOf))];
	const session = useWorkerSession(top?.sessionId, top?.projectId);
	const title = top ? undefined : renamedTitle(items);
	const name = top && (top.name === top.sessionId ? session?.title || top.name : top.name);
	const stateLabel = pastState(t, top?.state);
	const result = splitHeadline(finalReply(items)).headline;
	return (
		<div className="min-w-0 text-xs" data-testid="background-turn">
			<Pressable
				aria-expanded={open}
				onClick={() => onOpenChange(!open)}
				className="group -mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 flex-col rounded-md px-1.5 py-1 text-left text-muted-foreground transition-colors hover:bg-interactive-hover"
			>
				<span className="flex h-5 w-full min-w-0 items-center gap-2">
					{top ? <Bot aria-hidden="true" className="size-icon-sm shrink-0" /> : <Tag aria-hidden="true" className="size-icon-sm shrink-0" />}
					{top ? (
						<>
							<span className="max-w-[40%] shrink-0 truncate font-medium text-foreground">
								{name}
								{senders.length > 1 ? <span className="font-normal text-muted-foreground"> +{senders.length - 1}</span> : null}
							</span>
							{stateLabel ? (
								<span className="shrink-0">
									{updates.length > 1 ? `${t("chat.reports.count", { count: updates.length })} · ` : null}
									{stateLabel}
								</span>
							) : null}
							<span className="min-w-0 flex-1 truncate group-hover:text-foreground">{splitHeadline(splitArtifacts(top.body).text).headline}</span>
						</>
					) : (
						<span className="min-w-0 flex-1 truncate">
							<Trans t={t} i18nKey="chat.taskNamed" values={{ title }} components={{ task: <span className="font-medium text-foreground" /> }} />
						</span>
					)}
					<span className="shrink-0 tabular-nums">{lead ? formatTime(lead.createdAt) : null}</span>
					<ChevronRight aria-hidden="true" className={cn("size-icon-xs shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
				</span>
				{!open && result.length > 12 ? <span className="block w-full truncate pl-[22px] text-passive">{result}</span> : null}
			</Pressable>
			{open ? (
				<div className="mb-2 ml-[22px] mt-1 flex min-w-0 flex-col gap-2.5">
					{updates.length > 0 ? <WorkerUpdateRows updates={updates} initiallyOpen timeOnly /> : null}
					{children}
				</div>
			) : null}
		</div>
	);
}

/**
 * One sender's agent on a reports line: its bare mark, bitten where the
 * next sits (as a subagent team's are), so two senders read as two marks.
 */
function ReportLogo({ update, covered }: { update: WorkerUpdate; covered: boolean }) {
	const subagent = useContext(SubagentSessionsContext)?.get(update.sessionId ?? "");
	const provider = useWorkerSession(update.sessionId, update.projectId)?.provider ?? subagent?.harness;
	return (
		<span
			data-report-logo=""
			// The next mark's centre is 23px in (18px less the 4px overlap, plus 9px); 1px more is the gap.
			className={cn("grid size-icon-lg shrink-0 place-items-center", covered && "[mask-image:radial-gradient(circle_at_23px_50%,transparent_10px,#000_10.5px)]")}
		>
			{provider ? <AgentAvatar provider={provider} decorative /> : <Bot className="size-icon-md text-muted-foreground" />}
		</span>
	);
}

/**
 * In a worker's chat, a message another agent sent it (its orchestrator, or a
 * sibling worker), drawn as a bubble on the left: a header with the sender's
 * avatar, linked name, what it is and the time, then what it sent. An automation
 * run's prompt, and what an outside tool relayed through AO's API (`[via Grok
 * Bot] …`), draw the same way in any chat. Any other message draws as `children`.
 */
export function FromAgent({ item, queued, status, children }: { item: ConversationItem; queued?: boolean; status?: ReactNode; children: ReactNode }) {
	const { t } = useTranslation();
	const updates = workerUpdatesOf(item);
	const update = updates.length === 1 && !updates[0]!.state ? updates[0] : undefined;
	const source = useWorkerSource(update?.sessionId, update?.projectId);
	const projectId = useContext(ChatProject);
	const via = relayedVia(item);
	if (via?.automation) {
		const findable = item.kind === "message" && item.origin === "human" && !queued;
		return (
			<div className="group/message min-w-0" data-find-message-id={findable ? item.id : undefined}>
				<SenderBubble
					avatar={<CalendarClock aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />}
					name={via.name || t("composerMenu.automation")}
					href="ao://automations"
					kind={via.name ? t("composerMenu.automation") : undefined}
					createdAt={item.createdAt}
					queued={queued}
				>
					<CollapsibleHumanBody stateKey={via.body}>
						<div data-chat-message-body="" className={USER_BODY_CLASS}>
							<UserMarkdown text={via.body} />
						</div>
					</CollapsibleHumanBody>
				</SenderBubble>
				<div className="mt-1 flex min-h-7 items-center gap-2">
					{status}
					<div className={cn("flex", !status && "-ml-1.5 opacity-0 transition-opacity duration-normal ease-out focus-within:opacity-100 group-hover/message:opacity-100 motion-reduce:transition-none")}>
						<CopyButton text={via.body} label={t("chat.bubbleMenu.copy")} copiedLabel={t("settings.connectors.signInDialog.copied")} compact />
					</div>
				</div>
			</div>
		);
	}
	if (via) {
		const terminal = /^ao send(?= |$)/.test(via.name);
		const [agent = "", ...rest] = via.name.split(" ");
		const grokBot = /^grok bot\b/i.test(via.name);
		const exactPrefix = !grokBot && Object.hasOwn(AGENT_LABELS, agent) ? (agent as AgentId) : undefined;
		const lower = via.name.toLowerCase();
		const exactName = !exactPrefix && !grokBot
			? (Object.hasOwn(AGENT_LABELS, lower)
				? (lower as AgentId)
				: (Object.keys(AGENT_LABELS) as AgentId[]).find((id) => AGENT_LABELS[id].toLowerCase() === lower))
			: undefined;
		const harness = exactPrefix ?? exactName;
		const name = terminal
			? t("settings.sessionInterface.terminal") + via.name.slice("ao send".length)
			: exactPrefix
				? [AGENT_LABELS[exactPrefix], ...rest].join(" ")
				: exactName
					? AGENT_LABELS[exactName]
					: via.name;
		const files = agentParts(via.body, item.kind === "message" ? item.cloudAttachments : item.detail?.cloudAttachments);
		const images = item.kind === "activity" && !files.paths ? (item.detail?.content ?? []).filter((content) => content.type === "image") : [];
		const body = <AgentBody files={files} />;
		const bubble = (
			<SenderBubble avatar={<SenderAvatar provider={grokBot ? "grok" : harness} terminal={terminal} />} name={name} kind={grokBot ? t("chat.sender.externalBot") : undefined} createdAt={item.createdAt} queued={queued}>
				{body}
			</SenderBubble>
		);
		const senderHost = senderHostOf(item);
		const remote = senderHost ? null : remoteSenderIn(via.name);
		return (
			<>
				{senderHost ? (
					<HostSender sender={senderHost} createdAt={item.createdAt} queued={queued} fallback={bubble}>
						{body}
					</HostSender>
				) : remote ? (
					<RemoteSender sessionId={remote[1]!} senderName={via.name} createdAt={item.createdAt} queued={queued} fallback={bubble}>
						{body}
					</RemoteSender>
				) : bubble}
				<ConversationContentItems
					content={images}
					ariaLabel="Steered attachments"
					imageLabel="Image"
					imageAlt={(position) => `Steered attachment ${position}`}
					className="mt-2"
				/>
				{status ? <div className="mt-1 flex items-center">{status}</div> : null}
			</>
		);
	}
	if (!update) return <>{children}</>;
	if (!source) {
		if (!update.paths?.length && !update.cloudAttachments?.length) return <>{children}</>;
		return (
			<SenderBubble avatar={<SenderAvatar />} name={update.name} href={sessionHref(update)} createdAt={update.createdAt} queued={queued}>
				<AgentBody files={update} />
			</SenderBubble>
		);
	}
	const { session, workspace } = source;
	const name = session.kind === "orchestrator" ? t("shell.orchestrator") : session.title || update.name;
	const href = sessionHref({ sessionId: update.sessionId, projectId: update.projectId ?? session.workspaceId });
	const kind = senderProject(source, projectId);
	const row = (
		<SenderBubble avatar={<SenderAvatar provider={session.provider} label={agentLabel(session.provider)} />} name={name} href={href} kind={kind} createdAt={update.createdAt} queued={queued}>
			<AgentBody files={update} />
		</SenderBubble>
	);
	return session.kind === "orchestrator" && workspace.identity && href ? (
		<OrchestratorSender workspace={workspace} href={href} kind={kind} createdAt={update.createdAt} fallback={row}>
			<AgentBody files={update} />
		</OrchestratorSender>
	) : row;
}

/** The project this chat's session belongs to, so a sender from another one says so. */
export const ChatProject = createContext<string | undefined>(undefined);
/** Drawn at the end of a chat until the user first writes in it. */
export const NewChatOffer = createContext<ReactNode>(null);

/** This chat's own title, the headline of its opening brief ({@link OpeningBrief}). */
export const OpeningBriefTitle = createContext<string | undefined>(undefined);

export function openingBriefTitle(session: WorkspaceSession | undefined, title: string | undefined): string | undefined {
	const own = title?.trim();
	return own && own !== session?.id ? own : undefined;
}

/**
 * Whether a user message is the brief another session opened this chat with
 * (the daemon records its sender), rather than the user's own words. A brief
 * from before the daemon recorded one keeps the user's bubble: a promptless
 * spawn's first message is the user's, and nothing tells the two apart.
 */
export function isOpeningBrief(message: ConversationMessage): boolean {
	return Boolean(message.senderSessionId?.trim());
}

/**
 * The brief an agent started this session with (an orchestrator's `ao spawn`),
 * drawn as that agent's message, as {@link FromAgent} draws what it sends later:
 * its bot's mascot and name, or its avatar and name. Under it, the task's title
 * and the brief's first line, the whole brief one click away. A sender the
 * session list cannot find (still loading, or not this viewer's to open) draws
 * as an unlinked orchestrator row, never as the person whose task it is.
 */
export function OpeningBrief({ message, queued, status, open, onOpenChange }: {
	message: ConversationMessage;
	queued?: boolean;
	/** Where the brief's turn stands (a login refusal), under the card as under the bubble. */
	status?: ReactNode;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const title = useContext(OpeningBriefTitle);
	const projectId = useContext(ChatProject);
	const senderId = message.senderSessionId?.trim();
	const source = useWorkerSource(senderId, message.senderProjectId);
	const text = humanVisibleText(message.text);
	const files = agentParts(senderId ? stripSteerSenderPrefix(text, senderId) : text, message.cloudAttachments);
	const summary = (
		<>
			<AgentFiles files={files} />
			<BriefSummary messageId={message.id} title={title} body={files.body} open={open} onOpenChange={onOpenChange} />
		</>
	);
	if (!source) {
		return (
			<div className="min-w-0" data-chat-focus-id={message.id}>
				<SenderBubble avatar={<SenderAvatar />} name={t("shell.orchestrator")} createdAt={message.createdAt} queued={queued}>
					{summary}
				</SenderBubble>
				{status ? <div className="mt-1 flex items-center">{status}</div> : null}
			</div>
		);
	}
	const { session, workspace } = source;
	const orchestrator = session.kind === "orchestrator";
	const name = orchestrator ? t("shell.orchestrator") : session.title || message.senderDisplayName || session.id;
	const href = sessionHref({ sessionId: session.id, projectId: message.senderProjectId ?? session.workspaceId });
	const kind = senderProject(source, projectId);
	const row = (
		<SenderBubble avatar={<SenderAvatar provider={session.provider} label={agentLabel(session.provider)} />} name={name} href={href} kind={kind} createdAt={message.createdAt} queued={queued}>
			{summary}
		</SenderBubble>
	);
	return (
		<div className="min-w-0" data-chat-focus-id={message.id}>
			{orchestrator && workspace.identity && href ? (
				<OrchestratorSender workspace={workspace} href={href} kind={kind} createdAt={message.createdAt} fallback={row}>
					{summary}
				</OrchestratorSender>
			) : row}
			{status ? <div className="mt-1 flex items-center">{status}</div> : null}
		</div>
	);
}

/**
 * The brief folded to the task's title and its first line (the brief's first
 * two lines when the chat has no title), opening in place to the whole brief.
 * Open, it is the message Find searches and highlights.
 */
function BriefSummary({ messageId, title, body, open, onOpenChange }: {
	messageId: string;
	title?: string;
	body: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const lines = useMemo(() => markdownPreviewLines(body), [body]);
	const heading = title ?? lines[0];
	const line = title ? lines[0] : lines[1];
	const shown = title ? 1 : 2;
	const headingRef = useRef<HTMLParagraphElement>(null);
	const lineRef = useRef<HTMLParagraphElement>(null);
	const [cut, setCut] = useState(false);
	useLayoutEffect(() => {
		const elements = [headingRef.current, lineRef.current].filter((element): element is HTMLParagraphElement => element !== null);
		if (elements.length === 0 || open) return;
		const measure = () => setCut(elements.some((element) => element.scrollWidth > element.clientWidth + 1));
		measure();
		const observer = new ResizeObserver(measure);
		elements.forEach((element) => observer.observe(element));
		return () => observer.disconnect();
	}, [open, heading, line]);
	const folds = lines.length > shown || cut;
	return (
		<div className="min-w-0" data-find-message-id={open ? messageId : undefined} data-opening-brief="">
			{heading && !(open && !title) ? <p ref={headingRef} className="truncate text-foreground">{heading}</p> : null}
			{open ? (
				<div data-chat-message-body="">
					<AgentProse text={body} />
				</div>
			) : line ? (
				<p ref={lineRef} className="truncate text-muted-foreground">{line}</p>
			) : null}
			{folds || open ? <FoldToggle open={open} onClick={() => onOpenChange(!open)} /> : null}
		</div>
	);
}

function OrchestratorSender({ workspace, href, kind, createdAt, fallback, children }: { workspace: WorkspaceSummary; href: string; kind?: string; createdAt: string; fallback: ReactNode; children: ReactNode }) {
	const bot = useProjectOrchestratorBot(workspace);
	if (!bot) return <>{fallback}</>;
	return <SenderBubble avatar={<BotMascot color={bot.color} size="sm" />} name={bot.name} href={href} kind={kind} createdAt={createdAt}>{children}</SenderBubble>;
}

// The name a sender gets once `ao send` (sender) and the daemon (senderName) have cleaned and cut it.
function storedSenderName(name: string): string {
	const sent = [...name.replace(/[\]#\n]/g, "")].slice(0, 60).join("");
	return [...sent.replace(/(?![\t\r])\p{Cc}/gu, "").split(/\p{White_Space}+/u).filter(Boolean).join(" ")].slice(0, 60).join("");
}

/**
 * A message a session on another machine sent here, named by that machine's
 * host id: drawn as that session's own sender (its bot's mascot and name, or
 * its orchestrator's), under the machine's current name, and opening it there.
 * A machine this desktop does not know keeps `fallback`.
 */
function HostSender({ sender, createdAt, queued, fallback, children }: { sender: SenderHost; createdAt: string; queued?: boolean; fallback: ReactNode; children: ReactNode }) {
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const saved = hosts.find((host) => host.hostId === sender.hostId);
	const thisComputer = useMachineId(!saved) === sender.hostId;
	if (thisComputer) return <LocalHostSender sender={sender} createdAt={createdAt} queued={queued} fallback={fallback}>{children}</LocalHostSender>;
	if (!saved) return <>{fallback}</>;
	const unlisted = <UnlistedSender hostId={saved.hostId} hostLabel={saved.label} sender={sender} createdAt={createdAt} queued={queued}>{children}</UnlistedSender>;
	return (
		<RemoteHostSender hostId={saved.hostId} hostLabel={saved.label} connected={saved.status === "connected"} sessionId={sender.sessionId} createdAt={createdAt} queued={queued} fallback={unlisted}>
			{children}
		</RemoteHostSender>
	);
}

function LocalHostSender({ sender, createdAt, queued, fallback, children }: { sender: SenderHost; createdAt: string; queued?: boolean; fallback: ReactNode; children: ReactNode }) {
	const source = useLocalSession(sender.sessionId);
	if (!source) return <>{fallback}</>;
	return <RemoteSessionSender hostId={LOCAL_HOST} source={source} createdAt={createdAt} queued={queued}>{children}</RemoteSessionSender>;
}

/** A sender on a known machine whose lists do not have it (yet): its session id, under the machine's current name. */
function UnlistedSender({ hostId, hostLabel, sender, createdAt, queued, children }: { hostId: string; hostLabel: string; sender: SenderHost; createdAt: string; queued?: boolean; children: ReactNode }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { projectId, sessionId } = sender;
	const open = useCallback(() => void navigate(sessionNavigateTarget(projectId, sessionId, hostId)), [hostId, navigate, projectId, sessionId]);
	const bubble = (
		<SenderBubble avatar={<SenderAvatar />} name={sessionId} href={sessionHref({ sessionId, projectId })} linkHostId={hostId} kind={t("shell.runsOnHost", { host: hostLabel })} createdAt={createdAt} queued={queued}>
			{children}
		</SenderBubble>
	);
	return projectId ? <ChatSessionLinkOpener projectId={projectId} sessionId={sessionId} open={open}>{bubble}</ChatSessionLinkOpener> : bubble;
}

/**
 * A message a session on one of the saved machines sent here, matched by the
 * machine name in its sender label (a message from before senders carried
 * their machine's host id). One no saved machine matches keeps `fallback`.
 */
function RemoteSender({ sessionId, senderName, createdAt, queued, fallback, children }: { sessionId: string; senderName: string; createdAt: string; queued?: boolean; fallback: ReactNode; children: ReactNode }) {
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const matches = hosts.filter((host) => storedSenderName(`${sessionId} on ${host.label}`) === senderName);
	if (matches.length !== 1) return <>{fallback}</>;
	const host = matches[0]!;
	return <RemoteHostSender hostId={host.hostId} hostLabel={host.label} connected={host.status === "connected"} sessionId={sessionId} createdAt={createdAt} queued={queued} fallback={fallback}>{children}</RemoteHostSender>;
}

function RemoteHostSender({ hostId, hostLabel, connected, sessionId, createdAt, queued, fallback, children }: { hostId: string; hostLabel: string; connected: boolean; sessionId: string; createdAt: string; queued?: boolean; fallback: ReactNode; children: ReactNode }) {
	const source = useRemoteHostSession(hostId, sessionId, { fetch: connected });
	if (!source) return <>{fallback}</>;
	return <RemoteSessionSender hostId={hostId} hostLabel={hostLabel} source={source} createdAt={createdAt} queued={queued}>{children}</RemoteSessionSender>;
}

/**
 * A session on another machine (or on this computer, when this chat is on
 * another machine) as the sidebar draws it: an orchestrator as its bot, a
 * worker under its orchestrator's mascot, opening on that machine.
 */
function RemoteSessionSender({ hostId, hostLabel, source, createdAt, queued, children }: { hostId: string; hostLabel?: string; source: SenderSource; createdAt: string; queued?: boolean; children: ReactNode }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { workspace, session, owner } = source;
	const orchestrator = session.kind === "orchestrator";
	const projectBot = useProjectOrchestratorBot(workspace);
	const ownerBot = useProjectOrchestratorBot(owner ?? workspace);
	const bot = orchestrator ? projectBot : undefined;
	const mascot = bot ?? ownerBot;
	const showsBot = Boolean(bot);
	const open = useCallback(
		() => void navigate(showsBot ? projectBotTarget(workspace) : sessionNavigateTarget(workspace.id, session.id, hostId)),
		[hostId, navigate, session.id, showsBot, workspace],
	);
	const name = bot?.name || (orchestrator ? t("shell.orchestrator") : session.title || session.id);
	const avatar = mascot ? <BotMascot color={mascot.color} size="sm" /> : <SenderAvatar provider={session.provider} label={agentLabel(session.provider)} />;
	const kind = hostLabel ? t("shell.runsOnHost", { host: hostLabel }) : undefined;
	return (
		<ChatSessionLinkOpener projectId={workspace.id} sessionId={session.id} open={open}>
			<SenderBubble avatar={avatar} name={name} href={sessionHref({ sessionId: session.id, projectId: workspace.id })} linkHostId={hostId} kind={kind} createdAt={createdAt} queued={queued}>
				{children}
			</SenderBubble>
		</ChatSessionLinkOpener>
	);
}

/** `label` names the agent for screen readers, where the sender's name does not. */
function SenderAvatar({ provider, terminal, label }: { provider?: string; terminal?: boolean; label?: string }) {
	const Icon = terminal ? Terminal : Bot;
	if (!provider) return <Icon aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />;
	const avatar = <AgentAvatar provider={provider} decorative className="size-4 shrink-0" />;
	return label ? <span role="img" aria-label={label} className="inline-flex shrink-0">{avatar}</span> : avatar;
}

/** The sender's project, when it is not this chat's. */
function senderProject({ workspace }: { workspace: WorkspaceSummary }, projectId: string | undefined): string | undefined {
	return projectId && workspace.id !== projectId ? workspace.name : undefined;
}

function SenderBubble({ avatar, name, href, linkHostId, kind, createdAt, queued, children }: { avatar: ReactNode; name: string; href?: string; linkHostId?: string; kind?: string; createdAt: string; queued?: boolean; children: ReactNode }) {
	const link = href ? (
		<SessionLabelLink href={href} className="min-w-0 truncate font-medium text-foreground decoration-foreground/40 underline-offset-2 hover:underline">
			{name}
		</SessionLabelLink>
	) : null;
	return (
		<div className="min-w-0">
			<div className={cn(REPLY_BUBBLE_CLASS, "min-w-0")} data-testid="agent-message">
				<div className="mb-1 flex min-w-0 items-center gap-2">
					{avatar}
					{link ? (linkHostId ? <ChatLinkHost hostId={linkHostId}>{link}</ChatLinkHost> : link) : <span className="min-w-0 truncate font-medium text-foreground">{name}</span>}
					{kind && kind !== name ? <span className="max-w-1/2 shrink-0 truncate text-xs text-muted-foreground">{kind}</span> : null}
					<span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{formatMessageTimestamp(createdAt)}</span>
				</div>
				{children}
			</div>
			{queued ? <div className="mt-1"><QueuedNote /></div> : null}
		</div>
	);
}

/**
 * Content folded after five lines, with "Show more" whenever the fold hides
 * something. Re-measured as the chat resizes, so hidden text always comes with a
 * way to open it.
 */
export function Folded({ watch, children }: { watch: unknown; children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const body = useRef<HTMLDivElement>(null);
	const folds = useClipped(body, open, watch);
	return (
		<>
			<div ref={body} className={cn("min-w-0", !open && "line-clamp-5")} onToggle={(event) => (event.target as HTMLDetailsElement).open && setOpen(true)}>
				<div>{children}</div>
			</div>
			{folds || open ? (
				<FoldToggle
					open={open}
					onClick={() => {
						if (open) body.current?.querySelectorAll("details[open]").forEach((details) => details.removeAttribute("open"));
						setOpen(!open);
					}}
				/>
			) : null}
		</>
	);
}

function FoldToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
	const { t } = useTranslation();
	return (
		<Pressable
			aria-expanded={open}
			onClick={onClick}
			className="mt-1 inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
		>
			{t(open ? "shell.showLess" : "shell.showMore")}
			<ChevronDown aria-hidden="true" className={cn("size-icon-xs transition-transform motion-reduce:transition-none", open && "rotate-180")} />
		</Pressable>
	);
}

/** A task-naming prompt and its rename, drawn as the one fact they produced. */
export function TaskNamedLine({ title }: { title: string }) {
	const { t } = useTranslation();
	return (
		<p className="flex h-7 min-w-0 items-center gap-2 text-xs text-muted-foreground">
			<Tag aria-hidden="true" className="size-icon-sm shrink-0" />
			<span className="min-w-0 truncate">
				<Trans t={t} i18nKey="chat.taskNamed" values={{ title }} components={{ task: <span className="font-medium text-foreground" /> }} />
			</span>
		</p>
	);
}

// What `ao spawn` prints: `spawned session <id> "<name>" (<status>)` locally, `spawned <id> (<status>)` in AO Cloud.
// ponytail: reads command output; #6507's session.spawned rows replace this once merged.
const SPAWNED = /\bspawned\s+(?:session\s+([\w.-]+)|([\w.-]+)\s+\()/i;

const SPAWN_COMMAND = /\bao'?\s+spawn\b/;

export function spawnedSessionIds(items: readonly ConversationItem[]): string[] {
	const ids: string[] = [];
	for (const item of items) {
		if (item.kind !== "activity" || item.activityKind !== "command" || item.status !== "completed") continue;
		if (!SPAWN_COMMAND.test(item.detail?.command ?? item.summary)) continue;
		const match = SPAWNED.exec(item.detail?.output ?? "");
		if (match) ids.push((match[1] ?? match[2])!);
	}
	return ids;
}

/** The nearest `ao spawn` in `before`, a turn's items up to a spawn's record, that can have started that worker. */
export function spawnCommandOf(sessionId: string, before: readonly ConversationItem[]): ConversationItem | undefined {
	let stepped = false;
	return before.findLast((item) => {
		if (item.kind === "activity" && item.activityKind === "command" && SPAWN_COMMAND.test(item.detail?.command ?? item.summary)) {
			if (item.status === "running" || item.status === "pending") return true;
			const output = item.detail?.output ?? "";
			if (output.split(/[^\w.-]+/).includes(sessionId)) return true;
			// Its output can be cut or redirected; it still made the worker if the agent did nothing else in between.
			if (!stepped && !SPAWNED.test(output)) return true;
		}
		stepped ||= item.kind === "message" ? item.role === "assistant" : item.activityKind === "command" || item.activityKind === "mcp_tool";
		return false;
	});
}

function completedActionTarget(item: ConversationItem, action: string): string | undefined {
	if (item.kind !== "activity" || item.activityKind !== "ao_action" || item.status !== "completed") return undefined;
	if (item.detail?.action !== action) return undefined;
	const target = item.detail.targetSessionId;
	return typeof target === "string" && target !== "" ? target : undefined;
}

/**
 * The worker a spawn the daemon recorded started. The daemon writes it the moment
 * the session exists, well before the provider reports `ao spawn` finished.
 */
export function spawnedBy(item: ConversationItem): string | undefined {
	return isSubagentSpawn(item) ? undefined : completedActionTarget(item, "session.spawned");
}

/** A worker a recorded spawn started, with the name, harness and link the record carries. */
export type SpawnedWorker = { sessionId: string; displayName?: string; harness?: string; href?: string; createdAt?: string; routine?: boolean };

/** The worker a recorded spawn started, as its record names it, for a row the session list can't fill. */
export function spawnedWorker(item: ConversationItem): SpawnedWorker | undefined {
	const sessionId = spawnedBy(item);
	if (!sessionId || item.kind !== "activity") return undefined;
	const { displayName, harness, href, routine } = item.detail ?? {};
	return { sessionId, displayName, harness, href: href && isSessionLink(href) ? href : undefined, createdAt: item.createdAt, routine: routine === true || undefined };
}

/**
 * A worker a routine runs in. It is hidden: the session list never has it and its
 * link opens nothing, so a bot's chat shows no card for it; the bot says what it found.
 * The daemon marks its spawn with `routine`; the worker's name plays no part.
 */
export function isRoutineWorker(spawn: SpawnedWorker): boolean {
	return spawn.routine === true;
}

/** The worker a termination the daemon recorded ended. */
export function terminatedBy(item: ConversationItem): string | undefined {
	return completedActionTarget(item, "session.terminated");
}

/**
 * The workers a turn started that have not answered yet: those the daemon recorded
 * it spawning, then any only `ao spawn` output names (a daemon too old to record the spawn).
 */
export function waitingSpawns(recorded: readonly SpawnedWorker[], commandSessionIds: readonly string[], index: WorkerUpdateIndex | null, ended: ReadonlySet<string> = NO_ENDED_SPAWNS): SpawnedWorker[] {
	const unrecorded = commandSessionIds.filter((id) => !index?.spawnRecorded.has(id) && !recorded.some((spawn) => spawn.sessionId === id));
	return [...recorded, ...unrecorded.map((sessionId) => ({ sessionId }))]
		.filter((spawn) => !index?.latest.has(spawn.sessionId) && !ended.has(spawn.sessionId));
}

const NO_ENDED_SPAWNS: ReadonlySet<string> = new Set();

/** The spawned workers no turn waits on any longer though they never answered ({@link useEndedSpawns}). */
export const EndedSpawnsContext = createContext<ReadonlySet<string>>(NO_ENDED_SPAWNS);

/** A worker that will not answer: terminated, exited, never started, or gone from the session list. */
function cannotAnswer(session: WorkspaceSession | undefined): boolean {
	return !session || session.isTerminated || session.status === "terminated" || session.provisionState === "failed"
		|| session.activity?.state === "exited" || session.status === "exited";
}

const SPAWNS_OF = new WeakMap<ConversationItem, readonly string[]>();

/**
 * The workers one row started, recorded or named by `ao spawn` output. Cached per row
 * so a streamed delta, which keeps earlier rows' identity, skips the output regex.
 */
function spawnsOf(item: ConversationItem): readonly string[] {
	let ids = SPAWNS_OF.get(item);
	if (!ids) SPAWNS_OF.set(item, ids = [spawnedBy(item) ?? [], spawnedSessionIds([item])].flat());
	return ids;
}

/**
 * The workers this chat spawned that ended without answering, once a later turn has
 * started. Until then the row under the reply is where the chat says how the worker
 * ended; after it the row would stay for good and hold its turn out of the background
 * fold, so the spawn goes back into Worked for with the rest of the turn's work.
 * The same set until a worker joins or leaves it, since the session list changes
 * with every session event.
 */
export function useEndedSpawns(items: readonly ConversationItem[] | undefined): ReadonlySet<string> {
	const workspaces = useChatLinkWorkspaces();
	const previous = useRef(NO_ENDED_SPAWNS);
	return useMemo(() => {
		const lastOfTurn = items?.findLast((item) => item.turnId);
		// An empty list has not loaded, so it says nothing about which workers are gone.
		if (!items || !lastOfTurn || workspaces.length === 0) return previous.current = NO_ENDED_SPAWNS;
		const sessions = new Map(workspaces.flatMap((workspace) => workspace.sessions.map((session) => [session.id, session] as const)));
		const ended = new Set<string>();
		for (const item of items) {
			if (item.sequence >= lastOfTurn.sequence) break;
			if (item.turnId === lastOfTurn.turnId) continue;
			for (const id of spawnsOf(item)) {
				if (cannotAnswer(sessions.get(id))) ended.add(id);
			}
		}
		if (ended.size === 0) return previous.current = NO_ENDED_SPAWNS;
		return previous.current = sameSet(previous.current, ended) ? previous.current : ended;
	}, [items, workspaces]);
}

/**
 * The workers a turn started, under its reply: one reply-arrow row per worker
 * until it answers (`waitingSpawns`); its reports then say where it is. A row opens
 * the worker's session, and hovering it opens the card a session link shows.
 */
export function SpawnedAgents({ spawns }: { spawns: readonly SpawnedWorker[] }) {
	return (
		<ul data-testid="spawned-agents" className="m-0 flex min-w-0 max-w-full list-none flex-col items-start p-0">
			{spawns.map((spawn) => (
				<SpawnedAgentRow key={spawn.sessionId} spawn={spawn} />
			))}
		</ul>
	);
}

/**
 * The workers a turn started, in a bubbles chat (a bot's): one card each, under
 * the turn's replies. A card shows the worker's agent, its title and the
 * sidebar's mark for where it is now, and opens its session; hovering it opens
 * the card a session link shows.
 */
export function SpawnedAgentsBubble({ spawns }: { spawns: readonly SpawnedWorker[] }) {
	return (
		<div className="flex min-w-0 flex-1 flex-col items-start gap-0.5" data-testid="spawned-agents">
			{spawns.map((spawn) => <SpawnedAgentCard key={spawn.sessionId} spawn={spawn} />)}
		</div>
	);
}

// Shaped like a reply bubble: its fill, padding and text, so a worker reads as part of what the bot said.
const AGENT_CARD_CLASS = "chat-agent-card flex w-fit max-w-[min(78%,400px)] min-w-0 items-center gap-2.5 px-3 py-2.5 text-sm leading-body-md text-foreground no-underline";

type CardGlyph = "working" | "fixing" | "input" | "attention" | "review" | "ready" | "merged" | "pr" | "idle";
type CardState = { glyph: CardGlyph; label: string };

function attentionLabelKey(displayStatus: string | undefined) {
	if (displayStatus === "CI failing") return "shell.activityCiFailing" as const;
	if (displayStatus === "Merge conflicts") return "shell.activityConflicts" as const;
	if (displayStatus === "Changes requested") return "shell.activityChangesRequested" as const;
	return "shell.activityAttention" as const;
}

/** Where a spawned worker is now, from its session and its newest report, in the sidebar's marks and words. */
function workerCardState(session: WorkspaceSession | undefined, report: WorkerUpdate | undefined, t: TFunction): CardState {
	if (!session) return { glyph: "idle", label: t("session.statusUnavailable") };
	if (session.provisionState === "provisioning") return { glyph: "working", label: t("chat.subagent.line.starting") };
	if (session.provisionState === "failed") return { glyph: "attention", label: t("inspector.workersReason.startup_failed") };
	if (session.isTerminated || session.status === "terminated") {
		return session.prs.some((pr) => pr.state === "merged")
			? { glyph: "merged", label: t("shell.activityMerged") }
			: { glyph: "idle", label: t("inspector.workersState.ended") };
	}
	if (session.activity?.state === "active" || session.status === "working") {
		return session.displayStatus === "Fixing CI failures"
			? { glyph: "fixing", label: t("shell.activityFixingCi") }
			: { glyph: "working", label: t("shell.activityWorking") };
	}
	const reportWaiting = !!report?.state && !!STATES[report.state]?.attention && !(Date.parse(session.lastInteractionAt ?? "") > Date.parse(report.createdAt));
	if (reportWaiting || sessionNeedsInput(session)) return { glyph: "input", label: t("chat.subagent.state.waiting") };
	const marker = getSessionRowMarker(session);
	if (marker === "attention") return { glyph: "attention", label: t(attentionLabelKey(session.displayStatus)) };
	if (marker === "review") return { glyph: "review", label: t("inspector.workersState.review") };
	if (marker === "ready") return { glyph: "ready", label: t("shell.activityReady") };
	if (marker === "merged") return { glyph: "merged", label: t("shell.activityMerged") };
	const open = session.prs.find((pr) => pr.state === "open" || pr.state === "draft");
	if (open) return { glyph: "pr", label: prQuickStatus(open).label };
	if (report?.state === "done") return { glyph: "idle", label: t("chat.subagent.state.done") };
	if (session.activity?.state === "exited" || session.status === "exited") return { glyph: "idle", label: t("inspector.workersState.ended") };
	return { glyph: "idle", label: t("activity.idle") };
}

function CardStateGlyph({ glyph }: { glyph: CardGlyph }) {
	if (glyph === "working" || glyph === "fixing") return <SessionActivityGlyph state={glyph === "fixing" ? "fixing_ci" : "working"} />;
	if (glyph === "pr") return <GitPullRequest className="-mx-0.5 size-icon-xs text-muted-foreground" />;
	if (glyph === "idle") return <SessionActivityGlyph state="read" />;
	return <SessionMarkerIcon marker={glyph} />;
}

/**
 * One line whatever the worker's state: the mark takes a fixed slot and the title
 * truncates, so a change of state never moves the card or the chat under it.
 */
function SpawnedAgentCard({ spawn }: { spawn: SpawnedWorker }) {
	const { t } = useTranslation();
	const { sessionId } = spawn;
	const session = useWorkerSession(sessionId);
	const hiddenReports = useContext(HiddenWorkerReportsContext);
	const shownReports = useContext(WorkerUpdateIndexContext);
	const state = workerCardState(session, (hiddenReports ?? shownReports)?.latest.get(sessionId), t);
	const working = state.glyph === "working" || state.glyph === "fixing";
	// Before the session list has the worker, or once it is deleted, its spawn record names it.
	const name = session?.title || spawn.displayName || sessionId;
	const provider = session?.provider ?? spawn.harness;
	const href = session ? sessionHref({ sessionId, projectId: session.workspaceId }) : spawn.href;
	const body = (
		<>
			{provider ? <AgentAvatar decorative provider={provider} className="size-icon-md shrink-0" /> : null}
			<span className={cn("min-w-0 flex-1 truncate", working && "chat-working-sweep-host")}>
				<span className={cn(working && "text-muted-foreground")}>{name}</span>
				{working ? <WorkingSweep text={name} /> : null}
				<span className="sr-only">{`, ${state.label}`}</span>
			</span>
			<span aria-hidden="true" className="flex size-icon-sm shrink-0 items-center justify-center" data-worker-state={state.glyph}>
				<CardStateGlyph glyph={state.glyph} />
			</span>
			{href ? <ChevronRight aria-hidden="true" className="size-icon-md shrink-0 text-passive" /> : null}
		</>
	);
	if (!href) return <div className={AGENT_CARD_CLASS} data-testid="spawned-agent">{body}</div>;
	return (
		<SessionLabelLink
			href={href}
			preview={{ side: "top", align: "start", detail: session?.provisionState === "failed" ? session.provisionError : undefined }}
			className={AGENT_CARD_CLASS}
		>
			<span className="contents" data-testid="spawned-agent">{body}</span>
		</SessionLabelLink>
	);
}

type SpawnGlyph = "loader" | "alert" | "review" | "ready" | "merged" | "exited" | "terminated" | "quiet";
type WaitingState = { label: string; glyph: SpawnGlyph };

const PR_STATES = {
	review: { label: "Needs approval", glyph: "review" },
	ready: { label: "Ready to merge", glyph: "ready" },
	merged: { label: "Merged", glyph: "merged" },
} as const satisfies Record<string, WaitingState>;

/** The PR state a session's sidebar row shows, once a PR decides it. */
function prState(session: WorkspaceSession): WaitingState | undefined {
	const marker = getSessionRowMarker(session);
	// Failing CI, conflicts or requested changes: the sidebar's red alert.
	if (marker === "attention") return { label: session.displayStatus ?? "Needs attention", glyph: "alert" };
	// A session waiting on its person outranks its PR, as it does in the sidebar.
	if (marker === "input") return { label: "Needs input", glyph: "alert" };
	// AO's own review that failed or was cancelled keeps its name.
	if (marker === "review" && (session.displayStatus === "Review failed" || session.displayStatus === "Review cancelled")) {
		return { label: session.displayStatus, glyph: "review" };
	}
	return marker ? PR_STATES[marker] : undefined;
}

/** Where a worker that has not answered yet is now, read from its session's durable facts. */
function waitingState(session: WorkspaceSession | undefined): WaitingState {
	// A terminated session can't answer, whatever activity it last reported.
	if (session?.isTerminated || session?.status === "terminated") return { label: "Terminated", glyph: "terminated" };
	if (session?.status === "needs_input" || session?.activity?.state === "waiting_input" || session?.activity?.state === "blocked") {
		return { label: "Needs input", glyph: "alert" };
	}
	if (session?.provisionState === "provisioning") return { label: "Starting", glyph: "loader" };
	if (session?.provisionState === "failed") return { label: "Start failed", glyph: "alert" };
	if (session?.activity?.state === "exited" || session?.status === "exited") return { label: "Exited", glyph: "exited" };
	if (session?.statusReadiness === "checking") return { label: "Checking", glyph: "quiet" };
	if (!session || session.statusReadiness === "unavailable"
		|| session.activity?.state === "unknown" || session.status === "unknown" || session.status === "no_signal") {
		return { label: "Status unavailable", glyph: "quiet" };
	}
	if (session.activity?.state === "idle" || session.status === "idle") return prState(session) ?? { label: "Idle", glyph: "quiet" };
	if (session.activity?.state === "active" || session.status === "working") return { label: "Working", glyph: "loader" };
	return prState(session) ?? { label: "Status unavailable", glyph: "quiet" };
}

const PR_GLYPH_TONE: Partial<Record<SpawnGlyph, string>> = {
	review: "text-status-in-review",
	ready: "text-status-ready",
	merged: "text-status-merged",
};

function SpawnStateGlyph({ glyph }: { glyph: SpawnGlyph }) {
	if (glyph === "loader") return <ResponseSpinner />;
	if (glyph === "alert") return <CircleAlert aria-hidden="true" className="size-icon-sm shrink-0" />;
	const prTone = PR_GLYPH_TONE[glyph];
	if (prTone) return <GitPullRequest aria-hidden="true" className={cn("size-icon-sm shrink-0", prTone)} />;
	return (
		<span
			aria-hidden="true"
			className={cn(
				"mx-[3.5px] size-[7px] shrink-0 rounded-full",
				glyph === "exited" && "bg-destructive",
				glyph === "terminated" && "border-[1.5px] border-passive",
				glyph === "quiet" && "bg-passive",
			)}
		/>
	);
}

/** The part of a spawned worker's row that opens its session: logo, name and state. */
const SPAWN_LINK_CLASS = "group flex min-w-0 items-center gap-1.5 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** The worker an action names, under that action's row: a link to it, or plain text in its own chat. */
export function ActionWorkerRow({ sessionId, name: recordedName, harness, href }: { sessionId?: string; name?: string; harness?: string; href?: string }) {
	const session = useWorkerSession(sessionId);
	const provider = session?.provider ?? harness;
	const name = recordedName || session?.title || sessionId;
	const avatar = provider ? <AgentAvatar provider={provider} decorative className="size-icon-sm shrink-0" /> : null;
	if (!name) return null;
	return (
		<div className="flex min-h-7 min-w-0 max-w-full items-center text-control font-medium text-foreground">
			{href ? (
				<SessionLabelLink href={href} preview={{ side: "top", align: "start" }} className={SPAWN_LINK_CLASS}>
					{avatar}
					<span className="min-w-0 truncate decoration-foreground/40 underline-offset-2 group-hover:underline group-focus-visible:underline">{name}</span>
				</SessionLabelLink>
			) : (
				<span className="flex min-w-0 items-center gap-1.5">
					{avatar}
					<span className="min-w-0 truncate">{name}</span>
				</span>
			)}
		</div>
	);
}

/**
 * A spawned worker as a reply arrow: its harness, its name, and a glyph for where
 * it is now, named on the card and to screen readers. Hovering underlines the name;
 * the arrow stays as it is, since it only shows where the worker came from.
 */
export function SpawnedAgentRow({ spawn, as: Row = "li", arrow = true }: {
	spawn: SpawnedWorker;
	/** `div` for a row outside the spawn tree's list: a step in a turn's work. */
	as?: "li" | "div";
	/** Off under a thread, which already curves into the row. */
	arrow?: boolean;
}) {
	const { sessionId } = spawn;
	const session = useWorkerSession(sessionId);
	const state = waitingState(session);
	// Before the session list has the worker, or once it is deleted, its spawn record names it.
	const name = session?.title || spawn.displayName || sessionId;
	const provider = session?.provider ?? spawn.harness;
	const href = session ? sessionHref({ sessionId, projectId: session.workspaceId }) : spawn.href;
	const content = (
		<>
			{provider ? <AgentAvatar provider={provider} className="size-icon-sm shrink-0" /> : <span aria-hidden="true" className="size-icon-sm shrink-0" />}
			<span
				className={cn(
					"min-w-0 truncate decoration-foreground/40 underline-offset-2 group-hover:underline group-focus-visible:underline",
					session?.provisionState === "provisioning" && "text-muted-foreground",
				)}
			>
				{name}
			</span>
			<span className={cn("ml-1 flex shrink-0 items-center text-muted-foreground", state.glyph === "alert" && "text-status-needs-you")}>
				<SpawnStateGlyph glyph={state.glyph} />
				<span className="sr-only">{state.label}</span>
			</span>
		</>
	);
	return (
		<Row data-testid="spawned-agent" className="flex h-[26px] min-w-0 max-w-full items-center gap-2 text-control font-medium text-foreground">
			{arrow ? <CornerDownRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" /> : null}
			{href ? (
				<SessionLabelLink
					href={href}
					// Above the row, so the card never covers the worker under it. A start that
					// failed says why on the card, since the row shows only its state.
					preview={{ side: "top", align: "start", detail: session?.provisionState === "failed" ? session.provisionError : undefined }}
					className={SPAWN_LINK_CLASS}
				>
					{content}
				</SessionLabelLink>
			) : (
				<span className={SPAWN_LINK_CLASS}>{content}</span>
			)}
		</Row>
	);
}
