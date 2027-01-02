import { isExcerptSnapshot, isFlowchartOnlySnapshot, type ChatExcerptSnapshot } from "../../shared/chat-excerpt";
import type { ChatFileReference } from "../../shared/chat-file-reference";
import type { ApprovalMode, ConversationContentSummary } from "../types/conversation";
import type { ComposerMention } from "./cloud-mentions";
import { isCloudAttachmentReference } from "./cloud-attachment-reference";

/**
 * Renderer-owned, session-scoped Chat drafts.
 *
 * Electron pins this origin's storage beneath AO's userData directory, so a
 * synchronous localStorage write survives Chat surface teardown, renderer
 * reload, and a supported app restart without putting daemon state in the UI.
 * Attachment bytes are deliberately absent: a descriptor is written only after
 * the daemon has durably staged those bytes in the session worktree.
 */

export const CHAT_DRAFT_SCHEMA_VERSION = 3 as const;
const CHAT_DRAFT_SCOPE_SCHEMA_VERSION = 1 as const;

/**
 * One immutable AO session incarnation. Session ids are human-stable handles and
 * may be reused after authoritative deletion; createdAt (or another daemon-owned
 * UUID) is what prevents an old renderer draft from entering the replacement.
 */
export interface ChatDraftScope {
	sessionId: string;
	incarnation: string;
}

type ChatDraftScopeInput = string | ChatDraftScope;

/** The new chat page's composer draft; one per host, shared by every project on it. */
export function newChatDraftScope(hostId?: string): ChatDraftScope {
	const id = `new-chat:${hostId ?? "local"}`;
	return { sessionId: id, incarnation: id };
}

type ChatDraftScopeLease = {
	schemaVersion: typeof CHAT_DRAFT_SCOPE_SCHEMA_VERSION;
	sessionId: string;
	incarnation: string;
	state: "active" | "activating";
	previousIncarnation?: string;
};

export type ChatDraftScopeActivationResult =
	| { ok: true; replaced: boolean; previousIncarnation?: string }
	| { ok: false; reason: "obsolete" | "storage" };

export type ChatDraftScopeInspection =
	| { state: "active" | "needs-claim" | "needs-replacement" }
	| { state: "failed"; reason: "obsolete" | "storage" };

export interface ChatDraftAttachment {
	id: string;
	path: string;
	name: string;
	mimeType: string;
	bytes: number;
}

export interface ChatDraftInlineEdit {
	/** Changes whenever the inline edit changes. Used for accepted-edit CAS. */
	revision: string;
	turnId: string;
	text: string;
	content: ConversationContentSummary[];
}

export interface ChatDraftQueuedEdit {
	/** Original request mode, independent of current controller capabilities. */
	nativeImages?: boolean;
	/** Stable daemon receipt key for the exact pending save. */
	clientMessageId?: string;
	/** Stable for one editing attempt, including remounts and staged reads. */
	ownerId?: string;
	revision: string;
	turnId: string;
	text: string;
	/** Daemon message revision, held fixed across retries of this edit. */
	expectedRevision?: number;
	attachments?: ChatDraftRetainedAttachment[];
	stagedAttachments?: ChatDraftAttachment[];
	/** The daemon may have saved this exact edit before the response was lost. */
	saving?: boolean;
}

/** Server-owned content selected for retention; never stores attachment bytes. */
export interface ChatDraftRetainedAttachment {
	id: string;
	name: string;
	path?: string;
	contentIndex?: number;
	contentType?: string;
}

export type ChatDraftDeliveryState = "dispatching" | "accepted";

export interface CloudSwitchTarget {
	harness: string;
	approvalMode?: ApprovalMode;
	model?: string;
	effort?: string;
	mode?: "read-only" | "standard" | "trusted";
	transitionId?: string;
}

export interface CloudSwitchReceipt {
	target: CloudSwitchTarget;
	recovered: boolean;
	bind: (transitionId: string) => boolean;
}

export interface ChatComposerDelivery {
	cloudSwitch?: CloudSwitchTarget;
	resetContext?: boolean;
	/** Absent on legacy frozen receipts, which must keep their original prompt. */
	fileReferenceFormat?: "quoted-v1";
	/** Original request mode, kept across capability changes during recovery. */
	nativeImages?: boolean;
	kind: "send" | "steer";
	state: ChatDraftDeliveryState;
	/** Exact composer revision this delivery was created from. */
	revision: number;
	/** Stable daemon idempotency key. Reused for every recovery attempt. */
	clientMessageId: string;
	/** Exact API text, including durable attachment path references. */
	requestText: string;
	/** Sent draft, separate from the editable next draft during optimistic delivery. */
	draft?: { text: string; attachments: ChatDraftAttachment[] };
	/** Exact verified transcript excerpts attached to this delivery. */
	excerpts?: ChatDraftExcerptReference[];
	fileReferences?: ChatFileReference[];
	/**
	 * The message's mention chips in order (a person named twice is there twice),
	 * so a refused send puts each chip back; sent beside its text, each person or
	 * team once, on every attempt.
	 */
	mentions?: ComposerMention[];
	/**
	 * Design canvas comments whose text is in requestText: marked sent once the
	 * message is accepted, even when a remounted composer recovers the delivery.
	 */
	canvasCommentIds?: string[];
}

export type ChatSteeringDelivery = ChatComposerDelivery & { sentAt: string };

export interface ChatDraftExcerptReference {
 snapshot?: ChatExcerptSnapshot;
	order?: number;
	id: string;
	conversationId: string;
	messageId: string;
	revision: number;
	text: string;
	comment?: string;
	role: "user" | "assistant";
}

export type ChatDraftAnnotation =
 | { kind: "chat"; reference: ChatDraftExcerptReference }
 | { kind: "file"; reference: ChatFileReference };

export function chatDraftAnnotations(composer: ChatSessionDraft["composer"]): ChatDraftAnnotation[] {
 const annotations: ChatDraftAnnotation[] = [
  ...(composer.excerpts ?? []).map(reference => ({ kind: "chat" as const, reference })),
  ...(composer.fileReferences ?? []).map(reference => ({ kind: "file" as const, reference })),
 ];
 return annotations.sort((a,b) => (a.reference.order ?? 0) - (b.reference.order ?? 0));
}

export interface ChatInlineEditDelivery {
	kind: "inline-edit";
	state: ChatDraftDeliveryState;
	/** Exact inline-edit revision this delivery was created from. */
	revision: string;
	clientMessageId: string;
	turnId: string;
	requestText: string;
}

export type ChatDraftInlineEditInput = Omit<ChatDraftInlineEdit, "revision">;

export type ElicitationDraftValue = string | number | boolean | string[];

export interface ChatElicitationDraft {
	requestId: string;
	values: Record<string, ElicitationDraftValue>;
	activeQuestion: number;
}

export interface ChatSessionDraft {
	schemaVersion: typeof CHAT_DRAFT_SCHEMA_VERSION;
	sessionId: string;
	incarnation: string;
	composer: {
		resetContext?: boolean;
		/** Changes whenever text or attachments change. Used for accepted-send CAS. */
		revision: number;
		text: string;
		attachments: ChatDraftAttachment[];
		excerpts?: ChatDraftExcerptReference[];
	fileReferences?: ChatFileReference[];
		/** Durable delivery journal. Present until acceptance is durably cleared. */
		delivery?: ChatComposerDelivery;
	};
	/**
	 * A send whose outcome is unknown and that nothing is sending now (an app
	 * restart or a lost answer). It sits beside the composer, always with its own
	 * `draft`, so the person can type while they retry it with the same id or
	 * discard it.
	 */
	unsent?: ChatComposerDelivery;
	/** Steers AO Cloud recorded and the agent has not answered: a refused one comes back to the draft. */
	steering?: ChatSteeringDelivery[];
	queuedEdit?: ChatDraftQueuedEdit;
	inlineEdit?: ChatDraftInlineEdit;
	/** Durable delivery journal for an inline branch edit. */
	inlineEditDelivery?: ChatInlineEditDelivery;
	/** Unsent form answers and step progress for pending agent questions, keyed by requestId. */
	elicitations?: Record<string, ChatElicitationDraft>;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type DraftWriteResult = { ok: true; draft: ChatSessionDraft } | { ok: false; draft: ChatSessionDraft };

export type DraftClearResult =
	| { ok: true; cleared: boolean; draft: ChatSessionDraft }
	| { ok: false; cleared: false; draft: ChatSessionDraft };

export type DraftDeliveryResult<Mutation> =
	| { ok: true; recovered: boolean; draft: ChatSessionDraft; mutation: Mutation }
	| { ok: false; recovered: boolean; draft: ChatSessionDraft; mutation?: Mutation };

export interface PrepareChatComposerDeliveryInput {
	cloudSwitch?: CloudSwitchTarget;
	resetContext?: boolean;
	nativeImages?: boolean;
	optimistic?: boolean;
	kind: ChatComposerDelivery["kind"];
	composerText: string;
	attachments: ChatDraftAttachment[];
	excerpts?: ChatDraftExcerptReference[];
	fileReferences?: ChatFileReference[];
	mentions?: ComposerMention[];
	canvasCommentIds?: string[];
	requestText: string;
	clientMessageId: string;
}

export interface PrepareChatInlineEditDeliveryInput extends ChatDraftInlineEditInput {
	clientMessageId: string;
}

export type ChatDraftMutationToken = symbol;

export interface ChatDraftMutationSnapshot<Revision> {
	pending: boolean;
	accepted?: {
		sequence: number;
		revision: Revision;
		result: DraftClearResult;
	};
}

type DraftMutationKind = "composer" | "inline-edit";

type ChatDraftRuntime = {
	sessionId: string;
	listeners: Set<() => void>;
	composerToken?: ChatDraftMutationToken;
	inlineEditToken?: ChatDraftMutationToken;
	composer: ChatDraftMutationSnapshot<number>;
	inlineEdit: ChatDraftMutationSnapshot<string>;
};

const EMPTY_COMPOSER_MUTATION: ChatDraftMutationSnapshot<number> = { pending: false };
const EMPTY_INLINE_EDIT_MUTATION: ChatDraftMutationSnapshot<string> = { pending: false };
const draftRuntimes = new Map<string, ChatDraftRuntime>();
let draftMutationSequence = 0;

function normalizeScope(scope: ChatDraftScopeInput): ChatDraftScope {
	return typeof scope === "string"
		? { sessionId: scope, incarnation: scope }
		: scope;
}

export function chatDraftScopeKey(scope: ChatDraftScopeInput): string {
	const identity = normalizeScope(scope);
	return JSON.stringify([identity.sessionId, identity.incarnation]);
}

export function chatQueuedAttachmentScopeKey(scope: ChatDraftScope, editorId: string): string {
	return JSON.stringify([scope.sessionId, scope.incarnation, `queue:${editorId}`]);
}

export function chatDraftScopeSessionId(key: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(key);
		return Array.isArray(parsed) &&
			(parsed.length === 2 || (parsed.length === 3 && typeof parsed[2] === "string" && parsed[2].startsWith("queue:"))) &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string"
			? parsed[0]
			: undefined;
	} catch {
		return undefined;
	}
}

