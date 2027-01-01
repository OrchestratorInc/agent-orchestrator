/**
 * AO's automation messages and worker reports, read back from the fixed text AO
 * writes for each, so the timeline can draw each as what it is instead of one
 * generic "automation" card.
 *
 * A port of the desktop's readers (frontend/src/renderer/components/chat/
 * AutomationMessage.tsx and WorkerUpdates.tsx). Keep the two in step: a change
 * to an AO message template needs its reader changed in both places.
 */
// ponytail: parses the daemon's prompt text, as the desktop does; structured rows on the message would end the guess on both clients.

import type { ConversationItem } from "./types";
import { readCloudFeedbackText, samePullRequest, type FailedCheck, type PullRequestAutomation, type PullRequestRef, type PullRequestState, type ReviewComment } from "../../../shared/chat/pull-request-automation";
import { firstLineTime, LOGIN, pullRequestLineFacts, pullRequestLineKey, pullRequestRef, readPullRequestMessage } from "../../../shared/chat/pull-request-watch";

export type { FailedCheck, PullRequestAutomation, PullRequestRef, PullRequestState, ReviewComment };

/* -------------------------------------------------------------------------- */
/* worker reports                                                              */
/* -------------------------------------------------------------------------- */

export type WorkerUpdate = {
	key: string;
	/** The report state (`needs_input`, `stuck`, `done`, ...); absent for a direct message. */
	state?: string;
	name: string;
	sessionId?: string;
	projectId?: string;
	body: string;
	createdAt: string;
};

const REPORTS_HEADER = "Reports since your previous turn:";
// One entry per `[state] [name](ao://sessions/<project>/<session>)`, as report.PreparedBatch.Render writes it,
// or `[state] ao://sessions/<project>/<session>` with no name, as older daemons wrote it.
const REPORT_ENTRY = /\n\n\[([a-z_]+)\] (?:\[((?:\\.|[^\]\\])*)\]\(ao:\/\/sessions\/([^/)\s]+)\/([^)\s]+)\)|ao:\/\/sessions\/([^/\s]+)\/(\S+))(?: \(repeated \d+ times\))?/g;
const ARTIFACT_LINE = /^artifact: (\S+)$/;
// The `[from <session> "<name>"]` prefix `ao send` puts on a worker's message.
const SENDER_PREFIX = /^\[from (?:worker\s+)?([\w.-]+)(?:\s+"([^"]*)")?\]/;
const WORKER_REPORT_OPEN = "<ao-worker-reports>";
const WORKER_REPORT_CLOSE = "</ao-worker-reports>";

function decode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

