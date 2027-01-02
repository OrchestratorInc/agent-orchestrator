import { apiErrorException } from "../lib/api-error-exception";
import { markAgentSwitched } from "../lib/agent-switch-coachmark";
import { cacheAgentReadiness, ensureAgentReadiness } from "./useAgentReadinessQuery";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { ChatFileReference } from "../../shared/chat-file-reference";
/**
 * Live conversation data for a Chat session.
 *
 * The daemon serves the snapshot already ordered by sequence, so this hook maps
 * the wire shape onto the view model and does not re-sort, re-derive turn state,
 * or decide which approvals are actionable. Those are daemon decisions.
 *
 * Live changes arrive through the daemon event channel. Older history is fetched
 * in bounded pages only when the reader asks for it.
 */

import {
	type InfiniteData,
	type QueryClient,
	type QueryKey,
	hashKey,
	infiniteQueryOptions,
	notifyManager,
	replaceEqualDeep,
	useInfiniteQuery,
	useIsMutating,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { components } from "../../api/schema";
import { appI18n } from "../i18n";
import { apiErrorCode, apiErrorMessage, getApiBaseUrl } from "../lib/api-client";
import { getEventsConnectionState } from "../lib/events-connection";
import { baseUrlForHost, clientForSessionHost } from "../lib/host-clients";
import { HOST_UNREACHABLE_CODES, sessionUiKey } from "../lib/hosts";
import { subscribeWorkspaceFileChanges } from "../lib/workspace-file-events";
import { savedConversationQueryKey } from "../lib/local-chat-cache";
import { warmChatMedia } from "../lib/chat-media-warm";
import { toWireAttachments, type OutgoingAttachment } from "../lib/attachment-uploads";
import { isMissingWorkspaceError, knownMissingWorkspace, recordWorkspaceResult, workspaceRecoveryEpoch } from "./useSessionWorkspaceFiles";
import { markSessionArchived, workspaceQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { resumeAgentError, resumeInFlight, resumeOpenElsewhere } from "./useCanResumeAgent";
import { useRestoreSession } from "./useRestoreSession";
import { useLatestCallback } from "./useStable";
import { useStopTurn } from "./useStopTurn";
import { recordDirectWorkerInteraction } from "../lib/session-management-telemetry";
import { chatControllerSettled } from "../../../../packages/shared/chat/conversation-refresh";
import type { ChatDraftExcerptReference } from "../lib/chat-drafts";
import type {
	ActivityKind,
	ApprovalMode,
	ActivityStatus,
	ConversationActivity,
	ConversationItem,
	ConversationMessage,
	ConversationSnapshot,
	ControllerState,
	DecisionOption,
	DiffStatus,
	McpServer,
	MessageOrigin,
	MessageRole,
	ChatConfigOption,
	ChatConfigOptionValue,
	ChatModel,
	ChatSkill,
	ChatEditOutcome,
	ChatSteerOutcome,
	PlanStep,
	PlanStepStatus,
	QueuedMessageEditOptions,
	SessionMode,
	ThreadStatus,
	TurnSettings,
	TurnState,
} from "../types/conversation";
import { sessionIsActive, type WorkspaceSummary } from "../types/workspace";

type WireSnapshot = components["schemas"]["ConversationSnapshotResponse"];
type WireMessage = components["schemas"]["ConversationMessageResponse"];
type WireActivity = components["schemas"]["ConversationActivityResponse"];
type WireImageContent = components["schemas"]["ConversationImageContentRequest"];
type WireResourceContent = components["schemas"]["ConversationResourceContentRequest"];
type WireExcerptReference = components["schemas"]["ConversationExcerptReferenceRequest"];
type WireConfigOption = components["schemas"]["ConversationConfigOptionResponse"];
type WireTurn = components["schemas"]["ConversationTurnResponse"];

export interface ConversationSendInput {
	resetContext?: boolean;
	text: string;
	attachments?: WireImageContent[];
	resources?: WireResourceContent[];
	excerpts?: WireExcerptReference[];
	fileReferences?: ChatFileReference[];
	/** Caller-owned durable idempotency key used for crash-safe retries. */
	clientMessageId?: string;
	/** The user's one-click "continue" after stopping a turn. */
	continuation?: boolean;
	/** Other orchestrators picked with @; the daemon sends them the message too. */
	botMentions?: components["schemas"]["ConversationBotMentionRequest"][];
	/** Switches the agent first; the new agent answers this message as its first turn. */
	providerSwitch?: Omit<components["schemas"]["ProviderSwitchRequest"], "idempotencyKey" | "message">;
	/** What the transcript's "Switched" line shows while the switch runs. Never sent. */
	switchDisplay?: ConversationSwitchDisplay;
}

type ConversationSendResponse = components["schemas"]["SendConversationMessageResponse"] & {
	providerSwitchState?: components["schemas"]["ProviderSwitchState"];
	/** The message queued behind the agent still working; the switch runs when its turn comes. */
	providerSwitchPending?: boolean;
	providerSwitchReadback?: Promise<components["schemas"]["ProviderSwitchState"] | undefined>;
	/** Reads the chat again after `providerSwitchReadback` found nothing. */
	retryProviderSwitchReadback?: () => Promise<components["schemas"]["ProviderSwitchState"] | undefined>;
};

/** The two sides of a switch as the transcript names them, known before the daemon answers. */
export interface ConversationSwitchDisplay {
	sourceHarness: string;
	sourceModel?: string;
	targetModel?: string;
	targetEffort?: string;
}

/** A send whose agent switch was refused or failed, so the message never left. */
export class ProviderSwitchFailed extends Error {
	readonly code: string = "PROVIDER_SWITCH_FAILED_ERROR";
	constructor(readonly reason: unknown) {
		super(apiErrorMessage(reason));
	}
}

const TARGET_UNAVAILABLE_CODES = new Set(["CHAT_AUTH_REQUIRED", "AGENT_AUTH_REQUIRED", "CHAT_DRIVER_UNAVAILABLE", "CHAT_DRIVER_INCOMPATIBLE", "PROVIDER_SWITCH_unavailable"]);

function refreshUnavailableSwitchTarget(queryClient: QueryClient, error: unknown, target: string | undefined, hostId?: string) {
	if (!target || !TARGET_UNAVAILABLE_CODES.has(String((error as { code?: unknown } | undefined)?.code ?? ""))) return;
	void queryClient.invalidateQueries({ queryKey: ["chat-unavailable-agents", hostId ?? ""] });
	void ensureAgentReadiness([target], "display", hostId)
		.then((next) => cacheAgentReadiness(queryClient, next, hostId))
		.catch(() => {});
}

// A reset can queue a message before a server error. Explicit switch refusals precede intake.
const switchOutcomeUnknown = (status: number, error: unknown, resetContext = false) =>
	(resetContext ? status >= 500 : status >= 502 && status <= 504) &&
	!String((error as { code?: unknown } | undefined)?.code ?? "").startsWith("PROVIDER_SWITCH_");

interface ConversationSendMutationInput {
	targetSessionId: string;
	clientMessageId: string;
	input: ConversationSendInput;
}

interface ConversationSessionMutationInput {
	targetSessionId: string;
}

interface ConversationInterruptMutationInput extends ConversationSessionMutationInput {
	/** The running turn the user pressed Stop on; the daemon refuses to stop any other. */
	turnId?: string;
}

interface ConversationRetryMutationInput extends ConversationSessionMutationInput {
	requestId: string;
	sourceTurnId: string;
}

interface ConversationEditMutationInput extends ConversationRetryMutationInput {
	text: string;
}

export const conversationQueryRoot = ["conversation"] as const;

export function conversationQueryKey(sessionId: string, hostId?: string) {
	return hostId ? (["remote-conversation", hostId, sessionId] as const) : ([...conversationQueryRoot, sessionId] as const);
}

export function conversationModelsQueryKey(sessionId: string, hostId?: string) {
	return hostId ? (["remote-conversation-models", hostId, sessionId] as const) : (["conversation-models", sessionId] as const);
}

export function conversationConfigOptionsQueryKey(sessionId: string, hostId?: string) {
	return hostId ? (["remote-conversation-config-options", hostId, sessionId] as const) : (["conversation-config-options", sessionId] as const);
}

export function conversationConfigOptionsWriteKey(sessionId: string, hostId?: string) {
	return [...conversationConfigOptionsQueryKey(sessionId, hostId), "write"] as const;
}

export function conversationConfigOptionsWriting(queryClient: QueryClient, sessionId: string, hostId?: string): boolean {
	return queryClient.isMutating({ mutationKey: conversationConfigOptionsWriteKey(sessionId, hostId) }) > 0;
}

const configOptionsChangedWhileWriting = new Set<string>();

// A read landing inside a save could restore the old value, so it waits for the save to settle.
export function readConversationConfigOptionsNow(queryClient: QueryClient, sessionId: string, hostId?: string): boolean {
	if (!conversationConfigOptionsWriting(queryClient, sessionId, hostId)) return true;
	configOptionsChangedWhileWriting.add(JSON.stringify(conversationConfigOptionsQueryKey(sessionId, hostId)));
	return false;
}

const conversationDispatchTrackingQueryKey = ["conversation-dispatch-tracking"] as const;
const conversationLocalEchosQueryKey = ["conversation-local-echos"] as const;
type ConversationDispatchOperation = "edit" | "retry" | "send";
interface ConversationDispatchDescriptor {
	operation: ConversationDispatchOperation;
	requestId: string;
	sourceTurnId?: string;
}
type ConversationDispatchTracking =
	| (ConversationDispatchDescriptor & { state: "pending" })
	| (ConversationDispatchDescriptor & { state: "accepted"; turnId: string });
type ConversationDispatchTrackingBySession = Record<string, ConversationDispatchTracking>;

/**
 * Renderer-only acknowledgement of a human send. It is deliberately separate
 * from the durable snapshot: CDC identifies a conversation, not one exact new
 * item, so treating it as a partial server update would make ordering unsafe.
 */
export type ConversationLocalEcho = {
	switchTo?: string;
	resetContext?: boolean;
	clientMessageId: string;
	text: string;
	/** A retained receipt can fail locally or have an uncertain dispatch. */
	delivery?: "failed" | "uncertain" | "held";
	/** A continue after a stop, drawn as a marker while it is sent. */
	continuation?: boolean;
	createdAt: string;
	/** A hibernated send is acknowledged locally while the provider wakes. */
	backgroundWake?: boolean;
	/** A turn was already active when this was sent, so it belongs in the queue dock, not the chat. */
	queued?: boolean;
	/** Excerpts are rendered inside the optimistic user message bubble. */
	fileReferences?: ChatFileReference[];
	excerpts?: (Pick<ChatDraftExcerptReference, "text" | "comment" | "messageId" | "revision" | "order" | "snapshot"> & { id?: string; conversationId?: string })[];
	/** Filled after the daemon accepts the send, then used for exact reconciliation. */
	turnId?: string;
	/** Sent with an agent switch: the transcript shows the "Switched" line above it at once. */
	providerSwitch?: ConversationSwitchDisplay & {
		targetHarness: string;
		/** The newest sequence seen when it was sent; the daemon's own line comes after it. */
		afterSequence: number;
	};
	/** A new session's brief, sent before the session existed; its first human message is this. */
	opening?: boolean;
};
type ConversationLocalEchosBySession = Record<string, ConversationLocalEcho[]>;

function newestCachedSequence(queryClient: QueryClient, sessionId: string, hostId?: string): number {
	const cached = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(conversationQueryKey(sessionId, hostId));
	return Math.max(0, ...(cached?.pages.map((page) => page.latestSequence) ?? []));
}

function switchEcho(
	display: ConversationSwitchDisplay | undefined,
	targetHarness: string | undefined,
	afterSequence: number,
): ConversationLocalEcho["providerSwitch"] {
	return display && targetHarness ? { ...display, targetHarness, afterSequence } : undefined;
}

/** The message as the transcript shows it while its send is on the way. */
function sendLocalEcho(clientMessageId: string, input: ConversationSendInput): ConversationLocalEcho {
	return {
		clientMessageId,
		...(input.resetContext ? { resetContext: true } : {}),
		switchTo: input.providerSwitch?.targetHarness,
		text: input.text,
		continuation: input.continuation,
		fileReferences: input.fileReferences,
		excerpts: input.excerpts?.map((excerpt) => ({
			id: excerpt.id, order: excerpt.order, snapshot: excerpt.snapshot,
			conversationId: excerpt.conversationId,
			text: excerpt.text,
			comment: excerpt.comment,
			messageId: excerpt.messageId,
			revision: excerpt.revision,
		})),
		createdAt: new Date().toISOString(),
	};
}

function sendEchoPlacement(queryClient: QueryClient, sessionId: string, hostId?: string): Pick<ConversationLocalEcho, "backgroundWake" | "queued"> {
	// Only the live page is read again: older pages keep the controller and
	// turn states from when the reader scrolled up, so a turn running then
	// would mark every later send to an idle agent as queued.
	const live = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(conversationQueryKey(sessionId, hostId))?.pages[0];
	const backgroundWake = live?.controller.state === "hibernated";
	const turnActive = live?.turns.some((turn) => turn.state === "running" || turn.state === "queued") ?? false;
	return { backgroundWake, queued: turnActive && !backgroundWake };
}

function addConversationLocalEcho(
	queryClient: QueryClient,
	targetSessionId: string,
	echo: ConversationLocalEcho,
): void {
	watchConversationEvictions(queryClient);
	// An echo shown while an agent switch ran is replaced by its send's own.
	queryClient.setQueryData<ConversationLocalEchosBySession>(conversationLocalEchosQueryKey, (current = {}) => {
		const echoes = current[targetSessionId] ?? [];
		const shown = echoes.find((existing) => existing.clientMessageId === echo.clientMessageId);
		return {
			...current,
			[targetSessionId]: [
				...echoes.filter((existing) => existing.clientMessageId !== echo.clientMessageId),
				shown ? { ...echo, createdAt: shown.createdAt } : echo,
			],
		};
	});
}

const settlingClients = new WeakSet<QueryClient>();

function watchConversationEvictions(queryClient: QueryClient): void {
	if (settlingClients.has(queryClient)) return;
	settlingClients.add(queryClient);
	queryClient.getQueryCache().subscribe((event) => {
		if (event.type !== "removed") return;
		const [root, first, second] = event.query.queryKey as readonly unknown[];
		const key = root === conversationQueryRoot[0] && typeof first === "string"
			? first
			: root === "remote-conversation" && typeof first === "string" && typeof second === "string"
				? sessionUiKey(second, first)
				: undefined;
		if (!key) return;
		// In-flight writes still belong to this session if it reopens with a new Query.
		const batches = settingsBatches.get(queryClient);
		if (batches && !batches.get(event.query.queryHash)?.pending) batches.delete(event.query.queryHash);
		queryClient.setQueryData<ConversationLocalEchosBySession>(conversationLocalEchosQueryKey, (current = {}) => {
			const echoes = current[key];
			const pending = echoes?.filter((echo) => !echo.turnId);
			if (!echoes || pending?.length === echoes.length) return current;
			const next = { ...current };
			if (pending?.length) next[key] = pending;
			else delete next[key];
			return next;
		});
		queryClient.setQueryData<ConversationDispatchTrackingBySession>(conversationDispatchTrackingQueryKey, (current = {}) => {
			if (current[key]?.state !== "accepted") return current;
			const next = { ...current };
			delete next[key];
			return next;
		});
	});
}

const SEEDED_CONVERSATION_PREFIX = "seed:";

export interface SeedDelegatedConversationInput {
	hostId?: string;
	harness?: string;
	text: string;
	clientMessageId?: string;
	createdAt?: string;
	settings?: TurnSettings;
	conversationId?: string;
	activeBranchId?: string;
	turnId?: string;
	userMessageId?: string;
	userMessageSequence?: number;
	controllerState?: ControllerState;
}

export function isSeededConversationSnapshot(snapshot: ConversationSnapshot | undefined): boolean {
	return Boolean(snapshot?.conversationId.startsWith(SEEDED_CONVERSATION_PREFIX));
}

export function seedDelegatedConversation(
	queryClient: QueryClient,
	sessionId: string,
	input: SeedDelegatedConversationInput,
): void {
	const key = conversationQueryKey(sessionId, input.hostId);
	if (queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)) return;
	const createdAt = input.createdAt ?? new Date().toISOString();
	const seq = input.userMessageSequence ?? 1;
	const turnId = input.turnId ?? `seed-turn:${sessionId}`;
	const userMessageId = input.userMessageId ?? `seed-msg:${input.clientMessageId ?? sessionId}`;
	const seeded: ConversationSnapshot = {
		continueTurnId: "",
		conversationId: input.conversationId ?? `${SEEDED_CONVERSATION_PREFIX}${sessionId}`,
		sessionId,
		harness: input.harness ?? "",
		mode: "chat",
		controller: { state: input.controllerState ?? "connecting" },
		latestSequence: seq,
		oldestSequence: seq,
		hasMoreBefore: false,
		nativeForkAvailableAfterSequence: 0,
		activeBranchId: input.activeBranchId ?? "branch-root",
		branchedFromEarlierMessage: false,
		branchPoints: [],
		settings: input.settings ?? {},
		mcpServers: [],
		capabilities: [],
		turns: [
			{
				id: turnId,
				state: "running",
				hasHumanPrompt: true,
				requestedAt: createdAt,
			},
		],
		items: [
			{
				kind: "message",
				id: userMessageId,
				turnId,
				sequence: seq,
				revision: 0,
				role: "user",
				origin: "human",
				text: input.text,
				content: [],
				editAvailable: true,
				streaming: false,
				...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
				createdAt,
			},
		],
	};
	queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(
		key,
		{ pages: [seeded], pageParams: [undefined] },
		{ updatedAt: 0 },
	);
	void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "active" });
	touchConversationLru(queryClient, sessionId, input.hostId);
}

/** Shows a new session's brief before its first conversation read lands. */
export function seedOpeningLocalEcho(
	queryClient: QueryClient,
	sessionId: string,
	hostId: string | undefined,
	echo: Pick<ConversationLocalEcho, "clientMessageId" | "text" | "createdAt">,
): void {
	addConversationLocalEcho(queryClient, sessionUiKey(sessionId, hostId), { ...echo, opening: true });
}

function acceptConversationLocalEcho(
	queryClient: QueryClient,
	targetSessionId: string,
	clientMessageId: string,
	turnId: string,
): void {
	queryClient.setQueryData<ConversationLocalEchosBySession>(conversationLocalEchosQueryKey, (current = {}) => {
		const echoes = current[targetSessionId];
		if (!echoes) return current;
		let changed = false;
		const nextEchoes = echoes.map((echo) => {
			if (echo.clientMessageId !== clientMessageId || echo.turnId === turnId) return echo;
			changed = true;
			return { ...echo, turnId };
		});
		return changed ? { ...current, [targetSessionId]: nextEchoes } : current;
	});
}

function releaseConversationLocalEcho(
	queryClient: QueryClient,
	targetSessionId: string,
	clientMessageId?: string,
	turnId?: string,
): void {
	queryClient.setQueryData<ConversationLocalEchosBySession>(conversationLocalEchosQueryKey, (current = {}) => {
		const echoes = current[targetSessionId];
		if (!echoes) return current;
		const nextEchoes = echoes.filter(
			(echo) =>
				(clientMessageId === undefined || echo.clientMessageId !== clientMessageId) &&
				(turnId === undefined || echo.turnId !== turnId),
		);
		if (nextEchoes.length === echoes.length) return current;
		const next = { ...current };
		if (nextEchoes.length === 0) delete next[targetSessionId];
		else next[targetSessionId] = nextEchoes;
		return next;
	});
}

function claimConversationDispatch(
	queryClient: QueryClient,
	targetSessionId: string,
	requestId: string,
	operation: ConversationDispatchOperation,
	sourceTurnId?: string,
): boolean {
	watchConversationEvictions(queryClient);
	const current =
		queryClient.getQueryData<ConversationDispatchTrackingBySession>(
			conversationDispatchTrackingQueryKey,
		) ?? {};
	if (current[targetSessionId]?.state === "pending") return false;
	queryClient.setQueryData<ConversationDispatchTrackingBySession>(
		conversationDispatchTrackingQueryKey,
		{
			...current,
			[targetSessionId]: { operation, requestId, sourceTurnId, state: "pending" },
		},
	);
	return true;
}

function acceptConversationDispatch(
	queryClient: QueryClient,
	targetSessionId: string,
	requestId: string,
	turnId: string,
): void {
	queryClient.setQueryData<ConversationDispatchTrackingBySession>(
		conversationDispatchTrackingQueryKey,
		(current = {}) => {
			const tracked = current[targetSessionId];
			if (tracked?.requestId !== requestId) return current;
			return {
				...current,
				[targetSessionId]: { ...tracked, state: "accepted", turnId },
			};
		},
	);
}

function releaseConversationDispatch(
	queryClient: QueryClient,
	targetSessionId: string,
	requestId: string,
): void {
	queryClient.setQueryData<ConversationDispatchTrackingBySession>(
		conversationDispatchTrackingQueryKey,
		(current = {}) => {
			if (current[targetSessionId]?.requestId !== requestId) return current;
			const next = { ...current };
			delete next[targetSessionId];
			return next;
		},
	);
}

export function conversationSkillsQueryKey(sessionId: string, hostId?: string) {
	return hostId ? (["remote-conversation-skills", hostId, sessionId] as const) : (["conversation-skills", sessionId] as const);
}

const conversationProviderCatalogEpochs = new WeakMap<QueryClient, Map<string, number>>();

function conversationProviderCatalogEpoch(queryClient: QueryClient, sessionId: string): number {
	return conversationProviderCatalogEpochs.get(queryClient)?.get(sessionId) ?? 0;
}

function advanceConversationProviderCatalogEpoch(queryClient: QueryClient, sessionId: string) {
	let epochs = conversationProviderCatalogEpochs.get(queryClient);
	if (!epochs) {
		epochs = new Map();
		conversationProviderCatalogEpochs.set(queryClient, epochs);
	}
	epochs.set(sessionId, conversationProviderCatalogEpoch(queryClient, sessionId) + 1);
}

/** Drop provider-owned catalogs so a handoff cannot keep showing the outgoing controller's options. */
export function clearConversationProviderCatalogs(queryClient: QueryClient, sessionId: string, hostId?: string) {
	advanceConversationProviderCatalogEpoch(queryClient, sessionUiKey(sessionId, hostId));
	queryClient.removeQueries({ queryKey: conversationModelsQueryKey(sessionId, hostId) });
	queryClient.removeQueries({ queryKey: conversationConfigOptionsQueryKey(sessionId, hostId) });
	queryClient.removeQueries({ queryKey: conversationSkillsQueryKey(sessionId, hostId) });
}

/** Refetch provider-owned catalogs after the target controller owns the session again. */
export function invalidateConversationProviderCatalogs(queryClient: QueryClient, sessionId: string, hostId?: string) {
	void queryClient.invalidateQueries({ queryKey: conversationModelsQueryKey(sessionId, hostId) });
	void queryClient.invalidateQueries({ queryKey: conversationConfigOptionsQueryKey(sessionId, hostId) });
	void queryClient.invalidateQueries({ queryKey: conversationSkillsQueryKey(sessionId, hostId) });
}

const LOCAL_INITIAL_PAGE_SIZE = 30;
const LOCAL_OLDER_PAGE_SIZE = 200;
// The local event stream asks for pushed rows in the live page's shape: no output cap.
export { LOCAL_INITIAL_PAGE_SIZE };
// A remote page crosses a tunnel, often on the host's upload: a small live page,
// larger pages on scroll.
const REMOTE_LIVE_PAGE_SIZE = 30;
const REMOTE_OLDER_PAGE_SIZE = 100;
// Each tool output in a page is cut to its head and tail; fetchActivityOutput reads a whole one.
const OUTPUT_LIMIT = 512;
// The remote event stream asks for pushed rows in the same page shape.
const REMOTE_OUTPUT_LIMIT = OUTPUT_LIMIT;
export { OUTPUT_LIMIT, REMOTE_LIVE_PAGE_SIZE, REMOTE_OUTPUT_LIMIT };
const remoteConversationRefreshErrorKey = (sessionId: string, hostId: string) => ["remote-conversation-refresh-error", hostId, sessionId] as const;
const MAX_FULL_CONVERSATIONS = 2;
const MAX_CACHED_CONVERSATIONS = 5;
const CONVERSATION_GC_TIME_MS = 10 * 60_000;
interface ConversationLruEntry {
	queryKey: readonly unknown[];
	sessionId: string;
	hostId?: string;
}

const conversationLruByClient = new WeakMap<QueryClient, Map<string, ConversationLruEntry>>();

/** An orchestrator's chat stays cached and caught up while closed, so it reopens current at once. */
export function keepsConversationCached(queryClient: QueryClient, sessionId: string): boolean {
	for (const workspace of queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey) ?? []) {
		const session = workspace.sessions.find((candidate) => candidate.id === sessionId);
		if (session) return session.kind === "orchestrator" && session.mode === "chat" && sessionIsActive(session);
	}
	return false;
}

function hasActiveTurnOrDispatch(
	queryClient: QueryClient,
	entryUiKey: string,
	data: InfiniteData<ConversationSnapshot> | undefined,
): boolean {
	const dispatchTracking = queryClient.getQueryData<ConversationDispatchTrackingBySession>(conversationDispatchTrackingQueryKey);
	if (dispatchTracking?.[entryUiKey]) return true;
	const livePage = data?.pages[0];
	if (!livePage) return false;
	if (livePage.controller.state === "busy") return true;
	return livePage.turns.some((turn) => turn.state === "running" || turn.state === "queued");
}

function touchConversationLru(queryClient: QueryClient, sessionId: string, hostId?: string): void {
	let lru = conversationLruByClient.get(queryClient);
	if (!lru) {
		lru = new Map();
		conversationLruByClient.set(queryClient, lru);
	}
	const uiKey = sessionUiKey(sessionId, hostId);
	const queryKey = conversationQueryKey(sessionId, hostId);
	lru.delete(uiKey);
	lru.set(uiKey, { queryKey, sessionId, hostId });
	if (lru.size <= MAX_FULL_CONVERSATIONS) return;
	const entries = Array.from(lru.entries());
	const total = entries.length;
	for (let i = 0; i < total; i++) {
		const [entryUiKey, entry] = entries[i]!;
		if (entryUiKey === uiKey) continue;
		const rankFromNewest = total - i;
		if (rankFromNewest <= MAX_FULL_CONVERSATIONS) continue;
		const query = queryClient.getQueryCache().find({ queryKey: entry.queryKey, exact: true });
		if (!query) {
			lru.delete(entryUiKey);
			continue;
		}
		if (query.getObserversCount() > 0 || query.state.fetchStatus !== "idle") continue;
		if (!entry.hostId && localConversationRefreshes.get(queryClient)?.has(entry.sessionId)) continue;
		const data = query.state.data as InfiniteData<ConversationSnapshot> | undefined;
		if (hasActiveTurnOrDispatch(queryClient, entryUiKey, data)) continue;
		if (!entry.hostId && keepsConversationCached(queryClient, entry.sessionId)) continue;
		if (rankFromNewest > MAX_CACHED_CONVERSATIONS) {
			queryClient.removeQueries({ queryKey: entry.queryKey, exact: true });
			if (!entry.hostId) clearLiveChatDeltas(queryClient, entry.sessionId);
			lru.delete(entryUiKey);
		} else if (data && data.pages.length > 1) {
			const wasInvalidated = query.state.isInvalidated;
			queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(entry.queryKey, {
				pages: [data.pages[0]!],
				pageParams: [data.pageParams[0]],
			});
			if (wasInvalidated) {
				void queryClient.invalidateQueries({ queryKey: entry.queryKey, exact: true, refetchType: "none" });
			}
		}
	}
}
const CONFIG_OPTION_WRITE_TIMEOUT_MS = 60_000;
/**
 * A send with no answer by now is treated as unanswered: the composer keeps it as
 * an unsent message to retry with the same id, instead of waiting forever.
 */
const SEND_ANSWER_TIMEOUT_MS = 60_000;
const SKILLS_POLL_INTERVAL_MS = 60_000;
/**
 * Kept well past React Query's 5 minute default: going back to a chat after a
 * while, its "/" menu must still be there while the agent wakes.
 */
