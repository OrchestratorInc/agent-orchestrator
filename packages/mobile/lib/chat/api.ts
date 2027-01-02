import type { BotMention } from "./botMentions";
import { fetch as expoFetch } from "expo/fetch";
import { ApiError, ATTACHMENT_REQUEST_TIMEOUT_MS, apiRequest, type RequestLaneOptions, SESSION_SWITCH_TIMEOUT_MS } from "../api";
import { authHeaders, httpBase, type ServerConfig } from "../config";
import { resolveDefaultChoices } from "./turnSettingsModel";
import type {
	ApprovalMode,
	ChatConfigOption,
	ChatExcerpt,
	ChatImage,
	ChatModel,
	ChatResource,
	ChatSkill,
	ConversationItem,
	TurnSettings,
} from "./types";
import { parseSseFrame, readSseFrameData, readSseFrameHead, takeSseFrames, type ConversationEvent } from "./sse";
import type { ChatRowsReady, ConversationRowsFrame } from "./chatRows";
import { mergeConversationPages, type ConversationPage } from "./snapshot";
import { toSnapshot, type WireSnapshot } from "./wire";
import type { ConversationTailEcho, ConversationTailRequest } from "./conversationTail";

export { parseSseFrame } from "./sse";
export type { ConversationEvent } from "./sse";
export { mergeConversationPages } from "./snapshot";
export type { ConversationPage } from "./snapshot";

const API = "/api/v1";
export const CHAT_INITIAL_PAGE_SIZE = 50;
export const CHAT_HISTORY_PAGE_SIZE = 200;

export type SessionInterfaceTransition = {
	id: string;
	sessionId: string;
	sourceMode: "chat" | "tui";
	targetMode: "chat" | "tui";
	policy: "drain" | "interrupt";
	/** Set when the transition moves the session to another subscription account. */
	sourceAccountId?: string;
	targetAccountId?: string;
	/** Set (by Cloud) when the transition switches the session's agent; absent on a switch of interface only. */
	sourceHarness?: string;
	targetHarness?: string;
	sourceModel?: string;
	targetModel?: string;
	targetReasoningEffort?: string;
	phase:
		| "requested"
		| "preflighting"
		| "draining"
		| "source_stopping"
		| "source_stopped"
		| "target_starting"
		| "activating"
		| "completed"
		| "failed"
		| "cancelled"
		| "recovery_required";
	errorCode?: string;
	errorDetail?: string;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
	noticeAcknowledgedAt?: string;
};

export type SessionInterfaceTransitionStatus = {
	supported: boolean;
	targetMode: "chat" | "tui";
	reasonCode?: string;
	reason?: string;
	transition?: SessionInterfaceTransition;
};

export async function getSessionInterfaceTransition(
	cfg: ServerConfig,
	sessionId: string,
): Promise<SessionInterfaceTransitionStatus> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/interface-transition`);
	return (await res.json()) as SessionInterfaceTransitionStatus;
}

export async function startSessionInterfaceTransition(
	cfg: ServerConfig,
	sessionId: string,
	targetMode: "chat" | "tui",
	policy: "drain" | "interrupt",
): Promise<SessionInterfaceTransition> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/interface-transition`, {
		method: "POST",
		body: JSON.stringify({ targetMode, policy }),
	}, SESSION_SWITCH_TIMEOUT_MS);
	const body = (await res.json()) as { transition: SessionInterfaceTransition };
	return body.transition;
}

