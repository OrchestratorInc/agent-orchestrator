import type { SlackSent } from "../../../../packages/shared/chat/slack";
import type { TurnState, ActivityStatus, ActivityKind, SessionEndedBy, TurnStoppedBy, ConversationUsage } from "../../../../packages/shared/cloud/conversation-types";
import type { ComposerMention, TimelineMention } from "../lib/cloud-mentions";
import type { ChatExcerptSnapshot } from "../../shared/chat-excerpt";
import type { ChatFileReference } from "../../shared/chat-file-reference";
/**
 * Chat conversation view model.
 *
 * These mirror `backend/internal/domain/conversation.go` field for field. The
 * endpoint transport is generated from OpenAPI, while this file keeps the
 * renderer's discriminated semantic view of timeline details. Keep the two in
 * sync when the daemon adds a conversation shape.
 *
 * The renderer is thin on purpose: ordering, capability, permission, and
 * lifecycle decisions all belong to the daemon. Nothing here recomputes them.
 */

import type { ScriptRun } from "../lib/cloud-script-runs";
import type { CloudAttachment } from "../lib/cloud-attachments";
import type { PullRequestAutomation } from "../../../../packages/shared/chat/pull-request-automation";
import { digestLines, withoutWakeTag } from "../../../../packages/shared/chat/wake-tags";

/** Which controller currently owns the AO session. */
export type SessionMode = "chat" | "tui";

/** One request and the agent work that followed it. */
export type { TurnState } from "../../../../packages/shared/cloud/conversation-types";

export type MessageRole = "user" | "assistant";

/**
 * Who produced a message. Durable and structural — a worker or automation is
 * never identified by sniffing a text prefix.
 */
export type MessageOrigin = "human" | "automation" | "daemon" | "provider";

export type SenderHost = { hostId: string; sessionId: string; projectId?: string };

/**
 * `mcp_tool` and `auto_review` are deliberately not folded into their nearest
 * neighbour. An MCP call is not a `command`: it has a server, a tool name and
 * structured arguments, and drawing it as a shell command claimed the agent had run
 * something in the worktree. An auto-review is not an `approval`: an approval is a
 * question waiting on a person, an auto-review is a decision already taken for them,
 * and those are opposites.
 */
export type { ActivityKind } from "../../../../packages/shared/cloud/conversation-types";

/**
 * `cancelled` means the enclosing turn stopped before the provider completed the
 * item. `recovered` means replay proved the item is historical but carried no
 * portable outcome. Both are intentionally distinct from `failed`.
 */
export type { ActivityStatus } from "../../../../packages/shared/cloud/conversation-types";

/**
 * Delivery state for a message AO sent. `uncertain` is deliberately not merged
 * into `failed`: the provider may have accepted the turn while AO lost the
 * connection, and silently retrying would run the work twice.
 */
export type DeliveryState = "queued" | "held" | "sending" | "accepted" | "uncertain" | "failed";

/**
 * Result of attempting to steer a running turn. A typed non-acceptance proves
 * that the provider did not receive this guidance; transport ambiguity rejects
 * the promise instead and remains fail-closed in the composer.
 */
export type ChatSteerOutcome =
	| {
		status: "accepted";
		/** The steer was sent as this queued message, which is to be steered in from the queue. */
		queuedTurnId?: string;
		/** AO Cloud recorded the steer; the agent's answer follows on the chat's events. */
		pending?: true;
	}
	| { status: "not-accepted"; reason: string; /** The daemon's refusal code, when it gave one. */ code?: string };

/** Durable inline-edit acceptance; uncertainty remains a rejected promise. */
export type ChatEditOutcome = ChatSteerOutcome;

/** How far the agent has got with one step of its plan. */
export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
	text: string;
	status: PlanStepStatus;
	/**
	 * A step of a list that spans turns that this turn saw unfinished: added, carried
	 * in unfinished, or reopened. Unset on a step it only carried along already done.
	 */
	worked?: boolean;
}

/**
 * The agent's plan for a turn.
 *
 * Current state, not history: the provider re-sends the whole plan every time it
 * changes, and the daemon overwrites the turn's copy. That is why this is on the turn
 * rather than being read out of the timeline — a row per revision would read as
 * though the agent had planned three separate times in one turn.
 */
export interface ConversationPlan {
	explanation?: string;
	steps: PlanStep[];
	/** The agent keeps this list across turns (Claude's task list), so later turns carry copies of it. */
	spansTurns?: boolean;
	/** A later turn or run carries a newer copy of this list; the daemon sets it. */
	superseded?: boolean;
	/** An earlier attempt of the turn left this plan and the attempt running since has sent none, so a row where that attempt ended shows it instead of the turn. */
	earlier?: boolean;
}

export interface ConversationUsageLimit {
	/** Absolute provider reset time, when it can be determined safely. */
	resetsAt?: string;
	autoResume: boolean;
	resumeError?: string;
}

/**
 * Who ended a Cloud session whose end cut a turn off: its orchestrator (an
 * `ao kill`), an automation (its run's time limit or next run), the viewer,
 * another person (with their name when the control plane sent it), or nobody
 * known (a system cleanup).
 */
export type { SessionEndedBy } from "../../../../packages/shared/cloud/conversation-types";

/**
 * Who stopped a Cloud turn with Stop: the viewer, or another person (with their
 * name when the control plane sent it).
 */
export type { TurnStoppedBy } from "../../../../packages/shared/cloud/conversation-types";