const SKILLS_CACHE_MS = 30 * 60_000;
/** A provider that never answers must not hold the list in a fetch forever. */
export const SKILLS_REQUEST_TIMEOUT_MS = 10_000;
/**
 * ACP agents (Claude among them) publish their commands a few seconds after the
 * session starts, once the CLI has loaded its plugins and MCP servers. An empty
 * answer from a controller that just started is usually that gap, not "no
 * skills", so it is asked again quickly for this long before it is believed.
 */
export const EMPTY_SKILLS_GRACE_MS = 20_000;
export const EMPTY_SKILLS_RECHECK_MS = 2_000;
const NO_SKILLS: ChatSkill[] = [];
const NO_LOCAL_ECHOS: ConversationLocalEcho[] = [];
const NO_MODELS: ChatModel[] = [];
const NO_CONFIG_OPTIONS: ChatConfigOption[] = [];
const NO_FILE_PATHS: string[] = [];

/**
 * Answers that will never change on a retry. SESSION_MODE_MISMATCH is permanent
 * while the session's committed controller is TUI; the others describe a session or
 * controller state the client should explain rather than poll at.
 */
const PERMANENT_CODES = new Set([
	"SESSION_MODE_MISMATCH",
	"SESSION_NOT_FOUND",
	"SESSION_MODE_UNSUPPORTED",
	"CHAT_AUTH_REQUIRED",
]);

export interface ConversationQueryResult {
	snapshot?: ConversationSnapshot;
	savedSnapshot?: ConversationSnapshot;
	isLoading: boolean;
	/** Set when the session exists but has no chat conversation to show. */
	unavailable?: { code: string; message: string };
	error?: string;
	refreshError?: string;
	hasOlder: boolean;
	isLoadingOlder: boolean;
	loadOlder: () => void;
}

type ConversationPageQuery = { beforeSequence?: number; afterSequence?: number; limit: number; outputLimit?: number; settledThrough?: number; settledDigest?: string };

async function fetchConversationWire(sessionId: string, hostId: string | undefined, query: ConversationPageQuery, signal?: AbortSignal): Promise<WireSnapshot> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation", {
		params: { path: { sessionId }, query },
		...(signal ? { signal } : {}),
	});
	if (error) throw error;
	return data as WireSnapshot;
}

function conversationPageQuery(hostId: string | undefined, beforeSequence?: number): ConversationPageQuery {
	if (!hostId) return { beforeSequence, limit: beforeSequence ? LOCAL_OLDER_PAGE_SIZE : LOCAL_INITIAL_PAGE_SIZE, outputLimit: OUTPUT_LIMIT };
	return { beforeSequence, limit: beforeSequence ? REMOTE_OLDER_PAGE_SIZE : REMOTE_LIVE_PAGE_SIZE, outputLimit: OUTPUT_LIMIT };
}

async function fetchConversationPage(sessionId: string, hostId?: string, beforeSequence?: number): Promise<ConversationSnapshot> {
	const page = toSnapshot(await fetchConversationWire(sessionId, hostId, conversationPageQuery(hostId, beforeSequence)));
	// A sidebar hover reads the chat before it opens: its photos and videos load then too.
	if (!hostId) warmChatMedia(page.items);
	return page;
}

export async function fetchRecentConversation(sessionId: string, hostId?: string): Promise<ConversationSnapshot> {
	return toSnapshot(await fetchConversationWire(sessionId, hostId, { limit: 200, outputLimit: 64 }));
}

/**
 * The base URL at which each client's daemon had no output route. A host that
 * reconnects gets a new client, and the local daemon restarting on another port
 * changes the URL, so either one is asked again.
 */
const outputRouteMissingAt = new WeakMap<object, string>();

/**
 * The whole output of one activity, for a page that carries only its head and tail.
 * The output route answers with just the output. A daemon from before it reads
 * the one-row page instead, and is remembered so later outputs go straight there.
 */
export async function fetchActivityOutput(sessionId: string, hostId: string | undefined, sequence: number, activityId: string): Promise<string | undefined> {
	const client = clientForSessionHost(hostId);
	const baseUrl = (hostId ? baseUrlForHost(hostId) : getApiBaseUrl()) ?? "";
	if (outputRouteMissingAt.get(client) !== baseUrl) {
		const { data, error } = await client.GET("/api/v1/sessions/{sessionId}/conversation/output", {
			params: { path: { sessionId }, query: { sequence } },
		});
		if (!error) return data?.id === activityId ? data.output : undefined;
		const code = apiErrorCode(error);
		if (code === "CONVERSATION_OUTPUT_NOT_FOUND") return undefined;
		if (code !== "ROUTE_NOT_FOUND") throw error;
		outputRouteMissingAt.set(client, baseUrl);
	}
	const wire = await fetchConversationWire(sessionId, hostId, { beforeSequence: sequence + 1, afterSequence: sequence > 1 ? sequence - 1 : undefined, limit: 1 });
	const activity = wire.activities?.find((candidate) => candidate.id === activityId);
	return (activity?.detail as { output?: unknown } | undefined)?.output as string | undefined;
}

/**
 * Rows above this sequence can still change: the newest turn with rows (an undo
 * always takes it back), every open turn, and every unsettled activity. An undone
 * or cancelled turn stays last in turns with no rows, so turns cannot name it.
 */
export function remoteConversationFloor(page: ConversationSnapshot): number {
	if (page.items.length === 0) return 0;
	const live = new Set(page.turns.filter((turn) => turn.state === "queued" || turn.state === "running").map((turn) => turn.id));
	const newest = page.items.findLast((item) => item.turnId)?.turnId;
	if (newest) live.add(newest);
	let floor = page.latestSequence;
	for (const item of page.items) {
		const unsettled = item.kind === "activity" && (item.status === "running" || item.status === "pending");
		if (unsettled || (item.turnId && live.has(item.turnId))) floor = Math.min(floor, item.sequence - 1);
	}
	return floor;
}

/** Just below the lowest running or pending activity or streaming message, else the newest sequence. */
export function settledConversationFloor(page: ConversationSnapshot): number {
	let floor = page.latestSequence;
	for (const item of page.items) {
		const unsettled = item.kind === "activity" ? item.status === "running" || item.status === "pending" : Boolean(item.streaming);
		if (unsettled) floor = Math.min(floor, item.sequence - 1);
	}
	return floor;
}

/** Rows after a tail's floor that the page holds settled, named to the daemon by digest. */
export interface SettledConversationRows {
	through: number;
	digest: string;
}

// FNV-1a 64 in two unsigned 32-bit halves: BigInt arithmetic costs about 2 ms per
// 300 rows on the renderer thread, and this runs twice per streaming refresh.
const FNV64_OFFSET_HI = 0xcbf29ce4;
const FNV64_OFFSET_LO = 0x84222325;
// The prime is 2^40 + 0x1b3.
const FNV64_PRIME_LO = 0x1b3;
const TWO_32 = 0x1_0000_0000;
const utf8 = new TextEncoder();

/**
 * Must match the daemon's settledRowsDigest: the row count, then the 64-bit FNV-1a hash
 * of each row's UTF-8 "id:sequence:revision;" in sequence order, as 16 hex digits.
 */
export function settledRowsDigest(page: ConversationSnapshot, after: number, through: number): string {
	let count = 0;
	let hi = FNV64_OFFSET_HI;
	let lo = FNV64_OFFSET_LO;
	for (const item of page.items) {
		if (item.sequence <= after || item.sequence > through) continue;
		count++;
		for (const byte of utf8.encode(`${item.id}:${item.sequence}:${item.revision};`)) {
			lo = (lo ^ byte) >>> 0;
			// (hi·2^32 + lo) · (2^40 + 0x1b3) mod 2^64. Every partial stays below 2^53.
			const low = lo * FNV64_PRIME_LO;
			const high = hi * FNV64_PRIME_LO + Math.floor(low / TWO_32) + ((lo << 8) >>> 0);
			hi = high >>> 0;
			lo = low >>> 0;
		}
	}
	return `${count}-${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`;
}

/**
 * The settled rows between the tail floor and the first row that can still change. The floor
 * itself stays below the newest and open turns so the daemon keeps reporting those turns.
 */
export function settledConversationRows(page: ConversationSnapshot, floor: number): SettledConversationRows | undefined {
	const through = settledConversationFloor(page);
	if (through <= floor || !page.items.some((item) => item.sequence > floor && item.sequence <= through)) return undefined;
	return { through, digest: settledRowsDigest(page, floor, through) };
}

/** Older daemons ignore these two fields and send every row. */
function withSettledRows(query: ConversationPageQuery, settled: SettledConversationRows | undefined): ConversationPageQuery {
	return settled ? { ...query, settledThrough: settled.through, settledDigest: settled.digest } : query;
}

/** A tail that left out rows other than the ones named cannot be merged. */
function mergeConversationTailRead(prior: ConversationSnapshot, wire: WireSnapshot, floor: number, settled: SettledConversationRows | undefined): ConversationSnapshot | undefined {
	if (wire.afterSequence !== floor) return undefined;
	if (wire.settledThrough && wire.settledThrough !== settled?.through) return undefined;
	return mergeRemoteConversationTail(prior, toSnapshot(wire), floor, wire.settledThrough ? settled : undefined);
}

function deepEqualValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqualValue(a[i], b[i])) return false;
		}
		return true;
	}
	if (Array.isArray(b)) return false;
	const aObj = a as Record<string, unknown>;
	const bObj = b as Record<string, unknown>;
	const aKeys = Object.keys(aObj);
	const bKeys = Object.keys(bObj);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (!Object.prototype.hasOwnProperty.call(bObj, key) || !deepEqualValue(aObj[key], bObj[key])) return false;
	}
	return true;
}

function shallowEqualRecord(
	a: Record<string, unknown> | undefined,
	b: Record<string, unknown> | undefined,
): boolean {
	return deepEqualValue(a, b);
}

function sameDecisions(a: DecisionOption[] | undefined, b: DecisionOption[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i]!.id !== b[i]!.id || a[i]!.label !== b[i]!.label || a[i]!.kind !== b[i]!.kind) return false;
	}
	return true;
}

function sameConversationItem(a: ConversationItem, b: ConversationItem): boolean {
	if (a === b) return true;
	if (
		a.kind !== b.kind ||
		a.id !== b.id ||
		a.sequence !== b.sequence ||
		a.revision !== b.revision ||
		a.turnId !== b.turnId ||
		a.createdAt !== b.createdAt
	) {
		return false;
	}
	if (a.kind === "message" && b.kind === "message") {
		const aContent = a.content ?? [];
		const bContent = b.content ?? [];
		if (
			a.role !== b.role ||
			a.origin !== b.origin ||
			a.text !== b.text ||
			a.streaming !== b.streaming ||
			a.editAvailable !== b.editAvailable ||
			a.continuation !== b.continuation ||
			a.authoredByUser !== b.authoredByUser ||
			a.senderSessionId !== b.senderSessionId ||
			a.senderProjectId !== b.senderProjectId ||
			a.senderDisplayName !== b.senderDisplayName ||
			a.senderHost?.hostId !== b.senderHost?.hostId ||
			a.senderHost?.sessionId !== b.senderHost?.sessionId ||
			a.senderHost?.projectId !== b.senderHost?.projectId ||
			a.clientMessageId !== b.clientMessageId ||
			aContent.length !== bContent.length
		) {
			return false;
		}
		if (aContent.length === 0) return true;
		for (let i = 0; i < aContent.length; i++) {
			if (!shallowEqualRecord(aContent[i] as unknown as Record<string, unknown>, bContent[i] as unknown as Record<string, unknown>)) {
				return false;
			}
		}
		return true;
	}
	if (a.kind === "activity" && b.kind === "activity") {
		if (
			a.activityKind !== b.activityKind ||
			a.status !== b.status ||
			a.summary !== b.summary ||
			a.requestId !== b.requestId ||
			a.providerItemId !== b.providerItemId ||
			!sameDecisions(a.decisions, b.decisions) ||
			!shallowEqualRecord(a.detail as Record<string, unknown> | undefined, b.detail as Record<string, unknown> | undefined)
		) {
			return false;
		}
		if (a.inputResponse === b.inputResponse) return true;
		if (!a.inputResponse || !b.inputResponse) return false;
		return (
			a.inputResponse.action === b.inputResponse.action &&
			shallowEqualRecord(a.inputResponse.content, b.inputResponse.content)
		);
	}
	return false;
}

function sameConversationTurn(
	a: ConversationSnapshot["turns"][number],
	b: ConversationSnapshot["turns"][number],
): boolean {
	return shallowEqualRecord(
		a as unknown as Record<string, unknown>,
		b as unknown as Record<string, unknown>,
	);
}

/**
 * A tail holds every row that can still change, so it replaces the rows above its
 * floor — including turns above the floor that started or settled. A rollback, a
 * kept turn below the floor changing state, a branch switch, compaction, a new
 * copy of a list kept across turns (which supersedes the older copy), or a tail
 * that did not reach its floor can change rows below it, so those cases read the
 * whole live page instead. So does a tail missing a turn the page holds as open or newest,
 * and, with `settled`, a page whose rows up to `settled.through` don't match the digest.
 */
export function mergeRemoteConversationTail(prior: ConversationSnapshot, tail: ConversationSnapshot, floor: number, settled?: SettledConversationRows): ConversationSnapshot | undefined {
	if (tail.conversationId !== prior.conversationId || tail.activeBranchId !== prior.activeBranchId || tail.hasMoreBefore) return undefined;
	if (tail.compactedAt !== prior.compactedAt || tail.nativeForkAvailableAfterSequence !== prior.nativeForkAvailableAfterSequence) return undefined;
	if (tail.latestSequence < prior.latestSequence) return undefined;
	if (settled && (settled.through <= floor || settledRowsDigest(prior, floor, settled.through) !== settled.digest)) return undefined;
	const keptThrough = settled?.through ?? floor;
	const kept: ConversationItem[] = [];
	const priorAboveKept = new Map<string, ConversationItem>();
	const priorIds = new Set<string>();
	const keptTurnIds = new Set<string | undefined>();
	// Settled rows left out above the floor were matched by digest, so only turns with rows
	// at or below the floor may not change state.
	const floorTurnIds = new Set<string | undefined>();
	let keptSorted = true;
	let lastKeptSeq = -Infinity;
	for (const item of prior.items) {
		priorIds.add(item.id);
		if (item.sequence <= floor) floorTurnIds.add(item.turnId);
		if (item.sequence <= keptThrough) {
			kept.push(item);
			keptTurnIds.add(item.turnId);
			if (item.sequence < lastKeptSeq) keptSorted = false;
			lastKeptSeq = item.sequence;
		} else {
			priorAboveKept.set(`${item.kind}:${item.id}`, item);
		}
	}
	const priorTurns = new Map(prior.turns.map((turn) => [turn.id, turn]));
	const reusedTailTurns = tail.turns.map((turn) => {
		const before = priorTurns.get(turn.id);
		return before && sameConversationTurn(before, turn) ? before : turn;
	});
	const turnsCompatible = reusedTailTurns.every((turn) => {
		const before = priorTurns.get(turn.id);
		if (Boolean(before?.rolledBack) !== Boolean(turn.rolledBack)) return false;
		if (floorTurnIds.has(turn.id) && before?.state !== turn.state) return false;
		return true;
	});
	if (!turnsCompatible) return undefined;
	const reported = new Set(tail.turns.map((turn) => turn.id));
	const newest = prior.items.findLast((item) => item.turnId)?.turnId;
	if (prior.turns.some((turn) => (turn.state === "queued" || turn.state === "running" || turn.id === newest) && !reported.has(turn.id))) return undefined;
	let tailSortedAfterFloor = keptSorted;
	let lastTailSeq = lastKeptSeq;
	const reusedTailItems: ConversationItem[] = [];
	for (const item of tail.items) {
		if (item.kind === "activity" && item.activityKind === "plan" && item.detail?.spansTurns && !priorIds.has(item.id)) return undefined;
		const prev = priorAboveKept.get(`${item.kind}:${item.id}`);
		const resolved = prev && sameConversationItem(prev, item) ? prev : item;
		if (resolved.sequence <= lastTailSeq) tailSortedAfterFloor = false;
		lastTailSeq = resolved.sequence;
		reusedTailItems.push(resolved);
	}
	// Fast path: kept items (<= keptThrough) and tail items (above it) are disjoint and already
	// sorted by sequence, avoiding a full Map rebuild and O(N log N) re-sort on every tick.
	if (tailSortedAfterFloor && !prior.batchedDeliveries?.length && !tail.batchedDeliveries?.length) {
		const tailTurnIds = new Set(reusedTailTurns.map((t) => t.id));
		const mergedTurns: ConversationSnapshot["turns"] = [];
		for (const turn of prior.turns) {
			if (keptTurnIds.has(turn.id) && !tailTurnIds.has(turn.id)) mergedTurns.push(turn);
		}
		for (const turn of reusedTailTurns) mergedTurns.push(turn);
		// Ensure turns remain ordered by requestedAt (only sort if out of order).
		let turnsSorted = true;
		for (let i = 1; i < mergedTurns.length; i++) {
			if (mergedTurns[i - 1]!.requestedAt.localeCompare(mergedTurns[i]!.requestedAt) > 0) {
				turnsSorted = false;
				break;
			}
		}
		if (!turnsSorted) mergedTurns.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
		return {
			...tail,
			oldestSequence: prior.oldestSequence,
			hasMoreBefore: prior.hasMoreBefore,
			items: [...kept, ...reusedTailItems],
			turns: mergedTurns,
			batchedDeliveries: undefined,
		};
	}
	return mergeConversationPages([
		{ ...tail, items: reusedTailItems, turns: reusedTailTurns },
		{ ...prior, items: kept, turns: prior.turns.filter((turn) => keptTurnIds.has(turn.id)) },
	]);
}

/** Refresh only the live page; refetching an infinite query downloads all older history. */
export async function refreshRemoteConversation(queryClient: QueryClient, sessionId: string, hostId: string): Promise<void> {
	const key = conversationQueryKey(sessionId, hostId);
	const reconcileSettings = guardSettingsRead(queryClient, key);
	const prior = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages[0];
	const answers = acceptedAnswers.get(hashKey(key));
	let latest: ConversationSnapshot;
	const priorControllerState = prior?.controller.state;
	try {
		const floor = prior ? remoteConversationFloor(prior) : 0;
		if (prior && floor >= 1) {
			const settled = settledConversationRows(prior, floor);
			const wire = await fetchConversationWire(sessionId, hostId, withSettledRows({ afterSequence: floor, limit: REMOTE_LIVE_PAGE_SIZE, outputLimit: OUTPUT_LIMIT }, settled));
			if (acceptedAnswers.get(hashKey(key)) !== answers) return refreshRemoteConversation(queryClient, sessionId, hostId);
			const current = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key);
			// An older daemon ignores afterSequence and answers with a whole live page.
			// The digest is rechecked against the current page: another write may land during the read.
			const merged = current?.pages.length ? mergeConversationTailRead(current.pages[0], wire, floor, settled) : undefined;
			if (merged && current) {
				queryClient.setQueryData(remoteConversationRefreshErrorKey(sessionId, hostId), false);
				queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, { ...current, pages: [reconcileSettings(merged), ...current.pages.slice(1)] });
				forgetRereadsOnControllerChange(queryClient, sessionId, hostId, priorControllerState, merged.controller.state);
				// The tail covered every row above the floor, which is below every
				// running row of the live page, so only older pages can be stale.
				await rereadUncoveredUnsettledActivities(queryClient, key, sessionId, hostId, floor + 1);
				return;
			}
			latest = wire.afterSequence || wire.settledThrough ? await fetchConversationPage(sessionId, hostId) : toSnapshot(wire);
		} else {
			latest = await fetchConversationPage(sessionId, hostId);
		}
	} catch (error) {
		// A host that did not answer already reads as offline. The alert is for one that did.
		if (baseUrlForHost(hostId) && !HOST_UNREACHABLE_CODES.has(apiErrorCode(error))) {
			queryClient.setQueryData(remoteConversationRefreshErrorKey(sessionId, hostId), true);
		}
		throw error;
	}
	if (acceptedAnswers.get(hashKey(key)) !== answers) return refreshRemoteConversation(queryClient, sessionId, hostId);
	queryClient.setQueryData(remoteConversationRefreshErrorKey(sessionId, hostId), false);
	const currentLive = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages[0];
	if (prior && (currentLive?.conversationId !== prior.conversationId || currentLive?.activeBranchId !== prior.activeBranchId)) return;
	applyLiveConversationPage(queryClient, key, reconcileSettings(latest));
	forgetRereadsOnControllerChange(queryClient, sessionId, hostId, priorControllerState, latest.controller.state);
	// Rows that slid out of the new page stay in the live page uncovered.
	await rereadUncoveredUnsettledActivities(queryClient, key, sessionId, hostId, latest.oldestSequence);
}

/** At most this many uncovered rows are reread per refresh. */
const REMOTE_UNCOVERED_UNSETTLED_LIMIT = 20;

/**
 * Rows a reread found unchanged, as `id:revision`, per open remote chat. A row
 * the host keeps in progress (an older daemon that never settles it, an AO action
 * still in flight, an old pending approval) is then read once, not on every
 * refresh of a streaming turn. Opening the chat, reconnecting its host's stream,
 * or its controller starting (when a daemon settles stranded rows) reads it again.
 */
const unchangedRemoteRereads = new WeakMap<QueryClient, Map<string, Set<string>>>();
const rereadChatKey = (hostId: string, sessionId: string) => `${hostId}\u0000${sessionId}`;

function unchangedRereadsFor(queryClient: QueryClient, sessionId: string, hostId: string): Set<string> {
	let chats = unchangedRemoteRereads.get(queryClient);
	if (!chats) unchangedRemoteRereads.set(queryClient, (chats = new Map()));
	let rows = chats.get(rereadChatKey(hostId, sessionId));
	if (!rows) chats.set(rereadChatKey(hostId, sessionId), (rows = new Set()));
	return rows;
}

/** Reads every in-progress row of a host's chats, or of one chat, again on its next refresh. */
export function forgetRemoteConversationRereads(queryClient: QueryClient, hostId: string, sessionId?: string): void {
	const chats = unchangedRemoteRereads.get(queryClient);
	if (!chats) return;
	if (sessionId !== undefined) {
		chats.delete(rereadChatKey(hostId, sessionId));
		return;
	}
	for (const key of [...chats.keys()]) if (key.startsWith(rereadChatKey(hostId, ""))) chats.delete(key);
}

function forgetRereadsOnControllerChange(queryClient: QueryClient, sessionId: string, hostId: string, before: string | undefined, after: string | undefined): void {
	if (before !== undefined && before !== after) forgetRemoteConversationRereads(queryClient, hostId, sessionId);
}

/**
 * A refresh reads the live page or its tail, never the rows below what that read
 * covered: older pages, and rows that slid out of a new live page but stay in it.
 * A row there held as still in progress keeps that status after the host settles
 * it, and a daemon's startup repair settles exactly such rows (running notices
 * stranded on finished turns, which sit in history). Rereads just those rows, one
 * sequence each, and patches the ones that changed; rows at or after `coveredFrom`
 * in the live page came with the read and are left alone. Best effort: a row
 * that cannot be read keeps what its page held.
 */
async function rereadUncoveredUnsettledActivities(queryClient: QueryClient, key: QueryKey, sessionId: string, hostId: string | undefined, coveredFrom: number): Promise<void> {
	const pages = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages ?? [];
	// A local chat's rereads are kept under the empty host id.
	const unchanged = unchangedRereadsFor(queryClient, sessionId, hostId ?? "");
	const unsettled = pages
		.flatMap((page, index) => index === 0 ? page.items.filter((item) => item.sequence < coveredFrom) : page.items)
		.filter((item): item is ConversationActivity => item.kind === "activity" && (item.status === "running" || item.status === "pending"))
		.filter((item) => !unchanged.has(`${item.id}:${item.revision}`))
		.slice(0, REMOTE_UNCOVERED_UNSETTLED_LIMIT);
	if (!unsettled.length) return;
	const fresh = new Map<string, ConversationItem>();
	await Promise.all(unsettled.map(async (item) => {
		try {
			const wire = await fetchConversationWire(sessionId, hostId, {
				beforeSequence: item.sequence + 1, afterSequence: item.sequence > 1 ? item.sequence - 1 : undefined, limit: 1, outputLimit: OUTPUT_LIMIT,
			});
			const row = toSnapshot(wire).items.find((candidate) => candidate.id === item.id);
			if (row?.kind === "activity" && (row.status !== item.status || row.revision !== item.revision)) fresh.set(item.id, row);
			// Unchanged, or no longer shown: not worth reading again on every refresh.
			else unchanged.add(`${item.id}:${item.revision}`);
		} catch {
			// The row keeps what its page held; the next refresh tries again.
		}
	}));
	if (!fresh.size) return;
	if (!hostId) bumpConversationNonDeltaEpoch(queryClient, sessionId);
	// Another refresh may have committed a newer revision while these reads ran,
	// so a read row only replaces an older revision of what the cache holds now.
	queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, (current) => current && {
		...current,
		pages: current.pages.map((page) => ({
			...page,
			items: page.items.map((item) => {
				const read = fresh.get(item.id);
				return read && read.revision > item.revision ? read : item;
			}),
		})),
	});
}

const acceptedAnswers = new Map<string, number>();

function pendingActivityId(queryClient: QueryClient, key: QueryKey, requestId: string): string | undefined {
	return queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages
		.flatMap((page) => page.items)
		.reduce<ConversationItem | undefined>((latest, item) =>
			item.kind === "activity" && item.status === "pending" && item.requestId === requestId && (!latest || item.sequence > latest.sequence) ? item : latest, undefined)?.id;
}

function settleAnsweredRequest(
	queryClient: QueryClient,
	key: QueryKey,
	activityId: string | undefined,
	answer: (activity: ConversationActivity) => Partial<ConversationActivity>,
): void {
	acceptedAnswers.set(hashKey(key), (acceptedAnswers.get(hashKey(key)) ?? 0) + 1);
	if (key.length === 2 && key[0] === conversationQueryRoot[0] && typeof key[1] === "string") {
		bumpConversationNonDeltaEpoch(queryClient, key[1]);
	}
	queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, (current) => current && {
		...current,
		pages: current.pages.map((page) => ({
			...page,
			items: page.items.map((item) =>
				item.kind === "activity" && item.status === "pending" && item.id === activityId
					? { ...item, ...answer(item), status: "resolved" }
					: item),
		})),
	});
}

/**
 * Puts a freshly read live page in front of the older pages already held, so
 * one read updates the chat without reading its older history again.
 */
function applyLiveConversationPage(queryClient: QueryClient, key: QueryKey, latest: ConversationSnapshot): void {
	if (key.length === 2 && key[0] === conversationQueryRoot[0] && typeof key[1] === "string") {
		bumpConversationNonDeltaEpoch(queryClient, key[1]);
	}
	const latestOrigin = liveDeltaOrigin.get(latest);
	const durableLatest = latestOrigin ?? latest;
	let applied = false;
	let nextOrigin: ConversationSnapshot | undefined;
	const written = queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, (previous) => {
		const priorLive = previous?.pages[0];
		const priorOrigin = priorLive ? (liveDeltaOrigin.get(priorLive) ?? priorLive) : undefined;
		if (
			priorLive &&
			priorOrigin &&
			priorLive.conversationId === latest.conversationId &&
			priorLive.activeBranchId === latest.activeBranchId &&
			durableLatest.latestSequence < priorOrigin.latestSequence
		) {
			applied = false;
			return previous;
		}
		applied = true;
		if (
			!previous?.pages.length ||
			!latest.hasMoreBefore ||
			priorLive!.conversationId !== latest.conversationId ||
			priorLive!.activeBranchId !== latest.activeBranchId
		) {
			nextOrigin = latestOrigin;
			return { pages: [latest], pageParams: [undefined] };
		}
		// The rows between these pages are unknown. Scrolling up reads them from here.
		if (latest.oldestSequence > priorOrigin!.latestSequence + 1) {
			nextOrigin = latestOrigin;
			return { pages: [latest], pageParams: [undefined] };
		}
		const slidOut = latest.oldestSequence > priorOrigin!.oldestSequence
			? priorOrigin!.items.filter((item) => item.sequence < latest.oldestSequence)
			: [];
		const slidTurnIds = new Set(slidOut.map((item) => item.turnId));
		if (!slidOut.length) {
			nextOrigin = latestOrigin;
			return { ...previous, pages: [latest, ...previous.pages.slice(1)] };
		}
		const slidSlice = { ...priorOrigin!, items: slidOut, turns: priorOrigin!.turns.filter((turn) => slidTurnIds.has(turn.id)) };
		const live = mergeConversationPages([latest, slidSlice]) ?? latest;
		nextOrigin = latestOrigin
			? (mergeConversationPages([latestOrigin, slidSlice]) ?? latestOrigin)
			: undefined;
		return { ...previous, pages: [live, ...previous.pages.slice(1)] };
	});
	if (applied && written?.pages[0]) {
		if (nextOrigin) liveDeltaOrigin.set(written.pages[0], nextOrigin);
		else liveDeltaOrigin.delete(written.pages[0]);
	}
}