export async function cancelSessionInterfaceTransition(
	cfg: ServerConfig,
	sessionId: string,
): Promise<void> {
	await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/interface-transition`, {
		method: "DELETE",
	});
}

export async function acknowledgeSessionInterfaceTransitionNotice(
	cfg: ServerConfig,
	sessionId: string,
	transitionId: string,
): Promise<SessionInterfaceTransition> {
	const res = await apiRequest(
		cfg,
		`${API}/sessions/${encodeURIComponent(sessionId)}/interface-transition/${encodeURIComponent(transitionId)}/notice-acknowledgement`,
		{ method: "PUT" },
	);
	const body = (await res.json()) as { transition: SessionInterfaceTransition };
	return body.transition;
}

export type SendMessageInput = { text: string; clientMessageId: string; attachments?: ChatImage[]; resources?: ChatResource[]; excerpts?: ChatExcerpt[]; botMentions?: BotMention[]; continuation?: boolean };
export type SendMessageResult = { turnId?: string; providerTurnId?: string; state?: string; duplicate: boolean };

export async function getConversationPage(
	cfg: ServerConfig,
	sessionId: string,
	beforeSequence?: number,
): Promise<ConversationPage> {
	const limit = beforeSequence === undefined ? CHAT_INITIAL_PAGE_SIZE : CHAT_HISTORY_PAGE_SIZE;
	const query = new URLSearchParams({ limit: String(limit) });
	if (beforeSequence !== undefined) query.set("beforeSequence", String(beforeSequence));
	const res = await apiRequest(
		cfg,
		`${API}/sessions/${encodeURIComponent(sessionId)}/conversation?${query.toString()}`,
	);
	return toSnapshot((await res.json()) as WireSnapshot);
}

export const CHAT_TAIL_LIMIT = CHAT_HISTORY_PAGE_SIZE;

export async function getConversationTailSince(
	cfg: ServerConfig,
	sessionId: string,
	request: ConversationTailRequest,
): Promise<{ page: ConversationPage; echo: ConversationTailEcho }> {
	const query = new URLSearchParams({ afterSequence: String(request.floor), limit: String(CHAT_TAIL_LIMIT) });
	if (request.settled) {
		query.set("settledThrough", String(request.settled.through));
		query.set("settledDigest", request.settled.digest);
	}
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/conversation?${query.toString()}`);
	const wire = (await res.json()) as WireSnapshot & ConversationTailEcho;
	const echo: ConversationTailEcho = {
		afterSequence: typeof wire.afterSequence === "number" && wire.afterSequence > 0 ? wire.afterSequence : undefined,
		settledThrough: typeof wire.settledThrough === "number" && wire.settledThrough > 0 ? wire.settledThrough : undefined,
	};
	return { page: toSnapshot(wire), echo };
}

/** The daemon's smallest command-output cap: only a tail's messages are read. */
const TAIL_OUTPUT_LIMIT = 64;

/** A few of a conversation's messages, without the output of the work between them. */
export async function getConversationTail(cfg: ServerConfig, sessionId: string, limit: number, beforeSequence?: number): Promise<ConversationPage> {
	const query = new URLSearchParams({ limit: String(limit), outputLimit: String(TAIL_OUTPUT_LIMIT) });
	if (beforeSequence !== undefined) query.set("beforeSequence", String(beforeSequence));
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/conversation?${query.toString()}`, undefined, undefined, { priority: "prefetch" });
	return toSnapshot((await res.json()) as WireSnapshot);
}

export async function getReviewerConversationPage(
	cfg: ServerConfig,
	reviewId: string,
	beforeSequence?: number,
): Promise<ConversationPage> {
	const limit = beforeSequence === undefined ? CHAT_INITIAL_PAGE_SIZE : CHAT_HISTORY_PAGE_SIZE;
	const query = new URLSearchParams({ limit: String(limit) });
	if (beforeSequence !== undefined) query.set("beforeSequence", String(beforeSequence));
	const res = await apiRequest(cfg, `${reviewConversationPath(reviewId)}?${query.toString()}`);
	const snapshot = toSnapshot((await res.json()) as WireSnapshot);
	return {
		...snapshot,
		capabilities: snapshot.capabilities?.filter((capability) =>
			capability !== "steer" && capability !== "rollback" && capability !== "config_options"),
	};
}

/** Probe before any quoted-send side effect, including attachment staging. */
export async function requireConversationExcerptSupport(cfg: ServerConfig, sessionId: string): Promise<void> {
	// Older daemons accept messages but silently ignore the excerpts field.
	const snapshot = await getConversationPage(cfg, sessionId);
	if (!snapshot.supportsExcerpts) {
		throw new Error("Update Orchestrator on this machine to send quoted responses. Your draft is saved.");
	}
}

export async function sendConversationMessage(
	cfg: ServerConfig,
	sessionId: string,
	input: SendMessageInput,
): Promise<SendMessageResult> {
	if (input.excerpts?.length) await requireConversationExcerptSupport(cfg, sessionId);
	const res = await apiRequest(cfg, conversationPath(sessionId, "/messages"), {
		method: "POST",
		headers: input.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
		body: JSON.stringify(input),
	}, ...uploadOptions(input.attachments));
	return (await res.json()) as SendMessageResult;
}

/**
 * Which agent the next message switches to, and on which model. `resumeTurnId`
 * names the usage-limited turn a Resume hands over: the daemon puts that request
 * in the switch's handoff note, which leaves a failed turn out otherwise.
 */
// `ultracode` stays on the phone: whether the switch asked for Ultracode, for a retry's completion.
export type ProviderSwitchInput = { targetHarness: string; model?: string; fastMode?: boolean; permissionMode?: ApprovalMode; resumeTurnId?: string; ultracode?: boolean };

/**
 * Switch the chat's agent and send the message to the new one, in one request
 * (desktop's send with a pending switch). The send's own id is the switch's
 * idempotency key, so a retried send cannot switch twice.
 */
export async function switchProviderAndSend(
	cfg: ServerConfig,
	sessionId: string,
	providerSwitch: ProviderSwitchInput,
	message: SendMessageInput,
): Promise<SendMessageResult> {
	if (message.excerpts?.length) await requireConversationExcerptSupport(cfg, sessionId);
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/provider-switch`, {
		method: "POST",
		headers: message.attachments?.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
		body: JSON.stringify({
			targetHarness: providerSwitch.targetHarness,
			...(providerSwitch.model ? { model: providerSwitch.model } : {}),
			...(providerSwitch.fastMode ? { fastMode: true } : {}),
			...(providerSwitch.permissionMode ? { permissionMode: providerSwitch.permissionMode } : {}),
			...(providerSwitch.resumeTurnId ? { resumeTurnId: providerSwitch.resumeTurnId } : {}),
			idempotencyKey: message.clientMessageId,
			message,
		}),
	}, ...uploadOptions(message.attachments));
	const data = (await res.json()) as { message?: SendMessageResult };
	return data.message ?? { duplicate: true };
}

