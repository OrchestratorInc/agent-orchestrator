/**
 * The composer's suggestion logic, kept out of the component.
 *
 * Everything here is a pure function of (text, caret) plus the candidate lists, so
 * the parts that are easy to get wrong — where a trigger starts, what a selection
 * replaces, where the caret lands — are testable without a DOM or a provider.
 *
 * The editor renders accepted suggestions as atomic chips, but trigger matching
 * and ranking stay plain-text operations here. Keeping that policy independent
 * of Lexical makes the menu deterministic and lets the wire representation remain
 * ordinary text for the agent.
 */

import type { ComposerMention } from "../../lib/cloud-mentions";
import type { ArtifactKind } from "../../types/workspace";
import type { ChatSkill } from "../../types/conversation";
import type { ComposerFeature, ComposerFeatureId } from "./composerFeatures";

/** What kind of thing the caret is currently completing. */
export type TriggerKind = "skill" | "file";

/**
 * An in-progress trigger the caret sits inside.
 *
 * `start` is the index of the trigger character itself, so a replacement can
 * overwrite the sigil along with the query.
 */
export interface ActiveTrigger {
	kind: TriggerKind;
	/** Index of the `/` or `@`. */
	start: number;
	/** Text typed after the sigil, up to the caret. */
	query: string;
}

const TRIGGER_BOUNDARY = /\s/;

/** The longest `@` query with a space in it, so an unmatched `@` early in a long line is not searched for on every keystroke. */
const MAX_MENTION_QUERY = 75;

/**
 * Find the trigger the caret is inside, if any.
 *
 * A sigil only counts at the start of the text or after whitespace. Without that
 * rule an email address or a path like `src/app` would open a menu mid-word, and
 * `and/or` would hijack Enter. Both commands and file mentions can be added after
 * existing prose.
 *
 * A space ends a `/` query. An `@` query keeps single spaces, since names have
 * them; the menu closes by itself once nothing matches what was typed, so Enter
 * still sends prose.
 */
export function findActiveTrigger(text: string, caret: number): ActiveTrigger | undefined {
	let spaced = false;
	for (let i = caret - 1; i >= 0 && !(spaced && caret - i > MAX_MENTION_QUERY + 1); i -= 1) {
		const char = text[i]!;
		if (TRIGGER_BOUNDARY.test(char)) {
			if (char === "\n" || TRIGGER_BOUNDARY.test(text[i - 1] ?? " ") || text[i - 1] === "@") return undefined;
			spaced = true;
			continue;
		}
		if (char !== "/" && char !== "@") continue;

		const preceding = i > 0 ? text[i - 1]! : undefined;
		const atBoundary = preceding === undefined || TRIGGER_BOUNDARY.test(preceding);
		// A slash inside a word is part of a path being typed after `@`
		// (`@src/auth/`), so keep looking for the `@` that started it; with none,
		// `and/or` and `src/app` stay ordinary words.
		if (!atBoundary && char === "/") continue;
		if (!atBoundary || (spaced && char === "/")) return undefined;

		return {
			kind: char === "/" ? "skill" : "file",
			start: i,
			query: text.slice(i + 1, caret),
		};
	}
	return undefined;
}

/**
 * Score a candidate against a query. Lower is better; `null` means no match.
 *
 * The bands (prefix, word boundary, substring) are what make the ordering feel
 * intentional rather than alphabetical: typing "rev" should put `review` above
 * `code-review`, and both above something that only mentions review in its
 * description.
 */
function score(value: string, query: string, base: number): number | null {
	const haystack = value.toLowerCase();
	if (query === "") return base;
	if (haystack === query) return base;
	if (haystack.startsWith(query)) return base + 1;

	// A match after a separator reads as the start of a word to a person.
	for (const marker of ["-", "_", "/", ":", "."]) {
		if (haystack.includes(marker + query)) return base + 2;
	}
	const at = haystack.indexOf(query);
	if (at >= 0) return base + 3 + Math.min(at, 20) / 100;
	return null;
}

/** Word separators a person may or may not type. */
const LOOSE_SEPARATORS = /[-_\s]+/g;