/**
 * Refresh an open local chat the way a remote one refreshes: read only the rows
 * above its floor and merge them into the live page, instead of refetching every
 * loaded page on each event of a streaming turn. Answers false, having written
 * nothing, when the tail cannot replace those rows (a turn started or settled, an
 * undo, a branch switch, compaction, a read that failed) or when a full reload
 * wrote the live page during the read; the caller then refetches the chat as before.
 */
export async function refreshLocalConversationTail(queryClient: QueryClient, sessionId: string): Promise<boolean> {
	// Another tail merged during the read (a send's own refresh racing the event it
	// caused) leaves a newer live page with its own floor: read again from there.
	// Falling back to a full reload instead re-pages the chat, dropping and
	// remounting its oldest turn while the prompt glides up.
	for (let attempt = 0; attempt < LOCAL_TAIL_ATTEMPTS; attempt += 1) {
		const outcome = await readLocalConversationTail(queryClient, sessionId);
		if (outcome !== "raced") return outcome;
	}
	return false;
}

const LOCAL_TAIL_ATTEMPTS = 3;
const CONVERSATION_SETTINGS_MUTATION_KEY = ["conversation-settings"];
class SettingsRejected extends Error {}

function settingsWriteError(error: unknown, status: number | undefined): unknown {
	return status && status >= 400 && status < 500 && status !== 408
		? new SettingsRejected(apiErrorMessage(error), { cause: error })
		: error;
}

type SettingsSelection = Pick<ConversationSnapshot, "conversationId" | "harness" | "settings" | "settingsUnconfirmed">;
interface SettingsBatch {
	selection?: SettingsSelection;
	latest: number;
	pending: boolean;
	settings?: TurnSettings;
	unconfirmed: boolean;
}
const settingsBatches = new WeakMap<QueryClient, Map<string, SettingsBatch>>();

function keepCurrentSettings(page: ConversationSnapshot, current: SettingsSelection | undefined): ConversationSnapshot {
	if (!current || current.conversationId !== page.conversationId || current.harness !== page.harness) return page;
	return { ...page, settings: current.settings, settingsUnconfirmed: current.settingsUnconfirmed };
}

// Only a read started after the last write settled can confirm the daemon's settings.
function guardSettingsRead(client: QueryClient, key: QueryKey) {
	const session = hashKey(key);
	const batch = () => settingsBatches.get(client)?.get(session);
	const started = batch();
	const pending = started?.pending;
	return (page: ConversationSnapshot) => {
		const latest = batch();
		if (!pending && started === latest) return page;
		const current = cachedLivePage(client, key);
		if (!current && !latest?.pending) scheduleEvictedInitialReadRefresh(client, key);
		return keepCurrentSettings(page, current ?? (latest ?? started)?.selection);
	};
}

async function readLocalConversationTail(queryClient: QueryClient, sessionId: string): Promise<boolean | "raced"> {
	// The open read of a chat that changed while it was closed writes a whole live
	// page when it lands, possibly one read before this event. A tail merged first
	// would be overwritten by it, while a full reload started now lands after it.
	if (localConversationRefreshes.get(queryClient)?.has(sessionId)) return false;
	const key = conversationQueryKey(sessionId);
	const loaded = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages;
	const prior = loaded?.[0];
	const priorOrigin = prior ? (liveDeltaOrigin.get(prior) ?? prior) : undefined;
	const floor = priorOrigin ? remoteConversationFloor(priorOrigin) : 0;
	if (!prior || !priorOrigin || floor < 1) return false;
	const priorEpoch = conversationNonDeltaEpoch(queryClient, sessionId);
	// The tail holds only rows above the live page's floor. A turn long enough to
	// span pages, or an unsettled row on an older loaded page, can still change
	// below it, so such a chat reads every page as before.
	if (!tailCoversHistory(loaded, priorOrigin, floor)) return false;
	const settled = settledConversationRows(priorOrigin, floor);
	let wire: WireSnapshot;
	try {
		// The live page's size: the rows above its floor fit in it, and a tail that
		// does not reach the floor is refused below.
		wire = await fetchConversationWire(sessionId, undefined, withSettledRows({ afterSequence: floor, limit: LOCAL_INITIAL_PAGE_SIZE, outputLimit: OUTPUT_LIMIT }, settled));
	} catch {
		return false;
	}
	const current = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key);
	// A chat marked stale during the read (it closed and an event arrived) keeps the
	// mark: writing data would clear it, and its next open would skip the read that
	// catches it up.
	if (wire.afterSequence !== floor || !current || queryClient.getQueryState(key)?.isInvalidated) return false;
	// A refetch or an optimistic edit that landed during the read is newer than
	// this tail's view of the page, so the tail must not overwrite it. A full reload
	// still running owns the page; anything else is read again.
	const currentLive = current.pages[0];
	const currentOrigin = liveDeltaOrigin.get(currentLive) ?? currentLive;
	const onlyDeltaMutated =
		conversationNonDeltaEpoch(queryClient, sessionId) === priorEpoch &&
		currentOrigin === priorOrigin &&
		currentLive.conversationId === prior.conversationId &&
		currentLive.activeBranchId === prior.activeBranchId;
	if (currentLive !== prior && !onlyDeltaMutated) return queryClient.isFetching({ queryKey: key }) > 0 ? false : "raced";
	const merged = mergeConversationTailRead(priorOrigin, wire, floor, settled);
	if (!merged) return false;
	const mergedWithLive = applyLiveDeltaOverlayToPage(queryClient, sessionId, merged);
	if (liveDeltaRegressed(currentOrigin, currentLive, mergedWithLive)) return false;
	const picking = settingsPickPending(queryClient, sessionId);
	const picked = picking ? { settings: currentLive.settings, settingsUnconfirmed: currentLive.settingsUnconfirmed } : undefined;
	const live = picked ? { ...mergedWithLive, ...picked } : mergedWithLive;
	const nextOrigin = mergedWithLive !== merged
		? (picked ? { ...merged, ...picked } : merged)
		: undefined;
	if (nextOrigin) {
		liveDeltaOrigin.set(live, nextOrigin);
	}
	bumpConversationNonDeltaEpoch(queryClient, sessionId);
	const written = queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, { ...current, pages: [live, ...current.pages.slice(1)] });
	if (written?.pages[0]) {
		if (nextOrigin) {
			liveDeltaOrigin.set(written.pages[0], nextOrigin);
		} else {
			liveDeltaOrigin.delete(written.pages[0]);
		}
	}
	return true;
}

export interface LiveChatDelta {
	sessionId: string;
	conversationId: string;
	branchId?: string;
	turnId?: string;
	messageId: string;
	sequence: number;
	revision: number;
	delta: string;
	streaming: boolean;
	createdAt: string;
}

interface LiveDeltaOverlayEntry {
	conversationId: string;
	branchId?: string;
	turnId?: string;
	messageId: string;
	sequence: number;
	firstRevision: number;
	revision: number;
	chunks: string[];
	streaming: boolean;
	createdAt: string;
	updatedAtMs: number;
}

const LIVE_DELTA_OVERLAY_TTL_MS = 15_000;
const LIVE_DELTA_OVERLAY_MAX_ENTRIES = 8;
const LIVE_DELTA_OVERLAY_MAX_SESSIONS = 16;
const MAX_EVICTED_OVERLAY_REREADS = 2;
const liveDeltaOverlays = new WeakMap<QueryClient, Map<string, Map<string, LiveDeltaOverlayEntry>>>();
const liveDeltaOverlaySweepTimers = new WeakMap<QueryClient, { timer: ReturnType<typeof setTimeout>; fireAtMs: number }>();
const evictedPendingFetchOverlays = new WeakMap<QueryClient, Set<string>>();
const liveDeltaOrigin = new WeakMap<ConversationSnapshot, ConversationSnapshot>();
const conversationNonDeltaEpochs = new WeakMap<QueryClient, Map<string, number>>();
interface OlderPageCommitContext {
	client: QueryClient;
	sessionId: string;
	startEpoch: number;
}
const pendingOlderPageCommit = new WeakMap<ConversationSnapshot, OlderPageCommitContext>();

function isPendingConversationFetch(queryClient: QueryClient, sessionId: string): boolean {
	const query = queryClient.getQueryCache().find({ queryKey: conversationQueryKey(sessionId), exact: true });
	return query?.state.fetchStatus === "fetching";
}

function markPendingFetchOverlayEvicted(queryClient: QueryClient, sessionId: string): void {
	let sessions = evictedPendingFetchOverlays.get(queryClient);
	if (!sessions) {
		sessions = new Set();
		evictedPendingFetchOverlays.set(queryClient, sessions);
	}
	sessions.add(sessionId);
}

function consumeEvictedPendingFetchOverlay(queryClient: QueryClient, sessionId: string): boolean {
	const sessions = evictedPendingFetchOverlays.get(queryClient);
	if (!sessions?.delete(sessionId)) return false;
	if (sessions.size === 0) evictedPendingFetchOverlays.delete(queryClient);
	return true;
}

/** A settings pick whose write is still pending is newer than the daemon's answer. */
function settingsPickPending(queryClient: QueryClient, sessionId: string): boolean {
	return queryClient.getMutationCache().findAll({ mutationKey: CONVERSATION_SETTINGS_MUTATION_KEY, status: "pending" })
		.some((mutation) => (mutation.state.variables as { targetSessionId?: string } | undefined)?.targetSessionId === sessionId);
}

function clearEvictedPendingFetchOverlay(queryClient: QueryClient, sessionId?: string): void {
	if (sessionId === undefined) {
		evictedPendingFetchOverlays.delete(queryClient);
		return;
	}
	const sessions = evictedPendingFetchOverlays.get(queryClient);
	if (!sessions) return;
	sessions.delete(sessionId);
	if (sessions.size === 0) evictedPendingFetchOverlays.delete(queryClient);
}

function selectLiveDeltaEvictionCandidate(
	queryClient: QueryClient,
	bySession: Map<string, Map<string, LiveDeltaOverlayEntry>>,
): string | undefined {
	for (const sessionId of bySession.keys()) {
		if (!isPendingConversationFetch(queryClient, sessionId)) return sessionId;
	}
	return bySession.keys().next().value;
}

function scheduleEvictedInitialReadRefresh(queryClient: QueryClient, key: QueryKey): void {
	const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
	const pending = query?.promise;
	if (!pending) return;
	void pending.then(
		() => {
			if (queryClient.getQueryCache().find({ queryKey: key, exact: true }) !== query) return;
			void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "active" });
		},
		() => {},
	);
}

function conversationNonDeltaEpoch(queryClient: QueryClient, sessionId: string): number {
	return conversationNonDeltaEpochs.get(queryClient)?.get(sessionId) ?? 0;
}

function bumpConversationNonDeltaEpoch(queryClient: QueryClient, sessionId: string): void {
	let bySession = conversationNonDeltaEpochs.get(queryClient);
	if (!bySession) {
		bySession = new Map();
		conversationNonDeltaEpochs.set(queryClient, bySession);
	}
	bySession.set(sessionId, (bySession.get(sessionId) ?? 0) + 1);
}

function cancelLiveDeltaOverlaySweep(queryClient: QueryClient): void {
	const scheduled = liveDeltaOverlaySweepTimers.get(queryClient);
	if (!scheduled) return;
	clearTimeout(scheduled.timer);
	liveDeltaOverlaySweepTimers.delete(queryClient);
}

function sweepExpiredLiveDeltaOverlays(queryClient: QueryClient, now: number): number | undefined {
	const bySession = liveDeltaOverlays.get(queryClient);
	if (!bySession || bySession.size === 0) return undefined;
	let earliestExpiryMs = Number.POSITIVE_INFINITY;
	for (const [sessionId, byMessage] of bySession) {
		let expiredAny = false;
		for (const [messageId, entry] of byMessage) {
			if (entry.updatedAtMs > now) entry.updatedAtMs = now;
			if (now - entry.updatedAtMs >= LIVE_DELTA_OVERLAY_TTL_MS) {
				byMessage.delete(messageId);
				expiredAny = true;
				continue;
			}
			const expiryMs = entry.updatedAtMs + LIVE_DELTA_OVERLAY_TTL_MS;
			if (expiryMs < earliestExpiryMs) earliestExpiryMs = expiryMs;
		}
		if (expiredAny && isPendingConversationFetch(queryClient, sessionId)) {
			markPendingFetchOverlayEvicted(queryClient, sessionId);
		}
		if (byMessage.size === 0) bySession.delete(sessionId);
	}
	if (bySession.size === 0) {
		liveDeltaOverlays.delete(queryClient);
		cancelLiveDeltaOverlaySweep(queryClient);
		return undefined;
	}
	return Number.isFinite(earliestExpiryMs) ? earliestExpiryMs : undefined;
}

function scheduleLiveDeltaOverlaySweep(queryClient: QueryClient, now: number, earliestExpiryMs?: number): void {
	const bySession = liveDeltaOverlays.get(queryClient);
	if (!bySession || bySession.size === 0) {
		cancelLiveDeltaOverlaySweep(queryClient);
		return;
	}
	let nextExpiryMs = earliestExpiryMs;
	if (nextExpiryMs === undefined) {
		nextExpiryMs = Number.POSITIVE_INFINITY;
		for (const byMessage of bySession.values()) {
			for (const entry of byMessage.values()) {
				const expiryMs = entry.updatedAtMs + LIVE_DELTA_OVERLAY_TTL_MS;
				if (expiryMs < nextExpiryMs) nextExpiryMs = expiryMs;
			}
		}
	}
	if (!Number.isFinite(nextExpiryMs)) {
		cancelLiveDeltaOverlaySweep(queryClient);
		return;
	}
	const scheduled = liveDeltaOverlaySweepTimers.get(queryClient);
	if (scheduled && scheduled.fireAtMs <= nextExpiryMs) return;
	cancelLiveDeltaOverlaySweep(queryClient);
	const delayMs = Math.max(1, Math.min(LIVE_DELTA_OVERLAY_TTL_MS, nextExpiryMs - now));
	const timer = setTimeout(() => {
		liveDeltaOverlaySweepTimers.delete(queryClient);
		const fireNow = Date.now();
		const remainingEarliest = sweepExpiredLiveDeltaOverlays(queryClient, fireNow);
		if (remainingEarliest !== undefined) {
			scheduleLiveDeltaOverlaySweep(queryClient, fireNow, remainingEarliest);
		}
	}, delayMs);
	if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
		timer.unref();
	}
	liveDeltaOverlaySweepTimers.set(queryClient, { timer, fireAtMs: now + delayMs });
}

export function clearLiveChatDeltas(queryClient: QueryClient, sessionId?: string): void {
	clearEvictedPendingFetchOverlay(queryClient, sessionId);
	const bySession = liveDeltaOverlays.get(queryClient);
	if (!bySession) {
		if (sessionId === undefined) cancelLiveDeltaOverlaySweep(queryClient);
		return;
	}
	if (sessionId !== undefined) {
		bySession.delete(sessionId);
		if (bySession.size === 0) {
			liveDeltaOverlays.delete(queryClient);
			cancelLiveDeltaOverlaySweep(queryClient);
		}
		return;
	}
	bySession.clear();
	liveDeltaOverlays.delete(queryClient);
	cancelLiveDeltaOverlaySweep(queryClient);
}

function recordLiveDelta(queryClient: QueryClient, delta: LiveChatDelta): void {
	const now = Date.now();
	sweepExpiredLiveDeltaOverlays(queryClient, now);
	let bySession = liveDeltaOverlays.get(queryClient);
	if (!bySession) {
		bySession = new Map();
		liveDeltaOverlays.set(queryClient, bySession);
	}
	let byMessage = bySession.get(delta.sessionId);
	if (!byMessage) {
		byMessage = new Map();
	} else {
		bySession.delete(delta.sessionId);
	}
	bySession.set(delta.sessionId, byMessage);
	while (bySession.size > LIVE_DELTA_OVERLAY_MAX_SESSIONS) {
		const victimSessionId = selectLiveDeltaEvictionCandidate(queryClient, bySession);
		if (victimSessionId === undefined) break;
		bySession.delete(victimSessionId);
		if (isPendingConversationFetch(queryClient, victimSessionId)) {
			markPendingFetchOverlayEvicted(queryClient, victimSessionId);
		}
	}
	if (!bySession.has(delta.sessionId)) {
		scheduleLiveDeltaOverlaySweep(queryClient, now);
		return;
	}
	const deltaBranchId = delta.branchId ?? "";
	for (const [id, entry] of byMessage) {
		if (entry.conversationId !== delta.conversationId || (entry.branchId ?? "") !== deltaBranchId) {
			byMessage.delete(id);
		}
	}
	const existing = byMessage.get(delta.messageId);
	if (!existing) {
		if (byMessage.size >= LIVE_DELTA_OVERLAY_MAX_ENTRIES) {
			const oldestKey = byMessage.keys().next().value;
			if (oldestKey !== undefined) {
				byMessage.delete(oldestKey);
				if (isPendingConversationFetch(queryClient, delta.sessionId)) {
					markPendingFetchOverlayEvicted(queryClient, delta.sessionId);
				}
			}
		}
		byMessage.set(delta.messageId, {
			conversationId: delta.conversationId,
			...(delta.branchId ? { branchId: delta.branchId } : {}),
			...(delta.turnId ? { turnId: delta.turnId } : {}),
			messageId: delta.messageId,
			sequence: delta.sequence,
			firstRevision: delta.revision,
			revision: delta.revision,
			chunks: [delta.delta],
			streaming: delta.streaming,
			createdAt: delta.createdAt,
			updatedAtMs: now,
		});
		scheduleLiveDeltaOverlaySweep(queryClient, now);
		return;
	}
	if (delta.revision <= existing.revision) {
		scheduleLiveDeltaOverlaySweep(queryClient, now);
		return;
	}
	if (delta.revision === existing.revision + 1) {
		existing.chunks.push(delta.delta);
		existing.revision = delta.revision;
		existing.streaming = delta.streaming;
		existing.updatedAtMs = now;
		byMessage.delete(delta.messageId);
		byMessage.set(delta.messageId, existing);
		scheduleLiveDeltaOverlaySweep(queryClient, now);
		return;
	}
	byMessage.delete(delta.messageId);
	if (isPendingConversationFetch(queryClient, delta.sessionId)) {
		markPendingFetchOverlayEvicted(queryClient, delta.sessionId);
	}
	if (byMessage.size === 0) {
		bySession.delete(delta.sessionId);
		if (bySession.size === 0) liveDeltaOverlays.delete(queryClient);
	}
	scheduleLiveDeltaOverlaySweep(queryClient, now);
}

function insertMessageBySequence(items: readonly ConversationItem[], created: ConversationMessage): ConversationItem[] {
	if (items.length === 0 || created.sequence > items[items.length - 1]!.sequence) {
		return [...items, created];
	}
	const next = [...items];
	let idx = next.length;
	while (idx > 0 && next[idx - 1]!.sequence > created.sequence) idx -= 1;
	next.splice(idx, 0, created);
	return next;
}

function applyLiveDeltaToSnapshot(
	snapshot: ConversationSnapshot,
	delta: LiveChatDelta,
): { snapshot: ConversationSnapshot; needsRefresh: boolean; skippedSequence: boolean } {
	if (
		snapshot.conversationId !== delta.conversationId ||
		(delta.branchId ?? "") !== (snapshot.activeBranchId ?? "")
	) {
		return { snapshot, needsRefresh: false, skippedSequence: false };
	}
	if (delta.turnId && snapshot.turns.some((turn) => turn.id === delta.turnId && turn.rolledBack)) {
		return { snapshot, needsRefresh: false, skippedSequence: false };
	}
	const existingIndex = snapshot.items.findIndex(
		(item): item is ConversationMessage => item.kind === "message" && item.id === delta.messageId,
	);
	if (existingIndex >= 0) {
		const existing = snapshot.items[existingIndex] as ConversationMessage;
		if (delta.revision <= existing.revision) {
			return { snapshot, needsRefresh: false, skippedSequence: false };
		}
		if (delta.revision === existing.revision + 1) {
			const updatedMessage: ConversationMessage = {
				...existing,
				text: existing.text + delta.delta,
				revision: delta.revision,
				streaming: delta.streaming,
			};
			const items = [...snapshot.items];
			items[existingIndex] = updatedMessage;
			return {
				snapshot: {
					...snapshot,
					items,
					latestSequence: Math.max(snapshot.latestSequence, delta.sequence),
				},
				needsRefresh: false,
				skippedSequence: false,
			};
		}
		return { snapshot, needsRefresh: true, skippedSequence: false };
	}
	if (delta.revision !== 0) {
		return { snapshot, needsRefresh: true, skippedSequence: false };
	}
	if (snapshot.items.some((item) => item.sequence === delta.sequence)) {
		return { snapshot, needsRefresh: true, skippedSequence: false };
	}
	const created: ConversationMessage = {
		kind: "message",
		id: delta.messageId,
		...(delta.turnId ? { turnId: delta.turnId } : {}),
		sequence: delta.sequence,
		revision: delta.revision,
		role: "assistant",
		origin: "provider",
		text: delta.delta,
		streaming: delta.streaming,
		createdAt: delta.createdAt,
	};
	return {
		snapshot: {
			...snapshot,
			items: insertMessageBySequence(snapshot.items, created),
			latestSequence: Math.max(snapshot.latestSequence, delta.sequence),
			oldestSequence: snapshot.oldestSequence === 0 ? delta.sequence : Math.min(snapshot.oldestSequence, delta.sequence),
		},
		needsRefresh: false,
		skippedSequence: delta.sequence > snapshot.latestSequence + 1,
	};
}

function liveDeltaRegressed(
	currentOrigin: ConversationSnapshot,
	currentLive: ConversationSnapshot,
	nextLive: ConversationSnapshot,
): boolean {
	if (currentLive === currentOrigin) return false;
	const originRevisions = new Map<string, number>();
	for (const item of currentOrigin.items) {
		if (item.kind === "message") originRevisions.set(item.id, item.revision);
	}
	const nextRevisions = new Map<string, number>();
	for (const item of nextLive.items) {
		if (item.kind === "message") nextRevisions.set(item.id, item.revision);
	}
	const rolledBackTurns = new Set(
		nextLive.turns.filter((turn) => turn.rolledBack).map((turn) => turn.id),
	);
	for (const item of currentLive.items) {
		if (item.kind !== "message") continue;
		const originRev = originRevisions.get(item.id);
		if (originRev !== undefined && originRev >= item.revision) continue;
		if (item.turnId && rolledBackTurns.has(item.turnId)) continue;
		const nextRev = nextRevisions.get(item.id);
		if (nextRev === undefined || nextRev < item.revision) return true;
	}
	return false;
}

function applyLiveDeltaOverlayToPage(
	queryClient: QueryClient,
	sessionId: string,
	page: ConversationSnapshot,
	{ pruneSettled = true }: { pruneSettled?: boolean } = {},
): ConversationSnapshot {
	const now = Date.now();
	sweepExpiredLiveDeltaOverlays(queryClient, now);
	const bySession = liveDeltaOverlays.get(queryClient);
	const byMessage = bySession?.get(sessionId);
	if (!byMessage || byMessage.size === 0) return page;
	let next = page;
	const pageBranchId = next.activeBranchId ?? "";
	for (const [messageId, entry] of [...byMessage.entries()]) {
		if (
			entry.conversationId !== next.conversationId ||
			(entry.branchId ?? "") !== pageBranchId
		) {
			if (pruneSettled) byMessage.delete(messageId);
			continue;
		}
		const turn = entry.turnId ? next.turns.find((t) => t.id === entry.turnId) : undefined;
		if (turn?.rolledBack) {
			if (pruneSettled) byMessage.delete(messageId);
			continue;
		}
		const turnSettled = Boolean(turn && turn.state !== "running" && turn.state !== "queued");
		const existingIndex = next.items.findIndex(
			(item): item is ConversationMessage => item.kind === "message" && item.id === entry.messageId,
		);
		if (existingIndex >= 0) {
			const existing = next.items[existingIndex] as ConversationMessage;
			if (existing.revision >= entry.revision) {
				if (pruneSettled) byMessage.delete(messageId);
				continue;
			}
			let mergedText: string | undefined;
			const offset = existing.revision + 1 - entry.firstRevision;
			if (offset >= 0 && offset < entry.chunks.length) {
				mergedText = existing.text + entry.chunks.slice(offset).join("");
			}
			if (mergedText !== undefined) {
				const items = [...next.items];
				items[existingIndex] = {
					...existing,
					text: mergedText,
					revision: entry.revision,
					streaming: entry.streaming,
				};
				next = {
					...next,
					items,
					latestSequence: Math.max(next.latestSequence, entry.sequence),
				};
			}
			continue;
		}
		if (turnSettled && entry.sequence <= page.latestSequence) {
			if (pruneSettled) byMessage.delete(messageId);
			continue;
		}
		if (
			entry.firstRevision === 0 &&
			entry.sequence > page.latestSequence &&
			!next.items.some((item) => item.sequence === entry.sequence)
		) {
			const created: ConversationMessage = {
				kind: "message",
				id: entry.messageId,
				...(entry.turnId ? { turnId: entry.turnId } : {}),
				sequence: entry.sequence,
				revision: entry.revision,
				role: "assistant",
				origin: "provider",
				text: entry.chunks.join(""),
				streaming: entry.streaming,
				createdAt: entry.createdAt,
			};
			next = {
				...next,
				items: insertMessageBySequence(next.items, created),
				latestSequence: Math.max(next.latestSequence, entry.sequence),
				oldestSequence: next.oldestSequence === 0 ? entry.sequence : Math.min(next.oldestSequence, entry.sequence),
			};
		}
	}
	if (byMessage.size === 0) {
		bySession?.delete(sessionId);
		if (bySession && bySession.size === 0) {
			liveDeltaOverlays.delete(queryClient);
			cancelLiveDeltaOverlaySweep(queryClient);
		}
	}
	return next;
}

export function applyLiveChatDelta(queryClient: QueryClient, delta: LiveChatDelta): boolean {
	recordLiveDelta(queryClient, delta);
	const key = conversationQueryKey(delta.sessionId);
	const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
	const current = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key);
	const live = current?.pages[0];
	if (!current || !live) return false;
	const { snapshot, needsRefresh, skippedSequence } = applyLiveDeltaToSnapshot(live, delta);
	if (snapshot !== live) {
		const wasInvalidated = Boolean(query?.state.isInvalidated);
		const isInactive = query !== undefined && query.getObserversCount() === 0;
		const shouldInvalidate = wasInvalidated || (isInactive && skippedSequence);
		const origin = liveDeltaOrigin.get(live) ?? live;
		liveDeltaOrigin.set(snapshot, origin);
		notifyManager.batch(() => {
			const written = queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, {
				...current,
				pages: [snapshot, ...current.pages.slice(1)],
			});
			if (written?.pages[0]) {
				liveDeltaOrigin.set(written.pages[0], origin);
			}
			if (shouldInvalidate) {
				query?.invalidate();
			}
		});
	}
	return needsRefresh;
}

const remoteConversationRefreshes = new WeakMap<QueryClient, Map<string, { dirty: boolean }>>();

/**
 * One refresh of a remote chat at a time, and one catch-up for everything that
 * changed while it ran, so a burst of events never stacks reads on the tunnel.
 */