export function parseReports(text: string, createdAt: string, keyPrefix: string): WorkerUpdate[] {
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

/** What the user typed, without the worker reports the daemon folded in because the orchestrator was busy. */
export function humanVisibleText(text: string): string {
	if (!text.endsWith(WORKER_REPORT_CLOSE)) return text;
	const reportStart = text.lastIndexOf(`\n\n${WORKER_REPORT_OPEN}\n`);
	return reportStart < 0 ? text : text.slice(0, reportStart);
}

const VIA_PREFIX = /^\[via ([^\]#\n]{1,60}?)(?: #[^\]\n]*)?\]\s*/;

/** The user's own message shared from their chat with another orchestrator, and that orchestrator's name. */
export const sharedFrom = cachedBy((item): { name: string; body: string } | null => {
	const [raw, sender] = item.kind === "message"
		? item.role === "user" && item.origin === "automation" && item.authoredByUser && !item.senderSessionId ? [item.text, item.senderDisplayName] : []
		: item.detail?.event === "steer" && !item.detail.senderSessionId ? [item.detail.text ?? item.summary, item.detail.senderDisplayName] : [];
	if (raw === undefined || !sender?.trim()) return null;
	const text = humanVisibleText(raw);
	const via = VIA_PREFIX.exec(text);
	if (!via) return null;
	const body = text.slice(via[0].length);
	// The agent may have typed its own header after the one `ao send` wrote.
	const host = item.kind === "message" ? item.senderHost : item.detail?.senderHost;
	return { name: sender.trim(), body: host?.sessionId ? stripSenderPrefix(body, host.sessionId) : body };
});

export function stripSenderPrefix(text: string, senderSessionId: string): string {
	const escaped = senderSessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return text.replace(new RegExp(`^(?:\\[(?:from|via) (?:worker\\s+)?${escaped}(?:\\s+"[^"]*")?\\]\\s*)+`), "");
}

/** Items never change in place, so each is parsed once however often the timeline renders. */
function cachedBy<T>(read: (item: ConversationItem) => T): (item: ConversationItem) => T {
	const cache = new WeakMap<ConversationItem, T>();
	return (item) => {
		if (!cache.has(item)) cache.set(item, read(item));
		return cache.get(item)!;
	};
}

/** AO Cloud's copy of a message that mentioned this orchestrator in another chat. Someone waits for its answer, so it and the reply show. */
export function isRelayedMention(item: ConversationItem): boolean {
	return item.kind === "message" && item.role === "user" && item.origin === "automation" && Boolean(item.clientMessageId?.startsWith("orchestrator-mention:"));
}

/** What a worker sent, when this message is one: a direct `ao send` or a batch of reports. */
export const workerUpdatesOf = cachedBy((item): WorkerUpdate[] => {
	// Another agent's message that arrived mid-turn is a steer; the daemon names its sender.
	if (item.kind === "activity") {
		const sender = item.detail?.event === "steer" ? item.detail.senderSessionId?.trim() : undefined;
		if (!sender) return [];
		return [{
			key: item.id,
			name: item.detail?.senderDisplayName?.trim() || sender,
			sessionId: sender,
			projectId: item.detail?.senderProjectId,
			body: stripSenderPrefix(item.detail?.text ?? item.summary, sender).trim(),
			createdAt: item.createdAt,
		}];
	}
	// A relayed mention names the chat it came from, but a person wrote it, not that chat's agent.
	if (item.role !== "user" || item.origin === "human" || isRelayedMention(item)) return [];
	const prefix = SENDER_PREFIX.exec(item.text);
	const sender = item.senderSessionId?.trim() || prefix?.[1];
	if (sender) {
		return [{
			key: item.id,
			name: item.senderDisplayName?.trim() || prefix?.[2]?.trim() || sender,
			sessionId: sender,
			projectId: item.senderProjectId,
			body: stripSenderPrefix(item.text, sender).trim(),
			createdAt: item.createdAt,
		}];
	}
	return parseReports(item.text, item.createdAt, item.id);
});

/** Reports the daemon folded into a human message because the orchestrator was busy. */
export const piggybackedUpdates = cachedBy((item): WorkerUpdate[] => {
	if (item.kind !== "message" || item.role !== "user" || item.origin !== "human") return [];
	const visible = humanVisibleText(item.text);
	if (visible === item.text) return [];
	const envelope = item.text.slice(visible.length).trim().replace(/^<ao-worker-reports>/, "").replace(/<\/ao-worker-reports>$/, "").trim();
	return parseReports(envelope, item.createdAt, `${item.id}:reports`);
});

/** Each worker's newest update key; an older "needs you" has been overtaken. */
export function latestWorkerUpdateKeys(items: readonly ConversationItem[]): ReadonlySet<string> {
	const latest = new Map<string, string>();
	for (const item of items) {
		for (const update of [...piggybackedUpdates(item), ...workerUpdatesOf(item)]) latest.set(update.sessionId ?? update.key, update.key);
	}
	return new Set(latest.values());
}

const plain = (text: string) =>
	text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");

export function splitArtifacts(body: string): { text: string; artifacts: string[] } {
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

/* -------------------------------------------------------------------------- */
/* automation messages                                                         */
/* -------------------------------------------------------------------------- */


export type FileFeedback = {
	path: string;
	line?: number;
	/** The commented line's code, when the comment was on one. */
	code?: string;
	/** Text selected in a rendered view, when the comment was on a selection. */
	quote?: string;
	/** The comment was on the whole file, not a line. */
	wholeFile?: boolean;
	feedback: string;
};

export type BrowserAnnotation = { number: number; target: string; text: string; comment: string; changes: string[] };
export type BrowserFeedback = { pageTitle: string; pageUrl: string; items: BrowserAnnotation[]; screenshotCount: number };
export type GitAction = "createPR" | "createDraftPR" | "commit" | "commitPush" | "push";
export type AutomationNotice = "orchestratorReplaced" | "contextCarried" | "reviewTask";

export type Automation =
	| { kind: "fileFeedback"; comments: FileFeedback[] }
	| { kind: "diffSelection"; path: string; start?: number; end?: number; instruction: string }
	| { kind: "gitAction"; action: GitAction; base?: string }
	| { kind: "browserFeedback"; annotations: BrowserFeedback }
	| PullRequestAutomation
	| { kind: "notice"; notice: AutomationNotice };

const PR_LINE = /\nPR: (\S+)\s*$/;

// One check as lifecycle's formatCIFailureMessage writes it. The log tail's fence is
// longer than any backtick run inside it, so a log line cannot end the section.
const FAILED_CHECK = /\nFailed: ([^\n]*) \(([^()\n]*)\)(?:\nFailure URL: (\S+))?(?:\n\nLog tail \(last \d+ lines?\):\n(`{3,})\n([\s\S]*?)\n\4)?\n/y;

function failedChecks(text: string): FailedCheck[] | null {
	const checks: FailedCheck[] = [];
	let at = text.indexOf("\n") + 1;
	while (at > 0) {
		FAILED_CHECK.lastIndex = at;
		const match = FAILED_CHECK.exec(text);
		if (!match) break;
		checks.push({ name: match[1]!, url: match[3], log: match[5] });
		at = FAILED_CHECK.lastIndex;
	}
	return checks.length > 0 && text.startsWith("\nUse the included log tail", at) ? checks : null;
}

// Headings must number 1..N for the N the message announces; a comment body that
// looks like a heading then cannot pose as the next comment.
function reviewComments(text: string, announced: number): ReviewComment[] | null {
	const closing = text.lastIndexOf("\n\nAddress each comment and push fixes.");
	const headings = [...text.matchAll(new RegExp(String.raw`\n\n(\d+)\. ([^\n]+) \(@(${LOGIN})\):\n`, "g"))];
	if (closing < 0 || headings.length !== announced || headings.some((heading, index) => Number(heading[1]) !== index + 1)) return null;
	return headings.map((heading, index) => {
		const end = headings[index + 1]?.index ?? closing;
		const lines = text.slice(heading.index! + heading[0].length, end).replace(/\s+$/, "").split("\n");
		while (lines.length > 0 && /^ {3}(?:https?:\/\/\S+|Thread ID: .*)$/.test(lines.at(-1)!)) lines.pop();
		const at = heading[2] === "(general)" ? undefined : /^(.*?)(?::(\d+))?$/.exec(heading[2]!);
		return { path: at?.[1] || undefined, line: at?.[2] ? Number(at[2]) : undefined, author: heading[3]!, body: lines.join("\n").trim() };
	});
}

// Read from the end: the review URL and ID follow the free-text body.
function changesRequested(text: string): { body: string; url?: string } | null {
	const closing = text.lastIndexOf("\n\nAddress the requested changes and push.");
	if (closing < 0) return null;
	let rest = text.slice(0, closing);
	const id = /\nReview ID: [^\n]*$/.exec(rest);
	if (id) rest = rest.slice(0, id.index);
	const url = /\n\nReview URL: (\S+)$/.exec(rest);
	if (url) rest = rest.slice(0, url.index);
	const bodyAt = rest.indexOf("\n\nReview body:\n");
	return { body: bodyAt < 0 ? "" : rest.slice(bodyAt + "\n\nReview body:\n".length).trim(), url: url?.[1] };
}

function readPullRequestUpdate(text: string): PullRequestAutomation | null {
	const prURL = PR_LINE.exec(text)?.[1];
	if (text.startsWith("There are merge conflicts on ")) {
		const pr = pullRequestRef(text, prURL);
		return pr ? { kind: "mergeConflict", pr } : null;
	}
	if (text.startsWith("CI is failing on ")) {
		const pr = pullRequestRef(text, prURL);
		const checks = pr ? failedChecks(text) : null;
		return pr && checks ? { kind: "ciFailing", pr, checks } : null;
	}
	const announced = /^The following (\d+) unresolved review comment\(s\) are on /.exec(text);
	if (announced) {
		const pr = pullRequestRef(text, prURL);
		const comments = pr ? reviewComments(text, Number(announced[1])) : null;
		return pr && comments ? { kind: "reviewComments", pr, comments, at: firstLineTime(text, "Newest comment posted at") } : null;
	}
	const reviewer = new RegExp(String.raw`^A changes-requested review from @(${LOGIN}) is on `).exec(text);
	if (reviewer) {
		const review = changesRequested(text.replace(PR_LINE, ""));
		const pr = review ? pullRequestRef(text, review.url ?? prURL) : undefined;
		return pr && review ? { kind: "changesRequested", pr, author: reviewer[1], body: review.body, at: firstLineTime(text, "Submitted at") } : null;
	}
	// AO's own reviewer, before its findings became GitHub reviews; only old history carries these.
	if (text.startsWith("[AO reviewer] ")) {
		const url = /^PR: (\S+)$/m.exec(text)?.[1];
		const number = Number(/\/pull\/(\d+)/.exec(url ?? "")?.[1]);
		if (!url || !number) return null;
		const body = /\n\nReview body:\n([\s\S]*?)(?=\n\nReview \d+\n|$)/.exec(text)?.[1] ?? "";
		return { kind: "changesRequested", pr: { number, url }, body: body.trim() };
	}
	return null;
}

// The "- Key: value" lines file-annotations' commentLines writes under "File context:".
function fileFeedback(block: string): FileFeedback | null {
	const feedback = /^Feedback:\n([\s\S]*?)\n\nFile context:\n/.exec(block.trim());
	if (!feedback) return null;
	const fields = new Map<string, string>();
	for (const line of block.slice(block.indexOf("File context:\n")).split("\n")) {
		const field = /^- ([A-Za-z ]+): (.*)$/.exec(line);
		if (field) fields.set(field[1]!, field[2]!);
	}
	const path = fields.get("Path");
	if (!path) return null;
	// Only a new-side line exists in the file Files opens; a deleted line has none.
	const location = fields.get("Location");
	const line = Number(fields.get("New line") ?? /^New side, line (\d+)$/.exec(location ?? "")?.[1]);
	const code = fields.get("Code");
	return {
		path,
		line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
		code: code && code !== "(blank line)" ? code : undefined,
		quote: fields.get("Selected text"),
		wholeFile: location === "Entire file" || undefined,
		feedback: feedback[1]!.trim() === "(empty)" ? "" : feedback[1]!.trim(),
	};
}

// diff-selection's message; its instruction and path are each one line.
const DIFF_SELECTION = /^The user selected lines in the diff viewer and asked for a change\.\n\nInstruction:\n([^\n]*)\n\nFile: ([^\n]+)\n(?:(?:Comparison scope|Workspace version|File fingerprint): [^\n]*\n)*Selected lines (?:(\d+)-(\d+)|[^\n]*):\n\n/;

const BROWSER_ANNOTATIONS = /^<browser_annotations>\n([\s\S]*?)\n<\/browser_annotations>$/;

function quotedField(value: string): string {
	try {
		const parsed: unknown = JSON.parse(value);
		return typeof parsed === "string" ? parsed : value;
	} catch {
		return value;
	}
}

/** The desktop browser's annotation handoff, as formatBrowserAnnotationMessages writes it. */
export function parseBrowserFeedback(message: string): BrowserFeedback | null {
	const match = BROWSER_ANNOTATIONS.exec(message.trim());
	if (!match) return null;
	const lines = (match[1] ?? "").split("\n");
	const after = (prefix: string) => lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trim() ?? "";
	const items: BrowserAnnotation[] = [];
	let current: BrowserAnnotation | null = null;
	let readingChanges = false;
	let readingScreenshots = false;
	let screenshotCount = 0;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const heading = /^Annotation (\d+) \((comment|adjustment)\):$/.exec(line);
		if (heading) {
			current = { number: Number(heading[1]), target: "", text: "", comment: "", changes: [] };
			items.push(current);
			readingChanges = false;
			readingScreenshots = false;
			continue;
		}
		if (line === "Requested visual changes:") {
			readingChanges = true;
			continue;
		}
		if (line === "Reference screenshots:") {
			current = null;
			readingChanges = false;
			readingScreenshots = true;
			continue;
		}
		if (readingScreenshots && line.startsWith("- ")) {
			screenshotCount += 1;
			continue;
		}
		if (!current) continue;
		if (line.startsWith("Target: ")) current.target = line.slice("Target: ".length).trim();
		else if (line.startsWith("Element text: ")) current.text = quotedField(line.slice("Element text: ".length).trim());
		else if (line.startsWith("Comment: ")) current.comment = line.slice("Comment: ".length);
		else if (line.startsWith("Comment (")) {
			const header = /^Comment \((\d+) lines\): /.exec(line);
			if (!header) continue;
			const end = index + Number(header[1]);
			if (end <= index || end > lines.length) continue;
			current.comment = lines.slice(index, end).join("\n").slice(header[0].length);
			index = end - 1;
		} else if (readingChanges && line.startsWith("- ")) current.changes.push(line.slice(2).trim());
	}
	return { pageTitle: quotedField(after("Page: ")) || "Untitled page", pageUrl: after("URL: "), items, screenshotCount };
}

function readUserAction(text: string): Automation | null {
	if (text.startsWith("The user left inline feedback while reviewing a file in AO and asked for a change.\n")) {
		const comment = fileFeedback(text.slice(text.indexOf("\n\n") + 2).replace(/\n\nApply this feedback in the current workspace\.[^\n]*$/, ""));
		return comment ? { kind: "fileFeedback", comments: [comment] } : null;
	}
	if (/^The user left \d+ inline feedback comments? while reviewing files in AO and asked for changes\./.test(text)) {
		const blocks = text.replace(/\n\nApply every comment in the current workspace\.[^\n]*$/, "").split(/\n\nComment \d+:\n/).slice(1);
		const comments = blocks.map(fileFeedback);
		return comments.length > 0 && comments.every(Boolean) ? { kind: "fileFeedback", comments: comments as FileFeedback[] } : null;
	}
	const selection = DIFF_SELECTION.exec(text);
	if (selection) {
		const [, instruction, path, start, end] = selection;
		// The range is numbered by the new side unless an end of it is a deleted
		// line ("- " row); only new-side numbers name a line in the file.
		const rows = text.slice(selection[0].length).split("\n");
		const truncated = rows.at(-1) === "[truncated]";
		const newSide = rows.some((row) => !row.startsWith("-"));
		const startsNew = newSide && rows[0] !== undefined && !rows[0].startsWith("-");
		const endsNew = newSide && !truncated && !rows.at(-1)!.startsWith("-");
		return {
			kind: "diffSelection",
			path: path!,
			start: start && startsNew ? Number(start) : undefined,
			end: start && startsNew && endsNew ? Number(end) : undefined,
			instruction: instruction === "(empty)" ? "" : instruction!,
		};
	}
	// The instructions the git buttons send.
	const createPR = /^Commit any uncommitted changes with a clear message, push this branch, and open a (draft )?pull request against (?:`([^`]+)`|the default branch)\. Give it a descriptive title and summary\.$/.exec(text);
	if (createPR) return { kind: "gitAction", action: createPR[1] ? "createDraftPR" : "createPR", base: createPR[2] };
	if (text === "Commit all uncommitted changes with a clear message. Do not push.") return { kind: "gitAction", action: "commit" };
	if (/^Commit all uncommitted changes with a clear message and push this branch(?: to update PR #\d+)?\.$/.test(text)) return { kind: "gitAction", action: "commitPush" };
	if (/^Push this branch(?: to update PR #\d+)?\.$/.test(text)) return { kind: "gitAction", action: "push" };
	const annotations = parseBrowserFeedback(text);
	return annotations ? { kind: "browserFeedback", annotations } : null;
}

function readNotice(text: string): Automation | null {
	if (text.startsWith("AO is replacing this project orchestrator. Stop coordinating new work now")) return { kind: "notice", notice: "orchestratorReplaced" };
	if (text.startsWith("AO transferred the previous agent's context in hidden system instructions.")) return { kind: "notice", notice: "contextCarried" };
	if (/^Read and follow the AO review task in `[^`]+`\.?$/.test(text)) return { kind: "notice", notice: "reviewTask" };
	return null;
}

/** What an automation message is, read from the text AO wrote for it; null when it is none of the known kinds. */
export function readAutomation(text: string): Automation | null {
	const trimmed = text.trim();
	// AO Cloud's own wording, for its feedback brought back by a session moved here.
	return readUserAction(trimmed) ?? readPullRequestMessage(trimmed, readPullRequestUpdate) ?? readCloudFeedbackText(trimmed) ?? readNotice(trimmed);
}

// A message an agent sent is the agent's, whatever its text says. A pull request
// event AO Cloud sent with the message is read from the event, not its text.
export const automationOf = cachedBy((item): Automation | null =>
	item.kind !== "message" || item.role !== "user" || item.origin === "human" || item.senderSessionId ? null
		: item.pullRequestEvent ?? (/^\s*\[from /.test(item.text) ? null : readAutomation(item.text)),
);

/** What an automation steer is, read as `automationOf` reads a message: null for a person's or an agent's steer. */
export const steeredAutomationOf = cachedBy((item): Automation | null => {
	const detail = item.kind === "activity" ? item.detail : undefined;
	if (detail?.origin !== "automation" || detail.senderSessionId) return null;
	const text = detail.text ?? "";
	return detail.pullRequestEvent ?? (/^\s*\[from /.test(text) ? null : readAutomation(text));
});

/* -------------------------------------------------------------------------- */
/* pull request feedback                                                       */
/* -------------------------------------------------------------------------- */

/**
 * What AO reports of a PR: review comments, failing CI, changes requested,
 * merge conflicts, a watch's result. Only AO's own nudges count, so a human
 * message that reads like one stays a bubble and the feedback after it cannot
 * hide behind it.
 */
function feedbackOf(item: ConversationItem | undefined): PullRequestAutomation | null {
	if (item?.kind !== "message" || item.origin !== "automation") return null;
	const automation = automationOf(item);
	return automation && "pr" in automation ? automation : null;
}

/**
 * The PR a message carries feedback for, when it is AO's nudge. Compare two
 * with `samePullRequest`: the same number in another repository is another PR.
 */
export function pullRequestFeedbackOf(item: ConversationItem | undefined): PullRequestRef | undefined {
	return feedbackOf(item)?.pr;
}

/** Whether two messages draw as one line, as the desktop groups them. */
export function samePullRequestLine(a: ConversationItem | undefined, b: ConversationItem | undefined): boolean {
	const [first, second] = [feedbackOf(a), feedbackOf(b)];
	return Boolean(first && second && samePullRequest(first.pr, second.pr) && pullRequestLineKey(first) === pullRequestLineKey(second));
}

// The same check twice in one report (the daemon can list a check run twice) is
// one row, keeping a log tail when only a later copy carries one.
function uniqueChecks(checks: readonly FailedCheck[]): FailedCheck[] {
	const byKey = new Map<string, FailedCheck>();
	for (const check of checks) {
		const key = `${check.name}\n${check.url ?? ""}`;
		const kept = byKey.get(key);
		if (!kept) byKey.set(key, check);
		else if (!kept.log && check.log) byKey.set(key, { ...kept, log: check.log });
	}
	return [...byKey.values()];
}

// Comments read file by file, in line order; general comments come last.
function byFile<T extends ReviewComment>(comments: readonly T[]): T[] {
	return [...comments].sort((a, b) => {
		if (!a.path || !b.path) return a.path ? -1 : b.path ? 1 : 0;
		return a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0);
	});
}

export const isBotLogin = (login: string) => login.endsWith("[bot]");
export const loginName = (login: string) => login.replace(/\[bot\]$/, "");

/**
 * A comment in a feedback line, with a key that stays its own as more comments
 * arrive and sort in around it: its message's id and its place in that message.
 */
export type FeedbackComment = ReviewComment & { key: string };

export type PullRequestFeedbackSummary = {
	/** The PR, each field from the newest message that has it: AO Cloud's CI feedback names no link, its review comments do. */
	pr: PullRequestRef;
	/** The newest instant the feedback came in: the forge time when AO wrote one, else delivery. */
	at: string;
	/** Every comment, file by file. */
	comments: FeedbackComment[];
	/** How many comments the line counts: a watch can count comments it does not carry. */
	commentCount: number;
	/** The newest CI report's failing checks: an older report's check may pass since. */
	checks: FailedCheck[];
	/** How many checks the line counts, with those a watch left unnamed. */
	checkCount: number;
	/** Who commented, people before bots. */
	authors: string[];
	/** Who requested changes; an empty name is AO's own reviewer. */
	reviewers: string[];
	/** Each review's summary, when it has one. */
	reviews: FeedbackComment[];
	approvers: string[];
	/** The agent's notes on the PR watches the messages answer. */
	notes: string[];
	/** The newest message, which says what a line without comments or checks is about. */
	last: PullRequestAutomation;
};

type PullRequestEntry = { id: string; feedback: PullRequestAutomation; at: string };

/**
 * What AO reported of a PR back to back, as the one line the desktop draws it
 * as: "3 comments from coderabbitai on #9120".
 */
export function pullRequestFeedbackSummary(messages: readonly ConversationItem[]): PullRequestFeedbackSummary | null {
	return summaryOf(messages.flatMap((message) => {
		const feedback = feedbackOf(message);
		return feedback ? [entryOf(message.id, feedback, message.createdAt)] : [];
	}));
}

/** The same line for one event, such as one steered into the running turn. */
export function pullRequestEventSummary(feedback: PullRequestAutomation, createdAt: string): PullRequestFeedbackSummary {
	return summaryOf([entryOf("event", feedback, createdAt)])!;
}

// When it happened on the forge, not when AO delivered it: AO holds PR
// nudges while the agent works, so delivery can lag by a lot.
function entryOf(id: string, feedback: PullRequestAutomation, createdAt: string): PullRequestEntry {
	return { id, feedback, at: ("at" in feedback && feedback.at) || createdAt };
}

const peopleFirst = (logins: Iterable<string>) => [...new Set(logins)].sort((a, b) => Number(isBotLogin(a)) - Number(isBotLogin(b)));

function summaryOf(each: readonly PullRequestEntry[]): PullRequestFeedbackSummary | null {
	const last = each.at(-1);
	if (!last) return null;
	// A forge time and a delivery time differ in their fractional seconds, so compare instants, not strings.
	const at = each.reduce((newest, entry) => (Date.parse(entry.at) > Date.parse(newest) ? entry.at : newest), last.at);
	const comments = each.flatMap(({ id, feedback }) => (feedback.kind === "reviewComments"
		? feedback.comments.map((comment, index): FeedbackComment => ({ ...comment, key: `${id}:${index}` }))
		: []));
	const requested = each.flatMap(({ id, feedback }) => (feedback.kind === "changesRequested" ? [{ id, feedback }] : []));
	const report = each.findLast(({ feedback }) => feedback.kind === "ciFailing")?.feedback;
	const pr: PullRequestRef = { number: last.feedback.pr.number };
	for (const { feedback } of each) {
		if (feedback.pr.title) pr.title = feedback.pr.title;
		if (feedback.pr.url) pr.url = feedback.pr.url;
		if (feedback.pr.repository) pr.repository = feedback.pr.repository;
	}
	const { unread, unlistedChecks, reviewers, approvers, notes } = pullRequestLineFacts(each.map(({ feedback }) => feedback));
	const checks = report?.kind === "ciFailing" ? uniqueChecks(report.checks) : [];
	return {
		pr,
		at,
		comments: byFile(comments),
		commentCount: comments.length || (unread?.count ?? 0),
		checks,
		checkCount: checks.length + unlistedChecks,
		authors: peopleFirst([...comments.map((comment) => comment.author), ...(unread?.authors ?? []), ...reviewers]),
		reviewers: peopleFirst(requested.flatMap(({ feedback }) => feedback.authors ?? [feedback.author ?? ""])),
		reviews: requested.flatMap(({ id, feedback }) => (feedback.body.trim() ? [{ key: `${id}:review`, author: feedback.author ?? "", body: feedback.body }] : [])),
		approvers: peopleFirst(approvers),
		notes,
		last: last.feedback,
	};
}

/** The forges AO reads PRs from. A URL in the text links only to these, so a look-alike message cannot send the user elsewhere. */
export function forgeURL(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const { protocol, hostname } = new URL(url);
		return protocol === "https:" && (hostname === "github.com" || hostname === "gitlab.com") ? url : undefined;
	} catch {
		return undefined;
	}
}

export const GIT_ACTION_LABELS: Record<GitAction, string> = {
	createPR: "Create PR",
	createDraftPR: "Create draft PR",
	commit: "Commit",
	commitPush: "Commit & push",
	push: "Push",
};

export const NOTICE_LABELS: Record<AutomationNotice, string> = {
	orchestratorReplaced: "The orchestrator agent is being replaced. A fresh one takes over in a new workspace.",
	contextCarried: "Context carried over from the previous agent",
	reviewTask: "Review task assigned.",
};

/**
 * Where a reported artifact sits in its session's artifact folder, the path the
 * daemon's artifact route serves. Reports name artifacts absolutely
 * (`…/artifacts/<session>/report.md`) or relative to that folder; a path outside
 * it has no entry and is not opened.
 */
export function artifactEntry(path: string, sessionId: string | undefined): string | undefined {
	const trimmed = path.trim().replace(/\\/g, "/");
	if (!trimmed || !sessionId) return undefined;
	let entry = trimmed;
	if (trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed)) {
		const marker = `/artifacts/${sessionId}/`;
		const at = trimmed.lastIndexOf(marker);
		if (at < 0) return undefined;
		entry = trimmed.slice(at + marker.length);
	}
	// The entry is joined into an authenticated daemon URL, so it may only name
	// something inside the folder: no parent steps, whichever form the path took.
	const segments = entry.split("/").filter((segment) => segment !== "" && segment !== ".");
	return segments.length > 0 && !segments.includes("..") ? segments.join("/") : undefined;
}

export type InlineRun = { text: string; href?: string; code?: boolean; strong?: boolean };

// A markdown link, a bare web or session link, inline code, or bold: the inline
// markup workers put in reports. Trailing punctuation stays out of a bare link.
const INLINE = /\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|(ao:\/\/sessions\/[^\s<>()]*[^\s<>().,;:!?'"])|`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;

/** A report's text as runs to draw, its links kept as links. */
export function inlineRuns(text: string): InlineRun[] {
	const runs: InlineRun[] = [];
	let at = 0;
	for (const match of text.matchAll(INLINE)) {
		if (match.index! > at) runs.push({ text: text.slice(at, match.index) });
		if (match[1] !== undefined) runs.push({ text: match[1], href: match[2] });
		else if (match[3] !== undefined || match[4] !== undefined) runs.push({ text: match[0], href: match[0] });
		else if (match[5] !== undefined) runs.push({ text: match[5], code: true });
		else runs.push({ text: match[6]!, strong: true });
		at = match.index! + match[0].length;
	}
	if (at < text.length) runs.push({ text: text.slice(at) });
	return runs;
}

/** A session linked under a title. An escaped bracket matches alone, so a title never starts at one and the search stays linear. */
export const SESSION_LINK = /\\[[\]\\]|\[((?:\\.|[^[\]\\\n])+)\]\((ao:\/\/sessions\/[^\s()]+)\)/g;

/** The project and session an `ao://sessions/<project>/<session>` link names. */
export function sessionLink(href: string): { projectId: string; sessionId: string } | undefined {
	const match = /^ao:\/\/sessions\/([^/?#\s]+)\/([^/?#\s]+)\/?$/.exec(href);
	if (!match) return undefined;
	try {
		return { projectId: decodeURIComponent(match[1]!), sessionId: decodeURIComponent(match[2]!) };
	} catch {
		return undefined;
	}
}

/** The artifact an `ao://sessions/{project}/{session}/artifacts/{path}` link names, read as the desktop's parseArtifactLink reads it. */
export function artifactLink(href: string): { projectId: string; sessionId: string; path: string } | undefined {
	if (!href.startsWith("ao://sessions/") || /[?#]/.test(href)) return undefined;
	const segments = href.slice("ao://sessions/".length).split("/");
	if (segments.length < 4 || segments[2] !== "artifacts") return undefined;
	const decoded: string[] = [];
	for (const segment of segments) {
		let value: string;
		try {
			value = decodeURIComponent(segment);
		} catch {
			return undefined;
		}
		if (!value.trim() || value === "." || value === ".." || /[/\\]/.test(value)) return undefined;
		decoded.push(value);
	}
	return { projectId: decoded[0]!, sessionId: decoded[1]!, path: decoded.slice(3).join("/") };
}

/**
 * Where a link in text an agent or a reviewer wrote may go. That text can repeat
 * whatever the agent read, so a link opens only a session's chat or a page on
 * the forges AO reads PRs from; any other link is drawn as its words.
 */
export function safeLink(href: string): { kind: "session"; projectId: string; sessionId: string } | { kind: "web"; href: string; host: string } | undefined {
	const session = sessionLink(href);
	if (session) return { kind: "session", ...session };
	const web = forgeURL(href);
	return web ? { kind: "web", href: web, host: new URL(web).hostname } : undefined;
}

export type ReportBlock = { kind: "heading" | "paragraph" | "item" | "code"; text: string; marker?: string };

/** A report's blocks: the headings, list items and code fences workers write, and the paragraphs between. */
export function reportBlocks(text: string): ReportBlock[] {
	const blocks: ReportBlock[] = [];
	const lines = text.split("\n");
	let paragraph: string[] = [];
	const flush = () => {
		if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
		paragraph = [];
	};
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index]!;
		const fence = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fence) {
			flush();
			const code: string[] = [];
			for (index += 1; index < lines.length && !lines[index]!.trimStart().startsWith(fence[1]!); index += 1) code.push(lines[index]!);
			blocks.push({ kind: "code", text: code.join("\n") });
			continue;
		}
		const heading = /^#{1,6}\s+(.+)$/.exec(line);
		const item = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(line);
		if (heading) {
			flush();
			blocks.push({ kind: "heading", text: heading[1]!.trim() });
		} else if (item) {
			flush();
			blocks.push({ kind: "item", marker: /\d/.test(item[1]!) ? item[1]! : "•", text: item[2]! });
		} else if (line.trim() === "") {
			flush();
		} else {
			paragraph.push(line);
		}
	}
	flush();
	return blocks;
}

// A run of backticks closed by the same run, or one pair. `ChatMarkdown` draws both as code; a longer
// span holding backticks of its own it does not, so that one is made safe like any text.
const CODE_SPAN = /(?<!`)(`+)[^`\n]+\1(?!`)|`[^`\n]*`/g;
// Innermost first: `[![a](x)](y)` loses its image before its link is read.
const IMAGE = /!\[([^\[\]\n]*)\]\(([^()\s]*)\)/g;
/** Images nested deeper than this keep their brackets, so each one's pass over the text stays bounded. */
const MAX_IMAGE_DEPTH = 64;
// Links, autolinks, and the bare web URLs ChatMarkdown would otherwise link. One pass:
// a label stops at the next `[`, and a target with no `)` is taken whole, not retried from every `[` in it.
const URLS = String.raw`<((?:https?|ao):\/\/[^\s<>]+)>|(https?:\/\/[^\s<]+)`;
const LINK = new RegExp(String.raw`\[([^[\]\n]+)\]\(([^)\s]+)(\)?)|${URLS}`, "g");
const URL_ONLY = new RegExp(URLS, "g");
const URL_END = new Set(".,;:!?'\")]");

/** A web address outside a link: left to be linked where `safeLink` allows, else drawn as code. */
function safeUrl(match: string, auto: string | undefined, bare: string | undefined): string {
	const url = auto ?? bare!;
	let end = url.length;
	while (end > 0 && URL_END.has(url[end - 1]!)) end--;
	if (safeLink(url.slice(0, end))) return match;
	return url.includes("`") ? `\`\` ${url} \`\`` : `\`${url}\``;
}

/** One stretch of Markdown outside code fences, made safe. */
function safeInline(text: string): string {
	// Code spans are set aside, not split on, so a link whose label holds code stays one link.
	const spans: string[] = [];
	let out = text.replace(/\u0000/g, "").replace(CODE_SPAN, (span) => `\u0000${spans.push(span) - 1}\u0000`);
	for (let depth = 0, previous = ""; previous !== out && depth < MAX_IMAGE_DEPTH; depth++) {
		previous = out;
		out = out.replace(IMAGE, (_image, alt: string) => alt);
	}
	// Any left (an unmatched parenthesis in its address, say) ChatMarkdown could still load: escaped, it reads as text.
	out = out.replace(/(?<!\\)!(?=\[)/g, "\\!");
	out = out.replace(LINK, (match, label: string | undefined, href: string | undefined, closed: string | undefined, auto: string | undefined, bare: string | undefined) => {
		if (label !== undefined && href !== undefined) {
			if (!closed) return `[${label}](${href.replace(URL_ONLY, safeUrl)}`;
			const target = safeLink(href);
			if (!target) return label;
			return target.kind === "web" && label !== href ? `${match} (${target.host})` : match;
		}
		return safeUrl(match, auto, bare);
	});
	return out.replace(/\u0000(\d+)\u0000/g, (_token, index: string) => spans[Number(index)]!);
}

/**
 * Markdown an agent or a reviewer wrote, made safe to hand to `ChatMarkdown`, as
 * the desktop's `safeOrigin` does: a link stays a link only where `safeLink`
 * allows, and then names its host when its label is something else; any other
 * link keeps its words, a bare URL becomes code so it cannot be linked, and an
 * image, even one inside a link, becomes its alt text so nothing loads from
 * where the text points. Code is left as written.
 */
export function safeMarkdown(text: string): string {
	return splitFences(text).map((part, index) => index % 2 === 1 ? part : safeInline(part)).join("");
}

/** Markdown around its code fences: the odd parts are fences, drawn as written. */
export function splitFences(text: string): string[] {
	// A fence runs to its closing fence, or to the end of the text when it has none.
	return text.split(/(^ {0,3}(?:`{3,}(?!`)|~{3,}(?!~))[^\n]*\n[\s\S]*?(?:\n {0,3}(?:`{3,}|~{3,})[ \t]*(?=\n|(?![\s\S]))|(?![\s\S])))/m);
}