export interface ConversationTurn {
	id: string;
	state: TurnState;
	/**
	 * An interrupted Cloud turn its session's end cut off (chat.turn_interrupted of
	 * reason session_ended), not a Stop: it reads as the session ending, with who
	 * ended it, rather than as the viewer's interruption.
	 */
	sessionEnded?: SessionEndedBy;
	/**
	 * An interrupted Cloud turn a person stopped, when the control plane says who
	 * (chat.turn_interrupted's stoppedBy): it reads as their Stop, so a teammate's
	 * does not read as the viewer's. Absent from an older control plane, which
	 * keeps today's line.
	 */
	stoppedBy?: TurnStoppedBy;
	/**
	 * An undo discarded this turn. Its messages and activities are absent from the
	 * snapshot, because the agent no longer remembers them; the turn is still
	 * reported so the timeline can say what was taken back rather than just
	 * appearing to have lost some history.
	 */
	rolledBack?: boolean;
	providerTurnId?: string;
	model?: string;
	reasoningEffort?: string;
	/** The agent a queued turn waits to switch to. The turns queued behind it run there. */
	switchTo?: string;
	resetContext?: boolean;
	/** Failed source whose durable prompt created this retry attempt. */
	retryOfTurnId?: string;
	/** A retry attempt exists, even if that child is outside the active branch. */
	hasRetryAttempt?: boolean;
	/** Durable human-prompt fact, independent of the loaded history page. */
	hasHumanPrompt?: boolean;
	hasEventPrompt?: boolean;
	/** The user wrote every prompt of the turn, automations they sent included. */
	userPrompted?: boolean;
	/**
	 * Where the turn's group sorts when that is not its first loaded item: a
	 * turn whose prompt is above the loaded part of a history began before
	 * every prompt in it, so it sorts ahead of them (between the sequence
	 * before the loaded events and their first). The daemon sets it for a
	 * message a provider switch released from a held queue: its prompt was
	 * recorded before the "Switched" row, but it ran on the new agent after it.
	 */
	anchorSequence?: number;
	/**
	 * The key of the turn's group, held while its first loaded item changes
	 * (older history loading above it brings in its prompt), so the reader's
	 * view stays on it. Without one the group is keyed by its first item.
	 */
	groupKey?: string;
	errorMessage?: string;
	/** A provider failure with a known way out: a missing API key, or a refused login. */
	failureCode?: "provider_key_missing" | "auth_required";
	/**
	 * The turn ended before an agent started on it (a Cloud message refused
	 * when its turn came): it reads as not run, with errorMessage as the
	 * reason, rather than as a run that failed.
	 */
	notRun?: boolean;
	/**
	 * A running Cloud turn no agent has taken yet: the session is still starting,
	 * or its worker took the turn while it checks out the project, runs Setup and
	 * starts the agent. It reads as the session getting ready, not as thinking.
	 */
	agentPending?: boolean;
	/**
	 * A Cloud message shown as the request being worked on that no worker has
	 * taken yet (the control plane still has it queued). It cannot be stopped or
	 * steered: cancelling a queued turn withdraws the message for good.
	 */
	unclaimed?: boolean;
	usageLimit?: ConversationUsageLimit;
	requestedAt: string;
	startedAt?: string;
	completedAt?: string;
	/**
	 * What this turn changed on disk. Absent is not "changed nothing": an agent
	 * that cannot report diffs never reports at all, and the UI must not draw an
	 * empty changed-files panel as if the turn had been inspected.
	 */
	diff?: TurnDiff;
	/**
	 * The session artifacts the turn created or edited, as the daemon saw them in
	 * the artifact directory when it ended. Independent of the provider, so it
	 * lists files written through a shell command. Absent when there were none.
	 */
	artifacts?: TurnArtifactChange[];
	/** The agent's plan for this turn, or absent when it made none. */
	plan?: ConversationPlan;
	/** The replies the orchestrator offered with this turn's message; stale once the user wrote after `sequence`. */
	quickReplies?: TurnQuickReplies;
}

export interface QuickReply {
	label: string;
	text: string;
	recommended?: boolean;
}

export interface TurnQuickReplies {
	replies: QuickReply[];
	sequence: number;
}

/** How a file changed. The daemon's neutral names, not a provider's. */
export type DiffStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffFile {
	path: string;
	additions: number;
	deletions: number;
	status: DiffStatus;
	/** Set only for a rename. */
	oldPath?: string;
	/**
	 * The daemon placed this path in neither the session worktree nor its
	 * artifact directory (an agent's own memory file, say), so the Files panel
	 * cannot open it.
	 */
	outsideWorkspace?: boolean;
}

/** One session artifact a turn changed, by its path in the artifact directory. */
export interface TurnArtifactChange {
	path: string;
	status: "added" | "modified";
}

export interface TurnDiff {
	files: DiffFile[];
	/** The daemon cut the list at its cap; the change is larger than what is shown. */
	truncated?: boolean;
}

/** Lightweight, durable prompt content retained when a human message is edited. */
export interface ConversationContentSummary {
 snapshot?: ChatExcerptSnapshot;
	fileReference?: ChatFileReference;
	annotationId?: string;
	annotationOrder?: number;
	type: string;
	mimeType?: string;
	uri?: string;
	name?: string;
	text?: string;
	comment?: string;
	sourceConversationId?: string;
 sourceMessageId?: string;
	sourceRevision?: number;
}

export interface QueuedMessageEditOptions {
	clientMessageId?: string;
	/** The people and teams the edited message names, as its chips did. */
	mentions?: ComposerMention[];
	attachments?: { mimeType: string; data: string }[];
	retainedContent?: number[];
	expectedRevision?: number;
}

export interface ConversationMessage {
	kind: "message";
	id: string;
	turnId?: string;
	/** Conversation-scoped, immutable. The only ordering key. */
	sequence: number;
	/** Bumped on each streaming rewrite so a gap is detectable. */
	revision: number;
	role: MessageRole;
	origin: MessageOrigin;
	text: string;
	/** Server-authoritative prompt blocks, with heavy image/resource payloads removed. */
	content?: ConversationContentSummary[];
	/** False when the original prompt content cannot be reproduced safely. */
	editAvailable?: boolean;
	/** The user's one-click "continue" after stopping a turn; drawn as a marker, not a bubble. */
	continuation?: boolean;
	/** User-written content AO delivered as automation, e.g. Browser-panel annotations. */
	authoredByUser?: boolean;
	/** True while more deltas are expected. */
	streaming: boolean;
	delivery?: DeliveryState;
	/** Set on a human message another participant in a shared session sent. */
	authorName?: string;
	/** The people and teams a human message in a shared Cloud session named, drawn as chips in its text. */
	mentions?: TimelineMention[];
	/** The aside a shared Cloud message that names people started: it draws as a dashed box. */
	asideId?: string;
	/**
	 * A shared Cloud message "Also send to agent" sent: the comment thread as it
	 * was sent, drawn as a "From a comment thread" card instead of its text.
	 */
	fromAside?: {
		asideId: string;
		quote?: string;
		anchorExcerpt?: string;
		/** What the agent was asked to do (the reply sent with the box ticked); shown first. */
		requestText?: string;
		/**
		 * The control plane framed the send (comments apart from the request).
		 * Without it (an older control plane) the request is the last comment.
		 */
		framed?: boolean;
		/** Only the comments since the thread was last sent (previouslySentAt). */
		sinceSent?: boolean;
		previouslySentAt?: string;
		/** How many comments the message covers, omitted ones included. */
		commentCount?: number;
		/** Comments the size limits left out of the middle. */
		omittedComments?: number;
		comments: Array<{ authorName: string; text: string }>;
	};
	/** Set when origin is a worker or automation, for the attribution line. */
	senderLabel?: string;
	senderSessionId?: string;
	senderProjectId?: string;
	senderDisplayName?: string;
	/** A sender on another machine: that machine's host id, and its session and project there. */
	senderHost?: SenderHost;
	/** The pull request event an automation message reports, when AO Cloud sent it with the message. */
	pullRequestEvent?: PullRequestAutomation;
	/** The sender's idempotency key. Lets the local echo and this row share one identity. */
	clientMessageId?: string;
	/** Where in Slack it was written, when AO Cloud says. Read it with slackPlaceOf. */
	slackPlace?: string;
	/** Files a cloud message carries, read back from the control plane. */
	cloudAttachments?: CloudAttachment[];
	createdAt: string;
}

export interface ConversationBranchPoint {
	turnId: string;
	position: number;
	total: number;
	previousBranchId?: string;
	nextBranchId?: string;
}