export function refreshRemoteConversationOnce(queryClient: QueryClient, sessionId: string, hostId: string): void {
	let running = remoteConversationRefreshes.get(queryClient);
	if (!running) remoteConversationRefreshes.set(queryClient, (running = new Map()));
	const key = `${hostId}\0${sessionId}`;
	const inFlight = running.get(key);
	if (inFlight) {
		inFlight.dirty = true;
		return;
	}
	const state = { dirty: false };
	running.set(key, state);
	void (async () => {
		do {
			state.dirty = false;
			try { await refreshRemoteConversation(queryClient, sessionId, hostId); }
			catch { /* A later event or the polling fallback retries. */ }
		} while (state.dirty);
		running.delete(key);
	})();
}

/** Whether a read of a remote chat started by refreshRemoteConversationOnce is still running. */
export function remoteConversationReading(queryClient: QueryClient, sessionId: string, hostId: string): boolean {
	return Boolean(remoteConversationRefreshes.get(queryClient)?.has(`${hostId}\0${sessionId}`));
}

/**
 * Whether a remote chat's followed event stream has kept its cache current, as
 * the event transport answers it: the stream pushes the chat's rows, is still
 * delivering, and applied the chat's last frame with nothing left to read.
 */
const remoteChatsKeptCurrent = new WeakMap<QueryClient, (sessionId: string, hostId: string) => boolean>();

export function provideRemoteChatsKeptCurrent(queryClient: QueryClient, check: (sessionId: string, hostId: string) => boolean): () => void {
	remoteChatsKeptCurrent.set(queryClient, check);
	return () => {
		if (remoteChatsKeptCurrent.get(queryClient) === check) remoteChatsKeptCurrent.delete(queryClient);
	};
}

/**
 * A loaded remote chat that its stream keeps current, with no read or fetch of
 * its own in flight, has nothing to catch up on when it opens.
 */
export function remoteConversationKeptCurrent(queryClient: QueryClient, sessionId: string, hostId: string): boolean {
	if (!remoteChatsKeptCurrent.get(queryClient)?.(sessionId, hostId) || remoteConversationReading(queryClient, sessionId, hostId)) return false;
	// A read that failed since the last frame shows an alert that only a read clears.
	if (queryClient.getQueryData(remoteConversationRefreshErrorKey(sessionId, hostId)) === true) return false;
	const query = queryClient.getQueryCache().find({ queryKey: conversationQueryKey(sessionId, hostId), exact: true });
	return query?.state.data !== undefined && query.state.fetchStatus !== "fetching";
}

/**
 * One chat_rows frame of an event stream (a remote host's or the local
 * daemon's) that pushes a followed chat's changed rows instead of a notice to
 * re-read its tail (the daemon's backend/internal/httpd/chat_rows.go is the
 * protocol's source of truth).
 */
export type ConversationRowsFrame = {
	v: number;
	sessionId: string;
	mode: "sync" | "rows" | "page" | "error";
	/** The floor: the frame speaks for every row above it. */
	from?: number;
	/** The oldest sequence on the page a sync was read from. */
	oldest?: number;
	/** Changed page fields, spelled as the conversation page spells them. */
	set?: Record<string, unknown>;
	unset?: string[];
	messages?: WireMessage[];
	activities?: WireActivity[];
	turns?: WireTurn[];
	removed?: { messages?: string[]; activities?: string[]; turns?: string[] };
	rowsDigest?: string;
	page?: WireSnapshot;
	reason?: string;
	code?: string;
	/** Changed rows as edits to the copy the stream last sent, for a stream that asked with chatAppend=1. */
	patches?: ConversationRowPatch[];
};

/**
 * A changed row as edits to the copy the stream last sent it. Paths are keys
 * and array indexes joined by dots, from the row. `append` gives each string
 * that grew as [its length in UTF-16 code units before, the text added];
 * `set` gives every other changed value whole.
 */
export type ConversationRowPatch = {
	kind: "message" | "activity";
	id: string;
	append?: Record<string, [at: number, suffix: string]>;
	set?: Record<string, unknown>;
};

type WireRow = WireMessage | WireActivity;

/** Fields that describe which rows a read covered, not the chat: each page keeps its own. */
/** Page frames that only add rows; older loaded pages still hold the history. */
const PAGE_KEEPS_OLDER_PAGES = new Set(["plan", "too_large"]);

const ROWS_PAGE_SHAPE = new Set(["messages", "activities", "turns", "oldestSequence", "hasMoreBefore", "afterSequence"]);

/** The last page fields each followed chat's frames described, as the wire spells them. */
const conversationRowEnvelopes = new WeakMap<QueryClient, Map<string, Record<string, unknown>>>();
/**
 * Every row each followed chat's stream sent, by `kind:id`, as the wire spells
 * it: the daemon patches exactly these copies, so they follow the frames alone,
 * never a read over HTTP.
 */
const conversationRowsSent = new WeakMap<QueryClient, Map<string, Map<string, WireRow>>>();
let rowPatchMisfitWarned = false;
let rowsDigestMismatchWarned = false;

/**
 * The daemon's digest of a chat's rows above `from`: settledRowsDigest over every
 * message and activity the pages hold above it, in sequence order.
 */
export function conversationRowsDigest(pages: readonly ConversationSnapshot[], from: number): string {
	const rows = new Map<string, ConversationItem>();
	// The live page's copy of a row wins, as it does when the pages are merged.
	for (let index = pages.length - 1; index >= 0; index -= 1) {
		for (const item of pages[index]!.items) if (item.sequence > from) rows.set(`${item.kind}:${item.id}`, item);
	}
	const sorted = [...rows.values()].sort((a, b) => a.sequence - b.sequence);
	return settledRowsDigest({ items: sorted } as unknown as ConversationSnapshot, from, Number.POSITIVE_INFINITY);
}

/**
 * What a stream tells the daemon it already holds of a loaded chat,
 * `sessionId~floor~digest`, so a matching sync frame can leave its rows out.
 * Local and remote chats share the floor rule, so the daemon finds the same one.
 */
export function conversationRowsHave(queryClient: QueryClient, sessionId: string, hostId?: string): string | undefined {
	const held = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(conversationQueryKey(sessionId, hostId))?.pages;
	if (!held?.length) return undefined;
	const pages = hostId ? held : storedConversationPages(held);
	const floor = heldConversationFloor(pages[0]!);
	return floor >= 1 ? `${sessionId}~${floor}~${conversationRowsDigest(pages, floor)}` : undefined;
}

/**
 * Patches one loaded page with a frame's rows: replaces the rows and turns it
 * holds (keeping the held object when nothing in it changed), drops removed ones
 * and, for a sync that carries rows, every row above `dropAbove` the frame left
 * out. Marks what it placed, and answers the page itself when nothing changed.
 */
function patchConversationRows(
	page: ConversationSnapshot,
	rows: Map<string, ConversationItem>,
	turns: Map<string, ConversationSnapshot["turns"][number]>,
	removedRows: Set<string>,
	removedTurns: Set<string>,
	dropAbove: number,
	placed: Set<string>,
): ConversationSnapshot {
	let itemsChanged = false;
	const items: ConversationItem[] = [];
	for (const item of page.items) {
		const id = `${item.kind}:${item.id}`;
		const next = rows.get(id);
		if (next) {
			placed.add(id);
			const kept = sameConversationItem(item, next) ? item : next;
			if (kept !== item) itemsChanged = true;
			items.push(kept);
		} else if (removedRows.has(id) || item.sequence > dropAbove) {
			itemsChanged = true;
		} else {
			items.push(item);
		}
	}
	let turnsChanged = false;
	const keptTurns: ConversationSnapshot["turns"] = [];
	for (const turn of page.turns) {
		const next = turns.get(turn.id);
		if (next) {
			placed.add(`turn:${turn.id}`);
			const kept = sameConversationTurn(turn, next) ? turn : next;
			if (kept !== turn) turnsChanged = true;
			keptTurns.push(kept);
		} else if (removedTurns.has(turn.id)) {
			turnsChanged = true;
		} else {
			keptTurns.push(turn);
		}
	}
	if (!itemsChanged && !turnsChanged) return page;
	return { ...page, items: itemsChanged ? items : page.items, turns: turnsChanged ? keptTurns : page.turns };
}

/** Applies a patch to a copy of `row`, or answers undefined when it does not fit. */
export function patchWireRow<T extends object>(row: T, patch: ConversationRowPatch): T | undefined {
	const copied = new WeakSet<object>();
	const copy = <V extends object>(value: V): V => {
		const next = (Array.isArray(value) ? [...value] : { ...value }) as V;
		copied.add(next);
		return next;
	};
	const root = copy(row) as unknown as Record<string, unknown>;
	const edit = (path: string, change: (held: unknown) => { value: unknown } | undefined): boolean => {
		const segments = path.split(".");
		let container: Record<string, unknown> | unknown[] = root;
		for (let index = 0; ; index += 1) {
			const segment = segments[index]!;
			if (segment === "__proto__") return false;
			const isArray = Array.isArray(container);
			const at = isArray ? Number(segment) : -1;
			if (isArray && !(/^\d+$/.test(segment) && at < (container as unknown[]).length)) return false;
			const held = isArray ? (container as unknown[])[at] : Object.hasOwn(container, segment) ? (container as Record<string, unknown>)[segment] : undefined;
			const last = index === segments.length - 1;
			let next: unknown;
			if (last) {
				const changed = change(held);
				if (!changed) return false;
				next = changed.value;
			} else {
				if (typeof held !== "object" || held === null) return false;
				next = copied.has(held) ? held : copy(held);
			}
			if (isArray) (container as unknown[])[at] = next;
			else (container as Record<string, unknown>)[segment] = next;
			if (last) return true;
			container = next as Record<string, unknown> | unknown[];
		}
	};
	for (const [path, op] of Object.entries(patch.append ?? {})) {
		const [at, suffix] = Array.isArray(op) ? op : [];
		const fits = edit(path, (held) => (typeof held === "string" && held.length === at && typeof suffix === "string" ? { value: held + suffix } : undefined));
		if (!fits) return undefined;
	}
	for (const [path, value] of Object.entries(patch.set ?? {})) {
		if (!edit(path, () => ({ value }))) return undefined;
	}
	return root as unknown as T;
}

/** Drops what the stream sent for a host's chats that its stream no longer follows. */
export function keepConversationRowsSentFor(queryClient: QueryClient, hostId: string, followed: readonly string[]): void {
	const chats = conversationRowsSent.get(queryClient);
	if (!chats) return;
	const keep = new Set(followed.map((sessionId) => rereadChatKey(hostId, sessionId)));
	for (const key of [...chats.keys()]) if (key.startsWith(rereadChatKey(hostId, "")) && !keep.has(key)) chats.delete(key);
}

/**
 * Keeps the copies of what the stream sent in step with a frame, and turns its
 * patches into whole rows. Answers the frame with them in place, and whether a
 * patch did not fit what the stream sent (the chat is then read over HTTP).
 */
function resolveConversationRowPatches(queryClient: QueryClient, chat: string, frame: ConversationRowsFrame): { frame: ConversationRowsFrame; misfit: boolean } {
	let chats = conversationRowsSent.get(queryClient);
	if (!chats) conversationRowsSent.set(queryClient, (chats = new Map()));
	if (frame.mode === "error") {
		chats.delete(chat);
		return { frame, misfit: false };
	}
	const keep = (sent: Map<string, WireRow>, rows: readonly WireRow[] | undefined) => {
		for (const row of rows ?? []) sent.set(`${row.kind}:${row.id}`, row);
	};
	if (frame.mode === "page" || frame.mode === "sync") {
		const sent = new Map<string, WireRow>();
		keep(sent, frame.mode === "page" ? frame.page?.messages : frame.messages);
		keep(sent, frame.mode === "page" ? frame.page?.activities : frame.activities);
		chats.set(chat, sent);
		return { frame, misfit: false };
	}
	let sent = chats.get(chat);
	if (!sent) chats.set(chat, (sent = new Map()));
	// The daemon stops following a row once it falls to the floor.
	const from = frame.from ?? 0;
	for (const [key, row] of sent) if (row.sequence <= from) sent.delete(key);
	for (const id of frame.removed?.messages ?? []) sent.delete(`message:${id}`);
	for (const id of frame.removed?.activities ?? []) sent.delete(`activity:${id}`);
	keep(sent, frame.messages);
	keep(sent, frame.activities);
	if (!frame.patches?.length) return { frame, misfit: false };
	const messages = [...(frame.messages ?? [])];
	const activities = [...(frame.activities ?? [])];
	let misfit = false;
	for (const patch of frame.patches) {
		const key = `${patch.kind}:${patch.id}`;
		const held = sent.get(key);
		const row = held && patchWireRow(held, patch);
		if (!row) {
			// Nothing later can build on this row; the read that follows replaces it.
			sent.delete(key);
			misfit = true;
			continue;
		}
		sent.set(key, row);
		if (patch.kind === "message") messages.push(row as WireMessage);
		else activities.push(row as WireActivity);
	}
	if (misfit && !rowPatchMisfitWarned) {
		rowPatchMisfitWarned = true;
		console.warn(`A pushed row patch for ${frame.sessionId} does not fit the row the host sent; reading the chat instead.`);
	}
	return { frame: { ...frame, messages, activities, patches: undefined }, misfit };
}

/**
 * Applies a chat_rows frame to a chat's cache: a remote chat's (hostId set) or a
 * local one's. Anything it cannot apply safely (no page fields to build on, a
 * sync for another conversation or branch, a held page that may be stale below
 * the frame's floor, rows that do not match the frame's digest, or the daemon no
 * longer following the chat) falls back to `refresh`, the read a notice would
 * start: by default a remote chat's tail read, or a local chat's reload. A chat
 * not loaded yet only records the page fields; its open read loads it.
 */
export function applyConversationRows(queryClient: QueryClient, hostId: string | undefined, received: ConversationRowsFrame, refresh?: () => void): void {
	const { sessionId } = received;
	const key = conversationQueryKey(sessionId, hostId);
	const reread = refresh ?? (hostId
		? () => refreshRemoteConversationOnce(queryClient, sessionId, hostId)
		: () => void queryClient.invalidateQueries({ queryKey: key }, { cancelRefetch: false }));
	let envelopes = conversationRowEnvelopes.get(queryClient);
	if (!envelopes) conversationRowEnvelopes.set(queryClient, (envelopes = new Map()));
	const chat = rereadChatKey(hostId ?? "", sessionId);
	// Patches build on what the stream sent, whether or not the chat is loaded.
	const { frame, misfit } = resolveConversationRowPatches(queryClient, chat, received);
	if (misfit) reread();
	const shown = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key);
	// A local chat's live page may show streamed text (live deltas) over the rows
	// the daemon stored; a frame patches the stored rows and the text goes back on.
	const current = shown && !hostId ? { ...shown, pages: storedConversationPages(shown.pages) } : shown;
	const live = current?.pages[0];
	// Streamed frames can reuse settings from before the write, even after it settles.
	const reconcileSettings = (page: ConversationSnapshot) => {
		if (!live || page.conversationId !== live.conversationId || page.harness !== live.harness) return page;
		if (live.settingsUnconfirmed || (!hostId && settingsPickPending(queryClient, sessionId))) return keepCurrentSettings(page, live);
		if (!settingsBatches.get(queryClient)?.has(hashKey(key)) || deepEqualValue(page.settings, live.settings)) return page;
		if (frame.mode === "rows" && frame.set?.settings === undefined && !frame.unset?.includes("settings")) return keepCurrentSettings(page, live);
		reread();
		return { ...page, settings: live.settings, settingsUnconfirmed: true };
	};
	if (frame.mode === "error" || (frame.mode === "page" && !frame.page)) {
		envelopes.delete(chat);
		reread();
		return;
	}
	if (frame.mode === "page") {
		const envelope: Record<string, unknown> = {};
		for (const [field, value] of Object.entries(frame.page!)) if (!ROWS_PAGE_SHAPE.has(field)) envelope[field] = value;
		envelopes.set(chat, envelope);
		if (!current || !live) return;
		const latest = toSnapshot(frame.page!);
		const held = new Map(live.items.map((item) => [`${item.kind}:${item.id}`, item]));
		const items = latest.items.map((item) => {
			const before = held.get(`${item.kind}:${item.id}`);
			return before && sameConversationItem(before, item) ? before : item;
		});
		const page = reconcileSettings({ ...latest, items });
		if (PAGE_KEEPS_OLDER_PAGES.has(frame.reason ?? "")) {
			const overlaid = hostId ? page : applyLiveDeltaOverlayToPage(queryClient, sessionId, page);
			if (overlaid !== page) liveDeltaOrigin.set(overlaid, page);
			applyLiveConversationPage(queryClient, key, overlaid);
		} else {
			writeConversationRows(queryClient, key, sessionId, hostId, { pages: [page], pageParams: [undefined] });
		}
		afterConversationRowsApplied(queryClient, key, sessionId, hostId, live.controller.state, latest.controller.state, latest.oldestSequence, reread);
		return;
	}
	const prior = envelopes.get(chat);
	if (frame.mode === "rows" && !prior) {
		if (live) reread();
		return;
	}
	const envelope: Record<string, unknown> = frame.mode === "sync" ? { ...frame.set } : { ...prior, ...frame.set };
	for (const field of frame.unset ?? []) delete envelope[field];
	envelopes.set(chat, envelope);
	if (!current || !live) return;
	const from = frame.from ?? 0;
	const incoming = toSnapshot({ ...envelope, messages: frame.messages ?? [], activities: frame.activities ?? [], turns: frame.turns ?? [] } as WireSnapshot);
	if (
		incoming.conversationId !== live.conversationId ||
		incoming.activeBranchId !== live.activeBranchId ||
		incoming.compactedAt !== live.compactedAt ||
		incoming.nativeForkAvailableAfterSequence !== live.nativeForkAvailableAfterSequence
	) {
		// The rows the client holds below the floor belong to another history.
		reread();
		return;
	}
	// Rows between the held floor and the frame's may have changed unseen, and
	// patching would raise the held floor past them, so the read starts from it.
	// Rows older than the page the sync was read from are not covered by a read either.
	if (frame.mode === "sync" && heldConversationFloor(live) < from && !(frame.oldest !== undefined && from < frame.oldest)) {
		reread();
		return;
	}
	// A sync names every open turn and the newest one; a held one it leaves out was removed or changed unseen.
	if (frame.mode === "sync" && liveConversationTurns(live).some((turnId) => !incoming.turns.some((turn) => turn.id === turnId))) {
		reread();
		return;
	}
	const rows = new Map(incoming.items.map((item) => [`${item.kind}:${item.id}`, item]));
	const turns = new Map(incoming.turns.map((turn) => [turn.id, turn]));
	const removedRows = new Set([
		...(frame.removed?.messages ?? []).map((id) => `message:${id}`),
		...(frame.removed?.activities ?? []).map((id) => `activity:${id}`),
	]);
	const removedTurns = new Set(frame.removed?.turns ?? []);
	// A sync names every row above its floor, unless the daemon left them out
	// because the stream said it already held them (then the digest checks it).
	const dropAbove = frame.mode === "sync" && (frame.messages !== undefined || frame.activities !== undefined) ? from : Infinity;
	const placed = new Set<string>();
	const pages = current.pages.map((page) => patchConversationRows(page, rows, turns, removedRows, removedTurns, dropAbove, placed));
	const patched = pages[0]!;
	let items = patched.items;
	const added = incoming.items.filter((item) => !placed.has(`${item.kind}:${item.id}`));
	if (added.length) {
		items = [...items, ...added];
		if (items.some((item, index) => index > 0 && items[index - 1]!.sequence > item.sequence)) items.sort((a, b) => a.sequence - b.sequence);
	}
	let liveTurns = patched.turns;
	const addedTurns = incoming.turns.filter((turn) => !placed.has(`turn:${turn.id}`));
	if (addedTurns.length) {
		liveTurns = [...liveTurns, ...addedTurns];
		if (liveTurns.some((turn, index) => index > 0 && liveTurns[index - 1]!.requestedAt.localeCompare(turn.requestedAt) > 0)) {
			liveTurns.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
		}
	}
	const next: ConversationSnapshot = {
		...incoming, items, turns: liveTurns, oldestSequence: live.oldestSequence, hasMoreBefore: live.hasMoreBefore,
		// A frame lists only the deliveries above its floor; the held ones below it stay.
		batchedDeliveries: mergeBatchedDeliveries([live, incoming]),
	};
	// Page fields that did not change keep the held objects, so their readers do not re-render.
	const fields = next as unknown as Record<string, unknown>;
	const held = live as unknown as Record<string, unknown>;
	for (const field of Object.keys(fields)) {
		if (field !== "items" && field !== "turns" && deepEqualValue(held[field], fields[field])) fields[field] = held[field];
	}
	pages[0] = reconcileSettings(next);
	writeConversationRows(queryClient, key, sessionId, hostId, { ...current, pages }, frame.from);
	if (frame.rowsDigest && conversationRowsDigest(pages, from) !== frame.rowsDigest) {
		if (!rowsDigestMismatchWarned) {
			rowsDigestMismatchWarned = true;
			console.warn(`Pushed chat rows for ${sessionId} do not match the host's digest; reading the chat instead.`);
		}
		reread();
		return;
	}
	afterConversationRowsApplied(queryClient, key, sessionId, hostId, live.controller.state, next.controller.state, from + 1, reread);
}

/** A local chat's loaded pages with its live page as the daemon stored it, without live delta text. */
function storedConversationPages(pages: ConversationSnapshot[]): ConversationSnapshot[] {
	const origin = pages[0] && liveDeltaOrigin.get(pages[0]);
	return origin ? [origin, ...pages.slice(1)] : pages;
}

/**
 * Writes the pages a frame produced. A local chat's write counts as a non-delta
 * change (a tail read in flight reads again) and puts live delta text still
 * newer than the stored rows back over the live page, remembering what it was.
 */
function writeConversationRows(queryClient: QueryClient, key: QueryKey, sessionId: string, hostId: string | undefined, data: InfiniteData<ConversationSnapshot>, from?: number): void {
	const stored = data.pages[0]!;
	if (from !== undefined) streamConversationFloors.set(stored, from);
	if (hostId) {
		const written = queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, data)?.pages[0];
		if (written && from !== undefined) streamConversationFloors.set(written, from);
		return;
	}
	bumpConversationNonDeltaEpoch(queryClient, sessionId);
	const overlaid = applyLiveDeltaOverlayToPage(queryClient, sessionId, stored);
	const written = queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(key, { ...data, pages: [overlaid, ...data.pages.slice(1)] });
	if (!written?.pages[0]) return;
	if (overlaid !== stored) liveDeltaOrigin.set(written.pages[0], stored);
	else {
		liveDeltaOrigin.delete(written.pages[0]);
		if (from !== undefined) streamConversationFloors.set(written.pages[0], from);
	}
}

const streamConversationFloors = new WeakMap<ConversationSnapshot, number>();

/** The live page's floor, or the floor the stream last named for it when that is higher. */
function heldConversationFloor(page: ConversationSnapshot): number {
	return Math.max(remoteConversationFloor(page), streamConversationFloors.get(page) ?? 0);
}

/** The open turns and the newest turn: the ones a sync always names. */
function liveConversationTurns(page: ConversationSnapshot): string[] {
	const ids = new Set(page.turns.filter((turn) => turn.state === "queued" || turn.state === "running").map((turn) => turn.id));
	const newest = page.items.findLast((item) => item.turnId)?.turnId;
	if (newest) ids.add(newest);
	return [...ids];
}

/** What a merged tail read does after it lands, for a frame that was applied. */
function afterConversationRowsApplied(queryClient: QueryClient, key: QueryKey, sessionId: string, hostId: string | undefined, before: string, after: string, coveredFrom: number, reread: () => void): void {
	if (hostId) queryClient.setQueryData(remoteConversationRefreshErrorKey(sessionId, hostId), false);
	forgetRereadsOnControllerChange(queryClient, sessionId, hostId ?? "", before, after);
	// A read already in flight may have started before this frame and would write
	// the older rows back when it lands, so it reads once more after. (A local
	// tail read finds the live page changed under it and reads again by itself.)
	const inFlight = hostId ? remoteConversationRefreshes.get(queryClient)?.get(`${hostId}\0${sessionId}`) : undefined;
	if (inFlight) {
		inFlight.dirty = true;
	} else {
		const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
		if (query?.state.fetchStatus === "fetching") void query.promise?.then(reread, reread);
	}
	void rereadUncoveredUnsettledActivities(queryClient, key, sessionId, hostId, coveredFrom);
}

function cachedLivePage(queryClient: QueryClient, key: QueryKey): ConversationSnapshot | undefined {
	return queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages[0];
}

/** Each local chat's open read in flight, with the older-page load waiting on it. */
const localConversationRefreshes = new WeakMap<QueryClient, Map<string, { afterRead?: () => void }>>();
const localConversationRefreshListeners = new WeakMap<QueryClient, Set<() => void>>();

function notifyLocalConversationRefreshes(queryClient: QueryClient): void {
	const listeners = localConversationRefreshListeners.get(queryClient);
	if (!listeners) return;
	for (const listener of [...listeners]) listener();
}

export function isLocalConversationRefreshing(queryClient: QueryClient, sessionId: string): boolean {
	return Boolean(localConversationRefreshes.get(queryClient)?.has(sessionId));
}

export function subscribeLocalConversationRefresh(queryClient: QueryClient, onChange: () => void): () => void {
	let listeners = localConversationRefreshListeners.get(queryClient);
	if (!listeners) localConversationRefreshListeners.set(queryClient, (listeners = new Set()));
	listeners.add(onChange);
	return () => {
		listeners.delete(onChange);
	};
}

/** Runs `then` once the chat's open read lands; false when no read is in flight. */
function deferUntilLocalRefresh(queryClient: QueryClient, sessionId: string, then: () => void): boolean {
	const read = localConversationRefreshes.get(queryClient)?.get(sessionId);
	if (!read) return false;
	read.afterRead = then;
	return true;
}

const KEPT_CONVERSATION_CATCH_UP_MS = 150;

function catchUpClosedConversation(queryClient: QueryClient, sessionId: string): void {
	const query = queryClient.getQueryCache().find({ queryKey: conversationQueryKey(sessionId), exact: true });
	if (query?.state.isInvalidated && query.getObserversCount() === 0) refreshLocalConversationOnce(queryClient, sessionId);
}

/**
 * Brings a local chat that changed while it was closed up to date as it opens.
 * Events only mark a closed chat stale, and refetching it as an infinite query
 * reads every page it holds, one after another, before showing any of them, so
 * the chat sat on its old copy (a finished turn still "Thinking") until the
 * oldest page arrived. Reading only the tail after its floor catches up in a
 * few kilobytes when possible, falling back to the live page when the tail
 * cannot be merged.
 */