/** Starts the agent's first-run chat check early, so a switch's send does not wait on it. */
export async function prewarmChatAgent(cfg: ServerConfig, agent: string): Promise<void> {
	await apiRequest(cfg, `${API}/agents/${encodeURIComponent(agent)}/chat/prewarm`, { method: "POST" }, undefined, { priority: "background" });
}

export async function sendReviewerConversationMessage(
	cfg: ServerConfig,
	reviewId: string,
	input: SendMessageInput,
): Promise<SendMessageResult> {
	const res = await apiRequest(cfg, reviewConversationPath(reviewId, "/messages"), {
		method: "POST",
		body: JSON.stringify(input),
	});
	return (await res.json()) as SendMessageResult;
}

/** Check an uncertain attachment send without re-sending a partial payload. */
export async function recoverSentConversationMessage(cfg: ServerConfig, sessionId: string, clientMessageId: string): Promise<void> {
	const res = await apiRequest(cfg, conversationPath(sessionId, "/steer-or-send"), {
		method: "POST",
		body: JSON.stringify({ clientMessageId, recoverOnly: true }),
	});
	const result = (await res.json()) as { outcome: "sent" | "steered" };
	if (result.outcome !== "sent") throw new Error("Could not confirm this message was delivered. Check history, then discard and reattach the files before sending again.");
}

/**
 * What the machine holds under a send's id: "received" (as a message or a
 * steer), "missing" when it has no receipt yet, and "unknown" when it cannot
 * say. A delayed request can still arrive after a miss. Retry under the same id.
 */
export async function conversationMessageStatus(cfg: ServerConfig, sessionId: string, clientMessageId: string): Promise<"received" | "missing" | "unknown"> {
	try {
		await apiRequest(cfg, conversationPath(sessionId, "/steer-or-send"), {
			method: "POST",
			body: JSON.stringify({ clientMessageId, recoverOnly: true }),
		});
		return "received";
	} catch (cause) {
		if (!(cause instanceof ApiError)) throw cause;
		if (cause.code === "CHAT_MESSAGE_NOT_RECEIVED") return "missing";
		if (cause.code === "CHAT_STEER_UNCERTAIN") return "unknown";
		throw cause;
	}
}

export async function steerConversation(cfg: ServerConfig, sessionId: string, text: string, clientMessageId: string) {
	const res = await apiRequest(cfg, conversationPath(sessionId, "/steer"), {
		method: "POST",
		body: JSON.stringify({ text, clientMessageId }),
	});
	return res.json();
}

/** Steers the running turn, or sends an ordinary message when it has ended: the daemon decides under one lock. */
export async function steerOrSendConversation(cfg: ServerConfig, sessionId: string, text: string, clientMessageId: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, "/steer-or-send"), {
		method: "POST",
		body: JSON.stringify({ text, clientMessageId }),
	});
}

export async function interruptConversation(cfg: ServerConfig, sessionId: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, "/interrupt"), { method: "POST" });
}