/** One choice the provider says is valid for a pending request. */
export interface DecisionOption {
	/** e.g. "accept", "acceptForSession", "acceptWithExecpolicyAmendment". */
	id: string;
	label: string;
	/** Provider-neutral consent meaning; IDs and labels may be opaque or localized. */
	kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/** Provider context retained before and after a human approval decision. */
export interface ApprovalDetail {
	/** The provider request shape, used to choose command or file-change copy. */
	method?: string;
	/** The provider decision id AO successfully returned. */
	decision?: string;
	/** Present when another connected client resolved the request. */
	resolvedBy?: string;
	/** The normalized activity the provider wants permission to perform. */
	subjectKind?: ActivityKind;
	/** ACP's tool category, retained for diagnostics and forward compatibility. */
	toolKind?: string;
}

/** Provider-supplied recovery information carried by an error activity. */
export interface ProviderErrorDetail {
	/** Optional provider destination; the renderer shows web URLs literally. */
	actionUrl?: string;
}

export interface CommandDetail {
	/**
	 * Free text payload: a plan body, a reasoning summary, a message.
	 *
	 * For reasoning this is one field whether the item is still streaming or already
	 * settled — the provider's finished summary lands under the same key the deltas
	 * accumulate into, so a reader never has to know which state it is in.
	 */
	text?: string;
	/** The accumulated text stopped at the daemon's cap; the model wrote more. */
	textTruncated?: boolean;
	command?: string;
	rawCommand?: string;
	/** Full web-search query stored by Codex (the activity summary caps it at 120 chars). */
	query?: string;
	cwd?: string;
	output?: string;
	/**
	 * Provider output aggregation was observed to drop leading bytes even on tiny
	 * commands, so this display data is not an authoritative record of what ran.
	 *
	 * Set for BOTH output sources. Measured on codex-cli 0.146.0: a command
	 * printing tick-1..tick-8 lost tick-1 from the delta stream and from the
	 * aggregate alike, so accumulating deltas buys liveness, not completeness.
	 */
	outputMayBePartial?: boolean;
	/**
	 * Which channel the text came from.
	 *
	 * `stream` is accumulated output deltas: it exists while the command is still
	 * running, and it is the only source for a command that never completes.
	 * `aggregate` is the provider's own roll-up, which only appears on completion
	 * and is all a fast command produces. `tool` is a tool result's text, kept here
	 * instead of in `result` because it is long.
	 */
	outputSource?: "stream" | "aggregate" | "tool";
	/** Accumulation stopped at the daemon's cap; the command printed more. */
	outputTruncated?: boolean;
	/** The page carries only the head and tail of the output; this is its full size in bytes. */
	outputBytes?: number;
	exitCode?: number;
	durationMs?: number;
	reason?: string;
	/**
	 * What the agent typed into a running command's terminal — usually `^C` to abort
	 * one that will not finish on its own.
	 *
	 * Kept out of `output` on purpose: the PTY echoes keystrokes, so merging the two
	 * would print the abort twice and leave no way to tell what the command said from
	 * what was done to it.
	 */
	terminalInput?: string;
	terminalInputTruncated?: boolean;
	/** The provider's own process handle, when it reported one. */
	processId?: number;
	/** ACP transcript hierarchy and richer provider terminal metadata. */
	parentProviderItemId?: string;
	/**
	 * A subagent's step recorded on the subagent's own provider turn (Codex), not the
	 * parent's. That turn is the child's: the subagent row shows how it is going.
	 */
	childTurn?: boolean;
	nestedAgent?: boolean;
	providerToolName?: string;
	providerTitle?: string;
	subagentType?: string;
	/** A subagent launch that settles as soon as the child starts; its hand-back says when it finished. */
	background?: boolean;
	/**
	 * A row a grandchild filed under its parent child's launch (Grok): a step of that
	 * child's, never its report or a sign it is working again.
	 */
	nestedChild?: boolean;
	sentToChild?: boolean;
	subagentRetry?: unknown;
	terminalId?: string;
	signal?: string;
}

/** ACP form/URL elicitation projected into a durable AO activity. */
export interface UserInputDetail {
	inputAsync?: boolean;
	/** The turn that asked an async question, which the question itself is not grouped with. */
	askedInTurnId?: string;
	inputMode?: "form" | "url";
	message?: string;
	schema?: {
		title?: string;
		description?: string;
		type?: "object";
		required?: string[];
		properties?: Record<string, Record<string, unknown>>;
		_meta?: Record<string, unknown>;
	};
	url?: string;
	elicitationId?: string;
}

/**
 * One changed file, as the daemon now normalizes it.
 *
 * Before, this carried a path and two counts and nothing else: the provider spells a
 * change's kind as an object, so no client could read a status at all. `status` is a
 * plain string now, and `patch` is this file's own unified diff — which is what lets
 * a change be read where it happened instead of only counted.
 *
 * `status` stays optional because rows written by earlier builds are still on disk
 * and have none; a missing status is drawn as a modification rather than dropping the
 * file.
 */
export interface FileChangeFile {
	path: string;
	/** Set only for a rename: where the file was before. */
	oldPath?: string;
	status?: DiffStatus;
	additions: number;
	deletions: number;
	patch?: string;
	/** Native provider before/after text, used to render a fallback diff. */
	oldText?: string;
	newText?: string;
	/** The patch was cut at the daemon's cap, so it is not the whole change. */
	patchTruncated?: boolean;
	/** `patch` is the file's own contents, not a diff (Codex's added or deleted file). */
	wholeFile?: boolean;
}

export interface FileChangeDetail {
	/**
	 * Objects for a `file_change`; bare paths for an `auto_review`, whose action names
	 * the files it was allowed to touch. The key is shared on the wire, so the kind is
	 * what disambiguates — read it through `fileChangeFiles` or `reviewedPaths` rather
	 * than by hand.
	 */
	files?: FileChangeFile[] | string[];
	/** Accumulated patch text for a change still being written. */
	patchOutput?: string;
	patchOutputTruncated?: boolean;
}

/**
 * A call to a tool served by an MCP server.
 *
 * `arguments` and `result` are whatever JSON the tool takes and returns, so they are
 * `unknown` and rendered as JSON. When a payload exceeded the daemon's cap it is
 * replaced by `{ truncated, bytes, note }` — a stand-in the UI has to recognize
 * rather than print as the tool's actual answer.
 */
export interface McpToolDetail {
	server?: string;
	toolName?: string;
	/** The provider's grouping when the tool is namespaced rather than server-scoped. */
	namespace?: string;
	/** Codex and Hermes send the call's arguments here; other ACP agents send `input`. */
	arguments?: unknown;
	input?: unknown;
	result?: unknown;
	/** Structured provider content, including native ACP read output. */
	content?: unknown;
	error?: string;
	success?: boolean;
	/** Progress notes streamed while a long call runs. */
	progress?: string;
	progressTruncated?: boolean;
}

/**
 * A decision the provider made on the user's behalf.
 *
 * Not an approval: nobody was asked. The row exists so an action that ran unattended
 * is still on the record, with the reasoning that allowed it.
 */
export interface AutoReviewDetail {
	reviewId?: string;
	/** The item the review gated, so the decision can be tied to the command it let run. */
	targetItemId?: string;
	actionType?: string;
	riskLevel?: string;
	rationale?: string;
	/** Who decided: a policy rule matching, or a model making the call. */
	decisionSource?: string;
	/** The provider's own verdict — `approved`, `denied`, and so on. */
	status?: string;
	userAuthorization?: string;
	/** Set when the action was network access. */
	host?: string;
	commandSource?: string;
}

/** An agent HTML page published with `ao render`, shown inline in its turn. */
export interface RenderRef {
	id: string;
	title: string;
	height: number;
	/**
	 * Daemon-relative route, `/api/v1/sessions/{id}/renders/{renderId}`, or a
	 * cloud session's control-plane route,
	 * `/api/cloud/v1/orgs/{orgId}/sessions/{id}/renders/{renderId}`.
	 */
	path: string;
	/** `[width, height]` pairs measured when the page was published, sorted by width. */
	heights?: Array<[number, number]>;
}

/** An agent-posted photo or video (`media_post` / `ao media`), shown inline in its turn. */
export interface MediaRef {
	id: string;
	kind: "image" | "video";
	mimeType: string;
	title: string;
	caption?: string;
	filename?: string;
	bytes: number;
	/** Daemon-relative route, `/api/v1/sessions/{id}/media/{mediaId}`. */
	path: string;
	/** A photo's or video's size in pixels, when the daemon could read it; holds its box while it loads. */
	width?: number;
	height?: number;
}

/** An HTML session artifact the agent reported with `ao report --artifact`, named (not framed) in its turn. */
export interface ArtifactRef {
	/** Relative to the session's artifact directory, slash-separated. */
	path: string;
	name: string;
	/** Daemon-relative route, `/api/v1/sessions/{id}/artifact-files/{path}`. */
	url: string;
}

/**
 * A daemon-confirmed AO mutation. `action` is the only classifier. Command
 * text and tool prose never promote an attempt into one of these.
 */
export interface AOActionDetail {
	/** On the V2 switch line: the orchestrator was stopped mid-task and picks it up below. */
	continues?: boolean;
	action?: string;
	operationId?: string;
	sourceSessionId?: string;
	targetSessionId?: string;
	displayName?: string;
	previousDisplayName?: string;
	harness?: string;
	/** The spawned session is a subagent of this chat. */
	subagent?: boolean;
	/** The spawned session is a hidden worker running one of this orchestrator's routines. */
	routine?: boolean;
	previousHarness?: string;
	href?: string;
	prNumber?: number;
	prTitle?: string;
	error?: string;
}

/**
 * A `system` activity's discriminator and the fields that belong to it.
 *
 * The kind is a general bucket, so the daemon stamps the event rather than leaving
 * the renderer to infer a compaction from the presence of token counts or a steer
 * from the presence of text. Read the discriminator, never the kind.
 */
export interface OrchestratorMessageDetail {
	kind: "tell" | "digest";
	text: string;
	/** A long tell's rest, shown when opened. */
	detail?: string;
	/** A digest's lines. */
	items?: string[];
	wakeKey?: string;
	notificationId?: string;
}

export interface BotReplyDetail {
	name: string;
	projectId: string;
	sessionId: string;
	status: "answered" | "failed" | "needs_input" | "working";
	text: string;
	/** Ties the notices of one mention together. */
	mention?: string;
	reason?: "not_delivered" | "unconfirmed";
	cloudOrgId?: string;
	/** AO Cloud: it answered in its own chat, which someone who can open this one can't. */
	private?: boolean;
}

/** The daemon's longest tell (MaxTellCharacters). */
const ORCHESTRATOR_TELL_LENGTH = 240;

/**
 * A tell and its detail as one reply. A daemon before the fix could end the tell
 * inside a Markdown link; the two halves are put back together so the link draws.
 */
export function orchestratorTellText(text: string, detail?: string): string {
	if (!detail) return text;
	const cut = text.endsWith("…");
	const head = cut ? text.slice(0, -1) : text;
	const inLinkText = /\[[^\]]*$/.test(head) && /^[^[\]]*\]\([^)\s]*\)/.test(detail);
	const inLinkTarget = /\]\([^)\s]*$/.test(head) && /^[^\s()]*\)/.test(detail);
	if (!inLinkText && !inLinkTarget) return `${text}\n\n${detail}`;
	// The tell was cut at a space or a line break, except when it ran to the full length.
	const gap = !cut ? "\n" : [...head].length >= ORCHESTRATOR_TELL_LENGTH ? "" : " ";
	return `${head}${gap}${detail}`;
}