function draftRuntimeKey(scope: ChatDraftScopeInput): string {
	return chatDraftScopeKey(scope);
}

function purgeDraftRuntimes(sessionId: string): void {
	for (const [key, runtime] of draftRuntimes) {
		if (runtime.sessionId !== sessionId) continue;
		runtime.composerToken = undefined;
		runtime.inlineEditToken = undefined;
		runtime.composer = EMPTY_COMPOSER_MUTATION;
		runtime.inlineEdit = EMPTY_INLINE_EDIT_MUTATION;
		draftRuntimes.delete(key);
	}
}

function draftRuntime(scope: ChatDraftScopeInput): ChatDraftRuntime {
	const identity = normalizeScope(scope);
	const key = draftRuntimeKey(identity);
	let runtime = draftRuntimes.get(key);
	if (!runtime) {
		runtime = {
			sessionId: identity.sessionId,
			listeners: new Set(),
			composer: EMPTY_COMPOSER_MUTATION,
			inlineEdit: EMPTY_INLINE_EDIT_MUTATION,
		};
		draftRuntimes.set(key, runtime);
	}
	return runtime;
}

function evictSettledDraftRuntime(key: string, runtime: ChatDraftRuntime): void {
	if (
		runtime.listeners.size > 0 ||
		runtime.composer.pending ||
		runtime.inlineEdit.pending ||
		runtime.composer.accepted ||
		runtime.inlineEdit.accepted ||
		draftRuntimes.get(key) !== runtime
	) return;
	draftRuntimes.delete(key);
}

function clearDraftMutationReceipt(
	runtime: ChatDraftRuntime,
	kind: DraftMutationKind,
	pending?: boolean,
): void {
	if (kind === "composer") {
		runtime.composer = { pending: pending ?? runtime.composer.pending };
		return;
	}
	runtime.inlineEdit = { pending: pending ?? runtime.inlineEdit.pending };
}

function emitDraftRuntime(runtime: ChatDraftRuntime): void {
	for (const listener of runtime.listeners) listener();
}

function emitComposerDraftChange(scope: ChatDraftScopeInput): void {
	const runtime = draftRuntime(scope);
	// useSyncExternalStore compares snapshots by identity. Excerpt changes can be
	// initiated from the transcript rather than the composer, so publish a fresh
	// snapshot even when no delivery mutation is pending.
	runtime.composer = { ...runtime.composer };
	emitDraftRuntime(runtime);
}

export function subscribeChatDraftRuntime(scope: ChatDraftScopeInput, listener: () => void): () => void {
	if (!normalizeScope(scope).sessionId) return () => undefined;
	const key = draftRuntimeKey(scope);
	const runtime = draftRuntime(scope);
	runtime.listeners.add(listener);
	return () => {
		runtime.listeners.delete(listener);
		evictSettledDraftRuntime(key, runtime);
	};
}

export function getChatComposerMutation(
	scope: ChatDraftScopeInput,
): ChatDraftMutationSnapshot<number> {
	const runtime = draftRuntimes.get(draftRuntimeKey(scope));
	if (!runtime) return EMPTY_COMPOSER_MUTATION;
	return runtime.composer;
}

/** Async preparation may outlive authoritative replacement of this session. */
export function isChatComposerMutationCurrent(
	scope: ChatDraftScopeInput,
	token: ChatDraftMutationToken,
): boolean {
	return draftRuntimes.get(draftRuntimeKey(scope))?.composerToken === token;
}

export function getChatInlineEditMutation(
	scope: ChatDraftScopeInput,
): ChatDraftMutationSnapshot<string> {
	const runtime = draftRuntimes.get(draftRuntimeKey(scope));
	if (!runtime) return EMPTY_INLINE_EDIT_MUTATION;
	return runtime.inlineEdit;
}

function beginDraftMutation(
	scope: ChatDraftScopeInput,
	kind: DraftMutationKind,
): ChatDraftMutationToken | undefined {
	if (!normalizeScope(scope).sessionId) return undefined;
	const runtime = draftRuntime(scope);
	if (kind === "composer") {
		if (runtime.composer.pending || runtime.composer.accepted) return undefined;
		const token = Symbol("chat-composer-mutation");
		runtime.composerToken = token;
		runtime.composer = { pending: true };
		emitDraftRuntime(runtime);
		return token;
	}
	if (runtime.inlineEdit.pending || runtime.inlineEdit.accepted) return undefined;
	const token = Symbol("chat-inline-edit-mutation");
	runtime.inlineEditToken = token;
	runtime.inlineEdit = { pending: true };
	emitDraftRuntime(runtime);
	return token;
}

export function beginChatComposerMutation(scope: ChatDraftScopeInput): ChatDraftMutationToken | undefined {
	return beginDraftMutation(scope, "composer");
}

export function beginChatInlineEditMutation(scope: ChatDraftScopeInput): ChatDraftMutationToken | undefined {
	return beginDraftMutation(scope, "inline-edit");
}

function cancelDraftMutation(
	scope: ChatDraftScopeInput,
	kind: DraftMutationKind,
	token: ChatDraftMutationToken,
): void {
	const key = draftRuntimeKey(scope);
	const runtime = draftRuntimes.get(key);
	if (!runtime) return;
	if (kind === "composer") {
		if (runtime.composerToken !== token) return;
		runtime.composerToken = undefined;
		clearDraftMutationReceipt(runtime, "composer", false);
	} else {
		if (runtime.inlineEditToken !== token) return;
		runtime.inlineEditToken = undefined;
		clearDraftMutationReceipt(runtime, "inline-edit", false);
	}
	emitDraftRuntime(runtime);
	evictSettledDraftRuntime(key, runtime);
}

export function cancelChatComposerMutation(
	scope: ChatDraftScopeInput,
	token: ChatDraftMutationToken,
): void {
	cancelDraftMutation(scope, "composer", token);
}

export function cancelChatInlineEditMutation(
	scope: ChatDraftScopeInput,
	token: ChatDraftMutationToken,
): void {
	cancelDraftMutation(scope, "inline-edit", token);
}

export function finishChatComposerMutation(
	scope: ChatDraftScopeInput,
	token: ChatDraftMutationToken,
	revision: number,
	result: DraftClearResult,
): void {
	const key = draftRuntimeKey(scope);
	const runtime = draftRuntimes.get(key);
	if (!runtime || runtime.composerToken !== token) return;
	runtime.composerToken = undefined;
	const sequence = ++draftMutationSequence;
	runtime.composer = {
		pending: false,
		accepted: { sequence, revision, result },
	};
	emitDraftRuntime(runtime);
	evictSettledDraftRuntime(key, runtime);
}

export function finishChatInlineEditMutation(
	scope: ChatDraftScopeInput,
	token: ChatDraftMutationToken,
	revision: string,
	result: DraftClearResult,
): void {
	const key = draftRuntimeKey(scope);
	const runtime = draftRuntimes.get(key);
	if (!runtime || runtime.inlineEditToken !== token) return;
	runtime.inlineEditToken = undefined;
	const sequence = ++draftMutationSequence;
	runtime.inlineEdit = {
		pending: false,
		accepted: { sequence, revision, result },
	};
	emitDraftRuntime(runtime);
	evictSettledDraftRuntime(key, runtime);
}

function acknowledgeDraftMutation(
	scope: ChatDraftScopeInput,
	kind: DraftMutationKind,
	sequence: number,
): void {
	const key = draftRuntimeKey(scope);
	const runtime = draftRuntimes.get(key);
	if (!runtime) return;
	if (kind === "composer") {
		if (runtime.composer.accepted?.sequence !== sequence) return;
		clearDraftMutationReceipt(runtime, "composer");
	} else {
		if (runtime.inlineEdit.accepted?.sequence !== sequence) return;
		clearDraftMutationReceipt(runtime, "inline-edit");
	}
	emitDraftRuntime(runtime);
	evictSettledDraftRuntime(key, runtime);
}

/**
 * Release a settled composer receipt only after a committed subscriber applied
 * it. No task duration or global pressure decides this lifetime. Each exact
 * session incarnation owns at most one composer and one inline-edit receipt;
 * acknowledgement, a superseding durable edit, or authoritative incarnation
 * cleanup retires them.
 */
export function acknowledgeChatComposerMutation(
	scope: ChatDraftScopeInput,
	sequence: number,
): void {
	acknowledgeDraftMutation(scope, "composer", sequence);
}

/** See acknowledgeChatComposerMutation. */
export function acknowledgeChatInlineEditMutation(
	scope: ChatDraftScopeInput,
	sequence: number,
): void {
	acknowledgeDraftMutation(scope, "inline-edit", sequence);
}

