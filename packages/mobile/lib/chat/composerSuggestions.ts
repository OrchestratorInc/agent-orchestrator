import type { ComposerReference } from "./composerReferences";
import type { MentionLevel } from "./mentionMenu";
import type { ChatSkill } from "./types";

export type ComposerSuggestion = { kind: "skills" | "files"; query: string; start: number; end: number };

export function composerSuggestionKey(suggestion: ComposerSuggestion): string {
	return `${suggestion.kind}:${suggestion.start}:${suggestion.end}:${suggestion.query}`;
}

export type RankedSuggestion = {
	value: string;
	label: string;
	detail?: string;
	badge?: string;
	/** An orchestrator to mention, with its look. */
	bot?: { look: string };
	/** What the row draws before its name; a file without one draws the file mark. */
	icon?: { kind: "files" | "sessions" | "pullRequests" | "pullRequest" | "folder" | "back" } | { kind: "session"; harness?: string; look?: string };
	/** The row opens this level of the `@` menu instead of adding anything; its top level when undefined. */
	moves?: { to: MentionLevel | undefined };
	/** A session or pull request to link, given those already picked. */
	reference?(picked: readonly ComposerReference[]): ComposerReference;
};

const MAX_SUGGESTIONS = 80;

export type ComposerPickerCatalog =
	| { kind: "skills"; skills: readonly ChatSkill[] }
	| { kind: "files"; paths: readonly string[] };

export function rankComposerCatalog(catalog: ComposerPickerCatalog, query: string): RankedSuggestion[] {
	return catalog.kind === "skills"
		? rankComposerSkills(catalog.skills, query)
		: rankComposerFiles(catalog.paths, query);
}

/**
 * Match the desktop composer's text contract exactly.
 *
 * A skill is a slash command and therefore only starts at the beginning of the
 * message (ignoring leading whitespace). A file may be mentioned after any
 * whitespace boundary. Email addresses, URLs and ordinary paths remain text.
 */
export function findComposerSuggestion(text: string, cursor = text.length): ComposerSuggestion | undefined {
	const caret = Math.max(0, Math.min(cursor, text.length));
	for (let index = caret - 1; index >= 0; index -= 1) {
		const char = text[index];
		if (/\s/.test(char)) return undefined;
		if (char !== "/" && char !== "@") continue;
		const preceding = index > 0 ? text[index - 1] : undefined;
		// Slashes inside an @ path and @ signs inside an ordinary token are not
		// triggers. Keep scanning toward the token boundary for the real sigil.
		if (preceding !== undefined && !/\s/.test(preceding)) continue;
		if (char === "/" && text.slice(0, index).trim() !== "") return undefined;
		return {
			kind: char === "/" ? "skills" : "files",
			query: text.slice(index + 1, caret),
			start: index,
			end: caret,
		};
	}
	return undefined;
}

/** Skills keep their slash; file paths are ordinary path text and lose `@`. `words` go in as they are (an orchestrator's or a reference's). */
export function replaceComposerSuggestion(text: string, trigger: ComposerSuggestion, value: string, words = false): string {
	const inserted = words ? value : trigger.kind === "skills" ? `/${value}` : quotePath(value);
	const suffix = text.slice(trigger.end);
	const separator = suffix && /^\s/.test(suffix) ? "" : " ";
	return `${text.slice(0, trigger.start)}${inserted}${separator}${suffix}`;
}