/** What a tell or digest says, as the chat draws it. */
export const orchestratorMessageText = (message: OrchestratorMessageDetail) =>
	message.kind === "digest" ? digestLines(message.items ?? []).join("\n\n") : withoutWakeTag(orchestratorTellText(message.text, message.detail));

export interface SystemEventDetail {
	event?:
		| "compaction"
		| "model.rerouted"
		| "auth.reauth_required"
		| "provider.failure"
		| "steer"
		| "steer_returned"
		| "plan"
		| "context.reset"
		| "orchestrator.v2"
		| "orchestrator.v1"
		| "context.boundary"
		| "provider_switch"
		| "context_reset"
		| "render"
		| "media"
		| "artifact"
		| "workspace.setup"
		| "workspace.script.run"
		| "account.switched"
		| "account.limit_handoff"
		/** A Cloud turn ran a weaker approval mode than it asked for, which its model does not offer; the summary says which. */
		| "approval_mode.substituted"
		/** A Cloud session started on its agent's default because the account cannot run the project's model; the summary says which. */
		| "session.model_unavailable"
		/** Orchestrator V2: the orchestrator's tell, or a "While you were away" digest, for the user. */
		| "orchestrator_message"
		/** The answer of another orchestrator the user mentioned in this chat. */
		| "bot_reply"
		/** A message the orchestrator sent in Slack because the user asked. */
		| "slack_sent"
		/** The user asked for a message in Slack before the orchestrator was there. */
		| "slack_needed";
	botReply?: BotReplyDetail;
	slackSent?: SlackSent;
	/** orchestrator_message: what the user sees; never the wake prompt behind it. */
	orchestratorMessage?: OrchestratorMessageDetail;
	/** workspace.script.run: one Setup or Cleanup run, grouped from its workspace.script.step events. */
	scriptRun?: ScriptRun;
	/** account.switched: the account a stopped turn's conversation continues on. */
	accountId?: string;
	retry?: "sent" | "skipped";
	/** workspace.setup: how the project's Setup commands ended (exitCode, durationMs and output carry the rest). */
	setupStatus?: "succeeded" | "failed" | "timed_out";
	/** workspace.setup: the 1-based Setup step that failed or timed out. */
	setupStep?: number;
	/** provider_switch */
	sourceHarness?: string;
	targetHarness?: string;
	sourceModel?: string;
	targetModel?: string;
	targetEffort?: string;
	/** The Claude Code compaction window the target started with, such as "200k". */
	targetAutoCompactWindow?: string;
	/** The permission mode the target started in. */
	permissionMode?: ApprovalMode;
	/** The chat's own mode, when the target could not run in it; a switch away goes back to it. */
	chatPermissionMode?: ApprovalMode;
	/** provider_switch: drawn before the daemon has switched, so the line shows it is still in progress. Never stored. */
	switching?: boolean;
	/** provider_switch: recorded on an untouched chat so the newest marker tracks the current agent's permission mode; never drawn in the transcript. */
	silent?: boolean;
	/** workspace.setup: a failed step's command, the user and groups it ran as, where, and its full log. */
	setupFailure?: { command?: string; user?: string; groups?: string[]; dir?: string; logPath?: string };
	/** workspace.setup: why a failed step likely failed (no Docker, no sudo, a refused path). */
	setupHint?: string;
	/** render */
	render?: RenderRef;
	/** media */
	media?: MediaRef;
	/** artifact */
	artifact?: ArtifactRef;
	/** model.rerouted */
	fromModel?: string;
	toModel?: string;
	/** provider.failure */
	category?: string;
	severity?: "warning" | "error" | (string & {});
	revision?: number;
	/** steer: the user's own words, delivered into a turn already running. */
	origin?: string;
	/** steer: user-written content AO delivered as automation. */
	authoredByUser?: boolean;
	/** steer: source session metadata for an AO automation steer. */
	senderSessionId?: string;
	senderProjectId?: string;
	senderDisplayName?: string;
	senderHost?: SenderHost;
	/** steer: the label an AO Cloud automation steer carries in place of a sender. */
	senderLabel?: string;
	/** steer: the pull request event an AO Cloud feedback message it carried reports. */
	pullRequestEvent?: PullRequestAutomation;
	clientMessageId?: string;
	/** steer: where in Slack it was written, when AO Cloud says. Read it with slackPlaceOf. */
	slackPlace?: string;
	/** steer: who wrote it, when that is someone else in a shared AO Cloud session. */
	authorName?: string;
	continuation?: boolean;
	/** steer: the person deleted the queued message while the agent was taking it; it was delivered. */
	deliveredBeforeDelete?: boolean;
	/** steer: an answer to a question, edited in the queue before it went in. */
	answerEdited?: boolean;
	/** steer: asked of an AO Cloud agent, which has not taken it yet. */
	pending?: boolean;
	/** steer: the queued Cloud message a pending steer carries, which can still be deleted. */
	queuedTurnId?: string;
	/** steer: files it brought to an AO Cloud agent. */
	cloudAttachments?: CloudAttachment[];
	/** steer: the people and teams it named in a shared Cloud session, drawn as chips. */
	mentions?: TimelineMention[];
	/** steer: the aside it started in a shared Cloud session, as on a message. */
	asideId?: string;
	/** steer: when it went to the agent, which may answer before the steer is recorded. */
	sentAt?: string;
	/** steer: the queued turns whose messages this steer carried into the running turn. */
	providerInputSourceTurnIds?: string[];
	/** steer: complete provider-neutral content copied from a promoted queue item. */
	content?: Array<{
		type: string;
		data?: string;
		mimeType?: string;
		uri?: string;
		name?: string;
		text?: string;
		excerpt?: {
			reference?: { id?: string; order?: number; conversationId?: string; messageId?: string; revision?: number; text?: string; comment?: string; snapshot?: ChatExcerptSnapshot };
			selectedText?: string;
		};
		fileReference?: ChatFileReference;
		annotationId?: string;
		sourceMessageId?: string;
		sourceRevision?: number;
		snapshot?: ChatExcerptSnapshot;
	}>;
}