function invalidateAcceptedDraftMutation(scope: ChatDraftScopeInput, kind: DraftMutationKind): void {
	const key = draftRuntimeKey(scope);
	const runtime = draftRuntimes.get(key);
	if (!runtime) return;
	if (kind === "composer") {
		if (!runtime.composer.accepted) return;
		clearDraftMutationReceipt(runtime, "composer");
	} else {
		if (!runtime.inlineEdit.accepted) return;
		clearDraftMutationReceipt(runtime, "inline-edit");
	}
	emitDraftRuntime(runtime);
	evictSettledDraftRuntime(key, runtime);
}

function storageKey(sessionId: string): string {
	// The key remains stable across schema versions so a future decoder can find
	// and migrate the prior record rather than orphaning it under a v1-only key.
	return `ao.chat.draft:${encodeURIComponent(sessionId)}`;
}

function scopeLeaseStorageKey(sessionId: string): string {
	return `ao.chat.draft.active:${encodeURIComponent(sessionId)}`;
}

function isScopeLease(value: unknown, sessionId: string): value is ChatDraftScopeLease {
	if (!value || typeof value !== "object") return false;
	const lease = value as Partial<ChatDraftScopeLease>;
	return (
		lease.schemaVersion === CHAT_DRAFT_SCOPE_SCHEMA_VERSION &&
		lease.sessionId === sessionId &&
		typeof lease.incarnation === "string" &&
		lease.incarnation.length > 0 &&
		(lease.state === "active" || lease.state === "activating") &&
		(lease.previousIncarnation === undefined ||
			typeof lease.previousIncarnation === "string")
	);
}

type ScopeLeaseReadResult =
	| { ok: true; lease?: ChatDraftScopeLease }
	| { ok: false };

function readScopeLease(
	sessionId: string,
	storage: DraftStorage | undefined,
): ScopeLeaseReadResult {
	if (!sessionId || !storage) return { ok: false };
	let raw: string | null;
	try {
		raw = storage.getItem(scopeLeaseStorageKey(sessionId));
	} catch {
		return { ok: false };
	}
	if (raw === null) return { ok: true };
	try {
		const parsed: unknown = JSON.parse(raw);
		return isScopeLease(parsed, sessionId) ? { ok: true, lease: parsed } : { ok: false };
	} catch {
		return { ok: false };
	}
}

function storedDraftIncarnation(raw: string | null, sessionId: string): string | undefined {
	if (raw === null) return undefined;
	try {
		const parsed = JSON.parse(raw) as {
			sessionId?: unknown;
			incarnation?: unknown;
		};
		return parsed?.sessionId === sessionId && typeof parsed.incarnation === "string"
			? parsed.incarnation
			: undefined;
	} catch {
		return undefined;
	}
}

function isStrictlyNewerIncarnation(
	sessionId: string,
	candidate: string,
	current: string,
): boolean {
	if (candidate === current) return false;
	// The production incarnation is the daemon's createdAt. A legacy renderer used
	// the logical session id itself; an authoritative createdAt may replace that
	// sentinel, but the sentinel may never replace an already-dated incarnation.
	if (current === sessionId) return candidate !== sessionId;
	if (candidate === sessionId) return false;
	const candidateTime = Date.parse(candidate);
	const currentTime = Date.parse(current);
	return Number.isFinite(candidateTime) &&
		Number.isFinite(currentTime) &&
		candidateTime > currentTime;
}

function writeScopeLeaseProven(
	lease: ChatDraftScopeLease,
	storage: DraftStorage,
): boolean {
	const serialized = JSON.stringify(lease);
	try {
		storage.setItem(scopeLeaseStorageKey(lease.sessionId), serialized);
		return storage.getItem(scopeLeaseStorageKey(lease.sessionId)) === serialized;
	} catch {
		return false;
	}
}

function finishScopeActivation(
	scope: ChatDraftScope,
	lease: ChatDraftScopeLease,
	storage: DraftStorage,
): ChatDraftScopeActivationResult {
	const key = storageKey(scope.sessionId);
	try {
		storage.removeItem(key);
		if (storage.getItem(key) !== null) return { ok: false, reason: "storage" };
	} catch {
		return { ok: false, reason: "storage" };
	}
	purgeDraftRuntimes(scope.sessionId);
	const active: ChatDraftScopeLease = {
		schemaVersion: CHAT_DRAFT_SCOPE_SCHEMA_VERSION,
		sessionId: scope.sessionId,
		incarnation: scope.incarnation,
		state: "active",
	};
	if (!writeScopeLeaseProven(active, storage)) return { ok: false, reason: "storage" };
	return {
		ok: true,
		replaced: lease.previousIncarnation !== undefined,
		...(lease.previousIncarnation !== undefined
			? { previousIncarnation: lease.previousIncarnation }
			: {}),
	};
}

export function inspectChatDraftScope(
	scopeInput: ChatDraftScopeInput,
	storage: DraftStorage | undefined = rendererStorage(),
): ChatDraftScopeInspection {
	const scope = normalizeScope(scopeInput);
	if (!scope.sessionId || !scope.incarnation || !storage) {
		return { state: "failed", reason: "storage" };
	}
	const leaseRead = readScopeLease(scope.sessionId, storage);
	if (!leaseRead.ok) return { state: "failed", reason: "storage" };
	const lease = leaseRead.lease;
	if (lease?.incarnation === scope.incarnation) {
		return lease.state === "active" ? { state: "active" } : { state: "needs-replacement" };
	}
	let previousIncarnation = lease?.incarnation;
	if (!previousIncarnation) {
		let raw: string | null;
		try {
			raw = storage.getItem(storageKey(scope.sessionId));
		} catch {
			return { state: "failed", reason: "storage" };
		}
		previousIncarnation = storedDraftIncarnation(raw, scope.sessionId);
		if (!previousIncarnation || previousIncarnation === scope.incarnation) {
			return { state: "needs-claim" };
		}
	}
	if (!isStrictlyNewerIncarnation(scope.sessionId, scope.incarnation, previousIncarnation)) {
		return { state: "failed", reason: "obsolete" };
	}
	return { state: "needs-replacement" };
}

/**
 * Establish the one daemon-authoritative incarnation allowed to own a logical
 * session's renderer draft. Replacement is a monotonic, recoverable transition:
 * the successor blocks every predecessor first, then proves the old record is
 * gone, and only then becomes writable.
 */
export function activateChatDraftScope(
	scopeInput: ChatDraftScopeInput,
	storage: DraftStorage | undefined = rendererStorage(),
): ChatDraftScopeActivationResult {
	const scope = normalizeScope(scopeInput);
	if (!scope.sessionId || !scope.incarnation || !storage) {
		return { ok: false, reason: "storage" };
	}
	const leaseRead = readScopeLease(scope.sessionId, storage);
	if (!leaseRead.ok) return { ok: false, reason: "storage" };
	const lease = leaseRead.lease;
	if (lease?.incarnation === scope.incarnation) {
		if (lease.state === "active") return { ok: true, replaced: false };
		return finishScopeActivation(scope, lease, storage);
	}

	let previousIncarnation = lease?.incarnation;
	if (!previousIncarnation) {
		let raw: string | null;
		try {
			raw = storage.getItem(storageKey(scope.sessionId));
		} catch {
			return { ok: false, reason: "storage" };
		}
		previousIncarnation = storedDraftIncarnation(raw, scope.sessionId);
		if (!previousIncarnation || previousIncarnation === scope.incarnation) {
			const active: ChatDraftScopeLease = {
				schemaVersion: CHAT_DRAFT_SCOPE_SCHEMA_VERSION,
				sessionId: scope.sessionId,
				incarnation: scope.incarnation,
				state: "active",
			};
			return writeScopeLeaseProven(active, storage)
				? { ok: true, replaced: false }
				: { ok: false, reason: "storage" };
		}
	}
	if (!isStrictlyNewerIncarnation(scope.sessionId, scope.incarnation, previousIncarnation)) {
		return { ok: false, reason: "obsolete" };
	}
	const activating: ChatDraftScopeLease = {
		schemaVersion: CHAT_DRAFT_SCOPE_SCHEMA_VERSION,
		sessionId: scope.sessionId,
		incarnation: scope.incarnation,
		state: "activating",
		previousIncarnation,
	};
	if (!writeScopeLeaseProven(activating, storage)) {
		return { ok: false, reason: "storage" };
	}
	return finishScopeActivation(scope, activating, storage);
}