export function rankComposerSkills(skills: readonly ChatSkill[], query: string): RankedSuggestion[] {
	const needle = query.trim().normalize("NFC").toLowerCase();
	const scoreSkill = (value: string, base: number) => matchScore(value.normalize("NFC"), needle, base);
	return skills
		.flatMap((skill) => {
			if (!skill.name) return [];
			const scores = [
				scoreSkill(skill.name, 0),
				scoreSkill(skill.displayName || skill.name, 10),
				needle ? scoreSkill(skill.description ?? "", 40) : undefined,
				needle ? scoreSkill(skill.inputHint ?? "", 50) : undefined,
			].filter((value): value is number => value !== undefined);
			if (!scores.length) return [];
			const description = firstLine(skill.description);
			const hint = firstLine(skill.inputHint);
			return [{
				score: Math.min(...scores),
				name: skill.name,
				value: skill.name,
				label: skill.displayName || skill.name,
				detail: description && hint ? `${description} · ${hint}` : description || hint,
				badge: skill.source,
			}];
		})
		.sort((left, right) => left.score - right.score || left.name.localeCompare(right.name))
		.slice(0, MAX_SUGGESTIONS)
		.map(({ score: _score, name: _name, ...suggestion }) => suggestion);
}

type FileIndex = { lower: string[]; needle: string; matches?: number[] };
// Kept per path list, so typing on searches only what the last letter left.
const fileIndexes = new WeakMap<readonly string[], FileIndex>();

export function rankComposerFiles(paths: readonly string[], query: string): RankedSuggestion[] {
	const needle = query.trim().toLowerCase();
	let index = fileIndexes.get(paths);
	if (!index) fileIndexes.set(paths, index = { lower: paths.map((path) => path.toLowerCase()), needle: "" });
	const { lower } = index;
	const within = index.matches && needle.startsWith(index.needle) ? index.matches : undefined;
	const matches: number[] = [];
	const top: { at: number; score: number }[] = [];
	const before = (a: { at: number; score: number }, b: { at: number; score: number }) =>
		a.score - b.score || paths[a.at]!.length - paths[b.at]!.length || (lower[a.at]! < lower[b.at]! ? -1 : 1);
	for (let step = 0, count = within ? within.length : paths.length; step < count; step += 1) {
		const at = within ? within[step]! : step;
		const path = lower[at]!;
		if (!path) continue;
		const matched = scoreFrom(path, needle, path.lastIndexOf("/") + 1, 0) ?? scoreFrom(path, needle, 0, 10);
		if (matched === undefined) continue;
		matches.push(at);
		const row = { at, score: matched };
		if (top.length === MAX_SUGGESTIONS && before(row, top[top.length - 1]!) > 0) continue;
		let low = 0;
		for (let high = top.length; low < high;) {
			const middle = (low + high) >> 1;
			if (before(row, top[middle]!) < 0) high = middle;
			else low = middle + 1;
		}
		top.splice(low, 0, row);
		if (top.length > MAX_SUGGESTIONS) top.pop();
	}
	index.needle = needle;
	index.matches = matches;
	return top.map(({ at }) => {
		const path = paths[at]!;
		const slash = path.lastIndexOf("/");
		return { value: path, label: path.slice(slash + 1), detail: slash < 0 ? undefined : path.slice(0, slash) };
	});
}

const WORD_MARKERS = "-_/:.";

/** `score` for the part of `haystack` from `start` on; both are lower case already. */
function scoreFrom(haystack: string, query: string, start: number, base: number): number | undefined {
	if (!query) return base;
	const first = haystack.indexOf(query, start);
	if (first < 0) return undefined;
	if (first === start) return haystack.length - start === query.length ? base : base + 1;
	for (let at = first; at >= 0; at = haystack.indexOf(query, at + 1)) if (WORD_MARKERS.includes(haystack[at - 1]!)) return base + 2;
	return base + 3 + Math.min(first - start, 20) / 100;
}

/** How well `value` matches a lower-case query; lower is better, undefined is no match. */
export function matchScore(value: string, query: string, base = 0): number | undefined {
	return scoreFrom(value.toLowerCase(), query, 0, base);
}

function quotePath(path: string): string {
	return /\s/.test(path) ? `"${path}"` : path;
}

function firstLine(value?: string): string | undefined {
	const line = value?.split("\n", 1)[0]?.trim();
	return line || undefined;
}
