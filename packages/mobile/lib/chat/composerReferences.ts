import type { DashboardPR, DashboardSession, OrchestratorLink } from "../api";
import { orchestratorPresentation } from "../orchestrator/identity";
import type { OrchestratorMode } from "../orchestratorMode";
import { sessionTitle } from "../sessionStatus";

export type SessionCandidate = { href: string; title: string; detail?: string; harness?: string; look?: string };
export type PullRequestCandidate = { href: string; number: number; repo?: string; detail?: string };
/** What `@` offers beside orchestrators and files: the project's other sessions and its pull requests. */
export type ReferenceCandidates = { sessions: readonly SessionCandidate[]; pullRequests: readonly PullRequestCandidate[] };

/** A picked session or pull request: the words the field holds for it, and the link the message sends in their place. */
export type ComposerReference = { kind: "session" | "pullRequest"; token: string; title: string; href: string; harness?: string; look?: string };

const TOKEN_TITLE_LENGTH = 40;
const NO_REFERENCES: ComposerReference[] = [];

type Board = { sessions: readonly DashboardSession[]; orchestrators: readonly OrchestratorLink[] };

/** Read once as `@` opens, so rows do not trade places while agents work. */
export function referenceCandidates(board: Board, session: { id: string; projectId: string }, mode: OrchestratorMode): ReferenceCandidates {
	const link = (id: string) => `ao://sessions/${encodeURIComponent(session.projectId)}/${encodeURIComponent(id)}`;
	const own = board.sessions.find((row) => row.id === session.id);
	const orchestrators = board.orchestrators.filter((row) => row.projectId === session.projectId && row.id !== session.id && row.mode === "chat" && !row.isTerminal).slice(0, 1);
	const workers = board.sessions
		.filter((row) => row.projectId === session.projectId && row.id !== session.id && row.kind !== "orchestrator" && row.mode === "chat" && !row.isTerminated && row.status !== "terminated" && !row.needsResume)
		.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? -1 : 1));

	const sessions = [
		...orchestrators.map((row): SessionCandidate => {
			const shown = orchestratorPresentation(mode, row.projectName, row.identity);
			return { href: link(row.id), title: shown.kind === "orchestrator" ? shown.name : "Orchestrator", detail: shown.kind === "orchestrator" ? "Orchestrator" : "This project", harness: row.harness ?? undefined, look: shown.kind === "orchestrator" ? shown.look : undefined };
		}),
		...workers.map((row): SessionCandidate => ({ href: link(row.id), title: oneLine(sessionTitle(row)), detail: row.displayStatus ?? undefined, harness: row.harness ?? undefined })),
	];

	const pullRequests = new Map<string, PullRequestCandidate>();
	for (const owner of own ? [own, ...workers] : workers) {
		const prs = owner.prs ?? (owner.pr ? [owner.pr] : []);
		// This session's pull requests are all offered; another session's only while open.
		for (const pr of owner === own ? [...prs].sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || a.number - b.number) : prs.filter(isOpen)) {
			if (!pr.url || pullRequests.has(pr.url)) continue;
			pullRequests.set(pr.url, { href: pr.url, number: pr.number, repo: pr.repo, detail: pr.title?.trim() || (owner === own ? "This session" : oneLine(sessionTitle(owner))) });
		}
	}
	return { sessions, pullRequests: [...pullRequests.values()] };
}

function isOpen(pr: DashboardPR): boolean {
	return pr.state !== "merged" && pr.state !== "closed";
}

/** `botNames` are the orchestrators `@` can name: a session never takes words that name one. */
export function sessionReference(session: SessionCandidate, picked: readonly ComposerReference[], botNames: readonly string[] = []): ComposerReference {
	const short = session.title.length > TOKEN_TITLE_LENGTH ? `${session.title.slice(0, TOKEN_TITLE_LENGTH).trimEnd()}…` : session.title;
	const taken = new Set(picked.filter((other) => other.href !== session.href).map((other) => other.token.toLowerCase()));
	const id = decodeURIComponent(session.href.slice(session.href.lastIndexOf("/") + 1));
	const namesBot = (token: string) => botNames.some((name) => `@${name}`.toLowerCase().startsWith(token.toLowerCase()) && !joinsWord(name[token.length - 1]));
	let token = `@${short}`;
	while (taken.has(token.toLowerCase()) || namesBot(token)) token += ` (${id})`;
	return { kind: "session", token, title: session.title, href: session.href, harness: session.harness, look: session.look };
}

export function pullRequestReference(pr: PullRequestCandidate, picked: readonly ComposerReference[]): ComposerReference {
	const token = `#${pr.number}`;
	const taken = picked.some((other) => other.href !== pr.href && other.token === token);
	return { kind: "pullRequest", token: taken ? `${pr.repo || pr.href}${token}` : token, title: token, href: pr.href };
}

const joinsWord = (char: string | undefined) => char !== undefined && (/[\w-]/.test(char) || char.toLowerCase() !== char.toUpperCase());

/** Where `text` still holds each reference's words, in order. */
function placesOf(text: string, references: readonly ComposerReference[]): { at: number; end: number; reference: ComposerReference }[] {
	const places: { at: number; end: number; reference: ComposerReference }[] = [];
	// The longest first, so "@Fix login page" is not also "@Fix login".
	for (const reference of [...references].sort((a, b) => b.token.length - a.token.length)) {
		for (let at = text.indexOf(reference.token); at >= 0; at = text.indexOf(reference.token, at + 1)) {
			const end = at + reference.token.length;
			if ((at > 0 && !/[\s([{"'“‘]/.test(text[at - 1]!)) || joinsWord(text[end])) continue;
			if (places.some((place) => at < place.end && end > place.at)) continue;
			places.push({ at, end, reference });
		}
	}
	return places.sort((a, b) => a.at - b.at);
}

/** The references whose words are still in the field: deleting the words drops the reference. */
export function shownReferences(text: string, references: readonly ComposerReference[]): readonly ComposerReference[] {
	if (!references.length || !text) return NO_REFERENCES;
	return [...new Set(placesOf(text, references).map((place) => place.reference))];
}

/** The message to send: each reference's words replaced by its link, as the desktop writes them. */
export function withReferenceLinks(text: string, references: readonly ComposerReference[]): string {
	if (!references.length || !text) return text;
	let sent = "";
	let from = 0;
	for (const { at, end, reference } of placesOf(text, references)) {
		sent += text.slice(from, at) + (reference.kind === "session" ? `[${reference.title.replace(/[\\[\]`*_~<&]/g, "\\$&")}](${reference.href})` : reference.href);
		from = end;
	}
	return sent + text.slice(from);
}

export function withoutReference(text: string, reference: ComposerReference, references: readonly ComposerReference[]): string {
	let kept = "";
	let from = 0;
	for (const place of placesOf(text, references)) {
		if (place.reference !== reference) continue;
		kept += text.slice(from, place.at);
		from = /\s/.test(text[place.end] ?? "") ? place.end + 1 : place.end;
	}
	return kept + text.slice(from);
}

function oneLine(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

export function isComposerReference(value: unknown): value is ComposerReference {
	if (!value || typeof value !== "object") return false;
	const item = value as ComposerReference;
	return (item.kind === "session" || item.kind === "pullRequest") && typeof item.token === "string" && Boolean(item.token) && typeof item.title === "string" && typeof item.href === "string";
}