export async function interruptReviewerConversation(cfg: ServerConfig, reviewId: string): Promise<void> {
	await apiRequest(cfg, reviewConversationPath(reviewId, "/interrupt"), { method: "POST" });
}

export async function cancelQueuedConversationTurn(cfg: ServerConfig, sessionId: string, turnId: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, `/turns/${encodeURIComponent(turnId)}/cancel`), { method: "POST" });
}

export async function promoteQueuedConversationTurn(cfg: ServerConfig, sessionId: string, turnId: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, `/turns/${encodeURIComponent(turnId)}/steer`), { method: "POST" });
}

/** Tells the daemon whether this chat's composer holds unsent text. */
export async function reportComposerDraft(cfg: ServerConfig, sessionId: string, composerId: string, hasDraft: boolean): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, "/composer-draft"), { method: "PUT", body: JSON.stringify({ hasDraft, composerId }) }, undefined, { priority: "background" });
}

/** Sends a failed turn's prompt again, as a new turn. */
export async function retryConversationTurn(cfg: ServerConfig, sessionId: string, turnId: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, `/turns/${encodeURIComponent(turnId)}/retry`), { method: "POST" });
}

/** Asks the daemon to send a usage-limited prompt again at the reset, or stops it. */
export async function setConversationTurnAutoResume(cfg: ServerConfig, sessionId: string, turnId: string, enabled: boolean): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, `/turns/${encodeURIComponent(turnId)}/auto-resume`), {
		method: "PATCH",
		body: JSON.stringify({ enabled }),
	});
}

export async function compactConversation(cfg: ServerConfig, sessionId: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, "/compact"), { method: "POST" });
}

export async function resolveApproval(
	cfg: ServerConfig,
	sessionId: string,
	requestId: string,
	decisionId: string,
): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, `/approvals/${encodeURIComponent(requestId)}/resolve`), {
		method: "POST",
		body: JSON.stringify({ decisionId }),
	});
}

export async function resolveReviewerApproval(
	cfg: ServerConfig,
	reviewId: string,
	requestId: string,
	decisionId: string,
): Promise<void> {
	await apiRequest(cfg, reviewConversationPath(reviewId, `/approvals/${encodeURIComponent(requestId)}/resolve`), {
		method: "POST",
		body: JSON.stringify({ decisionId }),
	});
}

export async function resolveInput(
	cfg: ServerConfig,
	sessionId: string,
	requestId: string,
	action: "accept" | "decline" | "cancel",
	content?: Record<string, unknown>,
): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, `/inputs/${encodeURIComponent(requestId)}/resolve`), {
		method: "POST",
		body: JSON.stringify({ action, content }),
	});
}

export async function resolveReviewerInput(
	cfg: ServerConfig,
	reviewId: string,
	requestId: string,
	action: "accept" | "decline" | "cancel",
	content?: Record<string, unknown>,
): Promise<void> {
	await apiRequest(cfg, reviewConversationPath(reviewId, `/inputs/${encodeURIComponent(requestId)}/resolve`), {
		method: "POST",
		body: JSON.stringify({ action, content }),
	});
}

export async function rollbackConversation(cfg: ServerConfig, sessionId: string, turnId: string): Promise<number> {
	const res = await apiRequest(cfg, conversationPath(sessionId, `/turns/${encodeURIComponent(turnId)}/rollback`), {
		method: "POST",
	});
	const body = (await res.json()) as { turnsDiscarded?: number };
	return body.turnsDiscarded ?? 0;
}

/** Branches before an earlier human prompt and resends it with new text; the daemon keeps its attachments. */
export async function editConversationMessage(
	cfg: ServerConfig,
	sessionId: string,
	turnId: string,
	text: string,
	clientMessageId: string,
): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, `/turns/${encodeURIComponent(turnId)}/edit`), {
		method: "POST",
		body: JSON.stringify({ text, clientMessageId }),
	});
}

export async function setConversationTitle(cfg: ServerConfig, sessionId: string, title: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, "/title"), { method: "PUT", body: JSON.stringify({ title }) });
}

export async function getConversationModels(cfg: ServerConfig, sessionId: string): Promise<ChatModel[]> {
	const res = await apiRequest(cfg, conversationPath(sessionId, "/models"));
	const body = (await res.json()) as { models?: ChatModel[] };
	return body.models ?? [];
}

export async function setConversationSettings(cfg: ServerConfig, sessionId: string, settings: TurnSettings): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, "/settings"), { method: "PATCH", body: JSON.stringify(settings) });
}