function rendererStorage(): DraftStorage | undefined {
	if (typeof window === "undefined") return undefined;
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

function emptyDraft(scope: ChatDraftScopeInput): ChatSessionDraft {
	const identity = normalizeScope(scope);
	return {
		schemaVersion: CHAT_DRAFT_SCHEMA_VERSION,
		sessionId: identity.sessionId,
		incarnation: identity.incarnation,
		composer: { revision: 0, text: "", attachments: [] },
	};
}

function isContentSummary(value: unknown): value is ConversationContentSummary {
	if (!value || typeof value !== "object") return false;
	const content = value as Partial<ConversationContentSummary>;
	return (
		typeof content.type === "string" &&
		(content.mimeType === undefined || typeof content.mimeType === "string") &&
		(content.uri === undefined || typeof content.uri === "string") &&
		(content.name === undefined || typeof content.name === "string")
	);
}

function isAttachment(value: unknown): value is ChatDraftAttachment {
	if (!value || typeof value !== "object") return false;
	const attachment = value as Partial<ChatDraftAttachment>;
	return (
		typeof attachment.id === "string" &&
		attachment.id.length > 0 &&
		typeof attachment.path === "string" &&
		(attachment.path === "" || attachment.path.startsWith(".ao/attachments/") ||
			isCloudAttachmentReference(attachment.path)) &&
		typeof attachment.name === "string" &&
		typeof attachment.mimeType === "string" &&
		typeof attachment.bytes === "number" &&
		Number.isFinite(attachment.bytes) &&
		attachment.bytes >= 0
	);
}

function isExcerptReference(value: unknown): value is ChatDraftExcerptReference {
	if (!value || typeof value !== "object") return false;
	const excerpt = value as Partial<ChatDraftExcerptReference>;
	return (
		typeof excerpt.id === "string" && excerpt.id.length > 0 &&
		typeof excerpt.conversationId === "string" && excerpt.conversationId.length > 0 &&
		typeof excerpt.messageId === "string" && excerpt.messageId.length > 0 &&
		typeof excerpt.revision === "number" && Number.isSafeInteger(excerpt.revision) && excerpt.revision >= 0 &&
		typeof excerpt.text === "string" && (excerpt.text.trim().length > 0 || isFlowchartOnlySnapshot(excerpt.snapshot)) &&
		(excerpt.snapshot === undefined || isExcerptSnapshot(excerpt.snapshot)) &&
		(excerpt.comment === undefined || typeof excerpt.comment === "string") &&
		(excerpt.role === "user" || excerpt.role === "assistant")
	);
}

function isInlineEdit(value: unknown): value is ChatDraftInlineEdit {
	if (!value || typeof value !== "object") return false;
	const edit = value as Partial<ChatDraftInlineEdit>;
	return (
		typeof edit.revision === "string" &&
		edit.revision.length > 0 &&
			typeof edit.turnId === "string" &&
			edit.turnId.length > 0 &&
			typeof edit.text === "string" &&
			Array.isArray(edit.content) &&
			edit.content.every(isContentSummary)
	);
}

function isDeliveryState(value: unknown): value is ChatDraftDeliveryState {
	return value === "dispatching" || value === "accepted";
}

function isComposerDelivery(value: unknown): value is ChatComposerDelivery {
	if (!value || typeof value !== "object") return false;
	const delivery = value as Partial<ChatComposerDelivery>;
	const target = delivery.cloudSwitch;
	if (target !== undefined && (!target || typeof target.harness !== "string" || !target.harness ||
		(target.model !== undefined && typeof target.model !== "string") ||
		(target.effort !== undefined && typeof target.effort !== "string") ||
		(target.approvalMode !== undefined && !["default", "accept-edits", "auto", "bypass-permissions"].includes(target.approvalMode)) ||
		(target.mode !== undefined && !["read-only", "standard", "trusted"].includes(target.mode)) ||
		(target.transitionId !== undefined && typeof target.transitionId !== "string"))) return false;
	return (
		(delivery.resetContext === undefined || typeof delivery.resetContext === "boolean") &&
		(delivery.kind === "send" || delivery.kind === "steer") &&
		isDeliveryState(delivery.state) &&
		typeof delivery.revision === "number" &&
		Number.isInteger(delivery.revision) &&
		delivery.revision >= 0 &&
		typeof delivery.clientMessageId === "string" &&
		delivery.clientMessageId.length > 0 &&
		typeof delivery.requestText === "string" &&
		(delivery.fileReferenceFormat === undefined || delivery.fileReferenceFormat === "quoted-v1") &&
		(delivery.fileReferences === undefined || (Array.isArray(delivery.fileReferences) && delivery.fileReferences.every(isFileReference))) &&
		(delivery.excerpts === undefined ||
			(Array.isArray(delivery.excerpts) && delivery.excerpts.every(isExcerptReference))) &&
		(delivery.mentions === undefined || (Array.isArray(delivery.mentions) && delivery.mentions.every(isMention))) &&
		(delivery.canvasCommentIds === undefined || (Array.isArray(delivery.canvasCommentIds) && delivery.canvasCommentIds.every((id) => typeof id === "string"))) &&
		(!("nativeImages" in delivery) || typeof delivery.nativeImages === "boolean") &&
		(delivery.draft === undefined || (delivery.draft !== null &&
			typeof delivery.draft === "object" &&
			typeof delivery.draft.text === "string" &&
			Array.isArray(delivery.draft.attachments) &&
			delivery.draft.attachments.every(isAttachment)))
	);
}

function isInlineEditDelivery(value: unknown): value is ChatInlineEditDelivery {
	if (!value || typeof value !== "object") return false;
	const delivery = value as Partial<ChatInlineEditDelivery>;
	return (
		delivery.kind === "inline-edit" &&
		isDeliveryState(delivery.state) &&
		typeof delivery.revision === "string" &&
		delivery.revision.length > 0 &&
		typeof delivery.clientMessageId === "string" &&
		delivery.clientMessageId.length > 0 &&
		typeof delivery.turnId === "string" &&
		delivery.turnId.length > 0 &&
		typeof delivery.requestText === "string"
	);
}

function draftEditRevision(): string {
	if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
	return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isMention(value: unknown): value is ComposerMention {
	if (!value || typeof value !== "object") return false;
	const mention = value as Partial<ComposerMention>;
	return (mention.kind === "person" || mention.kind === "team" || mention.kind === "bot") && typeof mention.id === "string" && typeof mention.name === "string";
}

function isFileReference(value: unknown): value is ChatFileReference {
 if (!value || typeof value !== "object") return false;
 const ref = value as ChatFileReference;
 return typeof ref.id === "string" && typeof ref.path === "string" && typeof ref.sessionId === "string" && Number.isSafeInteger(ref.order) &&
  Number.isSafeInteger(ref.line) && ref.line > 0 && Number.isSafeInteger(ref.endLine) && ref.endLine > 0 &&
  ["file", "old", "new"].includes(ref.side) && ["workspace", "pull_request", "artifact"].includes(ref.source?.kind) &&
  typeof ref.truncated === "boolean" && Array.isArray(ref.lines) && ref.lines.length > 0 && ref.lines.length <= 8000 &&
  ref.lines.every(row => row && typeof row.text === "string" && ["context", "add", "del"].includes(row.kind));
}

function isElicitationDraftValue(value: unknown): value is ElicitationDraftValue {
	return (
		typeof value === "string" ||
		(typeof value === "number" && Number.isFinite(value)) ||
		typeof value === "boolean" ||
		(Array.isArray(value) && value.every((item) => typeof item === "string"))
	);
}

function isElicitationDraft(value: unknown): value is ChatElicitationDraft {
	if (!value || typeof value !== "object") return false;
	const draft = value as Partial<ChatElicitationDraft>;
	if (typeof draft.requestId !== "string" || draft.requestId.length === 0) return false;
	if (!Number.isSafeInteger(draft.activeQuestion) || (draft.activeQuestion ?? -1) < 0) return false;
	if (!draft.values || typeof draft.values !== "object" || Array.isArray(draft.values)) return false;
	return Object.values(draft.values).every(isElicitationDraftValue);
}

function sanitizeElicitationDraft(entry: unknown): ChatElicitationDraft | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const draft = entry as Partial<ChatElicitationDraft>;
	if (typeof draft.requestId !== "string" || draft.requestId.length === 0) return undefined;
	if (typeof draft.activeQuestion !== "number" || !Number.isSafeInteger(draft.activeQuestion) || draft.activeQuestion < 0) return undefined;
	if (!draft.values || typeof draft.values !== "object" || Array.isArray(draft.values)) return undefined;
	const values = Object.fromEntries(
		Object.entries(draft.values).filter(([, value]) => isElicitationDraftValue(value)),
	);
	return { requestId: draft.requestId, values, activeQuestion: draft.activeQuestion };
}

function sanitizeElicitationDraftMap(value: unknown): Record<string, ChatElicitationDraft> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entries = Object.entries(value).flatMap(([key, entry]) => {
		if (key.length === 0) return [];
		const draft = sanitizeElicitationDraft(entry);
		return draft && draft.requestId === key ? [[key, draft] as const] : [];
	});
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function isElicitationDraftMap(value: unknown): value is Record<string, ChatElicitationDraft> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.entries(value).every(
		([key, entry]) => key.length > 0 && isElicitationDraft(entry) && entry.requestId === key,
	);
}

function isChatSessionDraft(value: unknown, scope: ChatDraftScope): value is ChatSessionDraft {
	if (!value || typeof value !== "object") return false;
	const draft = value as Partial<ChatSessionDraft>;
	const composer = draft.composer as Partial<ChatSessionDraft["composer"]> | undefined;
	return (
		draft.schemaVersion === CHAT_DRAFT_SCHEMA_VERSION &&
		draft.sessionId === scope.sessionId &&
		draft.incarnation === scope.incarnation &&
		Boolean(composer) &&
		typeof composer?.revision === "number" &&
		Number.isInteger(composer.revision) &&
		composer.revision >= 0 &&
		(composer.resetContext === undefined || typeof composer.resetContext === "boolean") &&
		typeof composer.text === "string" &&
		Array.isArray(composer.attachments) &&
		composer.attachments.every(isAttachment) &&
		(composer.excerpts === undefined ||
			(Array.isArray(composer.excerpts) && composer.excerpts.every(isExcerptReference))) &&
		(composer.fileReferences === undefined || (Array.isArray(composer.fileReferences) && composer.fileReferences.every(isFileReference))) &&
		(composer.delivery === undefined || isComposerDelivery(composer.delivery)) &&
		(draft.unsent === undefined || (isComposerDelivery(draft.unsent) &&
			draft.unsent.kind === "send" && draft.unsent.state === "dispatching" && draft.unsent.draft !== undefined)) &&
		(draft.steering === undefined || (Array.isArray(draft.steering) && draft.steering.every((steer) =>
			isComposerDelivery(steer) && steer.kind === "steer" && typeof steer.sentAt === "string"))) &&
		(draft.queuedEdit === undefined || (draft.queuedEdit !== null &&
			typeof draft.queuedEdit.revision === "string" && draft.queuedEdit.revision.length > 0 &&
			typeof draft.queuedEdit.turnId === "string" && draft.queuedEdit.turnId.length > 0 &&
			typeof draft.queuedEdit.text === "string" &&
			(draft.queuedEdit.nativeImages === undefined || typeof draft.queuedEdit.nativeImages === "boolean") &&
			(draft.queuedEdit.clientMessageId === undefined || typeof draft.queuedEdit.clientMessageId === "string") &&
			(draft.queuedEdit.ownerId === undefined || typeof draft.queuedEdit.ownerId === "string") &&
			(draft.queuedEdit.expectedRevision === undefined || (Number.isSafeInteger(draft.queuedEdit.expectedRevision) && draft.queuedEdit.expectedRevision >= 0)) &&
			(draft.queuedEdit.stagedAttachments === undefined || (Array.isArray(draft.queuedEdit.stagedAttachments) && draft.queuedEdit.stagedAttachments.every(isAttachment))) &&
			(draft.queuedEdit.attachments === undefined || (Array.isArray(draft.queuedEdit.attachments) && draft.queuedEdit.attachments.every((item) =>
				item !== null && typeof item === "object" && typeof item.id === "string" && typeof item.name === "string" &&
				(item.path === undefined || typeof item.path === "string") &&
				(item.contentIndex === undefined || (Number.isSafeInteger(item.contentIndex) && item.contentIndex >= 0)) &&
				(item.contentType === undefined || typeof item.contentType === "string")))) &&
			(draft.queuedEdit.saving === undefined || typeof draft.queuedEdit.saving === "boolean")
		)) &&
		(draft.inlineEdit === undefined || isInlineEdit(draft.inlineEdit)) &&
		(draft.inlineEditDelivery === undefined || isInlineEditDelivery(draft.inlineEditDelivery)) &&
		(draft.elicitations === undefined || isElicitationDraftMap(draft.elicitations))
	);
}