/**
 * {@link score}, ignoring hyphens, underscores and spaces on both sides, so
 * `runaofast`, `run-ao-fast` and `run_ao` find the same skills in the same order.
 * The words are joined and their starts remembered, which keeps the
 * start-of-a-word band: `plan` still ranks `ce-plan` above `explanation`.
 */
function looseScore(value: string, query: string, base: number): number | null {
	const needle = query.replace(LOOSE_SEPARATORS, "");
	if (needle === "") return base;
	const lower = value.toLowerCase();
	// Most candidates do not match at all; rule them out natively before walking
	// a long description character by character on every keystroke.
	if (!lower.replace(LOOSE_SEPARATORS, "").includes(needle)) return null;
	let joined = "";
	const wordStarts: number[] = [];
	let atWordStart = true;
	for (const char of lower) {
		if (char === "-" || char === "_" || /\s/.test(char)) {
			atWordStart = true;
			continue;
		}
		if (atWordStart) wordStarts.push(joined.length);
		// After `/`, `:` or `.` the next character starts a word too.
		atWordStart = char === "/" || char === ":" || char === ".";
		joined += char;
	}
	if (joined === needle) return base;
	if (joined.startsWith(needle)) return base + 1;
	if (wordStarts.some((start) => start > 0 && joined.startsWith(needle, start))) return base + 2;
	const at = joined.indexOf(needle);
	if (at >= 0) return base + 3 + Math.min(at, 20) / 100;
	return null;
}