export async function getConversationConfigOptions(cfg: ServerConfig, sessionId: string): Promise<ChatConfigOption[]> {
	const res = await apiRequest(cfg, conversationPath(sessionId, "/config-options"));
	const body = (await res.json()) as { options?: ChatConfigOption[] };
	return resolveDefaultChoices(body.options ?? []);
}

export async function setConversationConfigOption(
	cfg: ServerConfig,
	sessionId: string,
	optionId: string,
	value: { value: string } | { enabled: boolean },
): Promise<ChatConfigOption[]> {
	const res = await apiRequest(cfg, conversationPath(sessionId, `/config-options/${encodeURIComponent(optionId)}`), {
		method: "PATCH",
		body: JSON.stringify(value),
	});
	const body = (await res.json()) as { options?: ChatConfigOption[] };
	return resolveDefaultChoices(body.options ?? []);
}

export async function getConversationSkills(cfg: ServerConfig, sessionId: string): Promise<ChatSkill[]> {
	const res = await apiRequest(cfg, conversationPath(sessionId, "/skills"));
	const body = (await res.json()) as { skills?: ChatSkill[] };
	return body.skills ?? [];
}

export async function reloadMcpServers(cfg: ServerConfig, sessionId: string): Promise<void> {
	await apiRequest(cfg, conversationPath(sessionId, "/mcp/reload"), { method: "POST" });
}

export type ConnectorProposal = {
	id: string;
	sessionId: string;
	key: string;
	name: string;
	transport: "http" | "stdio";
	url?: string;
	command?: string;
	args: string[];
	envKeys: string[];
	headerKeys: string[];
	auth: "oauth" | "header" | "none";
	projectId?: string;
	reason?: string;
	state: "pending" | "approved" | "declined" | "expired";
	connectorKey?: string;
	createdAt: string;
};

export type ConnectorSummary = {
	id: string;
	key: string;
	name: string;
	transport: "http" | "stdio";
	auth: "oauth" | "header" | "none";
	signedIn: boolean;
	status: string;
};

export async function listConnectorProposals(cfg: ServerConfig, sessionId: string, init?: Pick<RequestInit, "signal">): Promise<ConnectorProposal[]> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/connectors/proposals`, init, undefined, { priority: "background" });
	const body = (await res.json()) as { proposals?: ConnectorProposal[] };
	return body.proposals ?? [];
}

export async function approveConnectorProposal(cfg: ServerConfig, proposalId: string, body: { projectId: string; values: Record<string, string> }): Promise<ConnectorSummary> {
	const res = await apiRequest(cfg, `${API}/connectors/proposals/${encodeURIComponent(proposalId)}/approve`, {
		method: "POST",
		body: JSON.stringify(body),
	});
	return ((await res.json()) as { connector: ConnectorSummary }).connector;
}

export async function declineConnectorProposal(cfg: ServerConfig, proposalId: string): Promise<void> {
	await apiRequest(cfg, `${API}/connectors/proposals/${encodeURIComponent(proposalId)}/decline`, { method: "POST" });
}

export async function getConnector(cfg: ServerConfig, connectorId: string): Promise<ConnectorSummary> {
	const res = await apiRequest(cfg, `${API}/connectors/${encodeURIComponent(connectorId)}`, undefined, undefined, { priority: "background" });
	return ((await res.json()) as { connector: ConnectorSummary }).connector;
}

export async function startConnectorSignIn(cfg: ServerConfig, connectorId: string): Promise<{ authorizationUrl?: string; connector: ConnectorSummary }> {
	const res = await apiRequest(cfg, `${API}/connectors/${encodeURIComponent(connectorId)}/connect`, { method: "POST" });
	return (await res.json()) as { authorizationUrl?: string; connector: ConnectorSummary };
}

export async function finishConnectorSignIn(cfg: ServerConfig, connectorId: string, callbackUrl: string): Promise<ConnectorSummary> {
	const res = await apiRequest(cfg, `${API}/connectors/${encodeURIComponent(connectorId)}/connect/finish`, {
		method: "POST",
		body: JSON.stringify({ callbackUrl }),
	});
	return ((await res.json()) as { connector: ConnectorSummary }).connector;
}

export async function exitSessionAgent(cfg: ServerConfig, sessionId: string): Promise<void> {
	try {
		await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/exit-agent`, { method: "POST" });
	} catch (error) {
		if (error instanceof ApiError && error.code === "AGENT_EXITED") return;
		throw error;
	}
}