/** A `plan` activity's payload, which is the same plan the turn carries. */
export interface PlanDetail {
	explanation?: string;
	steps?: PlanStep[];
	/** The list spans turns; see ConversationPlan.spansTurns. */
	spansTurns?: boolean;
	/** See ConversationPlan.superseded. */
	superseded?: boolean;
	/** See ConversationPlan.earlier. */
	earlier?: boolean;
}

export interface UsageDetail {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
}

/**
 * What a compaction reclaimed.
 *
 * Every field is optional because the provider reports none of them on its own
 * compaction event — the driver brackets them from the token-usage reports either
 * side of it, and omits what it could not observe. A compaction right after a
 * restart genuinely does not know what it saved, so the UI says nothing rather
 * than showing a zero.
 */
export interface CompactionDetail {
	tokensBefore?: number;
	tokensAfter?: number;
	tokensReclaimed?: number;
	contextWindow?: number;
	/** The agent was started over from a summary rather than compacting its own history (a Cloud chat). */
	restartsFromSummary?: boolean;
	/** Claude compacted the chat by itself while it sat idle. */
	idle?: boolean;
}

/**
 * Whether a timeline item is the marker for a history compaction.
 *
 * Deliberately not a type predicate: it is used inside a boolean expression that
 * has already narrowed the item to an activity, and a predicate there would narrow
 * the negation to `never`.
 */
export function isCompaction(item: ConversationItem): boolean {
	return item.kind === "activity" && item.detail?.event === "compaction";
}

/**
 * Whether a timeline item is a steer: the user's own words, delivered into a turn
 * that was already running.
 *
 * Read by the `event` discriminator and not by the kind, the same convention a
 * compaction follows. A steer has to be an activity rather than a message because it
 * joins a turn in flight, and AO's only durable write that can attach to one is the
 * activity row — but it is still something a person said, and the timeline shows it
 * that way.
 */
export function isSteer(item: ConversationItem): boolean {
	return item.kind === "activity" && item.detail?.event === "steer";
}

const INPUT_ANSWER_PREFIX = "input-answer:";

/** The request id of the question a message or steer answers, when AO sent it as that answer. */
export function answeredQuestionRequestId(item: ConversationItem): string | undefined {
	const clientMessageId = item.kind === "message"
		? item.role === "user" ? item.clientMessageId : undefined
		: isSteer(item) ? item.detail?.clientMessageId : undefined;
	if (!clientMessageId?.startsWith(INPUT_ANSWER_PREFIX)) return undefined;
	return clientMessageId.slice(INPUT_ANSWER_PREFIX.length).replace(/^retry:\d+:/, "");
}

/** Whether a timeline item is the line where a project's orchestrator became a bot (Orchestrator V2). */
export function isOrchestratorV2Marker(item: ConversationItem): boolean {
	return item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "orchestrator.v2";
}

/** Whether a timeline item is the line where a bot's chat went back to the project's orchestrator (Orchestrator V2 turned off). */
export function isOrchestratorV1Marker(item: ConversationItem): boolean {
	return item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "orchestrator.v1";
}

/** Which side a switch line opens: the bot's chat ("v2") or the orchestrator's ("v1"); undefined for any other item. */
export function orchestratorModeMarker(item: ConversationItem): "v1" | "v2" | undefined {
	return isOrchestratorV2Marker(item) ? "v2" : isOrchestratorV1Marker(item) ? "v1" : undefined;
}