export function refreshLocalConversationOnce(queryClient: QueryClient, sessionId: string): void {
	let running = localConversationRefreshes.get(queryClient);
	if (!running) localConversationRefreshes.set(queryClient, (running = new Map()));
	if (running.has(sessionId)) return;
	const read: { afterRead?: () => void } = {};
	running.set(sessionId, read);
	notifyLocalConversationRefreshes(queryClient);
	const key = conversationQueryKey(sessionId);
	const hash = hashKey(key);
	// An event while the chat is closed again mid-read may describe rows the read
	// missed, and applying the page clears the stale mark it left. (While the chat
	// is open, an event refetches it on its own.)
	let missed = false;
	const stopWatching = queryClient.getQueryCache().subscribe((event) => {
		if (event.type === "updated" && event.action.type === "invalidate" && event.query.queryHash === hash && event.query.getObserversCount() === 0) missed = true;
	});
	void (async () => {
		try {
			do {
				missed = false;
				const answers = acceptedAnswers.get(hash);
				// Marking an already stale query stale again records nothing, so take the
				// mark off while reading for an event during the read to be seen.
				const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
				query?.setState({ isInvalidated: false });
				// A full reload still running from before the chat closed (closing does not
				// cancel it) read its pages before this read and would write them over it.
				const earlierReload = query?.state.fetchStatus === "fetching" && !query.state.fetchMeta?.fetchMore ? query.promise : undefined;
				const loaded = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key)?.pages;
				const before = loaded?.[0];
				const reconcileSettings = guardSettingsRead(queryClient, key);
				const beforeOrigin = before ? (liveDeltaOrigin.get(before) ?? before) : undefined;
				const floor = beforeOrigin ? remoteConversationFloor(beforeOrigin) : 0;
				const tailCovered = Boolean(
					loaded &&
					beforeOrigin &&
					floor >= 1 &&
					tailCoversHistory(loaded, beforeOrigin, floor),
				);
				let latest: ConversationSnapshot | undefined;
				let mergedTail: { tail: ConversationSnapshot; floor: number } | undefined;
				if (tailCovered && beforeOrigin) {
					const wire = await fetchConversationWire(sessionId, undefined, { afterSequence: floor, limit: LOCAL_INITIAL_PAGE_SIZE, outputLimit: OUTPUT_LIMIT });
					const tail = toSnapshot(wire);
					if (wire.afterSequence === floor) {
						const merged = mergeRemoteConversationTail(beforeOrigin, tail, floor);
						if (merged) {
							latest = merged;
							mergedTail = { tail, floor };
						}
					} else if (!wire.afterSequence) {
						latest = tail;
					}
				}
				latest ??= await fetchConversationPage(sessionId);
				const loading = queryClient.getQueryCache().find({ queryKey: key, exact: true });
				if (loading?.state.fetchStatus === "fetching") {
					// An older page that was already loading copied the previous live page when
					// it started and writes it back when it lands, so this page goes in after it.
					if (loading.state.fetchMeta?.fetchMore) await loading.promise?.catch(() => undefined);
					// Cancelling reverts to the pages held when it started (and any write since),
					// which this page goes in front of. A reload that started during this read
					// holds newer rows and is left to land.
					else if (earlierReload && loading.promise === earlierReload) await queryClient.cancelQueries({ queryKey: key, exact: true });
				}
				// A branch switch, edit or rollback during the read already refetched the
				// chat on its new branch; this page shows the one it left.
				const now = cachedLivePage(queryClient, key);
				if (now?.conversationId !== before?.conversationId || now?.activeBranchId !== before?.activeBranchId) continue;
				const nowOrigin = now ? (liveDeltaOrigin.get(now) ?? now) : undefined;
				if (mergedTail && now && nowOrigin && now !== before) {
					if (mergedTail.tail.latestSequence < nowOrigin.latestSequence) continue;
					if (nowOrigin !== beforeOrigin) {
						const remerged = mergeRemoteConversationTail(nowOrigin, mergedTail.tail, mergedTail.floor);
						if (remerged) {
							latest = remerged;
						} else {
							latest = await fetchConversationPage(sessionId);
							const afterFallback = cachedLivePage(queryClient, key);
							if (afterFallback?.conversationId !== now.conversationId || afterFallback?.activeBranchId !== now.activeBranchId) continue;
						}
					}
				}
				if (acceptedAnswers.get(hash) !== answers) continue;
				if (!latest.conversationId && !latest.sessionId) {
					void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
					return;
				}
				latest = reconcileSettings(latest);
				const overlaid = applyLiveDeltaOverlayToPage(queryClient, sessionId, latest);
				if (overlaid !== latest) liveDeltaOrigin.set(overlaid, latest);
				applyLiveConversationPage(queryClient, key, overlaid);
			} while (missed && queryClient.getQueryCache().find({ queryKey: key, exact: true, type: "active" }));
			// Still closed: the next open reads what changed.
			if (missed) {
				void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
				if (keepsConversationCached(queryClient, sessionId)) window.setTimeout(() => catchUpClosedConversation(queryClient, sessionId), KEPT_CONVERSATION_CATCH_UP_MS);
			}
		} catch {
			// The query's own read retries and reports what keeps failing.
			void queryClient.invalidateQueries({ queryKey: key });
		} finally {
			stopWatching();
			running.delete(sessionId);
			notifyLocalConversationRefreshes(queryClient);
			read.afterRead?.();
		}
	})();
}

/** The cached chat's controller state, if the chat is cached (see sessionUpdateRefreshesChat). */
export function conversationControllerState(queryClient: QueryClient, sessionId: string, hostId?: string): string | undefined {
	return queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(conversationQueryKey(sessionId, hostId))?.pages[0]?.controller.state;
}

/**
 * A cached local chat whose controller is ready or working. Such a chat learns
 * every change through events; one still starting up or waking does not.
 */
export function conversationSettled(queryClient: QueryClient, sessionId: string, hostId?: string): boolean {
	return chatControllerSettled(conversationControllerState(queryClient, sessionId, hostId));
}

function isConversationInfiniteData(value: unknown): value is InfiniteData<ConversationSnapshot> {
	return (
		typeof value === "object" &&
		value !== null &&
		Array.isArray((value as { pages?: unknown }).pages)
	);
}

const MAX_OLDER_PAGE_RECOVERY_PASSES = 4;
const olderPageDeltaRecoveries = new WeakMap<QueryClient, Map<string, { dirty: boolean }>>();

function recoverOlderPageLiveDeltas(queryClient: QueryClient, sessionId: string): void {
	const key = conversationQueryKey(sessionId);
	const initial = queryClient.getQueryCache().find({ queryKey: key, exact: true });
	if (!initial) return;
	if (initial.getObserversCount() === 0) {
		initial.invalidate();
		return;
	}
	let running = olderPageDeltaRecoveries.get(queryClient);
	if (!running) olderPageDeltaRecoveries.set(queryClient, (running = new Map()));
	const existing = running.get(sessionId);
	if (existing) {
		existing.dirty = true;
		return;
	}
	const state = { dirty: true };
	running.set(sessionId, state);
	void (async () => {
		try {
			for (let pass = 0; pass < MAX_OLDER_PAGE_RECOVERY_PASSES && state.dirty; pass += 1) {
				let waits = 0;
				while (waits < MAX_OLDER_PAGE_RECOVERY_PASSES) {
					const active = queryClient.getQueryCache().find({ queryKey: key, exact: true });
					if (!active) return;
					if (active.getObserversCount() === 0) {
						active.invalidate();
						return;
					}
					if (active.state.fetchStatus !== "fetching" || !active.promise) break;
					waits += 1;
					await active.promise.catch(() => undefined);
					await Promise.resolve();
				}
				const current = queryClient.getQueryCache().find({ queryKey: key, exact: true });
				if (!current) return;
				if (current.getObserversCount() === 0) {
					current.invalidate();
					return;
				}
				if (current.state.fetchStatus !== "idle") {
					current.invalidate();
					return;
				}
				state.dirty = false;
				if (current.state.isInvalidated) {
					await queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "active" }, { cancelRefetch: false });
					continue;
				}
				const merged = await refreshLocalConversationTail(queryClient, sessionId);
				const after = queryClient.getQueryCache().find({ queryKey: key, exact: true });
				if (!after) return;
				if (after.getObserversCount() === 0) {
					if (!merged || after.state.fetchStatus === "fetching") after.invalidate();
					return;
				}
				if (after.state.fetchStatus === "fetching") {
					state.dirty = true;
					continue;
				}
				if (!merged) {
					if (after.state.fetchStatus === "idle") {
						await queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "active" }, { cancelRefetch: false });
					} else {
						after.invalidate();
						return;
					}
				}
			}
			if (state.dirty) {
				queryClient.getQueryCache().find({ queryKey: key, exact: true })?.invalidate();
			}
		} finally {
			if (running.get(sessionId) === state) {
				running.delete(sessionId);
				if (running.size === 0) olderPageDeltaRecoveries.delete(queryClient);
			}
		}
	})();
}

function shareConversationPages(oldData: unknown, newData: unknown): unknown {
	let candidateData = newData;
	let commitOrigin: ConversationSnapshot | undefined;
	let hasCommitOrigin = false;
	let postCommit: {
		client: QueryClient;
		sessionId: string;
		restoreInvalidated: boolean;
		recover: boolean;
	} | undefined;

	if (isConversationInfiniteData(newData) && newData.pages.length > 0) {
		const lastPage = newData.pages[newData.pages.length - 1];
		const commit = lastPage ? pendingOlderPageCommit.get(lastPage) : undefined;
		if (commit && lastPage) {
			pendingOlderPageCommit.delete(lastPage);
			for (let i = 1; i < newData.pages.length - 1; i += 1) {
				const intermediate = newData.pages[i];
				if (intermediate) pendingOlderPageCommit.delete(intermediate);
			}
			const { client, sessionId, startEpoch } = commit;
			const newLive = newData.pages[0];
			if (newLive) {
				const newOrigin = liveDeltaOrigin.get(newLive) ?? newLive;
				const oldLive = isConversationInfiniteData(oldData) ? oldData.pages[0] : undefined;
				const oldOrigin = oldLive ? (liveDeltaOrigin.get(oldLive) ?? oldLive) : undefined;
				const query = client.getQueryCache().find({ queryKey: conversationQueryKey(sessionId), exact: true });
				const isFetchMore = Boolean(query?.state.fetchMeta?.fetchMore);
				const wasInvalidated = Boolean(query?.state.isInvalidated);
				const pruneSettled = !isFetchMore && newLive === newOrigin;
				const sameBranchAsOld = Boolean(
					oldLive &&
					oldOrigin &&
					oldLive.conversationId === newLive.conversationId &&
					(oldLive.activeBranchId ?? "") === (newLive.activeBranchId ?? ""),
				);
				const canPreserveOldLive = Boolean(
					isFetchMore &&
					sameBranchAsOld &&
					oldLive &&
					oldLive !== newLive &&
					isConversationInfiniteData(oldData) &&
					oldData.pages.length === newData.pages.length - 1 &&
					oldLive.hasMoreBefore === newLive.hasMoreBefore &&
					oldLive.oldestSequence === newLive.oldestSequence,
				);
				const nextLive = canPreserveOldLive && oldLive
					? applyLiveDeltaOverlayToPage(client, sessionId, oldLive, { pruneSettled: false })
					: applyLiveDeltaOverlayToPage(client, sessionId, newLive, { pruneSettled });
				const regressed = Boolean(
					sameBranchAsOld &&
					oldLive &&
					oldOrigin &&
					(canPreserveOldLive
						? (oldOrigin === newOrigin && conversationNonDeltaEpoch(client, sessionId) === startEpoch
							? liveDeltaRegressed(oldOrigin, oldLive, applyLiveDeltaOverlayToPage(client, sessionId, newLive, { pruneSettled: false }))
							: oldLive !== oldOrigin && liveDeltaRegressed(oldOrigin, oldLive, applyLiveDeltaOverlayToPage(client, sessionId, oldOrigin, { pruneSettled: false })))
						: liveDeltaRegressed(oldOrigin, oldLive, nextLive)),
				);
				const evicted = consumeEvictedPendingFetchOverlay(client, sessionId);
				if (nextLive !== newLive) {
					candidateData = {
						...newData,
						pages: [nextLive, ...newData.pages.slice(1)],
					};
				}
				hasCommitOrigin = true;
				commitOrigin = canPreserveOldLive
					? (nextLive === oldOrigin ? undefined : oldOrigin)
					: (nextLive === newOrigin ? undefined : newOrigin);
				const restoreInvalidated = isFetchMore && wasInvalidated;
				const recover = evicted || regressed;
				if (restoreInvalidated || recover) {
					postCommit = { client, sessionId, restoreInvalidated, recover };
				}
			}
		}
	}

	const shared = replaceEqualDeep(oldData, candidateData);
	if (!isConversationInfiniteData(candidateData) || !isConversationInfiniteData(shared)) return shared;
	const sharedPage = shared.pages[0];
	if (sharedPage) {
		const origin = hasCommitOrigin ? commitOrigin : (candidateData.pages[0] ? liveDeltaOrigin.get(candidateData.pages[0]) : undefined);
		if (origin) liveDeltaOrigin.set(sharedPage, origin);
		else liveDeltaOrigin.delete(sharedPage);
	}
	if (postCommit) {
		const { client, sessionId, restoreInvalidated, recover } = postCommit;
		const key = conversationQueryKey(sessionId);
		queueMicrotask(() => {
			const query = client.getQueryCache().find({ queryKey: key, exact: true });
			if (!query) return;
			if (restoreInvalidated && query.state.data === shared) {
				query.invalidate();
			}
			if (recover) {
				recoverOlderPageLiveDeltas(client, sessionId);
			}
		});
	}
	return shared;
}

export function conversationQueryOptions(sessionId: string, hostId?: string) {
	return infiniteQueryOptions({
		queryKey: conversationQueryKey(sessionId, hostId),
		initialPageParam: undefined as number | undefined,
		queryFn: async ({ client, pageParam }) => {
			const reconcileSettings = pageParam === undefined ? guardSettingsRead(client, conversationQueryKey(sessionId, hostId)) : undefined;
			const startEpoch = !hostId ? conversationNonDeltaEpoch(client, sessionId) : 0;
			if (!hostId && pageParam === undefined) {
				clearEvictedPendingFetchOverlay(client, sessionId);
			}
			let fetched: ConversationSnapshot;
			try {
				fetched = await fetchConversationPage(sessionId, hostId, pageParam);
				if (!hostId && pageParam === undefined) {
					for (let attempt = 0; attempt < MAX_EVICTED_OVERLAY_REREADS && consumeEvictedPendingFetchOverlay(client, sessionId); attempt += 1) {
						fetched = await fetchConversationPage(sessionId, hostId, pageParam);
					}
					if (consumeEvictedPendingFetchOverlay(client, sessionId)) {
						scheduleEvictedInitialReadRefresh(client, conversationQueryKey(sessionId));
					}
				}
			} catch (err) {
				if (!hostId && pageParam === undefined) {
					clearEvictedPendingFetchOverlay(client, sessionId);
				}
				throw err;
			}
			if (reconcileSettings) fetched = reconcileSettings(fetched);
			if (!hostId && pageParam === undefined) bumpConversationNonDeltaEpoch(client, sessionId);
			const page = !hostId && pageParam === undefined ? applyLiveDeltaOverlayToPage(client, sessionId, fetched) : fetched;
			if (!hostId && pageParam === undefined && consumeEvictedPendingFetchOverlay(client, sessionId)) {
				scheduleEvictedInitialReadRefresh(client, conversationQueryKey(sessionId));
			}
			if (page !== fetched) liveDeltaOrigin.set(page, fetched);
			if (!hostId && pageParam !== undefined) {
				pendingOlderPageCommit.set(page, { client, sessionId, startEpoch });
			}
			touchConversationLru(client, sessionId, hostId);
			return page;
		},
		structuralSharing: shareConversationPages,
		getNextPageParam: (page) => (page.hasMoreBefore ? page.oldestSequence : undefined),
		// A local chat changes only through events, which invalidate it even while
		// it is closed, and a reconnect invalidates every chat. Opening an unchanged
		// chat again therefore needs no request; refetching here reloaded every page
		// it had. Either kind of chat reads only its live page when it opens (see
		// useConversation), so a cached chat is never refetched whole on open.
		staleTime: Infinity,
		refetchOnMount: false,
		gcTime: CONVERSATION_GC_TIME_MS,
		// A mode mismatch is authoritative for this committed controller epoch, so
		// retrying the same request cannot help and would leave the surface loading
		// instead of explaining why there is no conversation. Only genuinely
		// transient failures are retried.
		retry: (attempt, error) => {
			const code = apiErrorCode(error);
			if (code && PERMANENT_CODES.has(code)) return false;
			return attempt < 2;
		},
	});
}

export function useConversation(sessionId: string | undefined, hostId?: string): ConversationQueryResult {
	const queryClient = useQueryClient();
	const refreshError = useQuery({
		queryKey: remoteConversationRefreshErrorKey(sessionId ?? "", hostId ?? ""),
		queryFn: async () => false,
		initialData: false,
		enabled: false,
	}).data;
	const saved = useQuery({
		queryKey: savedConversationQueryKey(sessionId ?? ""),
		queryFn: async (): Promise<ConversationSnapshot | null> => null,
		enabled: false,
	}).data;
	const keptCached = useMemo(() => !hostId && Boolean(sessionId) && keepsConversationCached(queryClient, sessionId ?? ""), [hostId, queryClient, sessionId]);
	const query = useInfiniteQuery({
		...conversationQueryOptions(sessionId ?? "", hostId),
		...(keptCached ? { gcTime: Number.POSITIVE_INFINITY } : {}),
		enabled: Boolean(sessionId),
	});
	// The query already shares unchanged rows across updates. Flatten after
	// that pass so the observer does not deep-compare all historical rows again.
	const pages = query.data?.pages;
	const snapshot = useMemo(() => pages && mergeConversationPages(pages), [pages]);
	useEffect(() => {
		if (!sessionId) return;
		touchConversationLru(queryClient, sessionId, hostId);
		const cached = queryClient.getQueryState(conversationQueryKey(sessionId, hostId));
		if (cached?.data === undefined) return;
		// A cached remote page (an earlier visit, a prefetch, or the disk copy) shows
		// at once; the open reads what changed since, unless its followed stream's
		// frames already kept it current.
		if (hostId) {
			if (remoteConversationKeptCurrent(queryClient, sessionId, hostId)) return;
			forgetRemoteConversationRereads(queryClient, hostId, sessionId);
			refreshRemoteConversationOnce(queryClient, sessionId, hostId);
		}
		// A cached local chat is current unless an event marked it stale while closed.
		else if (cached.isInvalidated) refreshLocalConversationOnce(queryClient, sessionId);
	}, [hostId, queryClient, sessionId]);

	// An older page that failed leaves the pages already loaded usable: the chat
	// stays, and the button above its first turn asks for that page again.
	if (query.error && (!snapshot || (!hostId && !query.isFetchNextPageError))) {
		const code = apiErrorCode(query.error);
		// The session is currently owned by Terminal UI (or its Chat controller is
		// absent). A deliberate interface switch can change that later, but this
		// request cannot, so explain it rather than retrying.
		if (code === "SESSION_MODE_MISMATCH" || code === "CHAT_CONTROLLER_NOT_READY") {
			return {
				isLoading: false,
				unavailable: { code, message: apiErrorMessage(query.error) },
				hasOlder: false,
				isLoadingOlder: false,
				loadOlder: () => {},
			};
		}
		return {
			isLoading: false,
			error: apiErrorMessage(query.error),
			hasOlder: false,
			isLoadingOlder: false,
			loadOlder: () => {},
		};
	}

	return {
		snapshot,
		savedSnapshot: !hostId && query.isLoading && saved ? saved : undefined,
		refreshError: hostId && (refreshError || query.error) ? "Could not load this remote conversation." : undefined,
		isLoading: query.isLoading,
		hasOlder: query.hasNextPage,
		isLoadingOlder: query.isFetchingNextPage,
		// A live refresh may be in flight; cancelling it would drop the newest
		// page for good. Asking during it joins the refresh, which loads no older
		// page, so the older page is asked for again once the refresh lands.
		loadOlder: () => {
			const fetchOlder = () => {
				const state = sessionId ? queryClient.getQueryState(conversationQueryKey(sessionId, hostId)) : undefined;
				const refreshing = state?.fetchStatus === "fetching" && !state.fetchMeta?.fetchMore;
				const asked = query.fetchNextPage({ cancelRefetch: false });
				if (refreshing) void asked.then(() => query.fetchNextPage({ cancelRefetch: false }));
			};
			// A local chat's open read is not a query fetch to join. An older-page fetch
			// started during it copies the cached pages as it starts and writes them
			// back over the live page the read puts in, so it waits for the read.
			if (!hostId && sessionId && deferUntilLocalRefresh(queryClient, sessionId, fetchOlder)) return;
			fetchOlder();
		},
	};
}

/**
 * Reads the chat's live page now and answers what it runs. A branch that lands
 * in the cache during the read is kept, and the answer describes it.
 */
async function readProviderSwitchState(queryClient: QueryClient, sessionId: string, hostId?: string, cancelEarlier = false) {
	const key = conversationQueryKey(sessionId, hostId);
	// An already-running query could have started before the daemon accepted the switch.
	if (cancelEarlier) await queryClient.cancelQueries({ queryKey: key, exact: true });
	const before = cachedLivePage(queryClient, key);
	const page = toSnapshot(await fetchConversationWire(sessionId, hostId, conversationPageQuery(hostId), AbortSignal.timeout(SEND_ANSWER_TIMEOUT_MS)));
	// A branch switch, edit or rollback during the read already put its newer
	// branch in the cache; this page shows the one it left.
	const during = cachedLivePage(queryClient, key);
	if (during?.conversationId === before?.conversationId && during?.activeBranchId === before?.activeBranchId) {
		applyLiveConversationPage(queryClient, key, page);
	}
	// The answer describes the page the chat keeps, which can be newer than this read.
	const kept = cachedLivePage(queryClient, key) ?? page;
	return { harness: kept.harness, conversationId: kept.conversationId, activeBranchId: kept.activeBranchId, latestSequence: kept.latestSequence };
}

// Model and agent choices can update the active orchestrator's project defaults.
function refreshOrchestratorDefaults(queryClient: QueryClient, hostId?: string) {
	void queryClient.invalidateQueries({ queryKey: hostId ? ["project", hostId] : ["project"] });
	void queryClient.invalidateQueries({ queryKey: hostId ? ["project-config", hostId] : ["project-config"] });
}

/** Drops what was cached from a session's outgoing agent once it switched. */
async function refreshAfterProviderSwitch(queryClient: QueryClient, sessionId: string, hostId?: string, readLivePage = false) {
	// Catalogs are keyed by AO session id, so the outgoing agent's go before the new one can show them.
	clearConversationProviderCatalogs(queryClient, sessionId, hostId);
	refreshOrchestratorDefaults(queryClient, hostId);
	const workspace = queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
	try {
		if (readLivePage) {
			void workspace.catch(() => {});
			return await readProviderSwitchState(queryClient, sessionId, hostId, true);
		}
		await workspace;
		await queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) });
	} finally {
		invalidateConversationProviderCatalogs(queryClient, sessionId, hostId);
	}
	return undefined;
}

/** Switches the session's agent, then drops what was cached from the outgoing one. */
export function useProviderSwitchCommand(sessionId: string, hostId?: string) {
	const queryClient = useQueryClient();
	return useMutation({
		scope: { id: JSON.stringify(["provider-switch", hostId, sessionId]) },
		mutationFn: async (request: Omit<components["schemas"]["ProviderSwitchRequest"], "idempotencyKey">) => {
			const { data, error, response } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/provider-switch", {
				params: { path: { sessionId } },
				body: { ...request, idempotencyKey: crypto.randomUUID() },
			});
			if (error) {
				refreshUnavailableSwitchTarget(queryClient, error, request.targetHarness, hostId);
				throw switchOutcomeUnknown(response.status, error) ? error : new ProviderSwitchFailed(error);
			}
			return data;
		},
		onSuccess: (_, request) => {
			if (request.queueWhenBusy && !request.message) {
				return queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) });
			}
			markAgentSwitched(sessionId);
			return refreshAfterProviderSwitch(queryClient, sessionId, hostId);
		},
		// With no clear answer the daemon may have switched, so what it runs is read back.
		onError: (error) => {
			if (!(error instanceof ProviderSwitchFailed)) void refreshAfterProviderSwitch(queryClient, sessionId, hostId).catch(() => {});
		},
	});
}

/** Restoring an archived session before its message failed, so the message never left. ChatComposer treats this code as a definitive refusal. */
const SESSION_RESTORE_FAILED = "SESSION_RESTORE_FAILED";

/**
 * Commands against a conversation. Each refetches the snapshot on success.
 * `turnActive` and `activeTurnId` come from the caller's snapshot: reading the
 * conversation cache here would re-render every consumer on each streamed chunk.
 */