export async function stageConversationAttachments(
	cfg: ServerConfig,
	sessionId: string,
	attachments: ChatImage[],
): Promise<string[]> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/attachments`, {
		method: "POST",
		body: JSON.stringify({ attachments }),
	}, ...uploadOptions(attachments));
	const body = (await res.json()) as { paths?: string[] };
	return body.paths ?? [];
}

/** Where the daemon places a path: in the worktree, among the session's artifacts, or outside both. */
export type WorkspacePathResolution = { kind: "workspace" | "artifact" | "outside"; path?: string };

/**
 * Place a path an agent wrote, absolute or `~/`, relative to the session. The
 * daemon follows symlinks, so a link that leaves the worktree is "outside".
 */
export async function resolveWorkspacePath(cfg: ServerConfig, sessionId: string, path: string): Promise<WorkspacePathResolution> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/workspace/resolve?${new URLSearchParams({ path })}`);
	const body = (await res.json()) as { kind?: string; path?: string };
	const kind = body.kind === "workspace" || body.kind === "artifact" ? body.kind : "outside";
	return { kind, path: body.path?.trim() || undefined };
}

export async function getWorkspacePaths(cfg: ServerConfig, sessionId: string): Promise<{ paths: string[]; truncated: boolean }> {
	try {
		const listed = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/workspace/paths`);
		const body = (await listed.json()) as { paths?: string[]; truncated?: boolean };
		return { paths: body.paths ?? [], truncated: Boolean(body.truncated) };
	} catch (cause) {
		if ((cause as { status?: number })?.status !== 404) throw cause;
	}
	// A daemon from before the list of paths alone.
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/workspace/files`);
	const body = (await res.json()) as { files?: Array<{ path: string; status?: string }>; truncated?: boolean };
	return { paths: (body.files ?? []).filter((file) => file.status !== "deleted").map((file) => file.path), truncated: Boolean(body.truncated) };
}

export type ShellTerminal = {
	handleId: string;
	projectId?: string;
	sessionId?: string;
	workingDir: string;
	title: string;
	createdAt: string;
};

export async function openSessionShell(
	cfg: ServerConfig,
	sessionId: string,
	projectId: string,
): Promise<ShellTerminal> {
	// Mobile presents the session shell as a route rather than a desktop tab strip.
	// Reuse the existing session-scoped handle so Back → Open shell returns to the
	// same process instead of leaking a new shell on every visit.
	const list = await apiRequest(cfg, `${API}/shell-terminals`);
	const listed = (await list.json()) as { shellTerminals?: ShellTerminal[] };
	const existing = (listed.shellTerminals ?? []).find((terminal) => terminal.sessionId === sessionId);
	if (existing) return existing;
	const res = await apiRequest(cfg, `${API}/shell-terminals`, {
		method: "POST",
		body: JSON.stringify({ projectId, sessionId }),
	});
	const body = (await res.json()) as { shellTerminal: ShellTerminal };
	return body.shellTerminal;
}

export async function closeShellTerminal(cfg: ServerConfig, handleId: string): Promise<void> {
	await apiRequest(cfg, `${API}/shell-terminals/${encodeURIComponent(handleId)}`, { method: "DELETE" });
}

/**
 * Authenticated durable CDC stream. The callback receives every event for the
 * session; the caller decides which caches to refresh. `expo/fetch` is used
 * deliberately because React Native's global fetch does not expose a streaming
 * response body consistently under Hermes.
 */
export type ConversationStreamOptions = {
	/** Frames handled between cooperative yields back to the event loop. */
	yieldEvery?: number;
	/** When this returns false, frames advance the cursor without being parsed. */
	wantsPayload?: () => boolean;
	/** A frame that advanced the cursor without being delivered to `onEvent`. */
	onCursorAdvance?: (seq: number) => void;
	/** Opts the stream in to pushed chat rows (see chatRows.ts). */
	chatRows?: ConversationRowsStreamOptions;
	stallMs?: number;
};

/**
 * What a stream that asks for pushed chat rows follows, and where its frames go.
 * A daemon that pushes rows says so in the stream's first frame; one that does
 * not ignores the request, and its notices keep every chat current as before.
 */
export type ConversationRowsStreamOptions = {
	/** The chats to follow. The stream opts in even with none, to learn whether the daemon pushes rows. */
	sessions: readonly string[];
	/** The page the daemon reads a chat with: the app's own live page, so its pages match a read. */
	pageSize: number;
	/** The daemon pushes rows, for the chats it accepted. */
	onReady(sessions: string[]): void;
	/** A frame for an accepted chat. After an `error` one the chat is back on notices. */
	onFrame(frame: ConversationRowsFrame): void;
};