/** The last V2 switch line's id while a turn that began before it still runs: V2 starts once that turn ends. */
export function pendingV2MarkerId({ items, turns }: Pick<ConversationSnapshot, "items" | "turns">): string | undefined {
	const marker = items.findLast((item) => orchestratorModeMarker(item));
	if (!marker || !isOrchestratorV2Marker(marker)) return undefined;
	const running = new Set(turns.filter((turn) => turn.state === "running").map((turn) => turn.id));
	return items.some((item) => item.sequence < marker.sequence && item.turnId && running.has(item.turnId)) ? marker.id : undefined;
}

/** The structured changed files on a `file_change`, or none. */
export function fileChangeFiles(activity: ConversationActivity): FileChangeFile[] {
	const files = activity.detail?.files;
	if (!Array.isArray(files)) return [];
	return files.filter((file): file is FileChangeFile => typeof file === "object" && file !== null);
}

/** The bare paths an `auto_review` action named, or none. */
export function reviewedPaths(activity: ConversationActivity): string[] {
	const files = activity.detail?.files;
	if (!Array.isArray(files)) return [];
	return files.filter((file): file is string => typeof file === "string");
}

/**
 * The plan an activity carries, when it is a plan row the turn did not absorb.
 *
 * The daemon writes both: the turn column answers "what is the plan now" and this
 * row answers "where in the conversation did the agent plan". They cannot disagree —
 * both are written from one event — so the surface prefers the turn's copy and only
 * falls back to this for a plan no turn holds: work the agent did on its own outside
 * an AO turn, or a provider turn AO never correlated.
 */
export function activityPlan(activity: ConversationActivity): ConversationPlan | undefined {
	const steps = activity.detail?.steps;
	if (!Array.isArray(steps) || steps.length === 0) return undefined;
	return { explanation: activity.detail?.explanation, steps };
}

export interface ConversationActivity {
	kind: "activity";
	id: string;
	turnId?: string;
	sequence: number;
	revision: number;
	activityKind: ActivityKind;
	status: ActivityStatus;
	/** The one-line label shown when collapsed. */
	summary: string;
	/**
	 * The typed payload for this kind. One intersection rather than a discriminated
	 * union because the daemon's `detail` is one JSON column read by every kind, and
	 * a union would force a cast at every access for no safety the fields do not
	 * already have — every one of them is optional, because every one of them is
	 * something a provider may not report.
	 */
	detail?: CommandDetail &
		ApprovalDetail &
		ProviderErrorDetail &
		FileChangeDetail &
		UsageDetail &
		CompactionDetail &
		McpToolDetail &
		AutoReviewDetail &
		UserInputDetail &
		SystemEventDetail &
		PlanDetail &
		AOActionDetail;
	/**
	 * The provider's identifier for an approval. Resolving matches on this, so a
	 * card left on screen cannot answer a request that replaced it.
	 */
	requestId?: string;
	/** Structured-input resolution decoded from the daemon's detail payload. */
	inputResponse?: {
		action: "accept" | "decline" | "cancel";
		content?: Record<string, unknown>;
		/** Set when it was answered in Slack: "#dev", "me" for a direct message, "" when the channel is not known. */
		slackPlace?: string;
	};
	/** Provider correlation key used to attach nested agent activity to its parent. */
	providerItemId?: string;
	/**
	 * Authoritative for an approval. The provider varies what it offers per
	 * request and does not always include a decline, so buttons are rendered
	 * from this list and never from a fixed set.
	 */
	decisions?: DecisionOption[];
	createdAt: string;
}

/** One ordered entry in the timeline. */
export type ConversationItem = ConversationMessage | ConversationActivity;

/** AO's permission vocabulary, applied per turn in chat mode. */
export type ApprovalMode = "default" | "accept-edits" | "auto" | "bypass-permissions";

/**
 * The provider choices for the next turn.
 *
 * Every field is optional and empty means the provider's own default, so clearing
 * a choice and never making one are the same thing.
 */
export interface TurnSettings {
	model?: string;
	reasoningEffort?: string;
	approvalMode?: ApprovalMode;
	/** Ask for the provider's faster tier, on models that offer one. */
	fastMode?: boolean;
	/** Ask the provider to plan rather than act, where AO sets that per turn. */
	planMode?: boolean;
	/** Where Claude Code compacts on its own, or "off" for OpenCode's. Unset leaves it to the agent. */
	autoCompactWindow?: "200k" | "500k" | "1m" | "off";
}

/** One model the provider offers for this session. */
export interface ChatModel {
	id: string;
	displayName: string;
	description?: string;
	/** The model the provider would pick on its own. */
	default: boolean;
	/** Reasoning levels this model supports, in the provider's order. */
	efforts?: string[];
	defaultEffort?: string;
	/** The model can run on the provider's faster tier. */
	supportsFast?: boolean;
	/** Why the model cannot be chosen now (the installed agent CLI is too old), from the agent's catalog. */
	unavailableReason?: string;
	/** A quiet note AO shows beside the name, such as "Same as orchestrator". */
	hint?: string;
}

/** One provider-owned setting advertised for this live chat session. */
export interface ChatConfigOption {
	id: string;
	name: string;
	description?: string;
	/** ACP's semantic category, such as model, thought_level, or mode. */
	category?: string;
	type: "select" | "boolean";
	currentValue?: string;
	currentBoolean?: boolean;
	choices: ChatConfigChoice[];
}

/** One value offered by a select config option. */
export interface ChatConfigChoice {
	/** Exact AO permission equivalent supplied by the daemon, when supported. */
	permissionMode?: ApprovalMode;
	value: string;
	name: string;
	description?: string;
	/** Provider grouping is presentation data, not part of the value sent back. */
	group?: string;
	groupName?: string;
	/** Why the choice cannot be picked now; AO adds it from the agent's catalog, the provider never sends it. */
	unavailableReason?: string;
	/** A quiet note AO shows beside the name, such as "Same as orchestrator"; the provider never sends it. */
	hint?: string;
}

/** The two value shapes ACP session config supports. */
export type ChatConfigOptionValue = { value: string } | { enabled: boolean };

/**
 * One named skill the provider will let this session invoke.
 *
 * `name` is the invocable identifier and the only part the agent resolves;
 * `displayName` is a label and must never be what gets sent.
 */
export interface ChatSkill {
	name: string;
	displayName: string;
	description?: string;
	/** Short provider-authored placeholder for command arguments. */
	inputHint?: string;
	/** The provider's scope: user, repo, system, admin. */
	source?: string;
}

/** State of the daemon's connection to the provider. */
export type ControllerState = "connecting" | "ready" | "busy" | "recovering" | "stopped" | "hibernated";

/**
 * How full this conversation is.
 *
 * Current state, not a timeline entry: the provider reports it after every tool
 * call, and one row per report is what buried the conversation. What a reader
 * needs is the fraction, not the raw figure -- a token count with no window is a
 * number with no scale.
 */