const NAME_BREAKS = /[\s\-_/:.,;()[\]{}"'`#]+/;

/**
 * {@link looseScore} for a name, where a query with a space is matched word by
 * word: each typed word starts a word of the name, in order. A finished word
 * needs another after it, so `@chat ` stays open for "Chat scroll fix" and
 * closes on a name that ends there.
 */
export function nameScore(name: string, query: string, base: number): number | null {
	if (!/\s/.test(query)) return looseScore(name, query, base);
	const words = name.toLowerCase().split(NAME_BREAKS).filter(Boolean);
	const typed = query.toLowerCase().split(NAME_BREAKS).filter((word, index, all) => word !== "" || index === all.length - 1);
	let first = -1;
	let next = 0;
	for (const part of typed) {
		const at = words.findIndex((word, index) => index >= next && word.startsWith(part));
		if (at < 0) return null;
		if (first < 0) first = at;
		next = at + 1;
	}
	return base + (first === 0 ? 1 : 2) + (next - first === typed.length ? 0 : 1);
}

/** One row in the suggestion menu. */
export interface Suggestion {
	/** Stable key, and the value a selection inserts. */
	value: string;
	/** The label shown. A `/` row shows the name without its slash or `skill:` prefix. */
	label: string;
	/** Secondary line, when there is something worth saying. */
	detail?: string;
	/** Right-aligned provenance, e.g. a skill's scope. */
	badge?: string;
	/** The @ menu's section this row opens or continues; a heading shows where it changes. */
	section?: string;
	/** A person or team: picking it makes a mention chip instead of inserting `value`. */
	mention?: ComposerMention;
	/** A session or pull request: picking it makes its chip instead of inserting `value`. */
	reference?: ComposerReference;
	/**
	 * Opens this level of the menu in place: a group, a plugin's skills or a
	 * folder. A folder still inserts `value` on Enter; the others only open.
	 */
	opens?: MenuLevel;
	/** The level's first row, which goes back to this level. */
	back?: MenuLevel;
	/** An Orchestrator feature: picking it inserts this chip. */
	feature?: ComposerFeature;
	/** An artifact, by its picker key: picking it attaches the file. */
	artifact?: string;
	/** What the row shows before its name, when its kind alone does not say. */
	icon?: SuggestionIcon;
}

/** Where the `/` or `@` menu is: [] is its top level, then each opened level's id. */
export type MenuLevel = readonly string[];

export type SuggestionIcon =
	| { kind: "feature"; id: ComposerFeatureId }
	| { kind: "group"; group: "skills" | "plugin" | "files" | "sessions" | "pullRequests" | "artifacts" | "people" | "orchestrators" }
	| { kind: "skill" }
	| { kind: "compact" }
	| { kind: "agent"; provider: string }
	| { kind: "artifact"; artifact: { kind: ArtifactKind; path: string } };

/** What a picked session or pull request puts in the message. */
export type ComposerReference =
	| { kind: "link"; href: string }
	| { kind: "session"; href: string; title: string; provider: string; look?: string }
	| { kind: "secret"; name: string; wire: string };

const SECRET_MENTION = /\b([A-Za-z_][A-Za-z0-9_]{0,63}) \(saved in "[^"\n]*"; read it inside commands and never print it\)/g;

export const secretMention = (name: string, path: string) => `${name} (saved in "${path.replaceAll("\\", "/")}"; read it inside commands and never print it)`;

export function splitSecretMentions(text: string): Array<string | Extract<ComposerReference, { kind: "secret" }>> {
	const parts: ReturnType<typeof splitSecretMentions> = [];
	let from = 0;
	for (const match of text.matchAll(SECRET_MENTION)) {
		if (match.index > from) parts.push(text.slice(from, match.index));
		parts.push({ kind: "secret", name: match[1], wire: match[0] });
		from = match.index + match[0].length;
	}
	if (from < text.length || parts.length === 0) parts.push(text.slice(from));
	return parts;
}

export const mentionedSecretNames = (text: string) => [...text.matchAll(SECRET_MENTION)].map((match) => match[1]);

export interface ComposerSessionCandidate {
	/** The session's `ao://sessions/...` link. */
	href: string;
	title: string;
	/** The agent running it, for its logo. */
	provider: string;
	detail?: string;
	/** Set on an orchestrator: the {@link botKey} of the bot it is where the menu lists bots. */
	bot?: string;
	/** Set on a V2 bot's orchestrator: the bot's look, drawn as its mascot. */
	look?: string;
}

export interface ComposerPullRequestCandidate {
	url: string;
	number: number;
	detail?: string;
	badge?: string;
}

/** Pull requests and changed files for the `@` menu, beside files and sessions. */
export interface ComposerReferenceSource {
	/** Told when `@` is typed, so the changed files are read only once it is used. */
	onQuery?: () => void;
	changedPaths?: ReadonlySet<string>;
	pullRequests: readonly ComposerPullRequestCandidate[];
	/** This session's own agent, for the `/model` row's logo. */
	provider?: string;
}

/**
 * How many ranked rows the menu will hold.
 *
 * Set well above what fits so the panel's own scrollbar is what tells the user
 * there is more: a hard cap at the visible row count showed 8 of 99 installed
 * skills with nothing to suggest the rest existed. The cap is still there to stop a
 * five-thousand-file worktree from rendering itself into the menu.
 */
export const MAX_SUGGESTIONS = 50;

/**
 * Pi-style ACP agents list each skill as the command `skill:<name>`. The prefix
 * is how the agent is told to run it, not part of its name.
 */
const SKILL_COMMAND_PREFIX = "skill:";

/**
 * The name a skill command is shown by: `skill:Better Interface` reads as
 * `Better Interface`. Undefined for any other command. Display only; the command
 * name is still what is inserted and sent.
 */
export function skillCommandName(name: string): string | undefined {
	if (!name.startsWith(SKILL_COMMAND_PREFIX)) return undefined;
	const bare = name.slice(SKILL_COMMAND_PREFIX.length).trim();
	return bare === "" ? undefined : bare;
}

/** Words read as initialisms rather than capitalized: `better-ui` is "Better UI". */
const INITIALISMS = new Set([
	"ai", "api", "btw", "ce", "ci", "cli", "cso", "css", "dx", "gh", "html", "ide", "json", "llm", "mcp",
	"pdf", "pr", "prd", "qa", "sdk", "seo", "sql", "svg", "tdd", "ui", "url", "ux", "yaml",
]);
/** Words with their own casing. A Map, so a skill named `constructor` finds nothing inherited. */
const WORD_CASING = new Map([
	["github", "GitHub"],
	["ios", "iOS"],
	["macos", "macOS"],
]);

/**
 * A slug as a title: `ce-plan` is "CE Plan", `__remote-workflow` is "Remote
 * Workflow". A word the author already cased (`Better`, `iOS`) is kept as written.
 */
function titleFromSlug(slug: string): string {
	const words = slug.split(/[-_\s]+/).filter(Boolean);
	if (words.length === 0) return slug;
	return words
		.map((word) => {
			if (/[A-Z]/.test(word)) return word;
			const lower = word.toLowerCase();
			const cased = WORD_CASING.get(lower);
			if (cased) return cased;
			if (INITIALISMS.has(lower)) return lower.toUpperCase();
			return lower.charAt(0).toUpperCase() + lower.slice(1);
		})
		.join(" ");
}

/**
 * How a listed entry reads in the menu: a name, not an invocation. A label the
 * provider or the skill's own metadata gave is used as written. Otherwise the
 * name is read as a title, without the `skill:` prefix or a plugin namespace
 * (shown quietly when it matters), so every agent's menu reads alike.
 */
export function skillLabel(skill: ChatSkill): string {
	if (skill.displayName && skill.displayName !== skill.name) return skillCommandName(skill.displayName) ?? skill.displayName;
	const bare = skillCommandName(skill.name) ?? skill.name;
	// A malformed name such as `plugin:` has nothing after its namespace; show it whole.
	return titleFromSlug(bare.slice(bare.lastIndexOf(":") + 1)) || bare;
}

/**
 * The namespace in front of a skill's name (`plugin:skill`), if it has one. Shown
 * quietly only when two listed skills would otherwise read the same.
 */
export function skillNamespace(name: string): string | undefined {
	const id = skillCommandName(name) ?? name;
	const colon = id.lastIndexOf(":");
	return colon > 0 ? id.slice(0, colon) : undefined;
}

/**
 * Rank skills for a `/` query.
 *
 * Matching runs over the invocable name, the label, and the description — a user
 * who remembers what a skill does but not what it is called still finds it — but
 * a name match always outranks a description match.
 */
export function rankSkills(skills: readonly ChatSkill[], query: string): Suggestion[] {
	const needle = query.trim().toLowerCase();
	const scored: { suggestion: Suggestion; score: number; name: string }[] = [];

	const labelCounts = new Map<string, number>();
	for (const skill of skills) {
		if (!skill.name) continue;
		const label = skillLabel(skill);
		labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
	}

	for (const skill of skills) {
		if (!skill.name) continue;
		const candidates = [
			looseScore(skill.name, needle, 0),
			looseScore(skill.displayName || skill.name, needle, 10),
			// Only searched when the user typed something; an empty query must not be
			// ranked by description text.
			needle === "" ? null : looseScore(skill.description ?? "", needle, 40),
			needle === "" ? null : looseScore(skill.inputHint ?? "", needle, 50),
		].filter((value): value is number => value !== null);
		if (candidates.length === 0) continue;

		const label = skillLabel(skill);
		const namespace = (labelCounts.get(label) ?? 0) > 1 ? skillNamespace(skill.name) : undefined;
		scored.push({
			score: Math.min(...candidates),
			name: skill.name,
			suggestion: {
				value: skill.name,
				label,
				detail: skillDetail(skill),
				badge: namespace ?? skill.source,
			},
		});
	}

	// Name is the tie-break so the order is stable across renders: two skills with
	// the same score must not swap places as the list is refetched.
	scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
	return scored.slice(0, MAX_SUGGESTIONS).map((entry) => entry.suggestion);
}

export function skillDetail(skill: ChatSkill): string | undefined {
	const description = summary(skill.description);
	const hint = firstLine(skill.inputHint);
	if (description && hint) return `${description} · ${hint}`;
	return description || hint;
}

function fileScore(path: string, needle: string): number | null {
	return best(score(path.slice(path.lastIndexOf("/") + 1), needle, 0), score(path, needle, 10));
}

const FOLDERS = new WeakMap<readonly string[], string[]>();

/** Every folder above the listed paths, each with its trailing slash. */
function foldersOf(paths: readonly string[]): string[] {
	let folders = FOLDERS.get(paths);
	if (!folders) {
		const seen = new Set<string>();
		for (const path of paths) {
			for (let slash = path.indexOf("/"); slash > 0; slash = path.indexOf("/", slash + 1)) seen.add(path.slice(0, slash + 1));
		}
		folders = [...seen];
		FOLDERS.set(paths, folders);
	}
	return folders;
}

/**
 * Rank worktree paths for an `@` query.
 *
 * The basename is scored ahead of the full path: people search for `ChatComposer`,
 * not for the directories above it. The full path is still matched so a directory
 * fragment narrows the list. A query with a slash also offers folders, and
 * `chat/` puts that folder first. Changed files lead their equals and wear a badge.
 */
export function rankFiles(
	paths: readonly string[],
	query: string,
	changed?: { paths: ReadonlySet<string>; badge: string },
): Suggestion[] {
	const needle = query.trimStart().toLowerCase();
	const scored: { suggestion: Suggestion; score: number; path: string; changed: boolean }[] = [];

	for (const path of paths) {
		if (!path) continue;
		// Split explicitly rather than with slice(lastIndexOf(...)): a file at the repo
		// root has no slash, and the negative index silently truncates its own name
		// into a parent directory that does not exist.
		const slash = path.lastIndexOf("/");
		const base = slash < 0 ? path : path.slice(slash + 1);
		const parent = slash < 0 ? "" : path.slice(0, slash);

		const rating = fileScore(path, needle);
		if (rating === null) continue;

		const isChanged = Boolean(changed?.paths.has(path));
		scored.push({
			score: rating,
			path,
			changed: isChanged,
			// The row reads as "name, then where it lives", but the value inserted is
			// always the whole path — the label is never what the agent resolves.
			suggestion: {
				value: path,
				label: base,
				detail: parent || undefined,
				...(isChanged ? { badge: changed?.badge } : {}),
			},
		});
	}

	if (needle.includes("/")) {
		const folderNeedle = needle.replace(/\/+$/, "");
		for (const path of foldersOf(paths)) {
			const name = path.slice(0, -1);
			const slash = name.lastIndexOf("/");
			const base = slash < 0 ? name : name.slice(slash + 1);
			const candidates = [score(base, folderNeedle, 0), score(name, folderNeedle, 10)].filter(
				(value): value is number => value !== null,
			);
			if (candidates.length === 0) continue;
			scored.push({
				score: Math.min(...candidates),
				path,
				changed: false,
				suggestion: { value: path, label: `${base}/`, detail: slash < 0 ? undefined : name.slice(0, slash) },
			});
		}
	}

	// Shorter paths first among equals: a file at the repo root is more often what
	// was meant than one buried six directories deep.
	scored.sort(
		(a, b) =>
			a.score - b.score ||
			Number(b.changed) - Number(a.changed) ||
			a.path.length - b.path.length ||
			a.path.localeCompare(b.path),
	);
	return scored.slice(0, MAX_SUGGESTIONS).map((entry) => entry.suggestion);
}

function rankCandidates<T>(
	candidates: readonly T[],
	rank: (candidate: T) => number | null,
	row: (candidate: T) => Suggestion,
): Suggestion[] {
	return candidates
		.flatMap((candidate, index) => {
			const rating = rank(candidate);
			return rating === null ? [] : [{ rating, index, candidate }];
		})
		.sort((a, b) => a.rating - b.rating || a.index - b.index)
		.map((entry) => row(entry.candidate));
}

function best(...ratings: Array<number | null>): number | null {
	const found = ratings.filter((value): value is number => value !== null);
	return found.length > 0 ? Math.min(...found) : null;
}

/** Rank sessions for an `@` query by title, keeping the given order among equals. */
export function rankSessions(sessions: readonly ComposerSessionCandidate[], query: string): Suggestion[] {
	const needle = query.trimStart().toLowerCase();
	return rankCandidates(
		sessions,
		(session) => nameScore(session.title, needle, 0),
		(session) => ({
			value: session.href,
			label: session.title,
			detail: session.detail,
			reference: sessionReference(session),
		}),
	);
}

export function sessionReference(session: ComposerSessionCandidate): ComposerReference {
	return { kind: "session", href: session.href, title: session.title, provider: session.provider, look: session.look };
}

/** Rank pull requests for an `@` query by number, by `pr`, then by what the row says of them. */
function rankPullRequests(pullRequests: readonly ComposerPullRequestCandidate[], query: string): Suggestion[] {
	const needle = query.trimStart().toLowerCase();
	return rankCandidates(
		pullRequests,
		(pullRequest) =>
			best(
				score(`#${pullRequest.number}`, needle, 0),
				score(String(pullRequest.number), needle, 0),
				"pr".startsWith(needle) ? 5 : null,
				needle === "" ? null : nameScore(pullRequest.detail ?? "", needle, 20),
			),
		(pullRequest) => ({
			value: pullRequest.url,
			label: `#${pullRequest.number}`,
			detail: pullRequest.detail,
			badge: pullRequest.badge,
			reference: { kind: "link", href: pullRequest.url },
		}),
	);
}

const FILE_ROWS = 5;
const PULL_REQUEST_ROWS = 3;

/**
 * The `@` menu for a typed query, with sessions and pull requests beside files,
 * each under its own heading. Every matching session is listed. Files come
 * first, unless a session matches the query better than any file does.
 * With no session or pull request to offer the files are returned as they came.
 */
export function withReferences(
	files: Suggestion[],
	source: { sessions: readonly ComposerSessionCandidate[]; pullRequests: readonly ComposerPullRequestCandidate[] },
	query: string,
	sections: { files: string; sessions: string; pullRequests: string },
): Suggestion[] {
	const sessions = rankSessions(source.sessions, query);
	const pullRequests = rankPullRequests(source.pullRequests, query);
	if (sessions.length === 0 && pullRequests.length === 0) return files;
	const needle = query.trimStart().toLowerCase();
	const fileRows = files.slice(0, FILE_ROWS).map((row) => ({ ...row, section: sections.files }));
	const sessionRows = sessions.slice(0, MAX_SUGGESTIONS).map((row) => ({ ...row, section: sections.sessions }));
	const topFile = files[0] ? fileScore(files[0].value, needle) : null;
	const topSession = sessions[0] ? nameScore(sessions[0].label, needle, 0) : null;
	const sessionsLead = topSession !== null && files.length > 0 && topSession < (topFile ?? topSession);
	return [
		...(sessionsLead ? [...sessionRows, ...fileRows] : [...fileRows, ...sessionRows]),
		...pullRequests.slice(0, PULL_REQUEST_ROWS).map((row) => ({ ...row, section: sections.pullRequests })),
	];
}

/**
 * A description cut to what a one-line row can say. Skill descriptions are
 * written for the model and run on ("…. Use when the user asks …"); the first
 * sentence is the summary. Claude also appends where a skill came from, such
 * as "(user)", which the row does not need. Other trailing parentheses, such as
 * "(PDF)", are part of the description and stay.
 */
function summary(text: string | undefined): string | undefined {
	const line = firstLine(text)?.replace(PROVENANCE_TAGS, "");
	if (!line) return undefined;
	// A sentence ends where the next one starts with a capital, so "e.g. this" stays whole.
	const sentence = line.split(/(?<=[\w)\]`'"][.!?])\s+(?=[A-Z(`"'])/, 1)[0]!;
	return sentence.replace(/(?<!\.)\.$/, "") || undefined;
}

/** Claude's trailing source tags: "(user)", "(project)", "(plugin)" and the like. */
const PROVENANCE_TAGS = /(?:\s*\((?:user|project|local|managed|plugin|builtin|bundled|policy)\))+$/i;

function firstLine(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const line = text.split("\n", 1)[0]!.trim();
	return line === "" ? undefined : line;
}

/**
 * Move the highlighted row, wrapping at both ends.
 *
 * Wrapping matters for a short list reached by keyboard: pressing Up on the first
 * row should reach the last one rather than doing nothing.
 */
export function moveHighlight(current: number, delta: number, count: number): number {
	if (count === 0) return 0;
	return (current + delta + count) % count;
}