export function useConversationCommands(
	sessionId: string | undefined,
	hostId?: string,
	terminated = false,
	turnActive = false,
	activeTurnId?: string,
) {
	const queryClient = useQueryClient();
	const restoreSession = useRestoreSession();
	const stateSessionId = sessionId ? sessionUiKey(sessionId, hostId) : undefined;
	const stateKey = (targetSessionId: string) => sessionUiKey(targetSessionId, hostId);
	const trackedDispatches = useQuery({
		queryKey: conversationDispatchTrackingQueryKey,
		queryFn: async (): Promise<ConversationDispatchTrackingBySession> => ({}),
		initialData: {} as ConversationDispatchTrackingBySession,
		enabled: false,
		// Dispatched work is a safety boundary for Chat -> Terminal. Keep both the
		// in-flight request and its accepted turn until the exact durable row is
		// observed, even if the Chat surface is unmounted.
		//
		// This cache is intentionally renderer-lifetime, not persisted. A full reload
		// starts with work unknown (which already requires a policy choice) and then a
		// fresh daemon snapshot; any later direct switch is drain-only, whose daemon
		// gate atomically rejects new intake or drains work admitted before it. Without
		// a durable request-reconciliation API, persisting an unresolved HTTP sentinel
		// would instead leave sessions permanently and incorrectly busy.
		gcTime: Number.POSITIVE_INFINITY,
		staleTime: Number.POSITIVE_INFINITY,
	}).data;
	const localEchosBySession = useQuery({
		queryKey: conversationLocalEchosQueryKey,
		queryFn: async (): Promise<ConversationLocalEchosBySession> => ({}),
		initialData: {} as ConversationLocalEchosBySession,
		enabled: false,
		gcTime: Number.POSITIVE_INFINITY,
		staleTime: Number.POSITIVE_INFINITY,
	}).data;
	const trackedDispatch = stateSessionId ? trackedDispatches[stateSessionId] : undefined;
	const hasActiveTurn = turnActive || trackedDispatch !== undefined;
	const invalidateSession = useCallback(
		async (targetSessionId: string, { tail = false }: { tail?: boolean } = {}) => {
			if (hostId) {
				await refreshRemoteConversation(queryClient, targetSessionId, hostId);
				return;
			}
			// After a send, read only the rows that can still change, as a conversation
			// event does: a full refetch re-pages the live page, dropping its oldest turn
			// and remounting it while the prompt glides up. Other commands can change
			// rows below the tail's floor (an older turn's auto-resume), so they reload.
			// A fetch in flight before or during the tail read (an older page the user
			// scrolled to) copied the pages before the merge and writes them back when it
			// lands, so it is replaced by a full reload, as before.
			const queryKey = conversationQueryKey(targetSessionId);
			if (tail && queryClient.isFetching({ queryKey }) === 0 && (await refreshLocalConversationTail(queryClient, targetSessionId)) && queryClient.isFetching({ queryKey }) === 0) return;
			await queryClient.invalidateQueries({ queryKey });
		},
		[hostId, queryClient],
	);
	const invalidate = useCallback(() => {
		if (sessionId) {
			// Refresh in the background. Awaiting the refetch in mutation onSuccess kept
			// steer, queue, and approval mutations pending after the daemon had already
			// answered, which left the composer spinner stuck and blocked further sends.
			void invalidateSession(sessionId).catch(() => {});
		}
	}, [invalidateSession, sessionId]);
	const refreshSessionInBackground = useCallback(
		(targetSessionId: string, options?: { tail?: boolean }) => {
			void invalidateSession(targetSessionId, options).catch(() => {});
		},
		[invalidateSession],
	);

	const send = useMutation({
		onMutate: (variables: ConversationSendMutationInput) => {
			addConversationLocalEcho(queryClient, stateKey(variables.targetSessionId), {
				...sendLocalEcho(variables.clientMessageId, variables.input),
				...sendEchoPlacement(queryClient, variables.targetSessionId, hostId),
				providerSwitch: switchEcho(variables.input.switchDisplay, variables.input.providerSwitch?.targetHarness, newestCachedSequence(queryClient, variables.targetSessionId, hostId)),
			});
			queryClient.setQueryData<ConversationDispatchTrackingBySession>(
				conversationDispatchTrackingQueryKey,
				(current = {}) => {
					const tracked = current[stateKey(variables.targetSessionId)];
					if (tracked && tracked.requestId !== variables.clientMessageId) return current;
					return {
						...current,
						[stateKey(variables.targetSessionId)]: {
							operation: "send",
							requestId: variables.clientMessageId,
							state: "pending",
						},
					};
				},
			);
		},
		mutationFn: async ({
			targetSessionId,
			clientMessageId,
			input,
		}: ConversationSendMutationInput): Promise<ConversationSendResponse> => {
			const { providerSwitch, resetContext, switchDisplay: _switchDisplay, ...message } = input;
			if (providerSwitch || resetContext) {
				const targetHarness = providerSwitch?.targetHarness ?? queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(conversationQueryKey(targetSessionId, hostId))?.pages[0]?.harness;
				if (!targetHarness) throw new AoError("CHAT_SESSION_RESET_FAILED", "The active agent is unavailable. Try again after the chat loads.");
				// One request: the daemon switches, then sends, without waiting on a refetch here.
				const refresh = () => void refreshAfterProviderSwitch(queryClient, targetSessionId, hostId).catch(() => {});
				const { data, error, response } = await clientForSessionHost(hostId).POST(resetContext ? "/api/v1/sessions/{sessionId}/conversation/fresh-session" : "/api/v1/sessions/{sessionId}/provider-switch", {
					params: { path: { sessionId: targetSessionId } },
					headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
					body: { ...providerSwitch, targetHarness, ...(resetContext ? { queueWhenBusy: true } : {}), idempotencyKey: crypto.randomUUID(), message: { ...message, clientMessageId } },
				}).catch((failure: unknown) => {
					// No answer: the daemon may have switched, so what it runs is read back.
					refresh();
					throw failure;
				});
				const switched = !error || response.headers.get("X-AO-Provider-Switched") === "1";
				const refused = Boolean(error) && !switched && !switchOutcomeUnknown(response.status, error, resetContext);
				if (error) {
					refreshUnavailableSwitchTarget(queryClient, error, targetHarness, hostId);
					if (!refused) refresh();
					if (refused && resetContext) throw Object.assign(apiErrorException(error), { code: "CHAT_SESSION_RESET_FAILED" });
					throw refused ? new ProviderSwitchFailed(error) : error;
				}
				const accepted = { ...(data.message ?? { duplicate: true }), ...(data.switchPending ? { providerSwitchPending: true } : {}) };
				if (data.state) {
					refresh();
					return { ...accepted, providerSwitchState: data.state };
				}
				const providerSwitchReadback = refreshAfterProviderSwitch(queryClient, targetSessionId, hostId, true)
					.catch(() => { refresh(); return undefined; });
				// A failed read says nothing about the switch; the caller reads again.
				const retryProviderSwitchReadback = () => readProviderSwitchState(queryClient, targetSessionId, hostId).catch(() => undefined);
				return { ...accepted, providerSwitchReadback, retryProviderSwitchReadback };
			}
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/messages",
				{
					params: { path: { sessionId: targetSessionId } },
					headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
					// A stable id per attempt makes a retry idempotent: the daemon
					// answers `duplicate` instead of opening a second provider turn.
					body: { ...message, clientMessageId },
					// ponytail: no timeout with attachments, whose upload can outlast it on a slow tunnel; scale it by size if those hang too.
					signal: input.attachments?.length ? undefined : AbortSignal.timeout(SEND_ANSWER_TIMEOUT_MS),
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: (data, variables) => {
			const acceptedTurnId = data?.turnId;
			if (acceptedTurnId) {
				acceptConversationLocalEcho(
					queryClient,
					stateKey(variables.targetSessionId),
					variables.clientMessageId,
					acceptedTurnId,
				);
				if (data.state === "queued") {
					// A queued row is already durable and did not start a new provider turn,
					// so keeping the accepted-turn safety marker would block the next queue
					// entry until a refetch observes this id — and the composer would swallow
					// further Enter presses with no error.
					releaseConversationDispatch(
						queryClient,
						stateKey(variables.targetSessionId),
						variables.clientMessageId,
					);
				} else {
					// A refetch can briefly return the pre-send snapshot. Keep the accepted
					// turn locally visible as pending until that exact durable row arrives.
					acceptConversationDispatch(
						queryClient,
						stateKey(variables.targetSessionId),
						variables.clientMessageId,
						acceptedTurnId,
					);
				}
			} else {
				// A duplicate response intentionally has no turn id: the daemon already
				// delivered this idempotency key, so there is no exact new row this
				// renderer can wait to observe. Release only this request's sentinel.
				releaseConversationDispatch(
					queryClient,
					stateKey(variables.targetSessionId),
					variables.clientMessageId,
				);
				releaseConversationLocalEcho(
					queryClient,
					stateKey(variables.targetSessionId),
					variables.clientMessageId,
				);
			}
			// Delivery is already authoritative at this point. Refresh in the
			// background so a slow conversation refetch cannot keep send.isPending
			// true and leave the composer disabled or spinning after the daemon
			// accepted the message.
			if (!data?.providerSwitchReadback) void refreshSessionInBackground(variables.targetSessionId, { tail: true });
		},
		onError: (_error, variables) => {
			releaseConversationDispatch(
				queryClient,
				stateKey(variables.targetSessionId),
				variables.clientMessageId,
			);
			releaseConversationLocalEcho(
				queryClient,
				stateKey(variables.targetSessionId),
				variables.clientMessageId,
			);
		},
	});

	const resolve = useMutation({
		mutationFn: async (input: { requestId: string; decisionId: string }) => {
			const key = conversationQueryKey(sessionId as string, hostId);
			const answered = pendingActivityId(queryClient, key, input.requestId);
			const { error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/approvals/{requestId}/resolve",
				{
					params: {
						path: {
							sessionId: sessionId as string,
							requestId: input.requestId,
						},
					},
					body: { decisionId: input.decisionId },
				},
			);
			if (error && apiErrorCode(error) !== "CHAT_REQUEST_NOT_PENDING") throw error;
			settleAnsweredRequest(queryClient, key, error ? undefined : answered, (activity) => ({ detail: { ...activity.detail, decision: input.decisionId } }));
		},
		onSettled: hostId ? invalidate : undefined,
		onSuccess: hostId ? undefined : invalidate,
	});

	const resolveInput = useMutation({
		mutationFn: async (input: {
			requestId: string;
			action: "accept" | "decline" | "cancel";
			content?: Record<string, unknown>;
		}) => {
			const key = conversationQueryKey(sessionId as string, hostId);
			const answered = pendingActivityId(queryClient, key, input.requestId);
			const { error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/inputs/{requestId}/resolve",
				{
					params: {
						path: {
							sessionId: sessionId as string,
							requestId: input.requestId,
						},
					},
					body: { action: input.action, content: input.content },
				},
			);
			if (error && apiErrorCode(error) !== "CHAT_REQUEST_NOT_PENDING") throw error;
			settleAnsweredRequest(queryClient, key, error ? undefined : answered, () => ({ inputResponse: { action: input.action, content: input.content } }));
		},
		onSettled: hostId ? invalidate : undefined,
		onSuccess: hostId ? undefined : invalidate,
	});

	const interrupt = useMutation({
		/** Resolves true when the daemon took the Stop, false when there was nothing to stop. */
		mutationFn: async ({ targetSessionId, turnId }: ConversationInterruptMutationInput): Promise<boolean> => {
			const { error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/interrupt",
				turnId
					? { params: { path: { sessionId: targetSessionId } }, body: { turnId } }
					: { params: { path: { sessionId: targetSessionId } } },
			);
			// Nothing left to stop: the turn already ended, or the one now running is a
			// later turn this Stop must not touch. That is the answer, not a failure;
			// the refetch below shows how the turn really ended.
			if (!error) return true;
			if (apiErrorCode(error) === "CHAT_NO_ACTIVE_TURN") return false;
			throw error;
		},
		onSuccess: (_data, variables) => refreshSessionInBackground(variables.targetSessionId),
		// After any Stop answer, including "nothing left to stop", the cached turn
		// state may be wrong. Refetch so the UI discovers the real state instead of
		// keeping a Working bar the user cannot dismiss.
		onError: (_error, variables) => refreshSessionInBackground(variables.targetSessionId),
	});

	const resumingAgent = useIsMutating({ mutationKey: ["resume-agent", hostId ?? "local", sessionId] }) > 0;
	const resume = useMutation({
		mutationKey: ["resume-agent", hostId ?? "local", sessionId],
		mutationFn: async () => {
			// The daemon refuses to resume a terminated session. Only a restore, which
			// also brings its worktree back, can start it again.
			if (terminated) {
				const restored = await restoreSession(sessionId as string, hostId);
				// Restored meanwhile from another window or device: it is live, as asked.
				const alreadyLive = restored.status === "error" && restored.code === "SESSION_NOT_RESTORABLE";
				if (restored.status !== "success" && !alreadyLive) {
					throw Object.assign(new Error(restored.message), { code: SESSION_RESTORE_FAILED });
				}
				// Stay pending until the chat reads the live agent: its cached snapshot
				// still says stopped, which would flash as a crash. A send that restored
				// the session waits on this too, so it reaches the live agent.
				await invalidateSession(sessionId as string).catch(() => {});
				return undefined;
			}
			const { data, error, response } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/resume-agent",
				{
					params: { path: { sessionId: sessionId as string } },
				},
			);
			if (error) {
				const refused = resumeAgentError(error, response.status);
				const inFlight = apiErrorCode(refused) === "AGENT_RESUME_IN_PROGRESS" ? resumeInFlight(sessionUiKey(sessionId as string, hostId)) : undefined;
				if (!inFlight) throw refused;
				await inFlight.catch((joined: unknown) => {
					throw apiErrorCode(joined) ? joined : refused;
				});
			}
			return data;
		},
		onSuccess: () => {
			invalidate();
			void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
		},
		onError: async (error) => {
			invalidate();
			if (sessionId && apiErrorCode(error) === "SESSION_TERMINATED") {
				await markSessionArchived(queryClient, sessionId, hostId);
				return;
			}
			void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
		},
	});
	const restartAgent = async () => {
		const { error } = await clientForSessionHost(hostId).POST(
			"/api/v1/sessions/{sessionId}/exit-agent",
			{ params: { path: { sessionId: sessionId as string } } },
		);
		if (error && apiErrorCode(error) !== "AGENT_EXITED") throw apiErrorException(error);
		await resume.mutateAsync();
	};

	/**
	 * Summarize earlier history to reclaim context.
	 *
	 * Without this a long conversation eventually cannot accept another turn at all:
	 * every turn re-sends the history, so context fills on its own. It is the
	 * difference between a session that works for an hour and one that works for a
	 * day.
	 *
	 * The daemon answers as soon as the provider accepts, and the provider then does
	 * the work over the next several seconds. So there is nothing to show on success
	 * beyond the refetch — the reclaim arrives on the timeline as its own entry,
	 * which is where it belongs, since it is durable history rather than the answer
	 * to one request.
	 */
	const compact = useMutation({
		mutationFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/compact",
				{
					params: { path: { sessionId: sessionId as string } },
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: invalidate,
	});

	const setSnapshotSettings = (targetSessionId: string, settings: TurnSettings, settingsUnconfirmed: boolean) => {
		if (!hostId) bumpConversationNonDeltaEpoch(queryClient, targetSessionId);
		return queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(conversationQueryKey(targetSessionId, hostId), (current) =>
			current ? {
				...current,
				pages: current.pages.map((page, index) => index === 0 ? { ...page, settings, settingsUnconfirmed } : page),
			} : current,
		);
	};
	const switchAndContinue = useMutation({
		mutationFn: async (request: components["schemas"]["ControllersSwitchAndContinueConversationRequest"] & { targetSessionId: string }) => {
			const { targetSessionId, ...body } = request;
			const { data, error, response } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/switch-and-continue",
				{
					params: { path: { sessionId: targetSessionId } },
					body,
				},
			);
			if (error) throw switchOutcomeUnknown(response.status, error) ? error : new ProviderSwitchFailed(error);
			return data;
		},
		onSuccess: (_data, { targetSessionId, targetHarness }) => {
			if (targetHarness) {
				void refreshAfterProviderSwitch(queryClient, targetSessionId, hostId);
				return;
			}
			refreshOrchestratorDefaults(queryClient, hostId);
			refreshSessionInBackground(targetSessionId);
			invalidateConversationProviderCatalogs(queryClient, targetSessionId, hostId);
		},
		onError: (error, { targetSessionId, targetHarness }) => {
			if (!(error instanceof ProviderSwitchFailed)) {
				if (targetHarness) void refreshAfterProviderSwitch(queryClient, targetSessionId, hostId).catch(() => {});
				else refreshSessionInBackground(targetSessionId);
			}
		},
	});
	const settingsKey = [...CONVERSATION_SETTINGS_MUTATION_KEY, stateSessionId];
	const choosingSettings = useIsMutating({ mutationKey: settingsKey }) > 0;
	const chooseSettings = useMutation({
		mutationKey: settingsKey,
		// Serialize writes across remounts while showing each new pick immediately.
		scope: { id: hashKey(settingsKey) },
		onMutate: async ({ targetSessionId, settings }: { targetSessionId: string; settings: TurnSettings }) => {
			const queryKey = conversationQueryKey(targetSessionId, hostId);
			await queryClient.cancelQueries({ queryKey });
			watchConversationEvictions(queryClient);
			let batches = settingsBatches.get(queryClient);
			if (!batches) settingsBatches.set(queryClient, (batches = new Map()));
			const key = hashKey(queryKey);
			const previous = batches.get(key);
			const page = cachedLivePage(queryClient, queryKey);
			const batch: SettingsBatch = previous?.pending ? previous : {
				latest: 0,
				pending: true,
				settings: page?.settings,
				unconfirmed: Boolean(page?.settingsUnconfirmed),
			};
			if (page) batch.selection = { conversationId: page.conversationId, harness: page.harness, settings, settingsUnconfirmed: true };
			batches.set(key, batch);
			const optimistic = setSnapshotSettings(targetSessionId, settings, true)?.pages[0]?.settings;
			return { batch, write: ++batch.latest, optimistic };
		},
		mutationFn: async ({ targetSessionId, settings }: { targetSessionId: string; settings: TurnSettings }) => {
			const { data, error, response } = await clientForSessionHost(hostId).PATCH(
				"/api/v1/sessions/{sessionId}/conversation/settings",
				{
					params: { path: { sessionId: targetSessionId } },
					body: settings,
					signal: AbortSignal.timeout(CONFIG_OPTION_WRITE_TIMEOUT_MS),
				},
			);
			if (error) throw settingsWriteError(error, response?.status);
			return data;
		},
		// Reconcile before enabling Resume or Remember, even if the refetch stalls.
		onSettled: async (settings, error, { targetSessionId, settings: picked }, context) => {
			if (!context) return;
			const { batch, write, optimistic } = context;
			const queryKey = conversationQueryKey(targetSessionId, hostId);
			if (!(error instanceof SettingsRejected)) {
				batch.settings = settings ?? picked;
				batch.unconfirmed = !settings;
			}
			if (!error) {
				refreshOrchestratorDefaults(queryClient, hostId);
				if (write === batch.latest) await queryClient.cancelQueries({ queryKey });
			}
			if (write !== batch.latest) return;
			batch.pending = false;
			if (batch.selection && batch.settings) {
				batch.selection = { ...batch.selection, settings: batch.settings, settingsUnconfirmed: batch.unconfirmed };
			}
			if (!queryClient.getQueryState(queryKey)) settingsBatches.get(queryClient)?.delete(hashKey(queryKey));
			const current = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(queryKey)?.pages[0]?.settings;
			if (batch.settings && (!(error instanceof SettingsRejected) || current === optimistic)) {
				setSnapshotSettings(targetSessionId, batch.settings, batch.unconfirmed);
			}
			refreshSessionInBackground(targetSessionId);
		},
	});

	/**
	 * Undo back to a turn. This asks the agent to forget, not the timeline to hide:
	 * the daemon discards the history provider-side and marks its own rows to match,
	 * so a success has to be followed by a refetch rather than an optimistic edit —
	 * how much was discarded is the daemon's answer, not the client's guess.
	 */
	// A steer refusal is about the turn the steer was sent on. It shows only while
	// the turn current when it came back is still current, and only if that is
	// the steer's own turn or no turn at all: a refusal that lands after its turn
	// ended still shows ("send it as a message"), one that lands during a later
	// turn does not, and any refusal goes once another turn starts. The error
	// itself is kept, so steerUnsupported stays sticky.
	const currentTurnIdRef = useRef(activeTurnId);
	useLayoutEffect(() => {
		currentTurnIdRef.current = activeTurnId;
	});
	const [steerRefusedOn, setSteerRefusedOn] = useState<{ sentOn?: string; arrivedOn?: string }>();
	// A turn starting ends any refusal from before it. Without this, one that came
	// back while idle would show again once that turn ends and the chat is idle.
	useEffect(() => {
		if (activeTurnId === undefined) return;
		setSteerRefusedOn((refused) => (refused && refused.arrivedOn !== activeTurnId ? undefined : refused));
	}, [activeTurnId]);
	/**
	 * Guidance delivered INTO the running turn.
	 *
	 * Not interrupt-then-resend. An interrupt throws the turn away — its reasoning,
	 * its half-finished tool calls, the command it has running — and the resend starts
	 * from a cold start. A steer leaves all of it in place: the turn keeps its id, its
	 * context and its in-flight work, and settles `completed`.
	 *
	 * Refusals are ordinary outcomes here, not failures, and they are kept apart
	 * because the advice differs: one means "send this as a new message instead", one
	 * means "wait and try again", and one means this harness cannot do it at all.
	 */
	const steer = useMutation({
		onMutate: () => {
			setSteerRefusedOn(undefined);
			return { sentOn: currentTurnIdRef.current };
		},
		onError: (_error, _input, sent) => setSteerRefusedOn({ sentOn: sent?.sentOn, arrivedOn: currentTurnIdRef.current }),
		mutationFn: async (input: { text: string; attachments?: WireImageContent[]; clientMessageId?: string; recoverOnly?: boolean; excerpts?: WireExcerptReference[] }) => {
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/steer",
				{
					params: { path: { sessionId: sessionId as string } },
					headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
					body: { ...input, clientMessageId: input.clientMessageId ?? crypto.randomUUID() },
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: invalidate,
	});

	const promoteQueuedTurn = useMutation({
		mutationFn: async (turnId: string) => {
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/steer",
				{
					params: {
						path: { sessionId: sessionId as string, turnId },
					},
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: invalidate,
	});

	const cancelQueuedTurn = useMutation({
		mutationFn: async (turnId: string) => {
			const { error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/cancel",
				{
					params: {
						path: { sessionId: sessionId as string, turnId },
					},
				},
			);
			if (error) throw error;
		},
		onSuccess: invalidate,
	});

	const editQueuedTurn = useMutation({
		mutationFn: async ({ turnId, text, ...options }: { turnId: string; text: string } & QueuedMessageEditOptions) => {
			const { error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/queue/edit",
				{
					params: {
						path: { sessionId: sessionId as string, turnId },
					},
					headers: options.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
					body: { text, ...options },
				},
			);
			if (error) throw error;
		},
		onSuccess: invalidate,
	});

	const reorderQueuedTurns = useMutation({
		mutationFn: async (turnIds: string[]) => {
			const { error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/queue/reorder",
				{
					params: {
						path: { sessionId: sessionId as string },
					},
					body: { turnIds },
				},
			);
			if (error) throw apiErrorException(error, "Could not reorder queued messages");
		},
		onMutate: async (turnIds) => {
			if (!sessionId) return;
			const queryKey = conversationQueryKey(sessionId, hostId);
			await queryClient.cancelQueries({ queryKey });
			const previous = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(queryKey);
			if (previous) {
				if (!hostId) bumpConversationNonDeltaEpoch(queryClient, sessionId);
				queryClient.setQueryData<InfiniteData<ConversationSnapshot>>(
					queryKey,
					applyQueuedTurnOrderToPages(previous, turnIds),
				);
			}
			return { previous };
		},
		onError: (_error, _turnIds, context) => {
			if (!sessionId || !context?.previous) return;
			if (!hostId) bumpConversationNonDeltaEpoch(queryClient, sessionId);
			queryClient.setQueryData(conversationQueryKey(sessionId, hostId), context.previous);
		},
		onSettled: () => {
			invalidate();
		},
	});

	const rollback = useMutation({
		mutationFn: async ({ turnId, filePlanId }: { turnId: string; filePlanId?: string }) => {
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback",
				{
					params: {
						path: { sessionId: sessionId as string, turnId },
					},
					body: filePlanId ? { restoreFiles: true, planId: filePlanId } : { restoreFiles: false },
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: () => {
			if (!hostId && sessionId) {
				clearLiveChatDeltas(queryClient, sessionId);
				bumpConversationNonDeltaEpoch(queryClient, sessionId);
			}
			invalidate();
		},
	});

	const retryTurn = useMutation({
		mutationFn: async ({ targetSessionId, sourceTurnId }: ConversationRetryMutationInput) => {
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/retry",
				{
					params: {
						path: { sessionId: targetSessionId, turnId: sourceTurnId },
					},
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: (data, variables) => {
			if (data?.turnId) {
				acceptConversationDispatch(
					queryClient,
					stateKey(variables.targetSessionId),
					variables.requestId,
					data.turnId,
				);
			} else {
				releaseConversationDispatch(queryClient, stateKey(variables.targetSessionId), variables.requestId);
			}
			void refreshSessionInBackground(variables.targetSessionId);
		},
		onError: (_error, variables) => {
			releaseConversationDispatch(queryClient, stateKey(variables.targetSessionId), variables.requestId);
		},
	});

	const autoResume = useMutation({
		mutationFn: async ({ targetSessionId, sourceTurnId, enabled }: ConversationSessionMutationInput & { sourceTurnId: string; enabled: boolean }) => {
			const { error } = await clientForSessionHost(hostId).PATCH(
				"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/auto-resume",
				{
					params: { path: { sessionId: targetSessionId, turnId: sourceTurnId } },
					body: { enabled },
				},
			);
			if (error) throw error;
		},
		onSuccess: (_data, variables) => refreshSessionInBackground(variables.targetSessionId),
	});

	const editMessage = useMutation({
		mutationFn: async ({
			targetSessionId,
			sourceTurnId,
			requestId,
			text,
		}: ConversationEditMutationInput) => {
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/edit",
				{
					params: {
						path: { sessionId: targetSessionId, turnId: sourceTurnId },
					},
					body: { text, clientMessageId: requestId },
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: (data, variables) => {
			if (!hostId) {
				clearLiveChatDeltas(queryClient, variables.targetSessionId);
				bumpConversationNonDeltaEpoch(queryClient, variables.targetSessionId);
			}
			if (data?.turnId) {
				acceptConversationDispatch(
					queryClient,
					stateKey(variables.targetSessionId),
					variables.requestId,
					data.turnId,
				);
			} else {
				releaseConversationDispatch(queryClient, stateKey(variables.targetSessionId), variables.requestId);
			}
			void refreshSessionInBackground(variables.targetSessionId);
		},
		onError: (_error, variables) => {
			releaseConversationDispatch(queryClient, stateKey(variables.targetSessionId), variables.requestId);
		},
	});

	const activateBranch = useMutation({
		mutationFn: async (branchId: string) => {
			const { data, error } = await clientForSessionHost(hostId).POST(
				"/api/v1/sessions/{sessionId}/conversation/branches/{branchId}/activate",
				{
					params: {
						path: { sessionId: sessionId as string, branchId },
					},
				},
			);
			if (error) throw error;
			return data;
		},
		onSuccess: () => {
			if (!hostId && sessionId) {
				clearLiveChatDeltas(queryClient, sessionId);
				bumpConversationNonDeltaEpoch(queryClient, sessionId);
			}
		},
		onSettled: invalidate,
	});
	const activateBranchIsBusyError = apiErrorCode(activateBranch.error) === "CHAT_EDIT_BUSY";

	useEffect(() => {
		if (activateBranch.error && activateBranchIsBusyError && !hasActiveTurn) {
			activateBranch.reset();
		}
	}, [activateBranch, activateBranchIsBusyError, hasActiveTurn]);
	const acknowledgeAcceptedTurn = useCallback(
		(turnId: string) => {
			if (!sessionId) return;
			queryClient.setQueryData<ConversationDispatchTrackingBySession>(
				conversationDispatchTrackingQueryKey,
				(current = {}) => {
					const tracked = current[stateSessionId as string];
					if (tracked?.state !== "accepted" || tracked.turnId !== turnId) return current;
					const next = { ...current };
					delete next[stateSessionId as string];
					return next;
				},
			);
		},
		[queryClient, sessionId, stateSessionId],
	);
	const acknowledgeLocalEcho = useCallback(
		(turnId: string | undefined, clientMessageId?: string) => {
			if (!sessionId || (!turnId && !clientMessageId)) return;
			releaseConversationLocalEcho(queryClient, stateSessionId as string, turnId ? undefined : clientMessageId, turnId);
		},
		[queryClient, sessionId, stateSessionId],
	);
	const { stopTurn, stoppingTurn } = useStopTurn(stateSessionId && activeTurnId ? `${stateSessionId}\u0000${activeTurnId}` : undefined);
	const sendTargetsCurrentSession = send.variables?.targetSessionId === sessionId;
	// A refused agent switch shows in the composer's own switch notice, not again as a send error.
	const sendCode = apiErrorCode(send.error);
	const sendError = sendTargetsCurrentSession && !(send.error instanceof ProviderSwitchFailed) && sendCode !== undefined && !HOST_UNREACHABLE_CODES.has(sendCode) ? send.error : undefined;
	// A failed Stop is only news while the turn it was aimed at is still running.
	const interruptTargetsCurrentSession = interrupt.variables?.targetSessionId === sessionId &&
		(!interrupt.variables?.turnId || interrupt.variables.turnId === activeTurnId);
	const retryTargetsCurrentSession = retryTurn.variables?.targetSessionId === sessionId;
	const autoResumeTargetsCurrentSession = autoResume.variables?.targetSessionId === sessionId;
	const editTargetsCurrentSession = editMessage.variables?.targetSessionId === sessionId;

	const sendCommand = useLatestCallback((input: string | ConversationSendInput, whenReady?: Promise<void>) => {
		if (!sessionId) return Promise.reject(new Error("No conversation session is selected."));
		const clientMessageId = (typeof input === "string" ? undefined : input.clientMessageId) ?? crypto.randomUUID();
		const normalizedInput: ConversationSendInput = typeof input === "string"
			? { text: input }
			: {
				...input,
				text: input.text.trim() || (input.excerpts?.length
					? `Use the attached ${input.excerpts.length} chat excerpt(s) as context`
					: input.text),
			};
		// React cannot disable the composer until its next render. Claim the
		// session in the shared registry synchronously so two Enter events in the
		// same tick cannot both cross the transport boundary.
		if (!claimConversationDispatch(queryClient, stateSessionId as string, clientMessageId, "send")) {
			return Promise.reject(new Error("Conversation work is already being sent for this session."));
		}
		recordDirectWorkerInteraction(sessionId, "chat", "worker", hostId);
		const variables = { targetSessionId: sessionId, clientMessageId, input: normalizedInput };
		const agentStopped = !terminated && !whenReady && !resumingAgent && conversationControllerState(queryClient, sessionId, hostId) === "stopped";
		if (!terminated && !whenReady && !agentStopped) return send.mutateAsync(variables);
		// An archived chat is restored by sending to it, and a stopped agent resumed. The
		// message shows at once, as any send's does, and goes out only after the restore
		// or resume succeeded, so it lands after it. A failed one sent nothing: the
		// composer gets the draft back with the reason, and the session stays as it was.
		const echo = {
			...sendLocalEcho(clientMessageId, normalizedInput),
			providerSwitch: switchEcho(normalizedInput.switchDisplay, normalizedInput.providerSwitch?.targetHarness, newestCachedSequence(queryClient, sessionId, hostId)),
		};
		addConversationLocalEcho(queryClient, stateKey(sessionId), whenReady ? { ...echo, delivery: "held" } : echo);
		const ready = whenReady ?? resume.mutateAsync().then(() => undefined, (error: unknown) => {
			if (agentStopped && apiErrorCode(error) === "AGENT_NOT_EXITED") return;
			throw error;
		});
		return ready.then(
			() => send.mutateAsync(variables),
			(error: unknown) => {
				releaseConversationDispatch(queryClient, stateKey(sessionId), clientMessageId);
				releaseConversationLocalEcho(queryClient, stateKey(sessionId), clientMessageId);
				throw error;
			},
		);
	});
	const previewSendCommand = useLatestCallback((clientMessageId: string, text: string, held: boolean) => {
		if (!sessionId) return;
		const agentStopped = !terminated && !held && !resumingAgent && conversationControllerState(queryClient, sessionId, hostId) === "stopped";
		const direct = !terminated && !held && !agentStopped;
		addConversationLocalEcho(queryClient, stateKey(sessionId), {
			...sendLocalEcho(clientMessageId, { text }),
			...(direct ? sendEchoPlacement(queryClient, sessionId, hostId) : held ? { delivery: "held" as const } : {}),
		});
	});
	const echoBeforeSend = useLatestCallback((
		echo: Pick<ConversationLocalEcho, "clientMessageId" | "text" | "excerpts">,
		providerSwitch?: { targetHarness: string; display: ConversationSwitchDisplay },
	) => {
		if (!stateSessionId || !sessionId) return;
		addConversationLocalEcho(queryClient, stateSessionId, {
			...echo,
			createdAt: new Date().toISOString(),
			providerSwitch: switchEcho(providerSwitch?.display, providerSwitch?.targetHarness, newestCachedSequence(queryClient, sessionId, hostId)),
		});
	});
	const dropEcho = useLatestCallback((clientMessageId: string) => {
		if (stateSessionId) releaseConversationLocalEcho(queryClient, stateSessionId, clientMessageId);
	});
	const resolveCommand = useLatestCallback((requestId: string, decisionId: string) => resolve.mutate({ requestId, decisionId }));
	const resolveInputCommand = useLatestCallback((
		requestId: string,
		action: "accept" | "decline" | "cancel",
		content?: Record<string, unknown>,
	) => resolveInput.mutateAsync({ requestId, action, content }));
	const interruptCommand = useLatestCallback(() => {
		if (!sessionId) return;
		stopTurn(() => interrupt.mutateAsync({ targetSessionId: sessionId, turnId: activeTurnId }));
	});
	const resumeAgentCommand = useLatestCallback(() => resume.mutateAsync());
	const compactCommand = useLatestCallback(() => compact.mutateAsync());
	const chooseSettingsCommand = useLatestCallback((settings: TurnSettings) => chooseSettings.mutate({ targetSessionId: sessionId as string, settings }));
	const restartAgentCommand = useLatestCallback(restartAgent);
	const chooseStartSettingsCommand = useLatestCallback(async (settings: TurnSettings) => {
		await chooseSettings.mutateAsync({ targetSessionId: sessionId as string, settings });
		await restartAgent();
	});
	const rollbackCommand = useLatestCallback((turnId: string, filePlanId?: string) => rollback.mutateAsync({ turnId, filePlanId }));
	const previewRollbackCommand = useLatestCallback(async (turnId: string) => {
		const { data, error } = await clientForSessionHost(hostId).GET(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback",
			{
				params: { path: { sessionId: sessionId as string, turnId } },
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (error) throw error;
		return data;
	});
	const setAutoResumeCommand = useLatestCallback((turnId: string, enabled: boolean) => {
		if (!sessionId) return Promise.reject(new Error("No conversation session is selected."));
		return autoResume.mutateAsync({ targetSessionId: sessionId, sourceTurnId: turnId, enabled });
	});
	const retryTurnCommand = useLatestCallback((turnId: string) => {
		if (!sessionId) return Promise.reject(new Error("No conversation session is selected."));
		const requestId = crypto.randomUUID();
		if (!claimConversationDispatch(queryClient, stateSessionId as string, requestId, "retry", turnId)) {
			return Promise.reject(new Error("Conversation work is already being sent for this session."));
		}
		return retryTurn.mutateAsync({
			requestId,
			sourceTurnId: turnId,
			targetSessionId: sessionId,
		});
	});
	const autoResumePending = autoResume.isPending && autoResumeTargetsCurrentSession;
	const autoResumeError = autoResumeTargetsCurrentSession && autoResume.error
		? apiErrorMessage(autoResume.error) : undefined;
	const autoResumeTurnId = autoResumeTargetsCurrentSession ? autoResume.variables?.sourceTurnId : undefined;
	const retryPending = trackedDispatch?.operation === "retry" ||
		(retryTurn.isPending && retryTargetsCurrentSession);
	const retryError = retryTargetsCurrentSession && retryTurn.error
		? apiErrorMessage(retryTurn.error)
		: undefined;
	const retryTurnId = trackedDispatch?.operation === "retry"
		? trackedDispatch.sourceTurnId
		: retryTargetsCurrentSession
			? retryTurn.variables?.sourceTurnId
			: undefined;
	const retryControl = useMemo(
		() => ({
			setAutoResume: setAutoResumeCommand,
			autoResumePending,
			autoResumeError,
			autoResumeTurnId,
			retry: retryTurnCommand,
			pending: retryPending,
			error: retryError,
			turnId: retryTurnId,
		}),
		[
			autoResumeError,
			autoResumePending,
			autoResumeTurnId,
			retryError,
			retryPending,
			retryTurnCommand,
			retryTurnId,
			setAutoResumeCommand,
		],
	);
	const editMessageCommand = useLatestCallback(async (turnId: string, text: string, clientMessageId?: string): Promise<ChatEditOutcome> => {
		if (!sessionId) return Promise.reject(new Error("No conversation session is selected."));
		const requestId = clientMessageId ?? crypto.randomUUID();
		if (!claimConversationDispatch(queryClient, stateSessionId as string, requestId, "edit", turnId)) {
			return Promise.reject(new Error("Conversation work is already being sent for this session."));
		}
		try {
			await editMessage.mutateAsync({
				requestId,
				sourceTurnId: turnId,
				targetSessionId: sessionId,
				text,
			});
			return { status: "accepted" };
		} catch (error) {
			const outcome = editNonAcceptance(error);
			if (outcome) return outcome;
			throw error;
		}
	});
	const activateBranchCommand = useLatestCallback((branchId: string) => activateBranch.mutateAsync(branchId));
	const steerCommand = useLatestCallback(async (text: string, attachments?: WireImageContent[], clientMessageId?: string, recoverOnly?: boolean, excerpts?: WireExcerptReference[]): Promise<ChatSteerOutcome> => {
		try {
			if (sessionId) recordDirectWorkerInteraction(sessionId, "chat", "worker", hostId);
			await steer.mutateAsync(excerpts?.length ? { text, attachments, clientMessageId, recoverOnly, excerpts } : { text, attachments, clientMessageId, recoverOnly });
			return { status: "accepted" };
		} catch (error) {
			const outcome = steerNonAcceptance(error);
			if (outcome) return outcome;
			throw error;
		}
	});
	const promoteQueuedTurnCommand = useLatestCallback((turnId: string) => promoteQueuedTurn.mutateAsync(turnId));
	const cancelQueuedTurnCommand = useLatestCallback((turnId: string) => cancelQueuedTurn.mutateAsync(turnId));
	const editQueuedTurnCommand = useLatestCallback((turnId: string, text: string, options?: QueuedMessageEditOptions) => {
		if (!sessionId) return Promise.reject(new Error("No conversation session is selected."));
		return editQueuedTurn.mutateAsync({ turnId, text, ...options });
	});
	const reorderQueuedTurnsCommand = useLatestCallback((turnIds: string[]) => {
		if (!sessionId) return Promise.reject(new Error("No conversation session is selected."));
		return reorderQueuedTurns.mutateAsync(turnIds);
	});
	const resetSwitchAndContinueError = useLatestCallback(() => switchAndContinue.reset());

	return {
		send: sendCommand,
		pendingAcceptedTurnId:
			trackedDispatch?.state === "accepted" ? trackedDispatch.turnId : undefined,
		pendingAcceptedRequestId:
			trackedDispatch?.state === "accepted" ? trackedDispatch.requestId : undefined,
		acknowledgeAcceptedTurn,
		localEchos: stateSessionId ? localEchosBySession[stateSessionId] ?? NO_LOCAL_ECHOS : NO_LOCAL_ECHOS,
		acknowledgeLocalEcho,
		/** Shows a message as its send will, while the files it carries finish uploading. */
		previewSend: previewSendCommand,
		/** Shows a message at once while the agent switch it waits for runs. */
		echoBeforeSend,
		/** Takes back a message shown before a send that never went out. */
		dropEcho,
		resolve: resolveCommand,
		resolveInput: resolveInputCommand,
		interrupt: interruptCommand,
		/** Stop landed for the running turn, which the agent is still winding down. */
		stoppingTurn,
		resumeAgent: resumeAgentCommand,
		resumingAgent,
		resumeError: resume.error ? apiErrorMessage(resume.error) : undefined,
		resumeOpenElsewhere: resumeOpenElsewhere(resume.error),
		compact: compactCommand,
		choosingSettings,
		chooseSettings: chooseSettingsCommand,
		/** Saves settings the agent only reads when it starts, then restarts it. The conversation is resumed, not replaced. */
		chooseStartSettings: chooseStartSettingsCommand,
		restartAgent: restartAgentCommand,
		/** A compaction is in flight provider-side and takes seconds, so it reads as
		 *  its own state rather than folding into the generic busy flag, which also
		 *  gates the composer. */
		compacting: compact.isPending,
		/**
		 * The daemon refuses a compaction while a turn is running, because the
		 * provider would silently discard that turn to make room. Surfaced so the
		 * control can explain itself instead of appearing to do nothing.
		 */
		compactUnavailable:
			apiErrorCode(compact.error) === "CHAT_COMPACTION_UNSUPPORTED"
				? "This agent cannot compact its history"
				: apiErrorCode(compact.error) === "CHAT_COMPACTION_BUSY"
					? "Stop the current turn before compacting"
					: undefined,
		/** Rolls back to a turn, restoring the files a preview listed when given
		 *  that preview's planId. */
		rollback: rollbackCommand,
		/** What rolling back to a turn would restore on disk, read fresh each time
		 *  the confirmation opens because the worktree keeps changing. */
		previewRollback: previewRollbackCommand,
		rollbackPending: rollback.isPending,
		switchingTurnId: switchAndContinue.isPending && switchAndContinue.variables?.targetSessionId === sessionId
			? switchAndContinue.variables.expectedTurnId
			: undefined,
		switchAndContinuePending: switchAndContinue.isPending && switchAndContinue.variables?.targetSessionId === sessionId,
		switchAndContinueError:
			switchAndContinue.variables?.targetSessionId === sessionId && switchAndContinue.error
				? apiErrorMessage(switchAndContinue.error)
				: undefined,
		resetSwitchAndContinueError,
		switchAndContinue: (
			request: Omit<components["schemas"]["ControllersSwitchAndContinueConversationRequest"], "idempotencyKey"> & {
				idempotencyKey?: string;
			},
		) => {
			if (!sessionId) return Promise.reject(new Error("No conversation session is selected."));
			return switchAndContinue.mutateAsync({
				...request,
				idempotencyKey: request.idempotencyKey ?? crypto.randomUUID(),
				targetSessionId: sessionId,
			});
		},
		rollbackError:
			apiErrorCode(rollback.error) === "CHAT_ROLLBACK_FILES_CHANGED"
				? "Files changed while this was open. Check the updated list, then roll back again."
				: rollback.error
					? apiErrorMessage(rollback.error)
					: undefined,
		retryControl,
		editMessage: editMessageCommand,
		editMessagePending:
			trackedDispatch?.operation === "edit" ||
			(editMessage.isPending && editTargetsCurrentSession),
		editMessageError:
			editTargetsCurrentSession && editMessage.error
				? apiErrorMessage(editMessage.error)
				: undefined,
		activateBranch: activateBranchCommand,
		activateBranchPending: activateBranch.isPending,
		activateBranchDisabled: hasActiveTurn,
		activateBranchTarget: activateBranch.variables,
		activateBranchError:
			activateBranchIsBusyError && !hasActiveTurn
				? undefined
				: activateBranch.error
					? apiErrorMessage(activateBranch.error)
					: undefined,
		steer: steerCommand,
		promoteQueuedTurn: promoteQueuedTurnCommand,
		cancelQueuedTurn: cancelQueuedTurnCommand,
		editQueuedTurn: editQueuedTurnCommand,
		reorderQueuedTurns: reorderQueuedTurnsCommand,
		promoteQueuedTurnPendingTurnId: promoteQueuedTurn.isPending
			? promoteQueuedTurn.variables
			: undefined,
		cancelQueuedTurnPendingTurnId: cancelQueuedTurn.isPending ? cancelQueuedTurn.variables : undefined,
		editQueuedTurnPendingTurnId: editQueuedTurn.isPending ? editQueuedTurn.variables?.turnId : undefined,
		sendPending: send.isPending && sendTargetsCurrentSession,
		steerPending: steer.isPending,
		/**
		 * Why the last steer was refused, or undefined. Only the retryable and
		 * send-instead cases produce copy: `CHAT_STEER_UNSUPPORTED` is answered by
		 * hiding the control entirely, since the harness will never accept one.
		 */
		steerRefusal: steerRefusedOn && steerRefusedOn.arrivedOn === activeTurnId &&
			(steerRefusedOn.arrivedOn === undefined || steerRefusedOn.arrivedOn === steerRefusedOn.sentOn)
			? steerRefusal(steer.error)
			: undefined,
		/**
		 * A harness that cannot steer at all. Learned from the daemon's typed refusal
		 * rather than from the harness name, and sticky for the life of the surface: the
		 * answer is a property of the driver, not of the moment.
		 */
		steerUnsupported: apiErrorCode(steer.error) === "CHAT_STEER_UNSUPPORTED",
		busy:
			trackedDispatch?.state === "pending" ||
			(send.isPending && sendTargetsCurrentSession) ||
			resolve.isPending ||
			resolveInput.isPending ||
			(interrupt.isPending && interruptTargetsCurrentSession),
		error:
			sendError ||
			resolve.error ||
			(interruptTargetsCurrentSession && interrupt.error) ||
			chooseSettings.error
				? apiErrorMessage(
							sendError ??
							resolve.error ??
							(interruptTargetsCurrentSession ? interrupt.error : undefined) ??
							chooseSettings.error,
					)
				: undefined,
	};
}

/**
 * What to tell the user about a refused steer.
 *
 * The daemon's own message is preferred for the retryable case because only it knows
 * which kind of turn refused — a compaction and a review read differently, and
 * "cannot be steered" alone leaves the user with nothing to do next.
 */
function steerRefusal(error: unknown): string | undefined {
	const code = apiErrorCode(error);
	if (!code) return undefined;
	switch (code) {
		case "CHAT_NO_ACTIVE_TURN":
			return "The turn finished before this landed. Send it as a message instead.";
		case "CHAT_INTERFACE_TRANSITION":
			return "The session is switching interfaces. This guidance was not delivered; send it after the switch finishes.";
		case "CHAT_TURN_NOT_STEERABLE": {
			const message = apiErrorMessage(error).trim();
			return `${/[.!?]$/.test(message) ? message : `${message}.`} Try again once it finishes.`;
		}
		case "CHAT_STEER_UNSUPPORTED":
			// Answered by hiding the control, so there is nothing to say.
			return undefined;
		case "CHAT_STEER_TEXT_REQUIRED":
			return "Type something to steer with.";
		case "CHAT_OPEN_ELSEWHERE":
			return "chat.draft.openElsewhere";
		default:
			return apiErrorMessage(error);
	}
}

const DEFINITIVE_STEER_NON_ACCEPTANCE_CODES = new Set([
	"CHAT_NO_ACTIVE_TURN",
	"CHAT_INTERFACE_TRANSITION",
	"CHAT_TURN_NOT_STEERABLE",
	"CHAT_STEER_UNSUPPORTED",
	"CHAT_STEER_TEXT_REQUIRED",
	"CHAT_UNSUPPORTED_STEER_CONTENT",
	"CHAT_PROVIDER_REFUSED",
	"SESSION_MODE_MISMATCH",
	"SESSION_NOT_FOUND",
	"CHAT_CONTROLLER_NOT_READY",
	"CHAT_AUTH_REQUIRED",
	"CHAT_OPEN_ELSEWHERE",
	"CHAT_EXCERPT_INVALID",
	"CHAT_EXCERPT_STALE",
]);

function steerNonAcceptance(error: unknown): ChatSteerOutcome | undefined {
	const code = apiErrorCode(error);
	if (!code || !DEFINITIVE_STEER_NON_ACCEPTANCE_CODES.has(code)) return undefined;
	return {
		status: "not-accepted",
		reason: steerRefusal(error) ?? apiErrorMessage(error),
		code,
	};
}

const DEFINITIVE_EDIT_NON_ACCEPTANCE_CODES = new Set([
	"CHAT_EDIT_REJECTED",
	"CHAT_EDIT_UNSUPPORTED",
	"CHAT_EDIT_BUSY",
	"CHAT_EDIT_TURN_INVALID",
	"CHAT_PROVIDER_REFUSED",
	"SESSION_MODE_MISMATCH",
	"SESSION_NOT_FOUND",
	"CHAT_CONTROLLER_NOT_READY",
	"CHAT_AUTH_REQUIRED",
]);

function editNonAcceptance(error: unknown): ChatEditOutcome | undefined {
	const code = apiErrorCode(error);
	if (!code || !DEFINITIVE_EDIT_NON_ACCEPTANCE_CODES.has(code)) return undefined;
	return { status: "not-accepted", reason: apiErrorMessage(error) };
}

/**
 * The models the provider offers for this session.
 *
 * Fetched from the live conversation rather than a table in AO, and only while a
 * session is open: the catalog depends on the account's entitlements, which the
 * provider knows and AO does not.
 */
export function useConversationModels(sessionId: string | undefined, enabled: boolean, hostId?: string) {
	const query = useQuery({
		queryKey: conversationModelsQueryKey(sessionId ?? "", hostId),
		enabled: Boolean(sessionId) && enabled,
		// The catalog changes on the scale of provider releases, not turns.
		staleTime: 5 * 60 * 1000,
		retry: false,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET(
				"/api/v1/sessions/{sessionId}/conversation/models",
				{
					params: { path: { sessionId: sessionId as string } },
				},
			);
			if (error) throw error;
			return (data?.models ?? []) as ChatModel[];
		},
	});
	return {
		// An empty list is a real answer: this agent offers no choice, so the picker
		// hides itself rather than showing an error the user cannot act on.
		models: query.data ?? NO_MODELS,
		isLoading: query.isLoading,
		/**
		 * The provider has answered, with models or an error. Until then a chat can
		 * show the saved catalog; afterwards the live answer decides, so an agent
		 * that cannot list or switch models never offers saved choices.
		 */
		loaded: query.isFetched,
	};
}

/**
 * Provider-owned controls advertised for this live session.
 *
 * Unlike AO's durable turn settings, these are an ACP catalog whose values and
 * available choices may change after any selection (choosing a model can replace
 * the effort choices, for example). The daemon therefore returns the complete
 * catalog after every mutation and that response replaces the cache atomically.
 */
function offersValue(options: ChatConfigOption[], optionId: string, value: ChatConfigOptionValue): boolean {
	const option = options.find((candidate) => candidate.id === optionId);
	if (!option) return false;
	return !("value" in value) || option.type !== "select" || option.choices.some((choice) => choice.value === value.value);
}

function toChatConfigOptions(options: WireConfigOption[] | undefined): ChatConfigOption[] {
	return (options ?? []).map((option) => ({ ...option, currentBoolean: option.currentBoolean ?? undefined, choices: option.choices ?? [] }));
}

export function useConversationConfigOptions(sessionId: string | undefined, enabled: boolean, hostId?: string) {
	const queryClient = useQueryClient();
	const queryKey = conversationConfigOptionsQueryKey(sessionId ?? "", hostId);
	// Picks can overlap while one is being saved: each is written after the one before
	// it, and only the newest one's answer replaces the catalog.
	const writes = useRef({
		queue: Promise.resolve() as Promise<unknown>,
		latest: 0,
		open: 0,
		// Writes still in flight per option, so a failed one is only undone when no later pick replaced it.
		pendingByOption: new Map<string, number>(),
		// The catalog the agent last returned, which a queued pick is checked against before it is sent.
		confirmed: undefined as ChatConfigOption[] | undefined,
	});
	// Set once a "not running" answer has asked for a fresh snapshot, so a poll that
	// keeps getting it does not reload the conversation every time.
	const snapshotRefreshed = useRef(false);
	const readEnabled = Boolean(sessionId) && enabled;
	// Turned off means the snapshot caught up, so each enabled period starts fresh.
	// Reset on turning on too: a read still in flight when it turned off can answer
	// "not running" after the first reset and set the guard again.
	useEffect(() => {
		snapshotRefreshed.current = false;
	}, [readEnabled]);
	const query = useQuery({
		queryKey,
		enabled: readEnabled,
		retry: false,
		refetchInterval: (catalog) => {
			if (writes.current.open > 0) return false;
			return hostId || getEventsConnectionState() !== "connected" || catalog.state.data?.some((option) => option.unconfirmed) ? 5_000 : false;
		},
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET(
				"/api/v1/sessions/{sessionId}/conversation/config-options",
				{
					params: { path: { sessionId: sessionId as string } },
				},
			);
			if (error) {
				// The snapshot that enabled this read says the controller is up and the
				// daemon says it is not, so the snapshot is out of date. Read it again:
				// its real state turns this read off and names the state in the chat.
				if (apiErrorCode(error) === "CHAT_CONTROLLER_NOT_READY" && !snapshotRefreshed.current) {
					snapshotRefreshed.current = true;
					if (hostId) refreshRemoteConversationOnce(queryClient, sessionId as string, hostId);
					else void queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId as string) });
				}
				throw error;
			}
			snapshotRefreshed.current = false;
			return toChatConfigOptions(data?.options);
		},
	});
	const mutation = useMutation({
		mutationKey: conversationConfigOptionsWriteKey(sessionId ?? "", hostId),
		// Held across the whole write, paired with the cancel below: `onMutate`
		// runs before the request and `onSettled` after the result is committed,
		// so no poll can start or land inside that window.
		// The picked value shows at once; the agent's (possibly slow) reply brings what depends on it.
		onMutate: async ({ optionId, value }) => {
			writes.current.open += 1;
			writes.current.pendingByOption.set(optionId, (writes.current.pendingByOption.get(optionId) ?? 0) + 1);
			await queryClient.cancelQueries({ queryKey });
			const previous = queryClient.getQueryData<ChatConfigOption[]>(queryKey);
			const model = previous?.some((option) => option.id === optionId && (option.category === "model" || option.id === "model"));
			queryClient.setQueryData<ChatConfigOption[]>(queryKey, previous?.map((option) => option.id !== optionId ? option
				: "value" in value ? { ...option, currentValue: value.value, ...(model && { unconfirmed: true }) } : { ...option, currentBoolean: value.enabled }));
			return { previous, model, write: ++writes.current.latest, controllerEpoch: conversationProviderCatalogEpoch(queryClient, sessionUiKey(sessionId as string, hostId)) };
		},
		onError: (error, { optionId }, context) => {
			// A switch since the pick replaced the list; the old agent's must not come back.
			if (!context?.previous || context.controllerEpoch !== conversationProviderCatalogEpoch(queryClient, sessionUiKey(sessionId as string, hostId))) return;
			if (context.model && !(error instanceof SettingsRejected)) {
				writes.current.confirmed = undefined;
				configOptionsChangedWhileWriting.add(JSON.stringify(queryKey));
				return;
			}
			if (context.write === writes.current.latest) {
				queryClient.setQueryData(queryKey, writes.current.confirmed ?? context.previous);
				return;
			}
			// Later picks are still being saved: undo only this option, unless one of them set it again.
			if ((writes.current.pendingByOption.get(optionId) ?? 0) > 1) return;
			const before = context.previous.find((option) => option.id === optionId);
			if (before) queryClient.setQueryData<ChatConfigOption[]>(queryKey, (current) => current?.map((option) => option.id === optionId ? before : option));
		},
		onSettled: (_data, _error, { optionId }) => {
			writes.current.open -= 1;
			const left = (writes.current.pendingByOption.get(optionId) ?? 1) - 1;
			if (left > 0) writes.current.pendingByOption.set(optionId, left);
			else writes.current.pendingByOption.delete(optionId);
			if (writes.current.open === 0) {
				writes.current.confirmed = undefined;
				if (configOptionsChangedWhileWriting.delete(JSON.stringify(queryKey))) void queryClient.invalidateQueries({ queryKey });
			}
		},
		mutationFn: async ({
			optionId,
			value,
		}: {
			optionId: string;
			value: ChatConfigOptionValue;
		}) => {
			const write = writes.current.queue.then(() => writeConfigOption(optionId, value));
			writes.current.queue = write.catch(() => undefined);
			return write;
		},
		onSuccess: ({ controllerEpoch, options }, _variables, context) => {
			refreshOrchestratorDefaults(queryClient, hostId);
			if (context?.write !== writes.current.latest) return;
			if (controllerEpoch !== conversationProviderCatalogEpoch(queryClient, sessionUiKey(sessionId as string, hostId))) {
				return;
			}
			queryClient.setQueryData(queryKey, options);
		},
	});

	async function writeConfigOption(optionId: string, value: ChatConfigOptionValue) {
		const controllerEpoch = conversationProviderCatalogEpoch(queryClient, sessionUiKey(sessionId as string, hostId));
		// A pick made while an earlier one was saving was chosen from the old catalog. If the
		// agent's answer to that earlier pick dropped the option or this value (a new model
		// with other efforts), sending it would only be refused, so it is dropped instead.
		const confirmed = writes.current.confirmed;
		if (confirmed && "value" in value && confirmed.some((option) => option.id === optionId && option.type === "select" && option.choices.length === 0)) {
			throw new SettingsRejected(appI18n.t("chat.configOption.noChoices"));
		}
		if (confirmed && !offersValue(confirmed, optionId, value)) return { controllerEpoch, options: confirmed };
		// A read already in flight when the user picked would otherwise land
		// after this mutation's setQueryData and put the pre-change catalog
		// back, reverting the picker to the old value until the next poll.
		await queryClient.cancelQueries({ queryKey });
		const { data, error, response } = await clientForSessionHost(hostId).PATCH(
			"/api/v1/sessions/{sessionId}/conversation/config-options/{configId}",
			{
				params: {
					path: {
						sessionId: sessionId as string,
						configId: optionId,
					},
				},
				body: value,
				// An agent that never answers must not hold the settings locked.
				signal: AbortSignal.timeout(CONFIG_OPTION_WRITE_TIMEOUT_MS),
			},
		);
		if (error) throw settingsWriteError(error, response?.status);
		const options = toChatConfigOptions(data?.options);
		writes.current.confirmed = options;
		return { controllerEpoch, options };
	}

	// The read is enabled from the snapshot's controller state, and a cached snapshot
	// can still say "ready" after the controller went away (an open whose cached page
	// is shown while it refetches, or a sleeping agent). The daemon then answers 409
	// CHAT_CONTROLLER_NOT_READY: that is the controller's state, which the refreshed
	// snapshot and its controller notice report, not a failure of this catalog. Left
	// unloaded, the bar keeps the saved settings until the poll or the next enabled
	// read brings the catalog. A failed pick is still always shown.
	const readError = query.error && !query.data && apiErrorCode(query.error) !== "CHAT_CONTROLLER_NOT_READY"
		? query.error
		: undefined;
	const setOption = useLatestCallback(async (optionId: string, value: ChatConfigOptionValue) =>
		(await mutation.mutateAsync({ optionId, value })).options);
	const clearError = useLatestCallback(() => {
		if (mutation.isError) mutation.reset();
	});
	return {
		options: query.data ?? NO_CONFIG_OPTIONS,
		loaded: query.data !== undefined,
		setOption,
		clearError,
		pending: mutation.isPending,
		error: mutation.error || readError ? apiErrorMessage(mutation.error ?? readError) : undefined,
	};
}

/**
 * The named skills this session's provider will accept.
 *
 * Read from the live conversation for the same reason the model catalog is: skills
 * come from the user's own agent config and from the repo's own files, so a list AO
 * held would offer commands that no longer exist and hide ones just written.
 *
 * An empty list is a real answer and the composer depends on being able to tell it
 * from a failure — with no skills, `/` has to stay an ordinary character rather than
 * opening an empty menu.
 *
 * The live list can only be read from a running controller, which a chat waking
 * from sleep, starting, or reattaching does not have yet; and an ACP agent
 * publishes it a few seconds after it starts. Until the live answer is in,
 * `remembered` (the list this agent last reported in this project) stands in, so
 * `/` opens at once instead of waiting on the agent. `loading` says a live list is
 * still on its way and nothing stands in for it.
 */
export function useConversationSkills(
	sessionId: string | undefined,
	enabled: boolean,
	hostId?: string,
	remembered: ChatSkill[] = NO_SKILLS,
) {
	// When this controller first answered with an empty list: see EMPTY_SKILLS_GRACE_MS.
	// Kept as state for render and mirrored in a ref for `refetchInterval`, which
	// runs outside render. Both are written only in the effect below.
	const [emptySince, setEmptySince] = useState<number | undefined>(undefined);
	const firstEmptyAt = useRef<number | undefined>(undefined);
	// When the current controller became readable. A cached empty answer from an
	// earlier one must not count toward this one's grace period.
	const enabledAt = useRef<number | undefined>(undefined);
	// Typed explicitly: `refetchInterval` reads the data, which leaves inference circular.
	const query = useQuery<ChatSkill[]>({
		queryKey: conversationSkillsQueryKey(sessionId ?? "", hostId),
		enabled: Boolean(sessionId) && enabled,
		// ACP agents publish this catalog asynchronously and may replace it later.
		// Polling also keeps Codex project skills current without introducing a
		// second renderer event channel solely for ephemeral provider metadata. The
		// catalog can be large and changes rarely, so it intentionally refreshes much
		// less often than conversation state.
		staleTime: SKILLS_POLL_INTERVAL_MS,
		gcTime: SKILLS_CACHE_MS,
		// The catalog is only served once a live controller owns the session; before
		// then the daemon answers 409 CHAT_CONTROLLER_NOT_READY. A cached "ready"
		// snapshot can outlive the controller (a restart or interface switch), so a
		// mounted query keeps `enabled` true and would re-request the catalog on every
		// interval, turning one readiness conflict into a steady 409 stream. Stop the
		// poll while that conflict stands; readiness returning re-enables the query
		// (the controller-gated `enabled`) or invalidates it, which refetches once and
		// resumes polling on success.
		refetchInterval: (query) => {
			if (apiErrorCode(query.state.error) === "CHAT_CONTROLLER_NOT_READY") return false;
			if (query.state.data?.length === 0 && !emptySkillsSettled(firstEmptyAt.current, query.state.dataUpdatedAt)) {
				return EMPTY_SKILLS_RECHECK_MS;
			}
			return SKILLS_POLL_INTERVAL_MS;
		},
		retry: false,
		queryFn: async ({ signal }) => {
			const { data, error } = await clientForSessionHost(hostId).GET(
				"/api/v1/sessions/{sessionId}/conversation/skills",
				{
					params: { path: { sessionId: sessionId as string } },
					signal: AbortSignal.any([signal, AbortSignal.timeout(SKILLS_REQUEST_TIMEOUT_MS)]),
				},
			);
			if (error) throw error;
			return (data?.skills ?? []) as ChatSkill[];
		},
	});
	const live = query.data;
	const updatedAt = query.dataUpdatedAt;
	// Restarted on every new controller: `enabled` drops while it starts.
	useEffect(() => {
		enabledAt.current = enabled ? Date.now() : undefined;
	}, [enabled]);
	useEffect(() => {
		const since = enabledAt.current;
		const next = !enabled || !live || live.length > 0
			? undefined
			: firstEmptyAt.current ?? (since !== undefined && updatedAt >= since ? updatedAt : undefined);
		firstEmptyAt.current = next;
		setEmptySince(next);
	}, [enabled, live, updatedAt]);
	const settled = live !== undefined && (live.length > 0 || (enabled && emptySkillsSettled(emptySince, updatedAt)));
	const standIn = !settled && remembered.length > 0;
	const skills = live?.length ? live : standIn ? remembered : (live ?? NO_SKILLS);
	return {
		skills,
		/** True while `skills` is the remembered stand-in rather than the agent's own answer. */
		remembered: standIn && !live?.length,
		/**
		 * `skills` is the agent's own answer and is believed, empty included: the
		 * list to remember. An early empty answer or a stand-in is not.
		 */
		settled,
		loading: Boolean(sessionId) && enabled && !settled && skills.length === 0 && !query.error,
		isLoading: query.isLoading,
	};
}

/** An empty list is believed once it has held for the grace period. */
export function emptySkillsSettled(firstEmptyAt: number | undefined, updatedAt: number): boolean {
	return firstEmptyAt !== undefined && updatedAt - firstEmptyAt >= EMPTY_SKILLS_GRACE_MS;
}

const clientsWithoutPathsRoute = new WeakSet<object>();

export async function fetchWorkspaceFilePaths(sessionId: string, hostId?: string, signal?: AbortSignal) {
	const client = clientForSessionHost(hostId);
	if (!clientsWithoutPathsRoute.has(client)) {
		const result = await client.GET("/api/v1/sessions/{sessionId}/workspace/paths", { params: { path: { sessionId } }, signal });
		if (apiErrorCode(result.error) !== "ROUTE_NOT_FOUND") return result;
		clientsWithoutPathsRoute.add(client);
	}
	const files = await client.GET("/api/v1/sessions/{sessionId}/workspace/files", { params: { path: { sessionId } }, signal });
	return {
		...files,
		data: files.data && {
			sessionId: files.data.sessionId,
			paths: files.data.files.filter((file) => file.status !== "deleted").map((file) => file.path),
			truncated: files.data.truncated,
		},
	};
}

/**
 * Every path in the session worktree, for @-mention completion.
 *
 * The daemon already serves this list — tracked and untracked, non-ignored — so the
 * whole set is fetched once and filtered in the composer. That keeps a keystroke
 * from costing a round trip, which is what makes the menu feel like part of typing.
 * The endpoint caps itself, and `truncated` is respected rather than presented as a
 * complete list.
 */
export function useWorkspaceFilePaths(sessionId: string | undefined, enabled: boolean, hostId?: string) {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: hostId ? ["remote-workspace-file-paths", hostId, sessionId ?? ""] : ["workspace-file-paths", sessionId ?? ""],
		enabled: Boolean(sessionId) && enabled,
		// The agent edits files as it works, so this goes stale; refetched on demand
		// rather than polled, since a mention menu that is a minute out of date is
		// still useful and polling every session would not be.
		staleTime: 30 * 1000,
		// Local file changes arrive through the workspace event subscription below.
		// Remote sessions use their owning daemon instead of the local event stream.
		refetchInterval: (query) => hostId && !isMissingWorkspaceError(query.state.error) ? 30 * 1000 : false,
		retry: false,
		queryFn: async ({ signal }: { signal: AbortSignal }): Promise<{ paths: string[]; truncated: boolean }> => {
			const missing = knownMissingWorkspace(sessionId as string, hostId);
			if (missing) throw missing;
			const epoch = workspaceRecoveryEpoch(sessionId as string, hostId);
			const { data, error, response } = await fetchWorkspaceFilePaths(sessionId as string, hostId, signal);
			if (error) throw recordWorkspaceResult(sessionId as string, hostId, error, response, "Unable to load workspace files", epoch);
			return { paths: data?.paths ?? [], truncated: Boolean(data?.truncated) };
		},
	});
	useEffect(() => {
		if (!sessionId || !enabled || hostId) return;
		return subscribeWorkspaceFileChanges(sessionId, queryClient);
	}, [enabled, hostId, queryClient, sessionId]);
	return {
		paths: query.data?.paths ?? NO_FILE_PATHS,
		truncated: query.data?.truncated ?? false,
		isLoading: query.isLoading,
	};
}

/**
 * Write staged files into the session worktree.
 *
 * Returns the worktree-relative paths the agent can open. The composer names those
 * paths in the message it sends, which is how an image reaches an agent whose
 * conversation carries text: the same thing spawn does for the opening brief.
 */
export function useStageAttachments(sessionId: string | undefined, hostId?: string, archived = false, draft = false) {
	const queryClient = useQueryClient();
	return useCallback(
		async (attachments: OutgoingAttachment[], signal?: AbortSignal): Promise<string[]> => {
			if (!sessionId || attachments.length === 0) return [];
			if (archived) {
				const restores = queryClient.getMutationCache().findAll({ mutationKey: ["resume-agent", hostId ?? "local", sessionId], status: "pending" });
				await Promise.all(restores.map((restore) => restore.continue()));
				signal?.throwIfAborted();
			}
			// A file too large to inline is streamed from disk to this session's
			// daemon first, and the request names the upload.
			const wire = await toWireAttachments(attachments, hostId, signal);
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/attachments", {
				params: { path: { sessionId } },
				// The daemon names staged files itself; only the bytes go. A draft's
				// files are leased to it, so removing one later frees its storage.
				body: { attachments: wire, ...(draft ? { draft: true } : {}) },
			});
			if (error) throw error;
			return data?.paths ?? [];
		},
		[archived, draft, hostId, queryClient, sessionId],
	);
}

/** Releases staged paths a draft gave up and renews the ones it still holds. */
export type UpdateAttachmentLeases = (release: string[], renew?: string[]) => Promise<string[]>;

/**
 * Release and renew the leases of files staged for an unsent draft.
 *
 * Releasing is how a removed chip or a discarded draft frees its stored copies;
 * the daemon deletes a file only while no accepted message names it, so a
 * release that races a send cannot erase history. Renewing keeps a restored
 * draft's files from expiring and answers which of them are already gone.
 */
export function useAttachmentLeases(sessionId: string | undefined, hostId?: string): UpdateAttachmentLeases {
	return useCallback(
		async (release: string[], renew: string[] = []): Promise<string[]> => {
			if (!sessionId || release.length + renew.length === 0) return [];
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/attachments/leases", {
				params: { path: { sessionId } },
				body: { ...(release.length ? { release } : {}), ...(renew.length ? { renew } : {}) },
			});
			if (error) throw error;
			return data?.missing ?? [];
		},
		[hostId, sessionId],
	);
}

/* -------------------------------------------------------------------------- */

/**
 * Merge messages and activities into one ordered timeline.
 *
 * They are separate tables because they have different write patterns, but the
 * reader sees one sequence — which is why sequence is conversation-scoped rather
 * than per-table.
 */
export function toSnapshot(wire: WireSnapshot): ConversationSnapshot {
	const items: ConversationItem[] = [
		...(wire.messages ?? []).map(toMessage),
		...(wire.activities ?? []).map(toActivity),
	].sort((a, b) => a.sequence - b.sequence);

	return {
		continueTurnId: wire.continueTurnId,
		conversationId: wire.conversationId,
		supportsFileReferences: wire.supportsFileReferences,
		supportsSteerExcerpts: wire.supportsSteerExcerpts,
		sessionId: wire.sessionId,
		harness: wire.harness ?? "",
		mode: wire.mode as SessionMode,
		controller: { state: wire.controller as ControllerState },
		latestSequence: wire.latestSequence,
		oldestSequence: wire.oldestSequence ?? wire.latestSequence + 1,
		hasMoreBefore: wire.hasMoreBefore ?? false,
		nativeForkAvailableAfterSequence: wire.nativeForkAvailableAfterSequence ?? 0,
		settings: {
			model: wire.settings?.model || undefined,
			reasoningEffort: wire.settings?.reasoningEffort || undefined,
			approvalMode: (wire.settings?.approvalMode as ApprovalMode | undefined) || undefined,
			fastMode: wire.settings?.fastMode || undefined,
			planMode: wire.settings?.planMode || undefined,
			autoCompactWindow: wire.settings?.autoCompactWindow || undefined,
		},
		// Absent means the provider has not reported, which the meter renders as
		// nothing rather than as an empty bar.
		usage: wire.usage ? { ...wire.usage } : undefined,
		compactedAt: wire.compactedAt ?? undefined,
		title: wire.title || undefined,
		// What actually answered, as opposed to what was asked for. Kept separate from
		// `settings` all the way through, because collapsing them would lose exactly the
		// fact worth showing.
		modelReroute: wire.modelReroute
			? {
					fromModel: wire.modelReroute.fromModel || undefined,
					toModel: wire.modelReroute.toModel,
					reason: wire.modelReroute.reason || undefined,
					providerTurnId: wire.modelReroute.providerTurnId || undefined,
					at: wire.modelReroute.at,
				}
			: undefined,
		account: wire.account
			? {
					authMode: wire.account.authMode || undefined,
					planLabel: wire.account.planLabel || undefined,
					authenticationState: wire.account.authenticationState,
						authVerifiedAt: wire.account.authVerifiedAt ?? undefined,
						lastAuthFailureAt: wire.account.lastAuthFailureAt ?? undefined,
						lastAuthFailureReason: wire.account.lastAuthFailureReason || undefined,
						authFailureId: wire.account.authFailureId || undefined,
						reauthRequiredAt: wire.account.reauthRequiredAt ?? undefined,
					reauthReason: wire.account.reauthReason || undefined,
				}
			: undefined,
		// The provider's lifecycle view, kept apart from `controller` on purpose: they
		// answer different questions and routinely disagree.
		threadState: wire.threadState
			? {
					status: (wire.threadState.status as ThreadStatus | undefined) || undefined,
					waitingOn: wire.threadState.waitingOn?.length ? wire.threadState.waitingOn : undefined,
					archivedAt: wire.threadState.archivedAt ?? undefined,
					closedAt: wire.threadState.closedAt ?? undefined,
				}
			: undefined,
		mcpServers: wire.mcpServers?.length
			? wire.mcpServers.map(
					(server): McpServer => ({
						name: server.name,
						status: server.status as McpServer["status"],
						error: server.error || undefined,
						failureReason: server.failureReason || undefined,
						origin: server.origin || undefined,
					}),
				)
			: undefined,
		capabilities: wire.capabilities?.length ? wire.capabilities : undefined,
		activeBranchId: wire.activeBranchId || undefined,
		branchedFromEarlierMessage: wire.branchedFromEarlierMessage ?? undefined,
		openQuestions: wire.openQuestions?.length ? wire.openQuestions.map(toActivity) : undefined,
		batchedDeliveries: wire.batchedDeliveries?.length
			? wire.batchedDeliveries.map((delivery) => ({
					turnId: delivery.turnId,
					deliveredWithTurnId: delivery.deliveredWithTurnId,
					steerActivityId: delivery.steerActivityId || undefined,
				}))
			: undefined,
		branchMaterialization: wire.branchMaterialization
			? {
					strategy: wire.branchMaterialization.strategy,
					replayTruncated: wire.branchMaterialization.replayTruncated,
				}
			: undefined,
		branchPoints: (wire.branchPoints ?? []).map((point) => ({
			turnId: point.turnId,
			position: point.position,
			total: point.total,
			previousBranchId: point.previousBranchId || undefined,
			nextBranchId: point.nextBranchId || undefined,
		})),
		turns: (wire.turns ?? []).map((turn) => ({
			id: turn.id,
			state: turn.state as TurnState,
			switchTo: turn.switchTo,
			resetContext: turn.resetContext,
			providerTurnId: turn.providerTurnId,
			model: turn.model || undefined,
			reasoningEffort: turn.reasoningEffort || undefined,
			retryOfTurnId: turn.retryOfTurnId,
			// A message released from a held queue by a provider switch sorts after its "Switched" row.
			anchorSequence: turn.anchorSequence ?? undefined,
			hasRetryAttempt: turn.hasRetryAttempt,
			hasHumanPrompt: turn.hasHumanPrompt,
			hasEventPrompt: turn.hasEventPrompt,
			userPrompted: turn.userPrompted,
			errorMessage: turn.errorMessage,
			failureCode: turn.failureCode,
			usageLimit: turn.usageLimit ? {
				resetsAt: turn.usageLimit.resetsAt ?? undefined,
				autoResume: turn.usageLimit.autoResume,
				resumeError: turn.usageLimit.resumeError,
			} : undefined,
			requestedAt: turn.requestedAt,
			startedAt: turn.startedAt ?? undefined,
			completedAt: turn.completedAt ?? undefined,
			// Left undefined when the daemon reported none, so the surface can tell
			// "this turn changed nothing" from "this agent does not report diffs".
			diff: turn.diff
				? {
						files: (turn.diff.files ?? []).map((file) => ({
							path: file.path,
							additions: file.additions,
							deletions: file.deletions,
							status: file.status as DiffStatus,
							oldPath: file.oldPath || undefined,
							outsideWorkspace: file.outsideWorkspace || undefined,
						})),
						truncated: turn.diff.truncated,
					}
				: undefined,
			artifacts: turn.artifacts?.files?.length
				? turn.artifacts.files.map((file) => ({ path: file.path, status: file.status }))
				: undefined,
			// Current state of the turn rather than history: the provider re-sends the
			// whole plan on every revision and the daemon overwrites this, which is why
			// the surface reads it here instead of walking the timeline for plan rows.
			quickReplies: turn.quickReplies,
			plan: turn.plan
				? {
						explanation: turn.plan.explanation || undefined,
						steps: (turn.plan.steps ?? []).map(
							(step): PlanStep => ({
								text: step.text,
								status: step.status as PlanStepStatus,
								...(step.worked ? { worked: true } : {}),
							}),
						),
						spansTurns: turn.plan.spansTurns || undefined,
						superseded: turn.plan.superseded || undefined,
					}
				: undefined,
			rolledBack: turn.rolledBack ?? undefined,
		})),
		items,
	};
}

function applyQueuedTurnOrder(
	snapshot: ConversationSnapshot,
	fifoTurnIds: readonly string[],
): ConversationSnapshot {
	const queuedTurns = snapshot.turns.filter((turn) => turn.state === "queued");
	if (queuedTurns.length !== fifoTurnIds.length) return snapshot;

	const queuedById = new Map(queuedTurns.map((turn) => [turn.id, turn]));
	const requestedAts = [...queuedTurns]
		.sort((left, right) => left.requestedAt.localeCompare(right.requestedAt))
		.map((turn) => turn.requestedAt);
	const reorderedQueued = fifoTurnIds.flatMap((turnId, index) => {
		const turn = queuedById.get(turnId);
		return turn
			? [{ ...turn, requestedAt: requestedAts[index] ?? turn.requestedAt }]
			: [];
	});
	if (reorderedQueued.length !== queuedTurns.length) return snapshot;

	const queuedIds = new Set(fifoTurnIds);
	const otherTurns = snapshot.turns.filter((turn) => !queuedIds.has(turn.id));
	return {
		...snapshot,
		turns: [...otherTurns, ...reorderedQueued].sort((left, right) =>
			left.requestedAt.localeCompare(right.requestedAt),
		),
	};
}

function applyQueuedTurnOrderToPages(
	data: InfiniteData<ConversationSnapshot>,
	fifoTurnIds: readonly string[],
): InfiniteData<ConversationSnapshot> {
	if (data.pages.length === 0) return data;
	return {
		...data,
		pages: data.pages.map((page, index) =>
			index === 0 ? applyQueuedTurnOrder(page, fifoTurnIds) : page,
		),
	};
}

/** Every delivery the pages list, the last page's copy winning. */
function mergeBatchedDeliveries(pages: readonly ConversationSnapshot[]): ConversationSnapshot["batchedDeliveries"] {
	const deliveries = new Map(pages.flatMap((page) => page.batchedDeliveries ?? []).map((delivery) => [delivery.turnId, delivery]));
	return deliveries.size > 0 ? [...deliveries.values()] : undefined;
}

const olderAggregateCache = new WeakMap<ConversationSnapshot, { tailPages: ConversationSnapshot[]; merged: ConversationSnapshot }>();

function mergePagesList(pages: ConversationSnapshot[]): ConversationSnapshot {
	const live = pages[0]!;
	if (pages.length === 1) return live;
	const items = new Map<string, ConversationItem>();
	const turns = new Map<string, ConversationSnapshot["turns"][number]>();
	for (let i = pages.length - 1; i >= 0; i--) {
		const page = pages[i]!;
		for (const item of page.items) items.set(`${item.kind}:${item.id}`, item);
		for (const turn of page.turns) turns.set(turn.id, turn);
	}
	const oldest = pages[pages.length - 1] ?? live;
	return {
		...live,
		oldestSequence: oldest.oldestSequence,
		hasMoreBefore: oldest.hasMoreBefore,
		items: [...items.values()].sort((a, b) => a.sequence - b.sequence),
		turns: [...turns.values()].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)),
		// Oldest first, so the live page's copy wins.
		batchedDeliveries: mergeBatchedDeliveries([...pages].reverse()),
	};
}