/**
 * Frames handled before the reader hands the event loop back.
 *
 * React Native services touches on the JS thread, and `await`ing an
 * already-buffered read only queues a microtask — which the runtime drains
 * completely before any touch is delivered. A replay big enough to keep that
 * queue fed therefore renders the UI untappable for its whole duration. Yielding
 * a macrotask periodically bounds that stall no matter how large the backlog is.
 */
const STREAM_YIELD_EVERY = 256;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export const EVENT_STREAM_STALL_MS = 25_000;

export class EventStreamStalledError extends Error {
	constructor() {
		super("Live updates stopped arriving.");
		this.name = "EventStreamStalledError";
	}
}

function isHeartbeatFrame(frame: string): boolean {
	return /^event:\s*heartbeat\s*$/m.test(frame);
}

async function readWithin<T>(reader: { read(): Promise<T> }, request: AbortController, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stalled = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			request.abort();
			reject(new EventStreamStalledError());
		}, ms);
	});
	try {
		return await Promise.race([reader.read(), stalled]);
	} finally {
		clearTimeout(timer);
	}
}

/** Asks the daemon to gzip the event stream. The native HTTP stack decodes it; older daemons ignore it. */
const EVENT_STREAM_COMPRESSION_HEADER = "X-AO-Event-Stream-Compression";

export async function streamGlobalConversationEvents(
	cfg: ServerConfig,
	after: number,
	signal: AbortSignal,
	onEvent: (event: ConversationEvent) => void,
	onCursorReset?: (cursor: number) => void,
	options?: ConversationStreamOptions,
): Promise<number> {
	const request = new AbortController();
	const forward = () => request.abort();
	if (signal.aborted) request.abort();
	else signal.addEventListener("abort", forward, { once: true });
	try {
		return await readGlobalConversationEvents(cfg, after, request, onEvent, onCursorReset, options);
	} finally {
		signal.removeEventListener("abort", forward);
	}
}

async function readGlobalConversationEvents(
	cfg: ServerConfig,
	after: number,
	request: AbortController,
	onEvent: (event: ConversationEvent) => void,
	onCursorReset?: (cursor: number) => void,
	options?: ConversationStreamOptions,
): Promise<number> {
	const signal = request.signal;
	const rows = options?.chatRows;
	const query = new URLSearchParams({ after: String(Math.max(0, after)) });
	if (rows) {
		// No outputLimit: the app reads its live page with whole outputs.
		query.set("chatRows", "1");
		query.set("chatPageSize", String(rows.pageSize));
		if (rows.sessions.length) query.set("chatSessions", rows.sessions.join(","));
	}
	const res = await expoFetch(`${httpBase(cfg)}${API}/events?${query.toString()}`, {
		headers: { ...authHeaders(cfg), Accept: "text/event-stream", [EVENT_STREAM_COMPRESSION_HEADER]: "1" },
		signal,
	});
	if (!res.ok) throw await streamError(res);
	if (!res.body) throw new Error("Couldn't open live updates from your machine.");
	const advertisedAfterHeader = res.headers.get("X-AO-Event-After");
	const advertisedAfter = advertisedAfterHeader === null ? Number.NaN : Number(advertisedAfterHeader);
	const effectiveAfter = Number.isSafeInteger(advertisedAfter) && advertisedAfter >= 0
		? advertisedAfter
		: after;
	if (effectiveAfter !== after) onCursorReset?.(effectiveAfter);

	const decoder = new TextDecoder();
	const reader = res.body.getReader();
	let buffer = "";
	let cursor = effectiveAfter;
	const yieldEvery = Math.max(1, options?.yieldEvery ?? STREAM_YIELD_EVERY);
	const wantsPayload = options?.wantsPayload;
	let sinceYield = 0;
	const advance = (seq: number | undefined) => {
		if (seq === undefined || seq <= cursor) return;
		cursor = seq;
		options?.onCursorAdvance?.(seq);
	};
	// Only the stream's first frame can say the daemon pushes rows, and only the
	// chats it lists are pushed: anything else is a notice stream as before.
	let sawFirst = false;
	let pushed: Set<string> | undefined;
	let heartbeats = false;
	try {
		while (!signal.aborted) {
			const { done, value } = heartbeats ? await readWithin(reader, request, options?.stallMs ?? EVENT_STREAM_STALL_MS) : await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const split = takeSseFrames(buffer);
			buffer = split.remainder;
			for (const frame of split.frames) {
				if (!frame.trim()) continue;
				if (!heartbeats && isHeartbeatFrame(frame)) heartbeats = true;
				const first = !sawFirst;
				sawFirst = true;
				const head = readSseFrameHead(frame);
				if (head.event === "chat_rows_ready" || head.event === "chat_rows") {
					advance(head.seq);
					if (rows && head.event === "chat_rows_ready" && first) {
						const ready = readSseFrameData(frame) as Partial<ChatRowsReady> | undefined;
						if (ready && Array.isArray(ready.sessions)) {
							pushed = new Set(ready.sessions.filter((id): id is string => typeof id === "string"));
							rows.onReady([...pushed]);
						}
					} else if (rows && head.event === "chat_rows" && pushed) {
						const pushedFrame = readSseFrameData(frame) as ConversationRowsFrame | undefined;
						if (pushedFrame && typeof pushedFrame.sessionId === "string" && pushed.has(pushedFrame.sessionId)) {
							if (pushedFrame.mode === "error") pushed.delete(pushedFrame.sessionId);
							rows.onFrame(pushedFrame);
						}
					}
				} else if (wantsPayload && !wantsPayload()) {
					// Nothing is subscribed, so the payload has no reader. Take the
					// sequence and skip the parse entirely.
					advance(head.seq);
				} else {
					const parsed = parseSseFrame(frame);
					if (parsed) {
						cursor = Math.max(cursor, parsed.seq);
						onEvent(parsed);
					} else {
						// An id with no data: notices the daemon left out still move the cursor.
						advance(head.seq);
					}
				}
				if (++sinceYield >= yieldEvery) {
					sinceYield = 0;
					await yieldToEventLoop();
					if (signal.aborted) break;
				}
			}
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// Aborting the native request can close the reader before cancel runs.
		}
		reader.releaseLock();
	}
	return cursor;
}