type DraftReadResult = { ok: true; draft: ChatSessionDraft } | { ok: false; draft: ChatSessionDraft };
type InternalDraftReadResult =
	| { ok: true; draft: ChatSessionDraft; leaseActive: boolean }
	| { ok: false; draft: ChatSessionDraft; leaseActive: false };

function loadChatSessionDraftInternal(
	scopeInput: ChatDraftScopeInput,
	storage: DraftStorage | undefined = rendererStorage(),
): InternalDraftReadResult {
	const scope = normalizeScope(scopeInput);
	const empty = emptyDraft(scope);
	if (!scope.sessionId || !scope.incarnation || !storage) return { ok: false, draft: empty, leaseActive: false };
	const leaseRead = readScopeLease(scope.sessionId, storage);
	if (!leaseRead.ok) return { ok: false, draft: empty, leaseActive: false };
	const leaseActive = Boolean(leaseRead.lease);
	if (
		leaseRead.lease &&
		(leaseRead.lease.incarnation !== scope.incarnation || leaseRead.lease.state !== "active")
	) {
		return { ok: false, draft: empty, leaseActive: false };
	}
	let raw: string | null;
	try {
		raw = storage.getItem(storageKey(scope.sessionId));
	} catch {
		return { ok: false, draft: empty, leaseActive: false };
	}
	if (!raw) return { ok: true, draft: empty, leaseActive };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// Corrupt renderer data is recoverable; the next proven write replaces it.
		return { ok: true, draft: empty, leaseActive };
	}
	if (
		parsed &&
		typeof parsed === "object" &&
		"sessionId" in parsed &&
		(parsed as { sessionId?: unknown }).sessionId === scope.sessionId &&
		"incarnation" in parsed &&
		(parsed as { incarnation?: unknown }).incarnation !== scope.incarnation
	) return { ok: false, draft: empty, leaseActive: false };
	if (parsed && typeof parsed === "object") {
		const normalized: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
		if (normalized.schemaVersion === 2) {
			normalized.schemaVersion = CHAT_DRAFT_SCHEMA_VERSION;
		}
		if (normalized.elicitations !== undefined) {
			const sanitized = sanitizeElicitationDraftMap(normalized.elicitations);
			if (sanitized) normalized.elicitations = sanitized;
			else delete normalized.elicitations;
		}
		parsed = normalized;
	}
	return {
		ok: true,
		draft: isChatSessionDraft(parsed, scope) ? parsed : empty,
		leaseActive,
	};
}