export type { ConversationUsage } from "../../../../packages/shared/cloud/conversation-types";

/**
 * The provider answering with a model other than the one that was asked for.
 *
 * Deliberately separate from `settings`: settings say what the user chose, this says
 * what actually replied. Without it the surface keeps advertising a model that is not
 * the one producing the answers.
 */
export interface ModelReroute {
	fromModel?: string;
	toModel: string;
	/** The provider's own word for why, carried verbatim rather than translated. */
	reason?: string;
	/** The turn it happened on, so the substitution can be pointed at an exchange. */
	providerTurnId?: string;
	at: string;
}

/** The provider account this conversation runs under. */
export interface ConversationAccount {
	authenticationState?: "unknown" | "required" | "authenticated";
	authVerifiedAt?: string;
	lastAuthFailureAt?: string;
	lastAuthFailureReason?: string;
	authFailureId?: string;
	authMode?: string;
	planLabel?: string;
	/**
	 * When the provider last demanded credentials AO does not hold. Present means the
	 * daemon has not yet verified recovery.
	 */
	reauthRequiredAt?: string;
	reauthReason?: string;
}

/** The provider's own lifecycle view of a thread. */
export type ThreadStatus = "active" | "idle" | "not_loaded" | "system_error" | "closed";

/**
 * The provider's thread lifecycle, which is NOT AO's controller state.
 *
 * The controller banner reports the daemon's connection to the agent process. This
 * reports what the provider says about the thread behind it, and the two disagree
 * routinely — a healthy controller can be attached to a thread the provider has put
 * into `system_error`.
 */
export interface ConversationThreadState {
	status?: ThreadStatus;
	/** The provider's active flags. A thread can be active AND blocked on a person. */
	waitingOn?: string[];
	archivedAt?: string;
	closedAt?: string;
}

/** One tool server's startup state. */
export interface McpServer {
	name: string;
	status: "starting" | "ready" | "failed" | "cancelled" | (string & {});
	/** The provider's failure text. */
	error?: string;
	/** Its classification of the failure, which is actionable in a way a message is not. */
	failureReason?: string;
	/** A remote server's scheme and host, when the provider reports it. */
	origin?: string;
}

export interface ConversationRequestItem {
	id: string;
	kind: "message" | "steer";
	sequence: number;
	text: string;
	truncated?: boolean;
	createdAt: string;
}

export interface ConversationLastRequest {
	requests: ConversationRequestItem[];
	repliedTo?: ConversationRequestItem;
	opening?: boolean;
}

export interface ConversationSnapshot {
	switchingTurnId?: string;
	supportsFileReferences?: boolean;
	/** The daemon takes a steer's chat excerpts; an older one drops them, so a reply waits in the queue. */
	supportsSteerExcerpts?: boolean;
	/** Backend-selected dispatched turn; an empty value means Continue is unavailable. */
	continueTurnId?: string;
	conversationId: string;
	sessionId: string;
	harness: string;
	mode: SessionMode;
	controller: { state: ControllerState; error?: string };
	turns: ConversationTurn[];
	/** Already ordered by sequence. The renderer does not re-sort. */
	items: ConversationItem[];
	latestSequence: number;
	oldestSequence: number;
	hasMoreBefore: boolean;
	/** The first provider-backed prompt in the active provider scope. */
	nativeForkAvailableAfterSequence?: number;
	activeBranchId?: string;
	branchedFromEarlierMessage?: boolean;
	/** Queued turns AO batched into another turn's provider input; `turns` leaves them out. */
	batchedDeliveries?: BatchedDelivery[];
	/** Open questions older than the page's oldest item, oldest first: a short tail still knows what the chat waits on. */
	openQuestions?: ConversationActivity[];
	branchPoints?: ConversationBranchPoint[];
	/** How the active historical branch acquired its provider context. */
	branchMaterialization?: ConversationBranchMaterialization;
	/** What the next turn will be sent with. Daemon-owned, so it survives a
	 *  restart and applies to turns AO dispatches on the user's behalf. */
	settings: TurnSettings;
	/** Undefined until the provider reports. Distinct from a conversation using
	 *  nothing, so the meter is withheld rather than drawn empty. */
	usage?: ConversationUsage;
	lastRequest?: ConversationLastRequest;
	/**
	 * When history was last summarized to reclaim context, or absent if never.
	 *
	 * Read from the snapshot rather than scanned out of the timeline: the timeline
	 * is unbounded and this is consulted on every render.
	 */
	compactedAt?: string;
	/**
	 * The name the provider gives this thread. Empty until something names it.
	 * The session's own label is set from this by the daemon, so this is here for
	 * the header rather than for the sidebar.
	 */
	title?: string;
	/** Present when the provider answered with a model other than the chosen one. */
	modelReroute?: ModelReroute;
	/** Absent until the provider says anything about the account. */
	account?: ConversationAccount;
	/** The provider's lifecycle view of the thread, which is not the controller's. */
	threadState?: ConversationThreadState;
	/**
	 * The tool servers this conversation can reach.
	 *
	 * It answers a question the timeline cannot: a tool call that never happened
	 * because its server failed to start reads, from the timeline alone, as the agent
	 * choosing not to use it.
	 */
	mcpServers?: McpServer[];
	/**
	 * What this session's provider can do, so a control is gated before it is drawn.
	 *
	 * Absent until a controller is live — which means "not known yet", NOT "cannot".
	 * Read it through `can()`, which encodes that distinction once.
	 */
	capabilities?: string[];
}

/** The provider-history fidelity of the active branch. */
export interface ConversationBranchMaterialization {
	strategy: "native" | "approximate_context" | (string & {});
	/** True when AO's bounded reconstructed context omitted some text. */
	replayTruncated: boolean;
}

/**
 * Whether this session's provider can do something.
 *
 * Absent capabilities mean the controller has not started, so nothing is known
 * yet; a control gated on this stays hidden until the daemon says otherwise. That
 * is deliberately not the same as offering the control and withdrawing it on the
 * refusal, which is what a client has to do without this and which reads as a bug
 * rather than as a difference between harnesses.
 */
export function can(snapshot: ConversationSnapshot, capability: string): boolean {
	return (snapshot.capabilities ?? []).includes(capability);
}

/** Whether the provider is demanding credentials the daemon does not hold. */
export function needsReauth(snapshot: ConversationSnapshot): boolean {
	return snapshot.account?.authenticationState === "required" ||
		(snapshot.account?.authenticationState === undefined && Boolean(snapshot.account?.reauthRequiredAt));
}

/**
 * The turn currently in flight, if any.
 *
 * A running turn wins over a queued one: with a send queue both exist at once,
 * and the one the agent is actually working on is what the user is waiting on.
 *
 * `controllerStopped` says the agent controller is really gone, not handing off,
 * waking or reconnecting. No agent is working then, so a turn the daemon still
 * holds open as running is not in flight: it is settled with an unknown outcome
 * (#6064). Queued turns stay in flight, because Resume dispatches them.
 */