function getOlderPagesAggregate(olderPages: ConversationSnapshot[]): ConversationSnapshot {
	if (olderPages.length === 1) return olderPages[0]!;
	const newestOlder = olderPages[0]!;
	const cached = olderAggregateCache.get(newestOlder);
	if (
		cached &&
		cached.tailPages.length === olderPages.length &&
		cached.tailPages.every((page, idx) => page === olderPages[idx])
	) {
		return cached.merged;
	}
	const merged = mergePagesList(olderPages);
	olderAggregateCache.set(newestOlder, { tailPages: olderPages, merged });
	return merged;
}

// Older pages retain identity across live updates. Index them once so each
// streaming refresh need not concatenate and rescan the entire transcript.
const settledHistory = new WeakMap<ConversationSnapshot, Set<string> | null>();

function tailCoversHistory(pages: ConversationSnapshot[], live: ConversationSnapshot, floor: number): boolean {
	if (pages.length === 1) return true;
	const older = getOlderPagesAggregate(pages.slice(1));
	let ids = settledHistory.get(older);
	if (ids === undefined) {
		ids = older.turns.some((turn) => turn.state === "running" || turn.state === "queued") ? null : new Set<string>();
		if (ids) {
			for (const item of older.items) {
				if (item.kind === "activity" && (item.status === "running" || item.status === "pending")) {
					ids = null;
					break;
				}
				if (item.turnId) ids.add(item.turnId);
			}
		}
		settledHistory.set(older, ids);
	}
	const newest = live.items.findLast((item) => item.turnId)?.turnId;
	if (ids && newest && !ids.has(newest) && (older.items.at(-1)?.sequence ?? -Infinity) < live.oldestSequence &&
		!live.turns.some((turn) => (turn.state === "queued" || turn.state === "running") && ids.has(turn.id))) {
		return floor >= live.oldestSequence - 1;
	}
	// Overlapping pages, cross-page turns and corrections need the merged view.
	return remoteConversationFloor(mergeConversationPages(pages) ?? live) >= live.oldestSequence - 1;
}