export function loadChatSessionDraft(
	scopeInput: ChatDraftScopeInput,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftReadResult {
	const loaded = loadChatSessionDraftInternal(scopeInput, storage);
	return loaded.ok ? { ok: true, draft: loaded.draft } : { ok: false, draft: loaded.draft };
}

/**
 * Every staged attachment path a saved draft still names: a send in flight, an
 * unsent message, a queued edit, and, when asked, the composer's own chips.
 * A file named here must not be released while the draft holds it.
 */
export function draftStagedPaths(draft: ChatSessionDraft, { composer }: { composer: boolean }): Set<string> {
	const paths = new Set<string>();
	const add = (attachments: readonly { path?: string }[] | undefined) => {
		for (const attachment of attachments ?? []) if (attachment.path) paths.add(attachment.path);
	};
	if (composer) add(draft.composer.attachments);
	add(draft.composer.delivery?.draft?.attachments);
	add(draft.unsent?.draft?.attachments);
	for (const steer of draft.steering ?? []) add(steer.draft?.attachments);
	add(draft.queuedEdit?.stagedAttachments);
	add(draft.queuedEdit?.attachments);
	return paths;
}

export function readChatSessionDraft(
	scope: ChatDraftScopeInput,
	storage: DraftStorage | undefined = rendererStorage(),
): ChatSessionDraft {
	return loadChatSessionDraft(scope, storage).draft;
}

function hasContent(draft: ChatSessionDraft): boolean {
	return (
		Boolean(draft.composer.resetContext) ||
		draft.composer.text !== "" ||
		draft.composer.attachments.length > 0 ||
		(draft.composer.excerpts?.length ?? 0) > 0 ||
		(draft.composer.fileReferences?.length ?? 0) > 0 ||
		Boolean(draft.composer.delivery) ||
		Boolean(draft.unsent) ||
		Boolean(draft.steering?.length) ||
		Boolean(draft.queuedEdit) ||
		Boolean(draft.inlineEdit) ||
		Boolean(draft.inlineEditDelivery) ||
		Boolean(draft.elicitations && Object.keys(draft.elicitations).length > 0)
	);
}

function claimOrProveDraftScope(
	draft: ChatSessionDraft,
	storage: DraftStorage,
): boolean {
	const leaseRead = readScopeLease(draft.sessionId, storage);
	if (!leaseRead.ok) return false;
	if (leaseRead.lease) {
		return (
			leaseRead.lease.state === "active" &&
			leaseRead.lease.incarnation === draft.incarnation
		);
	}
	let raw: string | null;
	try {
		raw = storage.getItem(storageKey(draft.sessionId));
	} catch {
		return false;
	}
	const existingIncarnation = storedDraftIncarnation(raw, draft.sessionId);
	if (existingIncarnation && existingIncarnation !== draft.incarnation) return false;
	return writeScopeLeaseProven(
		{
			schemaVersion: CHAT_DRAFT_SCOPE_SCHEMA_VERSION,
			sessionId: draft.sessionId,
			incarnation: draft.incarnation,
			state: "active",
		},
		storage,
	);
}

function persistDraft(draft: ChatSessionDraft, storage: DraftStorage | undefined, leaseVerified = false): DraftWriteResult {
	if (!draft.sessionId || !storage) return { ok: false, draft };
	if (!leaseVerified && !claimOrProveDraftScope(draft, storage)) return { ok: false, draft };
	try {
		if (hasContent(draft)) storage.setItem(storageKey(draft.sessionId), JSON.stringify(draft));
		else storage.removeItem(storageKey(draft.sessionId));
		return { ok: true, draft };
	} catch {
		return { ok: false, draft };
	}
}

/**
 * Persist and immediately read back the exact record. Dispatch callers use this
 * stronger boundary so a silent/no-op storage adapter cannot be mistaken for a
 * durable draft or idempotency key.
 */
function persistDraftProven(
	draft: ChatSessionDraft,
	storage: DraftStorage | undefined,
): DraftWriteResult {
	if (!draft.sessionId || !storage) return { ok: false, draft };
	if (!claimOrProveDraftScope(draft, storage)) return { ok: false, draft };
	const key = storageKey(draft.sessionId);
	try {
		if (hasContent(draft)) {
			const serialized = JSON.stringify(draft);
			storage.setItem(key, serialized);
			if (storage.getItem(key) !== serialized) return { ok: false, draft };
		} else {
			storage.removeItem(key);
			if (storage.getItem(key) !== null) return { ok: false, draft };
		}
		return { ok: true, draft };
	} catch {
		return { ok: false, draft };
	}
}

function attachmentsEqual(
	current: ChatDraftAttachment[],
	next: ChatDraftAttachment[],
): boolean {
	return (
		current.length === next.length &&
		current.every((attachment, index) => {
			const candidate = next[index];
			return (
				candidate !== undefined &&
				attachment.id === candidate.id &&
				attachment.path === candidate.path &&
				attachment.name === candidate.name &&
				attachment.mimeType === candidate.mimeType &&
				attachment.bytes === candidate.bytes
			);
		})
	);
}

/**
 * Atomically proves the exact composer snapshot and its stable delivery id
 * before the renderer is allowed to call the daemon.
 */
export function prepareChatComposerDelivery(
	scope: ChatDraftScopeInput,
	input: PrepareChatComposerDeliveryInput,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftDeliveryResult<ChatComposerDelivery> {
	const loaded = loadChatSessionDraft(scope, storage);
	if (!loaded.ok) return { ok: false, recovered: false, draft: loaded.draft };
	const existing = loaded.draft.composer.delivery;
	if (existing) {
		const proof = persistDraftProven(loaded.draft, storage);
		return proof.ok
			? { ok: true, recovered: true, draft: proof.draft, mutation: existing }
			: { ok: false, recovered: true, draft: loaded.draft };
	}
	const excerpts = input.excerpts ?? [];
	const fileReferences = input.fileReferences ?? [];
	const loadedExcerpts = loaded.draft.composer.excerpts ?? [];
	const loadedFileReferences = loaded.draft.composer.fileReferences ?? [];
	const excerptsEqual = (loadedExcerpts.length === 0 && excerpts.length === 0) ||
		(loadedExcerpts.length === excerpts.length && JSON.stringify(loadedExcerpts) === JSON.stringify(excerpts));
	const fileReferencesEqual = (loadedFileReferences.length === 0 && fileReferences.length === 0) ||
		(loadedFileReferences.length === fileReferences.length && JSON.stringify(loadedFileReferences) === JSON.stringify(fileReferences));
	const exact =
		loaded.draft.composer.text === input.composerText &&
		attachmentsEqual(loaded.draft.composer.attachments, input.attachments) &&
		excerptsEqual && fileReferencesEqual;
	const revision = exact
		? loaded.draft.composer.revision
		: loaded.draft.composer.revision + 1;
	const optimistic = input.optimistic && (Boolean(input.cloudSwitch) || (excerpts.length === 0 && fileReferences.length === 0));
	const mutation: ChatComposerDelivery = {
		...(input.cloudSwitch ? { cloudSwitch: input.cloudSwitch } : {}),
		...(input.resetContext ? { resetContext: true } : {}),
		fileReferenceFormat: "quoted-v1",
		...(input.nativeImages === undefined ? {} : { nativeImages: input.nativeImages }),
		kind: input.kind,
		state: "dispatching",
		revision,
		clientMessageId: input.clientMessageId,
		requestText: input.requestText,
		...(optimistic ? { draft: { text: input.composerText, attachments: input.attachments } } : {}),
		excerpts,
		fileReferences,
		...(input.mentions?.length ? { mentions: input.mentions } : {}),
		...(input.canvasCommentIds?.length ? { canvasCommentIds: input.canvasCommentIds } : {}),
	};
	const next: ChatSessionDraft = {
		...loaded.draft,
		composer: {
			...(!optimistic && input.resetContext ? { resetContext: true } : {}),
			revision: optimistic ? revision + 1 : revision,
			text: optimistic ? "" : input.composerText,
			attachments: optimistic ? [] : input.attachments,
			excerpts: optimistic ? [] : excerpts,
			fileReferences: optimistic ? [] : fileReferences,
			delivery: mutation,
		},
	};
	const result = persistDraftProven(next, storage);
	return result.ok
		? { ok: true, recovered: false, draft: result.draft, mutation }
		: { ok: false, recovered: false, draft: loaded.draft };
}

export function bindChatSwitchTransition(scope: ChatDraftScope, clientMessageId: string, transitionId: string): boolean {
	const storage = rendererStorage();
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.composer.delivery;
	if (!loaded.ok || delivery?.clientMessageId !== clientMessageId || delivery.state !== "dispatching" ||
		!delivery.cloudSwitch || delivery.cloudSwitch.transitionId) return false;
	delivery.cloudSwitch.transitionId = transitionId;
	return persistDraftProven(loaded.draft, storage).ok;
}

/** Persist the daemon's acceptance before attempting to remove the draft. */
export function markChatComposerDeliveryAccepted(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	revision: number,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.composer.delivery;
	if (
		!loaded.ok ||
		!delivery ||
		delivery.clientMessageId !== clientMessageId ||
		delivery.revision !== revision
	) {
		return { ok: false, draft: loaded.draft };
	}
	if (delivery.state === "accepted") return { ok: true, draft: loaded.draft };
	const result = persistDraftProven(
		{
			...loaded.draft,
			composer: {
				...loaded.draft.composer,
				delivery: { ...delivery, state: "accepted" },
			},
		},
		storage,
	);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

/** A steer that goes out as a message instead (its turn had ended): a retry resends it as one, with the same id. */
export function markChatComposerDeliveryAsSend(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.composer.delivery;
	if (!loaded.ok || !delivery || delivery.clientMessageId !== clientMessageId || delivery.state === "accepted") return { ok: false, draft: loaded.draft };
	if (delivery.kind === "send") return { ok: true, draft: loaded.draft };
	const result = persistDraftProven({ ...loaded.draft, composer: { ...loaded.draft.composer, delivery: { ...delivery, kind: "send" } } }, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

function restoredComposer(composer: ChatSessionDraft["composer"], delivery: ChatComposerDelivery): ChatSessionDraft["composer"] | undefined {
	if (delivery.draft && (composer.text || composer.attachments.length || composer.resetContext || composer.excerpts?.length || composer.fileReferences?.length)) return;
	return {
		...(delivery.resetContext ? { resetContext: true } : {}),
		revision: composer.revision + (delivery.draft ? 1 : 0),
		text: delivery.draft?.text ?? composer.text,
		attachments: delivery.draft?.attachments ?? composer.attachments,
		excerpts: delivery.draft ? delivery.excerpts : composer.excerpts,
		fileReferences: delivery.draft ? delivery.fileReferences : composer.fileReferences,
	};
}

/**
 * Restore a definitively refused draft, or keep its delivery beside newer input
 * for retry. Legacy sends and steers only lose their delivery journal.
 */
export function clearRejectedChatComposerDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	revision: number,
	storage: DraftStorage | undefined = rendererStorage(),
	switchFailed = false,
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.composer.delivery;
	if (
		!loaded.ok ||
		!delivery ||
		delivery.state !== "dispatching" ||
		delivery.clientMessageId !== clientMessageId ||
		delivery.revision !== revision
	) {
		return { ok: false, draft: loaded.draft };
	}
	const composer = restoredComposer(loaded.draft.composer, delivery);
	if (!composer) {
		if (!switchFailed || !delivery.cloudSwitch?.transitionId) return { ok: true, draft: loaded.draft };
		delete delivery.cloudSwitch.transitionId;
		return persistDraftProven(loaded.draft, storage);
	}
	const next = { ...loaded.draft, composer };
	const result = persistDraftProven(next, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

/**
 * Explicitly abandon a steer whose acceptance is unknowable. This is deliberately
 * separate from definitive refusal: the provider may already have received it.
 * Only the renderer journal is removed; text and staged descriptors remain so the
 * person can decide whether a later submit is worth the duplicate-delivery risk.
 */
export function clearUncertainChatComposerDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	revision: number,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.composer.delivery;
	if (
		!loaded.ok ||
		!delivery ||
		delivery.kind !== "steer" ||
		delivery.state !== "dispatching" ||
		delivery.clientMessageId !== clientMessageId ||
		delivery.revision !== revision
	) {
		return { ok: false, draft: loaded.draft };
	}
	const next: ChatSessionDraft = {
		...loaded.draft,
		composer: {
			revision: loaded.draft.composer.revision,
			text: loaded.draft.composer.text,
			attachments: loaded.draft.composer.attachments,
			excerpts: loaded.draft.composer.excerpts,
			fileReferences: loaded.draft.composer.fileReferences,
		},
	};
	const result = persistDraftProven(next, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

export function holdSteeringChatComposerDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.composer.delivery;
	if (!loaded.ok || delivery?.kind !== "steer" || delivery.clientMessageId !== clientMessageId) return { ok: false, draft: loaded.draft };
	const steering = [
		...(loaded.draft.steering ?? []).filter((steer) => steer.clientMessageId !== clientMessageId),
		{
			...delivery,
			draft: delivery.draft ?? { text: loaded.draft.composer.text, attachments: loaded.draft.composer.attachments },
			sentAt: new Date().toISOString(),
		},
	];
	const result = persistDraftProven({ ...loaded.draft, steering }, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

export function settleSteeringChatComposerDeliveries(
	scope: ChatDraftScopeInput,
	clientMessageIds: ReadonlySet<string>,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	if (!loaded.ok || !loaded.draft.steering?.some((steer) => clientMessageIds.has(steer.clientMessageId))) return loaded;
	const steering = loaded.draft.steering.filter((steer) => !clientMessageIds.has(steer.clientMessageId));
	const result = persistDraftProven(withSteering(loaded.draft, steering), storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

function withSteering(draft: ChatSessionDraft, steering: ChatSteeringDelivery[]): ChatSessionDraft {
	const next: ChatSessionDraft = { ...draft, steering };
	if (steering.length === 0) delete next.steering;
	return next;
}

/** The steer's own id is spent, so a retry goes with retryId. */
export function returnSteeredChatComposerDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	retryId: string,
	{ attachmentsPending = false, unsentReserved = false } = {},
	storage: DraftStorage | undefined = rendererStorage(),
): (DraftWriteResult & { ok: true; to: "composer" | "unsent"; delivery: ChatComposerDelivery }) | { ok: false; draft: ChatSessionDraft } {
	const loaded = loadChatSessionDraft(scope, storage);
	const refused = { ok: false as const, draft: loaded.draft };
	if (!loaded.ok) return refused;
	const { composer } = loaded.draft;
	const inComposer = composer.delivery?.kind === "steer" && composer.delivery.clientMessageId === clientMessageId;
	const delivery = inComposer ? composer.delivery : loaded.draft.steering?.find((steer) => steer.clientMessageId === clientMessageId);
	if (!delivery || (!inComposer && composer.delivery)) return refused;
	const { delivery: _spent, ...draft } = composer;
	const base = withSteering({ ...loaded.draft, composer: draft }, (loaded.draft.steering ?? []).filter((steer) => steer.clientMessageId !== clientMessageId));
	const text = delivery.draft?.text ?? composer.text;
	const attachments = delivery.draft?.attachments ?? composer.attachments;
	const free = !delivery.draft || (!attachmentsPending && composer.text === "" && composer.attachments.length === 0 &&
		!composer.resetContext && !composer.excerpts?.length && !composer.fileReferences?.length);
	if (!free && (loaded.draft.unsent || unsentReserved)) return refused;
	const unsent = { ...delivery, kind: "send" as const, state: "dispatching" as const, clientMessageId: retryId, draft: { text, attachments } };
	delete (unsent as Partial<ChatSteeringDelivery>).sentAt;
	const next: ChatSessionDraft = free
		? { ...base, composer: { ...draft, revision: composer.revision + 1, text, attachments } }
		: { ...base, unsent };
	const result = persistDraftProven(next, storage);
	return result.ok ? { ok: true, draft: result.draft, to: free ? "composer" : "unsent", delivery } : refused;
}

/**
 * Canvas comments a saved message carries, in the composer's delivery slot or
 * parked in the unsent strip: the composer never offers them for another
 * message, even after a reload forgets which ones it was holding.
 */
export function chatDraftCanvasCommentIds(scope: ChatDraftScopeInput, storage: DraftStorage | undefined = rendererStorage()): string[] {
	const draft = readChatSessionDraft(scope, storage);
	return [draft.composer.delivery, draft.unsent, ...(draft.steering ?? [])].flatMap((delivery) => delivery?.canvasCommentIds ?? []);
}

/**
 * Whether an unanswered delivery can wait in the unsent slot.
 */
export function isParkableChatComposerDelivery(delivery: ChatComposerDelivery | undefined): delivery is ChatComposerDelivery {
	return delivery?.kind === "send" && delivery.state === "dispatching" &&
		(Boolean(delivery.cloudSwitch && delivery.draft) || (!delivery.excerpts?.length && !delivery.fileReferences?.length));
}

/**
 * Move a send that nothing is sending (no live mutation) out of the composer into
 * `unsent`, so the composer is free again. A send prepared without its own copy of
 * the text takes the composer's text, attachments and references with it.
 */
export function parkChatComposerDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.composer.delivery;
	if (
		!loaded.ok ||
		getChatComposerMutation(scope).pending ||
		!isParkableChatComposerDelivery(delivery) ||
		delivery.clientMessageId !== clientMessageId ||
		// ponytail: one unsent slot; a second unanswered send stays in the composer until the first is resolved.
		loaded.draft.unsent
	) {
		return { ok: false, draft: loaded.draft };
	}
	const composer = loaded.draft.composer;
	const next: ChatSessionDraft = {
		...loaded.draft,
		unsent: { ...delivery, draft: delivery.draft ?? { text: composer.text, attachments: composer.attachments } },
		composer: delivery.draft
			? {
				...(composer.resetContext ? { resetContext: true } : {}),
				revision: composer.revision,
				text: composer.text,
				attachments: composer.attachments,
				excerpts: composer.excerpts,
				fileReferences: composer.fileReferences,
			}
			: { revision: composer.revision + 1, text: "", attachments: [], excerpts: [], fileReferences: [] },
	};
	const result = persistDraftProven(next, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

export function needsSwitchSelection(delivery: ChatComposerDelivery | undefined): boolean {
	return Boolean(delivery?.cloudSwitch && !delivery.cloudSwitch.transitionId);
}
export function reviveUnsentChatComposerDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const unsent = loaded.draft.unsent;
	if (
		!loaded.ok ||
		getChatComposerMutation(scope).pending ||
		!unsent ||
		unsent.clientMessageId !== clientMessageId ||
		loaded.draft.composer.delivery
	) {
		return { ok: false, draft: loaded.draft };
	}
	const composer = needsSwitchSelection(unsent)
		? restoredComposer(loaded.draft.composer, unsent)
		: { ...loaded.draft.composer, delivery: unsent };
	if (!composer) return { ok: false, draft: loaded.draft };
	const next = { ...loaded.draft, composer };
	delete next.unsent;
	const result = persistDraftProven(next, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

/** Drop the unsent message. If it did arrive, the chat already shows it. */
export function discardUnsentChatComposerDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	if (!loaded.ok || loaded.draft.unsent?.clientMessageId !== clientMessageId) {
		return { ok: false, draft: loaded.draft };
	}
	const next: ChatSessionDraft = { ...loaded.draft };
	delete next.unsent;
	const result = persistDraftProven(next, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

/** Undo a discard, unless another unsent message has taken the slot since. */
export function restoreUnsentChatComposerDelivery(
	scope: ChatDraftScopeInput,
	delivery: ChatComposerDelivery,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	if (
		!loaded.ok ||
		loaded.draft.unsent ||
		loaded.draft.composer.delivery?.clientMessageId === delivery.clientMessageId ||
		delivery.kind !== "send" ||
		!delivery.draft
	) {
		return { ok: false, draft: loaded.draft };
	}
	const result = persistDraftProven({ ...loaded.draft, unsent: { ...delivery, state: "dispatching" } }, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

/**
 * Atomically proves an inline edit and its stable branch-mutation id before
 * dispatch. A restored journal is returned unchanged for explicit safe retry.
 */
export function prepareChatInlineEditDelivery(
	scope: ChatDraftScopeInput,
	input: PrepareChatInlineEditDeliveryInput,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftDeliveryResult<ChatInlineEditDelivery> {
	const loaded = loadChatSessionDraft(scope, storage);
	if (!loaded.ok) return { ok: false, recovered: false, draft: loaded.draft };
	if (loaded.draft.inlineEditDelivery) {
		const proof = persistDraftProven(loaded.draft, storage);
		return proof.ok
			? {
					ok: true,
					recovered: true,
					draft: proof.draft,
					mutation: loaded.draft.inlineEditDelivery,
				}
			: { ok: false, recovered: true, draft: loaded.draft };
	}
	const current = loaded.draft.inlineEdit;
	const exact =
			current?.turnId === input.turnId &&
			current.text === input.text &&
			JSON.stringify(current.content) === JSON.stringify(input.content);
	const inlineEdit: ChatDraftInlineEdit = exact
		? current
		: {
					turnId: input.turnId,
					text: input.text,
					content: input.content,
					revision: draftEditRevision(),
			};
	const mutation: ChatInlineEditDelivery = {
		kind: "inline-edit",
		state: "dispatching",
		revision: inlineEdit.revision,
		clientMessageId: input.clientMessageId,
		turnId: input.turnId,
		requestText: input.text,
	};
	const next: ChatSessionDraft = {
		...loaded.draft,
		inlineEdit,
		inlineEditDelivery: mutation,
	};
	const result = persistDraftProven(next, storage);
	return result.ok
		? { ok: true, recovered: false, draft: result.draft, mutation }
		: { ok: false, recovered: false, draft: loaded.draft };
}

export function markChatInlineEditDeliveryAccepted(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	revision: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.inlineEditDelivery;
	if (
		!loaded.ok ||
		!delivery ||
		delivery.clientMessageId !== clientMessageId ||
		delivery.revision !== revision
	) {
		return { ok: false, draft: loaded.draft };
	}
	if (delivery.state === "accepted") return { ok: true, draft: loaded.draft };
	const result = persistDraftProven(
		{
			...loaded.draft,
			inlineEditDelivery: { ...delivery, state: "accepted" },
		},
		storage,
	);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

/** Remove only the journal for an edit the daemon durably proved it rejected. */
export function clearRejectedChatInlineEditDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	revision: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const delivery = loaded.draft.inlineEditDelivery;
	if (
		!loaded.ok ||
		!delivery ||
		delivery.state !== "dispatching" ||
		delivery.clientMessageId !== clientMessageId ||
		delivery.revision !== revision
	) {
		return { ok: false, draft: loaded.draft };
	}
	const next = { ...loaded.draft };
	delete next.inlineEditDelivery;
	const result = persistDraftProven(next, storage);
	return result.ok ? result : { ok: false, draft: loaded.draft };
}

/** Explicitly abandon an inline edit whose provider acceptance is unknowable. */
export function clearUncertainChatInlineEditDelivery(
	scope: ChatDraftScopeInput,
	clientMessageId: string,
	revision: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	return clearRejectedChatInlineEditDelivery(
		scope,
		clientMessageId,
		revision,
		storage,
	);
}

function mutateDraft(
	scope: ChatDraftScopeInput,
	mutate: (draft: ChatSessionDraft) => ChatSessionDraft,
	storage: DraftStorage | undefined,
	loaded: InternalDraftReadResult = loadChatSessionDraftInternal(scope, storage),
): DraftWriteResult {
	const next = mutate(loaded.draft);
	if (!loaded.ok) return { ok: false, draft: next };
	return persistDraft(next, storage, loaded.leaseActive);
}

export function writeChatComposerResetContext(scope: ChatDraftScopeInput, resetContext: boolean, storage: DraftStorage | undefined = rendererStorage()): DraftWriteResult {
	const loaded = loadChatSessionDraft(scope, storage);
	if (!loaded.ok) return { ok: false, draft: loaded.draft };
	const draft = loaded.draft;
	const result = persistDraftProven({
		...draft,
		composer: { ...draft.composer, resetContext, revision: draft.composer.revision + 1 },
	}, storage);
	if (result.ok) invalidateAcceptedDraftMutation(scope, "composer");
	return result;
}

export function writeChatComposerText(
	scope: ChatDraftScopeInput,
	text: string,
	storage: DraftStorage | undefined = rendererStorage(),
	expectedRevision?: number,
): DraftWriteResult {
	const loaded = loadChatSessionDraftInternal(scope, storage);
	// A delayed retry of a failed save must not overwrite a newer surface's draft.
	if (loaded.ok && expectedRevision !== undefined && loaded.draft.composer.revision !== expectedRevision) {
		return { ok: true, draft: loaded.draft };
	}
	if (loaded.ok && loaded.draft.composer.text === text) {
		return { ok: true, draft: loaded.draft };
	}
	const result = mutateDraft(
		scope,
		(draft) => ({
			...draft,
			composer: {
				...draft.composer,
				revision: draft.composer.revision + 1,
				text,
			},
		}),
		storage,
		loaded,
	);
	if (result.ok) invalidateAcceptedDraftMutation(scope, "composer");
	return result;
}

export function writeChatAttachments(
	scope: ChatDraftScopeInput,
	attachments: ChatDraftAttachment[],
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraftInternal(scope, storage);
	const current = loaded.draft;
	if (loaded.ok && attachmentsEqual(current.composer.attachments, attachments)) {
		return { ok: true, draft: current };
	}
	const result = mutateDraft(
		scope,
		(draft) => ({
			...draft,
			composer: {
				...draft.composer,
				revision: draft.composer.revision + 1,
				attachments,
			},
		}),
		storage,
		loaded,
	);
	if (result.ok) invalidateAcceptedDraftMutation(scope, "composer");
	return result;
}

export function writeChatExcerptReferences(
	scope: ChatDraftScopeInput,
	excerpts: ChatDraftExcerptReference[],
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraftInternal(scope, storage);
	if (loaded.ok && JSON.stringify(loaded.draft.composer.excerpts ?? []) === JSON.stringify(excerpts)) {
		return { ok: true, draft: loaded.draft };
	}
	const result = mutateDraft(
		scope,
		(draft) => ({
			...draft,
			composer: {
				...draft.composer,
				revision: draft.composer.delivery && !draft.composer.delivery.draft ? draft.composer.revision : draft.composer.revision + 1,
				excerpts,
			},
		}),
		storage,
		loaded,
	);
	if (result.ok) {
		invalidateAcceptedDraftMutation(scope, "composer");
		emitComposerDraftChange(scope);
	}
	return result;
}

export function writeChatFileReferences(
	scope: ChatDraftScopeInput,
	fileReferences: ChatFileReference[],
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const loaded = loadChatSessionDraftInternal(scope, storage);
	// Preparation owns an exact snapshot before asynchronous attachment reads.
	// Refuse a new selection rather than letting that snapshot overwrite it.
	if (getChatComposerMutation(scope).pending) return { ok: false, draft: loaded.draft };
	if (loaded.ok && JSON.stringify(loaded.draft.composer.fileReferences ?? []) === JSON.stringify(fileReferences)) {
		return { ok: true, draft: loaded.draft };
	}
	const result = mutateDraft(
		scope,
		(draft) => ({
			...draft,
			composer: {
				...draft.composer,
				revision: draft.composer.revision + 1,
				fileReferences,
			},
		}),
		storage,
		loaded,
	);
	if (result.ok) {
		invalidateAcceptedDraftMutation(scope, "composer");
		emitComposerDraftChange(scope);
	}
	return result;
}

/** Queue edits are independent from both the ordinary prompt and history edits. */
export function writeChatQueuedEdit(
	scope: ChatDraftScopeInput,
	edit: Omit<ChatDraftQueuedEdit, "revision"> | undefined,
	expectedRevision?: string,
	storage: DraftStorage | undefined = rendererStorage(),
	previousUnprovenWrite?: { revisions: (string | undefined)[] },
): DraftWriteResult & { attempted?: { revisions: (string | undefined)[] } } {
	const loaded = loadChatSessionDraft(scope, storage);
	if (!loaded.ok || (expectedRevision !== undefined && loaded.draft.queuedEdit?.revision !== expectedRevision &&
		(!previousUnprovenWrite || !previousUnprovenWrite.revisions.includes(loaded.draft.queuedEdit?.revision)))) {
		return { ok: false, draft: loaded.draft };
	}
	const next = { ...loaded.draft };
	if (edit) next.queuedEdit = { ...edit, revision: draftEditRevision() };
	else delete next.queuedEdit;
	const result = persistDraftProven(next, storage);
	// A write can commit before its readback fails. Permit a later attempt to
	// recognize only the loaded or attempted revision, never another editor's
	// changes. Retain both in case the write itself failed before changing storage.
	return { ...result, attempted: { revisions: [loaded.draft.queuedEdit?.revision, next.queuedEdit?.revision] } };
}

export function writeChatInlineEdit(
	scope: ChatDraftScopeInput,
	inlineEdit: ChatDraftInlineEditInput | undefined,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	const result = mutateDraft(
		scope,
		(draft) => {
			const next = { ...draft };
			if (inlineEdit) {
				next.inlineEdit = {
					...inlineEdit,
					revision: draftEditRevision(),
				};
			} else delete next.inlineEdit;
			return next;
		},
		storage,
	);
	if (result.ok) invalidateAcceptedDraftMutation(scope, "inline-edit");
	return result;
}

/**
 * Clear an edit accepted by the daemon only if no later renderer has changed it.
 * This protects a remounted editor from a stale request completing afterward.
 */
export function clearAcceptedChatInlineEdit(
	scope: ChatDraftScopeInput,
	acceptedRevision: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftClearResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const current = loaded.draft;
	if (!loaded.ok) return { ok: false, cleared: false, draft: current };
	if (!current.inlineEdit || current.inlineEdit.revision !== acceptedRevision) {
		if (current.inlineEditDelivery?.revision !== acceptedRevision) {
			return { ok: true, cleared: false, draft: current };
		}
		const next = { ...current };
		delete next.inlineEditDelivery;
		const result = persistDraftProven(next, storage);
		return result.ok
			? { ok: true, cleared: false, draft: result.draft }
			: { ok: false, cleared: false, draft: current };
	}
	const next = { ...current };
	delete next.inlineEdit;
	delete next.inlineEditDelivery;
	const result = persistDraftProven(next, storage);
	return result.ok
		? { ok: true, cleared: true, draft: result.draft }
		: { ok: false, cleared: false, draft: current };
}

/**
 * Clear the composer accepted by the daemon only if it is still the same
 * revision. A keystroke or attachment change that happened while send awaited
 * acceptance must remain both on screen and in durable storage.
 * Sent attachments belong to the accepted message, even if the next text is newer.
 */
export function clearAcceptedChatComposer(
	scope: ChatDraftScopeInput,
	acceptedRevision: number,
	storage: DraftStorage | undefined = rendererStorage(),
	acceptedAttachmentIds: readonly string[] = [],
): DraftClearResult {
	const loaded = loadChatSessionDraft(scope, storage);
	const current = loaded.draft;
	if (!loaded.ok) return { ok: false, cleared: false, draft: current };
	if (current.composer.delivery?.draft || current.composer.revision !== acceptedRevision) {
		if (current.composer.delivery?.revision !== acceptedRevision) {
			return { ok: true, cleared: false, draft: current };
		}
		const { delivery } = current.composer;
		const next: ChatSessionDraft = {
			...current,
			composer: {
				...(current.composer.resetContext ? { resetContext: true } : {}),
				revision: current.composer.revision,
				text: current.composer.text,
				attachments: delivery.draft
					? current.composer.attachments
					: current.composer.attachments.filter((attachment) => !acceptedAttachmentIds.includes(attachment.id)),
				excerpts: delivery.draft
					? current.composer.excerpts
					: current.composer.excerpts?.filter(ref => !delivery.excerpts?.some(sent => sent.id === ref.id && sent.comment === ref.comment)),
				fileReferences: delivery.draft
					? current.composer.fileReferences
					: current.composer.fileReferences?.filter(ref => !delivery.fileReferences?.some(sent => sent.id === ref.id)),
			},
		};
		const result = persistDraftProven(next, storage);
		return result.ok
			? {
				ok: true,
				cleared: Boolean(current.composer.delivery.draft) && next.composer.text === "" && next.composer.attachments.length === 0,
				draft: result.draft,
			}
			: { ok: false, cleared: false, draft: current };
	}
	const sent = current.composer.delivery;
	const next: ChatSessionDraft = {
		...current,
		composer: {
			revision: current.composer.revision + 1,
			text: "",
			attachments: [],
			excerpts: sent ? current.composer.excerpts?.filter(ref => !sent.excerpts?.some(item => item.id === ref.id && item.comment === ref.comment)) ?? [] : [],
			fileReferences: [],
		},
	};
	const result = persistDraftProven(next, storage);
	return result.ok
		? { ok: true, cleared: true, draft: result.draft }
		: { ok: false, cleared: false, draft: current };
}

export function readChatElicitationDraft(
	scope: ChatDraftScopeInput,
	requestId: string,
	storage: DraftStorage | undefined = rendererStorage(),
): ChatElicitationDraft | undefined {
	if (!requestId) return undefined;
	return readChatSessionDraft(scope, storage).elicitations?.[requestId];
}

export function writeChatElicitationDraft(
	scope: ChatDraftScopeInput,
	elicitation: ChatElicitationDraft,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftWriteResult {
	return mutateDraft(
		scope,
		(draft) => ({
			...draft,
			elicitations: {
				...draft.elicitations,
				[elicitation.requestId]: elicitation,
			},
		}),
		storage,
	);
}

export function clearChatElicitationDraft(
	scope: ChatDraftScopeInput,
	requestId: string,
	storage: DraftStorage | undefined = rendererStorage(),
): DraftClearResult {
	if (!requestId) return { ok: true, cleared: false, draft: readChatSessionDraft(scope, storage) };
	const loaded = loadChatSessionDraft(scope, storage);
	if (!loaded.ok) return { ok: false, cleared: false, draft: loaded.draft };
	if (!loaded.draft.elicitations?.[requestId]) {
		return { ok: true, cleared: false, draft: loaded.draft };
	}
	const nextElicitations = { ...loaded.draft.elicitations };
	delete nextElicitations[requestId];
	const next = { ...loaded.draft };
	if (Object.keys(nextElicitations).length > 0) next.elicitations = nextElicitations;
	else delete next.elicitations;
	const result = persistDraft(next, storage);
	return result.ok
		? { ok: true, cleared: true, draft: result.draft }
		: { ok: false, cleared: false, draft: loaded.draft };
}