export function activeTurn(
	snapshot: ConversationSnapshot,
	{ controllerStopped = false }: { controllerStopped?: boolean } = {},
): ConversationTurn | undefined {
	return (
		(controllerStopped ? undefined : snapshot.turns.find((turn) => turn.state === "running")) ??
		snapshot.turns.find((turn) => turn.state === "queued")
	);
}

/** A request asked between turns is answerable only while the agent's process is. */
export function providerLive(snapshot: ConversationSnapshot): boolean {
	return snapshot.controller.state !== "stopped" && snapshot.controller.state !== "hibernated";
}

/** An ask_user question: the daemon, not the turn that asked it, waits for the answer. */
export function outlivesTurn(item: ConversationActivity): boolean {
	return item.detail?.inputAsync === true || Boolean(item.requestId?.startsWith("ao-ask-"));
}

/**
 * The newest pending approval or question the live turn is waiting on.
 *
 * A request with no turn id belongs to the session rather than a turn, so a
 * turn-scoped one always wins; between equals the later sequence is the live one.
 * It still shows when no turn is running, as long as the agent's process is
 * alive: an agent woken by its own background work (a CI watch, a timer) asks
 * between AO turns. Once the process is gone the request cannot be answered, and
 * it stays pending only until the next start closes it.
 *
 * An ask_user question keeps the turn that asked it but outlives it: a late answer
 * reaches the agent as the user's next message.
 */
export function latestPendingInteraction(
	items: ConversationItem[],
	activityKind: "approval" | "user_input",
	turn: ConversationTurn | undefined,
	live: boolean,
): ConversationActivity | undefined {
	const inTurn = (item: ConversationActivity) => Boolean(item.turnId) && item.turnId === turn?.id;
	return items.reduce<ConversationActivity | undefined>((latest, item) => {
		if (
			item.kind !== "activity" ||
			item.activityKind !== activityKind ||
			item.status !== "pending" ||
			(!inTurn(item) && ((item.turnId && !outlivesTurn(item)) || (!turn && !live)))
		) {
			return latest;
		}
		if (latest && inTurn(latest) !== inTurn(item)) return inTurn(item) ? item : latest;
		return !latest || item.sequence > latest.sequence ? item : latest;
	}, undefined);
}

/**
 * A prompt the user owns in the queue dock: their typed message, or their own
 * words AO relayed as automation, such as Browser-panel annotations.
 */
export function isUserQueuePrompt(item: ConversationItem): item is ConversationMessage {
	return item.kind === "message" && item.role === "user" &&
		(item.origin === "human" || (item.origin === "automation" && Boolean(item.authoredByUser)));
}

/**
 * Turn ids the timeline does not draw, because their message shows elsewhere.
 *
 * The user's prompts for queued turns live in the dock until dispatch. Other
 * automation messages have no dock row, so their queued feedback stays visible
 * in the timeline. Turns cancelled from the dock must not reappear after refresh.
 *
 * A message the agent refused for its login waited for the login, and once it
 * is sent again its copy is that message: the refused original is not drawn
 * beside it. One that ran a tool or changed a file first stays, so that work
 * stays in the chat.
 */
export function hiddenTimelineTurnIds(snapshot: Pick<ConversationSnapshot, "items" | "turns">): Set<string> {
	const humanPromptTurnIds = new Set<string>();
	for (const item of snapshot.items) {
		if (isUserQueuePrompt(item) && item.turnId) {
			humanPromptTurnIds.add(item.turnId);
		}
	}
	const resent = new Set(snapshot.turns.flatMap((turn) => turn.retryOfTurnId && !turn.rolledBack ? [turn.retryOfTurnId] : []));
	// Only read the items when a refused message was sent again.
	let worked: Set<string> | undefined;
	return new Set(
		snapshot.turns
			.filter(
				(turn) =>
					((turn.state === "queued" || turn.state === "cancelled") && humanPromptTurnIds.has(turn.id)) ||
					(turn.state === "failed" && turn.failureCode === "auth_required" && resent.has(turn.id) &&
						!(worked ??= turnsThatDidWork(snapshot)).has(turn.id)),
			)
			.map((turn) => turn.id),
	);
}

/** Activities that act on the workspace: a turn with any of them may not be run twice unasked. */
const TURN_WORK_ACTIVITY_KINDS: ReadonlySet<ActivityKind> = new Set(["command", "file_change", "mcp_tool", "ao_action"]);

/** The turns that ran a tool or changed a file, so sending one again could repeat that. */
export function turnsThatDidWork(snapshot: Pick<ConversationSnapshot, "items" | "turns">): Set<string> {
	const turnIds = new Set<string>();
	for (const turn of snapshot.turns) if (turn.diff?.files.length || turn.artifacts?.length) turnIds.add(turn.id);
	for (const item of snapshot.items) {
		if (item.turnId && item.kind === "activity" && TURN_WORK_ACTIVITY_KINDS.has(item.activityKind)) turnIds.add(item.turnId);
	}
	return turnIds;
}

/**
 * The daemon reorders the whole queue, but the dock shows only the user's own
 * prompts. Keep every other queued turn in its slot and fill the dock's slots
 * with its new order.
 */
export function fullQueuedTurnOrder(snapshot: ConversationSnapshot, dockOrder: readonly string[]): string[] {
	const queue = snapshot.turns
		.map((turn, index) => ({ turn, index }))
		.filter(({ turn }) => turn.state === "queued")
		.sort((a, b) => a.turn.requestedAt.localeCompare(b.turn.requestedAt) || a.index - b.index)
		.map(({ turn }) => turn.id);
	const docked = new Set(dockOrder);
	if (!dockOrder.every((turnId) => queue.includes(turnId))) return [...dockOrder];
	let next = 0;
	return queue.map((turnId) => (docked.has(turnId) ? dockOrder[next++]! : turnId));
}

/**
 * Turn ids for messages recorded but not yet sent.
 *
 * The daemon holds a mid-turn message instead of pushing it at a busy agent, so
 * the timeline has to distinguish "waiting to be sent" from "sent".
 */
export function queuedTurnIds(snapshot: ConversationSnapshot): Set<string> {
	return new Set(snapshot.turns.filter((turn) => turn.state === "queued").map((turn) => turn.id));
}

/** The pending approval a user must answer, if any. */
export function pendingApproval(snapshot: ConversationSnapshot): ConversationActivity | undefined {
	return snapshot.items.find(
		(item): item is ConversationActivity =>
			item.kind === "activity" && item.activityKind === "approval" && item.status === "pending",
	);
}

/** The structured question currently blocking the agent, if any. */
export function pendingUserInput(snapshot: ConversationSnapshot): ConversationActivity | undefined {
	return snapshot.items.find(
		(item): item is ConversationActivity =>
			item.kind === "activity" && item.activityKind === "user_input" && item.status === "pending",
	);
}

/** Where a batched queued turn went: a steer that carried it, or else a queue drain into `deliveredWithTurnId`. */
export interface BatchedDelivery {
	turnId: string;
	deliveredWithTurnId: string;
	steerActivityId?: string;
}