// A text delta leaves the turn arrays intact. Keep just the latest merge
// per older array so the selector can reuse both the order and the reference.
type PageTurns = ConversationSnapshot["turns"];
const turnMerges = new WeakMap<PageTurns, { live: PageTurns; merged: PageTurns }>();

function mergePageTurns(older: PageTurns, live: PageTurns): PageTurns {
	const cached = turnMerges.get(older);
	if (cached?.live === live) return cached.merged;
	const liveTurnIds = new Set(live.map((t) => t.id));
	const mergedTurns: ConversationSnapshot["turns"] = [];
	for (const turn of older) {
		if (!liveTurnIds.has(turn.id)) mergedTurns.push(turn);
	}
	for (const turn of live) mergedTurns.push(turn);
	let turnsSorted = true;
	for (let i = 1; i < mergedTurns.length; i++) {
		if (mergedTurns[i - 1]!.requestedAt.localeCompare(mergedTurns[i]!.requestedAt) > 0) {
			turnsSorted = false;
			break;
		}
	}
	if (!turnsSorted) mergedTurns.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
	turnMerges.set(older, { live, merged: mergedTurns });
	return mergedTurns;
}

/** Merge the newest live page with any older pages loaded on demand. */
export function mergeConversationPages(pages: ConversationSnapshot[]): ConversationSnapshot | undefined {
	const live = pages[0];
	if (!live) return undefined;
	if (pages.length === 1) return live;

	const older = getOlderPagesAggregate(pages.slice(1));
	// Fast path: older aggregate ends strictly before live page starts and neither carries batched deliveries.
	const olderLast = older.items.length > 0 ? older.items[older.items.length - 1]!.sequence : -Infinity;
	const liveFirst = live.items.length > 0 ? live.items[0]!.sequence : Infinity;
	if (olderLast < liveFirst && !older.batchedDeliveries?.length && !live.batchedDeliveries?.length) {
		return {
			...live,
			oldestSequence: older.oldestSequence,
			hasMoreBefore: older.hasMoreBefore,
			items: [...older.items, ...live.items],
			turns: mergePageTurns(older.turns, live.turns),
			batchedDeliveries: undefined,
		};
	}
	return mergePagesList([live, older]);
}

const TERMINAL_DELIVERY = /^\s*<ao-(session|report)-delivery id="[^"]*">\n([\s\S]*)\n<\/ao-\1-delivery>\s*$/;

/** A terminal's agent records what Orchestrator sent it inside a delivery tag; Chat shows it as its own deliveries. One sent from Chat has a client id and stays as written. */
function terminalDelivery(wire: WireMessage): Pick<ConversationMessage, "origin" | "text"> | undefined {
	const text = wire.role === "user" && wire.origin === "human" && !wire.clientMessageId ? TERMINAL_DELIVERY.exec(wire.text)?.[2] : undefined;
	return text === undefined ? undefined : { origin: "automation", text };
}

function toMessage(wire: WireMessage): ConversationMessage {
	return {
		kind: "message",
		id: wire.id,
		turnId: wire.turnId,
		sequence: wire.sequence,
		revision: wire.revision,
		role: wire.role as MessageRole,
		origin: wire.origin as MessageOrigin,
		text: wire.text,
		content: (wire.content ?? []).map((item) => ({
			type: item.type,
			mimeType: item.mimeType || undefined,
			uri: item.uri || undefined,
			name: item.name || undefined,
			text: item.text || undefined,
			comment: item.comment || undefined,
			fileReference: item.fileReference as ChatFileReference | undefined, annotationId: item.annotationId, annotationOrder: item.annotationOrder,
			sourceConversationId: item.sourceConversationId || undefined,
			sourceMessageId: item.sourceMessageId || undefined,
			sourceRevision: item.sourceRevision ?? undefined, snapshot: item.snapshot,
		})),
		editAvailable: wire.editAvailable ?? undefined,
		continuation: wire.continuation || undefined,
		authoredByUser: wire.authoredByUser || undefined,
		streaming: wire.streaming,
		senderSessionId: wire.senderSessionId,
		senderProjectId: wire.senderProjectId,
		senderDisplayName: wire.senderDisplayName,
		senderHost: wire.senderHost,
		clientMessageId: wire.clientMessageId,
		createdAt: wire.createdAt,
		...terminalDelivery(wire),
	};
}

function toActivity(wire: WireActivity): ConversationActivity {
	const detail = (wire.detail ?? {}) as Record<string, unknown>;
	return {
		kind: "activity",
		id: wire.id,
		turnId: wire.turnId,
		sequence: wire.sequence,
		revision: wire.revision,
		activityKind: wire.activityKind as ActivityKind,
		status: wire.status as ActivityStatus,
		summary: wire.summary,
		requestId: wire.requestId,
		providerItemId: wire.providerItemId,
		// The provider's own offered decisions, carried through the detail payload.
		// Rendering from this is what keeps the card from drawing a button the
		// provider will reject.
		decisions: readDecisions(detail),
		inputResponse: wire.activityKind === "user_input" ? readInputResponse(detail) : undefined,
		detail: detail as ConversationActivity["detail"],
		createdAt: wire.createdAt,
	};
}

function readInputResponse(detail: Record<string, unknown>): ConversationActivity["inputResponse"] {
	const action = detail.action;
	if (action !== "accept" && action !== "decline" && action !== "cancel") return undefined;
	const content = detail.content;
	return {
		action,
		content: isInputContent(content) ? content : undefined,
	};
}

function isInputContent(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readDecisions(detail: Record<string, unknown>): DecisionOption[] | undefined {
	const raw = detail.decisions;
	if (!Array.isArray(raw)) return undefined;
	const options: DecisionOption[] = [];
	for (const entry of raw) {
		if (entry && typeof entry === "object" && "id" in entry) {
			const option = entry as {
				id?: unknown;
				label?: unknown;
				kind?: unknown;
			};
			if (typeof option.id === "string" && option.id !== "") {
				const kind = isDecisionKind(option.kind) ? option.kind : undefined;
				options.push({
					id: option.id,
					label: typeof option.label === "string" && option.label ? option.label : option.id,
					kind,
				});
			}
		}
	}
	return options.length > 0 ? options : undefined;
}

function isDecisionKind(value: unknown): value is NonNullable<DecisionOption["kind"]> {
	return (
		value === "allow_once" ||
		value === "allow_always" ||
		value === "reject_once" ||
		value === "reject_always"
	);
}