/**
 * A message with images uploads them inside its request, for minutes on a slow
 * link. It is counted with the long requests rather than holding a slot reads
 * need, but goes out at once, never waiting for a Setup to end ("upload"). It
 * gets no liveness check: on a slow uplink the images fill the link and the
 * small identity checks answer late, which would fail a message still going up.
 */
function uploadOptions(attachments: readonly unknown[] | undefined): [number | undefined, RequestLaneOptions | undefined] {
	return attachments?.length ? [ATTACHMENT_REQUEST_TIMEOUT_MS, { priority: "upload" }] : [undefined, undefined];
}

function conversationPath(sessionId: string, suffix = ""): string {
	return `${API}/sessions/${encodeURIComponent(sessionId)}/conversation${suffix}`;
}

function reviewConversationPath(reviewId: string, suffix = ""): string {
	return `${API}/reviews/${encodeURIComponent(reviewId)}/conversation${suffix}`;
}

async function streamError(res: Response): Promise<ApiError> {
	let message = `${res.status} ${res.statusText}`;
	let code: string | undefined;
	let detail: string | undefined;
	let requestId: string | undefined;
	try {
		const body = (await res.json()) as { message?: string; error?: string; code?: string; requestId?: string };
		detail = body.message ?? body.error;
		if (detail) message += ` - ${detail}`;
		code = body.code;
		requestId = typeof body.requestId === "string" ? body.requestId : undefined;
	} catch {
		// A proxy may answer HTML; the status remains enough to classify it.
	}
	return new ApiError(res.status, message, code, requestId, detail || undefined);
}

/** What the daemon reports about forking a session. */
export type ForkOptions = {
	allowed: boolean;
	anyTurn?: boolean;
	refusal?: { code: string; message: string };
};

/**
 * Whether a session can be forked. Null when the daemon has session forks off
 * (it answers 404), so the app shows no Fork action at all.
 */
export async function getForkOptions(cfg: ServerConfig, sessionId: string): Promise<ForkOptions | null> {
	try {
		const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/fork-options`);
		return (await res.json()) as ForkOptions;
	} catch (cause) {
		if ((cause as { status?: number })?.status === 404) return null;
		throw cause;
	}
}

/** Forks a session as it was at turnId into a new session, and returns it. */
export async function forkSession(
	cfg: ServerConfig,
	sessionId: string,
	turnId: string,
	clientRequestId: string,
): Promise<{ sessionId: string; displayName: string }> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}/fork`, {
		method: "POST",
		body: JSON.stringify({ clientRequestId, turnId }),
	});
	return (await res.json()) as { sessionId: string; displayName: string };
}
