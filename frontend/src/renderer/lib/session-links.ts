import { artifactAtPath } from "../../../../packages/shared/artifacts/deliverables";
import { isAppLink } from "./app-links";
import { decodePath } from "./workspace-file-path";

/** `hostId` is set when the session is not on the machine its chat runs on: that machine's ID, or `cloud`. */
export type SessionLinkTarget = { projectId: string; sessionId: string; hostId?: string };
export type ArtifactLinkTarget = SessionLinkTarget & { path: string };
export type ResolvedSessionLink = SessionLinkTarget & { isTerminated: boolean };
export type SessionLinkWorkspace = {
	id: string;
	sessions: Array<{ id: string; isTerminated?: boolean; status?: string }>;
};

const SESSION_LINK_PREFIX = "ao://sessions/";
const WEB_SESSION_LINK_PREFIX = "https://orchestrator.inc/open/session/";
const WEB_PROJECT_LINK_PREFIX = "https://orchestrator.inc/open/project/";
const ARTIFACT_SEGMENT = "artifacts";
const LINK_HOST = /\?host=([^?#&/\s]+)$/;
/** The `host` of a link to a Cloud session, as in its web link. */
export const CLOUD_LINK_HOST = "cloud";
// Session and artifact links, and in-app place links (app-links.ts).
const RAW_SESSION_LINK = /ao:\/\/(?:sessions|settings|artifacts|automations|projects)\b\S*/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const TRAILING_DELIMITERS = [
	["(", ")"],
	["[", "]"],
	["{", "}"],
	["<", ">"],
	["\"", "\""],
	["'", "'"],
	["`", "`"],
	["“", "”"],
	["‘", "’"],
	["«", "»"],
	["‹", "›"],
] as const;

/** Strictly parse the in-app session route, `ao://sessions/{project}/{session}`, with `?host={machine}` for one elsewhere. */
export function parseSessionLink(value: string): SessionLinkTarget | undefined {
	const { segments, host } = splitLinkHost(value);
	return segments?.length === 2 ? sessionTarget(segments, host) : undefined;
}

/** Strictly parse the in-app artifact route, `ao://sessions/{project}/{session}/artifacts/{path}`, with `?host={machine}` for one elsewhere. */
export function parseArtifactLink(value: string): ArtifactLinkTarget | undefined {
	const { segments, host } = splitLinkHost(value);
	if (!segments || segments.length < 4 || segments[2] !== ARTIFACT_SEGMENT) return undefined;
	const target = sessionTarget(segments.slice(0, 2), host);
	if (!target) return undefined;
	const path: string[] = [];
	for (const segment of segments.slice(3)) {
		const decoded = decodeSegment(segment);
		if (!decoded?.trim() || decoded === "." || decoded === ".." || /[/\\]/.test(decoded)) return undefined;
		path.push(decoded);
	}
	return { ...target, path: path.join("/") };
}

/** The canonical session route, `ao://sessions/{project}/{session}`, with each id percent-encoded. */
export function sessionLink(projectId: string, sessionId: string, hostId?: string): string {
	return `${SESSION_LINK_PREFIX}${encodeURIComponent(projectId)}/${encodeURIComponent(sessionId)}${hostId ? `?host=${encodeURIComponent(hostId)}` : ""}`;
}

export function cloudSessionWebLink(projectId: string, sessionId: string, orgId: string): string {
	return `${WEB_SESSION_LINK_PREFIX}${encodeURIComponent(projectId)}/${encodeURIComponent(sessionId)}?${new URLSearchParams({ host: "cloud", org: orgId })}`;
}

/**
 * The web page that opens a Cloud project in the app; it grants nothing, so it
 * opens only for people with access. `org` names the owning organization, as in
 * session links; the app doesn't read it yet and finds projects shared from
 * another organization in the shared list instead.
 */
export function cloudProjectWebLink(projectId: string, orgId: string): string {
	return `${WEB_PROJECT_LINK_PREFIX}${encodeURIComponent(projectId)}?${new URLSearchParams({ host: "cloud", org: orgId })}`;
}

export function isWebSessionLink(value: string): boolean {
	return value.startsWith(WEB_SESSION_LINK_PREFIX);
}

/** The in-app route of a session's web link: plain for a session in `workspaces`, else naming the machine or Cloud the link names. */
export function sessionLinkForWebLink(value: string, workspaces: Array<{ id: string; sessions: Array<{ id: string; url?: string }> }>): string | undefined {
	for (const workspace of workspaces) {
		const session = workspace.sessions.find((entry) => entry.url === value);
		if (session) return sessionLink(workspace.id, session.id);
	}
	const target = parseWebSessionLink(value);
	return target && sessionLink(target.projectId, target.sessionId, target.hostId);
}

export function parseWebSessionLink(value: string): SessionLinkTarget | undefined {
	if (!isWebSessionLink(value) || !URL.canParse(value)) return undefined;
	const { origin, pathname, searchParams } = new URL(value);
	const hostId = searchParams.get("host")?.trim();
	const path = `${origin}${pathname}`;
	return hostId && isWebSessionLink(path) ? parseSessionLink(`${SESSION_LINK_PREFIX}${path.slice(WEB_SESSION_LINK_PREFIX.length)}?host=${encodeURIComponent(hostId)}`) : undefined;
}

/** The canonical artifact route for a slash-separated path inside a session's artifact directory. */
export function artifactLink(projectId: string, sessionId: string, path: string): string {
	const encodedPath = path.split("/").map(encodeURIComponent).join("/");
	return `${SESSION_LINK_PREFIX}${encodeURIComponent(projectId)}/${encodeURIComponent(sessionId)}/${ARTIFACT_SEGMENT}/${encodedPath}`;
}

type ArtifactPathWorkspace = { id: string; sessions: Array<{ id: string; artifactFiles?: Array<{ path: string; previousPaths?: string[] }> }> };

const ARTIFACT_DIRECTORY_MARKER = `/${ARTIFACT_SEGMENT}/`;

/**
 * The forms a link target can name an artifact by: as written, then with its
 * percent escapes decoded (Markdown encodes a link's target, a space as %20,
 * while a session lists the name as written). Each drops the link's query or
 * fragment (`?raw`, `#L10`) before decoding, so a name's own "#" or "?"
 * (%23, %3F) stays, and uses forward slashes, so a Windows path matches too.
 */
function linkTargetForms(value: string): string[] {
	const written = value.trim().split(/[?#]/, 1)[0]!;
	return [...new Set([written, decodePath(written)].map((form) => form.replace(/\\/g, "/")))];
}

/** True when a link target has an artifact directory segment, `.../artifacts/...`. */
export function hasArtifactDirectorySegment(value: string): boolean {
	return linkTargetForms(value).some((form) => form.includes(ARTIFACT_DIRECTORY_MARKER));
}

/**
 * The artifact route for a link target naming a listed session artifact, as
 * `{session}/{path}` or as a path containing `/artifacts/{session}/{path}`,
 * read as a link: without its query or fragment, as written or decoded.
 */
export function artifactLinkForTarget(value: string, workspaces: ArtifactPathWorkspace[]): string | undefined {
	for (const form of linkTargetForms(value)) {
		const link = listedArtifactLink(form, workspaces);
		if (link) return link;
	}
	return undefined;
}

/**
 * The artifact route for text naming a listed session artifact (inline code,
 * a worker report's artifact line), either as `{session}/{path}` or as a path
 * containing `/artifacts/{session}/{path}`. The text is a file path, where
 * "#" and "?" are part of the name, so it is matched as written first; then as
 * a link target, for a line or query written after it.
 */
export function artifactLinkForPath(value: string, workspaces: ArtifactPathWorkspace[]): string | undefined {
	const normalized = value.trim().replace(/\\/g, "/");
	const listed = listedArtifactLink(normalized, workspaces);
	if (listed) return listed;
	// Read as a link only when what follows "#" or "?" is a reference to a
	// place in the file: an unlisted `plan.md#draft` is its own file, never
	// the listed plan.md.
	const suffix = /[?#].*$/.exec(normalized)?.[0];
	return suffix === undefined || FILE_REFERENCE_SUFFIX.test(suffix) ? artifactLinkForTarget(value, workspaces) : undefined;
}

/** A line reference (`#L10`, `#L3-L7`, `#L2C4`) or `?raw` after a file path. */
const FILE_REFERENCE_SUFFIX = /^(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|\?raw)$/i;

function listedArtifactLink(normalized: string, workspaces: ArtifactPathWorkspace[]): string | undefined {
	const candidates = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) ? [] : [normalized];
	for (let index = normalized.indexOf(ARTIFACT_DIRECTORY_MARKER); index >= 0; index = normalized.indexOf(ARTIFACT_DIRECTORY_MARKER, index + 1)) {
		candidates.push(normalized.slice(index + ARTIFACT_DIRECTORY_MARKER.length));
	}
	for (const candidate of candidates) {
		const slash = candidate.indexOf("/");
		if (slash <= 0) continue;
		const sessionId = candidate.slice(0, slash);
		const path = candidate.slice(slash + 1);
		for (const workspace of workspaces) {
			const session = workspace.sessions.find((entry) => entry.id === sessionId);
			const file = artifactAtPath(session?.artifactFiles, path);
			if (file) return artifactLink(workspace.id, sessionId, file.path);
		}
	}
	return undefined;
}

/**
 * A file path's place in one session's artifact directory (the worker writes
 * a session's artifacts under `.../artifacts/{session}/`). Undefined for any
 * other path, and for one that steps out of the directory. The path is a file
 * path, not a link: "#" and "?" are part of the name, so a link's query or
 * fragment is cut before its escapes are decoded, by whoever reads the link.
 */
export function sessionArtifactPath(path: string, sessionId: string): string | undefined {
	const normalized = path.trim().replace(/\\/g, "/");
	const marker = `${ARTIFACT_DIRECTORY_MARKER}${sessionId}/`;
	const index = normalized.indexOf(marker);
	if (!sessionId || index < 0) return undefined;
	const artifact = normalized.slice(index + marker.length);
	return artifact.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..") ? artifact : undefined;
}

/** True for any in-app route: a session, one of its artifacts, or a place in the app (app-links.ts). */
export function isAoLink(value: string): boolean {
	return parseSessionLink(value) !== undefined || parseArtifactLink(value) !== undefined || isAppLink(value);
}

function splitLinkHost(value: string): { segments?: string[]; host?: string } {
	const host = LINK_HOST.exec(value);
	return { segments: linkSegments(host ? value.slice(0, host.index) : value), host: host?.[1] };
}

function linkSegments(value: string): string[] | undefined {
	if (!value.startsWith(SESSION_LINK_PREFIX) || value.includes("?") || value.includes("#")) return undefined;
	const segments = value.slice(SESSION_LINK_PREFIX.length).split("/");
	return segments.some((segment) => segment.length === 0) ? undefined : segments;
}

function sessionTarget([project, session]: string[], host?: string): SessionLinkTarget | undefined {
	const projectId = decodeSegment(project!);
	const sessionId = decodeSegment(session!);
	if (!projectId?.trim() || !sessionId?.trim() || projectId.includes("/") || sessionId.includes("/")) return undefined;
	if (host === undefined) return { projectId, sessionId };
	const hostId = decodeSegment(host)?.trim();
	return hostId ? { projectId, sessionId, hostId } : undefined;
}

function decodeSegment(segment: string): string | undefined {
	try {
		return decodeURIComponent(segment);
	} catch {
		return undefined;
	}
}

export function isSessionLink(value: string): boolean {
	return parseSessionLink(value) !== undefined;
}

export function resolveSessionLink(value: string, workspaces: SessionLinkWorkspace[]): ResolvedSessionLink | undefined {
	const target = parseSessionLink(value) ?? parseArtifactLink(value);
	if (!target || target.hostId) return undefined;
	// Remote hosts merge into one list and each contributes its own standalone
	// entry, so several workspaces can share an id; the first id match is not
	// necessarily the one holding the session.
	for (const workspace of workspaces) {
		if (workspace.id !== target.projectId) continue;
		const session = workspace.sessions.find((candidate) => candidate.id === target.sessionId);
		if (session) return { projectId: target.projectId, sessionId: target.sessionId, isTerminated: session.isTerminated === true || session.status === "terminated" };
	}
	return undefined;
}

/** Find raw session and artifact links without swallowing prose punctuation adjacent to them. */
export function findSessionLinks(text: string): Array<{ start: number; end: number; text: string }> {
	const matches: Array<{ start: number; end: number; text: string }> = [];
	for (const match of text.matchAll(RAW_SESSION_LINK)) {
		const candidate = trimSessionLinkCandidate(match[0], text.slice(0, match.index));
		if (!isAoLink(candidate)) continue;
		matches.push({ start: match.index, end: match.index + candidate.length, text: candidate });
	}
	return matches;
}

// A bare session link in raw Markdown, where emphasis, quotes, brackets and table bars can follow it.
const MARKDOWN_SESSION_LINK = /(?:ao:\/\/sessions|https:\/\/orchestrator\.inc\/open\/session)\/[^\s<>()[\]{}*`'"|“”‘’«»‹›「」『』（）【】《》〈〉。，、！？；：…]+/g;
const PRIVATE_USE = /[\ue000-\uf8ff]/;

/**
 * Markdown with each bare session link as a private-use character, and the `restore` that puts the sessions' titles there
 * once the Markdown is cleaned up, so the cleanup changes no title. A link nobody can name stays as written.
 */
export function markSessionLinks(markdown: string, titleOf: (target: SessionLinkTarget) => string | undefined): { text: string; restore: (cleaned: string) => string } {
	const titles: string[] = [];
	// Text with private-use characters of its own gets the titles at once, so none of its characters turns into a title.
	const direct = PRIVATE_USE.test(markdown);
	let text = "";
	let cursor = 0;
	for (const match of markdown.matchAll(MARKDOWN_SESSION_LINK)) {
		const link = match[0].replace(/[_~.,;:!?]+$/, "");
		const target = markdown.slice(0, match.index).endsWith("](") ? undefined : parseSessionLink(link) ?? parseWebSessionLink(link);
		const title = target && titleOf(target)?.trim();
		if (!title) continue;
		const end = match.index + link.length;
		const autolink = markdown[match.index - 1] === "<" && markdown[end] === ">";
		text += markdown.slice(cursor, autolink ? match.index - 1 : match.index) + (direct ? title : String.fromCharCode(0xe000 + titles.push(title) - 1));
		cursor = autolink ? end + 1 : end;
	}
	return {
		text: text + markdown.slice(cursor),
		restore: (cleaned) => direct ? cleaned : cleaned.replace(/[\ue000-\uf8ff]/g, (mark) => titles[mark.charCodeAt(0) - 0xe000] ?? mark),
	};
}

function trimSessionLinkCandidate(value: string, precedingText: string): string {
	let candidate = value;
	let leading = precedingText;
	let previous = "";
	while (candidate !== previous) {
		previous = candidate;
		if (leading.endsWith("&lt;") && candidate.endsWith("&gt;")) {
			candidate = candidate.slice(0, -"&gt;".length);
			leading = leading.slice(0, -"&lt;".length);
		}
		candidate = candidate.replace(TRAILING_PUNCTUATION, "");
		for (const [opening, closing] of TRAILING_DELIMITERS) {
			if (!candidate.endsWith(closing)) continue;
			const unbalanced = opening !== closing && count(candidate, opening) < count(candidate, closing);
			const wrapsSymmetric = opening === closing && leading.endsWith(opening);
			if (unbalanced || wrapsSymmetric) {
				candidate = candidate.slice(0, -closing.length);
				if (wrapsSymmetric) leading = leading.slice(0, -opening.length);
			}
		}
	}
	return candidate;
}

function count(value: string, character: string): number {
	return [...value].filter((entry) => entry === character).length;
}

type MarkdownNode = { type: string; value?: string; url?: string; children?: MarkdownNode[] };
type TextMatch = { start: number; end: number; node: MarkdownNode };

const linkNode = (url: string, text: string): MarkdownNode => ({ type: "link", url, children: [{ type: "text", value: text }] });

/** remark plugin that linkifies only raw canonical session and artifact URLs outside code. */
export function remarkSessionLinks() {
	return (tree: MarkdownNode) =>
		visitMarkdown(tree, (text) => findSessionLinks(text).map((link) => ({ ...link, node: linkNode(link.text, link.text) })));
}

// CJK and Arabic sentence marks always separate clauses; paired CJK brackets stay inside rooted paths when balanced.
const CJK_ARABIC_SENTENCE_MARKS = "\u060C\u061B\u061F\u06D4\u3001\u3002\uFF01\uFF0C\uFF0E\uFF1A\uFF1B\uFF1F\uFF61\uFF64";
const CJK_BRACKET_PAIRS = [
	["\u3008", "\u3009"],
	["\u300A", "\u300B"],
	["\u300C", "\u300D"],
	["\u300E", "\u300F"],
	["\u3010", "\u3011"],
	["\u3014", "\u3015"],
	["\uFF08", "\uFF09"],
	["\uFF3B", "\uFF3D"],
	["\uFF5B", "\uFF5D"],
	["\uFF62", "\uFF63"],
] as const;
const CJK_BRACKET_OPEN_FOR_CLOSE = new Map<string, string>(CJK_BRACKET_PAIRS.map(([open, close]) => [close, open]));
const CJK_BRACKET_CLOSE_FOR_OPEN = new Map<string, string>(CJK_BRACKET_PAIRS);
const CJK_ARABIC_MARKS = `${CJK_ARABIC_SENTENCE_MARKS}\u3008-\u3011\u3014\u3015\uFF08\uFF09\uFF3B\uFF3D\uFF5B\uFF5D\uFF62\uFF63`;
const LEADING_CJK_ARABIC = new RegExp(`^[${CJK_ARABIC_MARKS}]+`);
const NEXT_CJK_ARABIC = new RegExp(`[${CJK_ARABIC_MARKS}]`, "g");
// Quotes and brackets around a word, and the prose punctuation after it.
const LEADING_WRAP = /^[("'“‘[<]+/;
const TRAILING_WRAP = /[)"'”’\]>.,;:!?]+$/;
// `~/x`, `./x`, `/a/b`; a bare `/word` reads as a slash command, not a path.
const ROOTED_PATH = /^(?:~|\.{1,2})\/\S|^\/[^\s/]+\//;
const ROOTED_FILE_END = /(?:\.[\p{L}\p{N}_@+-]+(?::\d+){0,2}|:\d+(?::\d+)?)$/u;
// `a/b/c`, or `a/b.ext` (`a/b.test.tsx`, `a/.env.local`), optionally with `:line[:col]`. A single `and/or` is prose.
const RELATIVE_PATH = /^[\w.-]+(?:\/[\w.@+-]+){2,}(?::\d+){0,2}$|^[\w.-]+\/[\w@+-]*(?:\.[\w@+-]+)+(?::\d+){0,2}$/;

function hasBracketedPathContinuation(raw: string, openIndex: number, open: string, close: string): boolean {
	let depth = 0;
	for (let index = openIndex; index < raw.length; index += 1) {
		const ch = raw[index]!;
		if (CJK_ARABIC_SENTENCE_MARKS.includes(ch)) return false;
		if (ch === open) depth += 1;
		else if (ch === close) {
			depth -= 1;
			if (depth === 0) {
				const next = raw[index + 1];
				return next === "/" || (next === "." && index + 2 < raw.length && !CJK_ARABIC_SENTENCE_MARKS.includes(raw[index + 2]!));
			}
		}
	}
	return false;
}

/**
 * Plain-text references in prose nobody formatted: file paths become inline code,
 * and words that are ids of `sessionProjects` become links to those sessions.
 */
export function findPlainReferences(text: string, sessionProjects: ReadonlyMap<string, string>): TextMatch[] {
	const matches: TextMatch[] = [];
	for (const word of text.matchAll(/\S+/g)) {
		const raw = word[0];
		let cursor = 0;
		while (cursor < raw.length) {
			cursor += LEADING_CJK_ARABIC.exec(raw.slice(cursor))?.[0].length ?? 0;
			if (cursor >= raw.length) break;
			const lead = LEADING_WRAP.exec(raw.slice(cursor))?.[0].length ?? 0;
			const tokenStart = cursor + lead;
			const rooted = ROOTED_PATH.test(raw.slice(tokenStart));
			let end = raw.length;
			NEXT_CJK_ARABIC.lastIndex = tokenStart;
			for (let mark = NEXT_CJK_ARABIC.exec(raw); mark; mark = NEXT_CJK_ARABIC.exec(raw)) {
				if (!rooted) {
					end = mark.index;
					break;
				}
				const ch = mark[0];
				const prefix = raw.slice(tokenStart, mark.index);
				const opening = CJK_BRACKET_OPEN_FOR_CLOSE.get(ch);
				const closing = CJK_BRACKET_CLOSE_FOR_OPEN.get(ch);
				const stopsRooted = CJK_ARABIC_SENTENCE_MARKS.includes(ch)
					|| (opening !== undefined
						? count(prefix, opening) <= count(prefix, ch)
						: ROOTED_FILE_END.test(prefix.replace(TRAILING_WRAP, ""))
							&& !(closing !== undefined && hasBracketedPathContinuation(raw, mark.index, ch, closing)));
				if (stopsRooted) {
					end = mark.index;
					break;
				}
			}
			const token = raw.slice(tokenStart, end).replace(TRAILING_WRAP, "");
			if (token) {
				const projectId = sessionProjects.get(token);
				const node = projectId
					? linkNode(`${SESSION_LINK_PREFIX}${encodeURIComponent(projectId)}/${encodeURIComponent(token)}`, token)
					: ROOTED_PATH.test(token) || RELATIVE_PATH.test(token)
						? { type: "inlineCode", value: token }
						: undefined;
				if (node) matches.push({ start: word.index + tokenStart, end: word.index + tokenStart + token.length, node });
			}
			cursor = end;
		}
	}
	return matches;
}

/** remark plugin for `findPlainReferences`, outside code and links. */
export function remarkPlainReferences(sessionProjects: ReadonlyMap<string, string>) {
	return (tree: MarkdownNode) => visitMarkdown(tree, (text) => findPlainReferences(text, sessionProjects));
}

function visitMarkdown(node: MarkdownNode, find: (text: string) => TextMatch[]): void {
	// An authored link, inline or by reference, keeps its own target; a link inside it would fire both.
	if (!node.children || node.type === "code" || node.type === "inlineCode" || node.type === "link" || node.type === "linkReference") return;
	for (let index = 0; index < node.children.length; index += 1) {
		const child = node.children[index]!;
		if (child.type !== "text" || !child.value) {
			visitMarkdown(child, find);
			continue;
		}
		const matches = find(child.value);
		if (matches.length === 0) continue;
		const replacement: MarkdownNode[] = [];
		let cursor = 0;
		for (const match of matches) {
			if (match.start > cursor) replacement.push({ type: "text", value: child.value.slice(cursor, match.start) });
			replacement.push(match.node);
			cursor = match.end;
		}
		if (cursor < child.value.length) replacement.push({ type: "text", value: child.value.slice(cursor) });
		node.children.splice(index, 1, ...replacement);
		index += replacement.length - 1;
	}
}
