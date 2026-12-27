import { rankComposerBots, type ComposerBot } from "./botMentions";
import { pullRequestReference, sessionReference, type ComposerReference, type PullRequestCandidate, type ReferenceCandidates, type SessionCandidate } from "./composerReferences";
import { matchScore, type RankedSuggestion } from "./composerSuggestions";

/** Where the `@` menu is: a group opened from its top level, and a folder within Files ("" is the worktree). */
export type MentionLevel = { group: "files"; folder: string } | { group: "sessions" } | { group: "pullRequests" };

/** Rows of each kind a typed query shows before the rest of the files. */
const TYPED_ROWS = { files: 5, references: 3 };

const sessionRow = (session: SessionCandidate, bots: readonly ComposerBot[]): RankedSuggestion => ({
	value: session.href,
	label: session.title,
	detail: session.detail,
	icon: { kind: "session", harness: session.harness, look: session.look },
	reference: (picked: readonly ComposerReference[]) => sessionReference(session, picked, bots.map((bot) => bot.name)),
});

const pullRequestRow = (pr: PullRequestCandidate): RankedSuggestion => ({
	value: pr.href,
	label: `#${pr.number}`,
	detail: pr.detail,
	icon: { kind: "pullRequest" },
	reference: (picked: readonly ComposerReference[]) => pullRequestReference(pr, picked),
});

const botRow = (bot: ComposerBot): RankedSuggestion => ({ value: bot.name, label: bot.name, bot: { look: bot.look } });

const backRow = (label: string, to?: MentionLevel, detail?: string): RankedSuggestion => ({ value: "\u0000back", label, detail, icon: { kind: "back" }, moves: { to } });

/** A bare `@`: the orchestrators, then a row for each group that has something in it. `files` is undefined until they are asked for. */
export function mentionMenu({ bots = [], candidates, files, partial, level }: { bots?: readonly ComposerBot[]; candidates: ReferenceCandidates; files: readonly string[] | undefined; partial?: boolean; level?: MentionLevel }): RankedSuggestion[] | undefined {
	if (level?.group === "files") return files && folderRows(files, level.folder, partial);
	if (level?.group === "sessions") return [backRow("Sessions"), ...candidates.sessions.map((session) => sessionRow(session, bots))];
	if (level?.group === "pullRequests") return [backRow("Pull requests"), ...candidates.pullRequests.map(pullRequestRow)];
	const group = (to: MentionLevel, label: string, detail?: string): RankedSuggestion => ({ value: `\u0000${to.group}`, label, detail, icon: { kind: to.group }, moves: { to } });
	return [
		...rankComposerBots(bots, "").map(botRow),
		...(files?.length === 0 ? [] : [group({ group: "files", folder: "" }, "Files")]),
		...(candidates.sessions.length ? [group({ group: "sessions" }, "Sessions", counted(candidates.sessions.length, "session"))] : []),
		...(candidates.pullRequests.length ? [group({ group: "pullRequests" }, "Pull requests", counted(candidates.pullRequests.length, "pull request"))] : []),
	];
}

/** A typed `@` query: the matches of every kind in one list, orchestrators first. A path matches only files. `filesLate` lists them last. */
export function rankMentions({ bots = [], candidates, files, filesLate = false, query }: { bots?: readonly ComposerBot[]; candidates?: ReferenceCandidates; files: readonly RankedSuggestion[] | undefined; filesLate?: boolean; query: string }): RankedSuggestion[] | undefined {
	const rows = rankComposerBots(bots, query).map(botRow);
	if (candidates && query && !/[/.]/.test(query)) {
		const needle = query.toLowerCase();
		const filesFirst = filesLate ? 0 : TYPED_ROWS.files;
		rows.push(
			...(files ?? []).slice(0, filesFirst),
			...best(candidates.sessions, (session) => matchScore(session.title, needle) ?? matchScore(joined(session.title), joined(needle))).map((session) => sessionRow(session, bots)),
			...best(candidates.pullRequests, (pr) => pullRequestScore(pr, needle)).map(pullRequestRow),
			...(files ?? []).slice(filesFirst),
		);
	} else rows.push(...(files ?? []));
	return rows.length || files ? rows : undefined;
}

function pullRequestScore(pr: PullRequestCandidate, needle: string): number | undefined {
	const scores = [matchScore(`#${pr.number}`, needle), matchScore(String(pr.number), needle), "pr".startsWith(needle) ? 5 : undefined, matchScore(pr.detail ?? "", needle, 20)].filter((value) => value !== undefined);
	return scores.length ? Math.min(...scores) : undefined;
}

function best<T>(candidates: readonly T[], scoreOf: (candidate: T) => number | undefined): T[] {
	return candidates
		.flatMap((candidate) => { const score = scoreOf(candidate); return score === undefined ? [] : [{ candidate, score }]; })
		.sort((a, b) => a.score - b.score)
		.slice(0, TYPED_ROWS.references)
		.map(({ candidate }) => candidate);
}

const joined = (value: string) => value.replace(/[-_\s]+/g, "");
const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** One folder of the worktree: its folders, then its files, each by name. */
function folderRows(paths: readonly string[], folder: string, partial = false): RankedSuggestion[] {
	const folders = new Set<string>();
	const files: string[] = [];
	for (const path of paths) {
		if (path.length <= folder.length || !path.startsWith(folder)) continue;
		const slash = path.indexOf("/", folder.length);
		if (slash < 0) files.push(path.slice(folder.length));
		else folders.add(path.slice(folder.length, slash));
	}
	const parent = folder.slice(0, folder.slice(0, -1).lastIndexOf("/") + 1);
	return [
		backRow(folder ? folder.slice(parent.length, -1) : "Files", folder ? { group: "files", folder: parent } : undefined, partial ? "Partial list" : undefined),
		...byName([...folders]).map((name): RankedSuggestion => ({ value: `${folder}${name}/`, label: name, icon: { kind: "folder" }, moves: { to: { group: "files", folder: `${folder}${name}/` } } })),
		...byName(files).map((name): RankedSuggestion => ({ value: `${folder}${name}`, label: name })),
	];
}

function byName(names: string[]): string[] {
	return names
		.map((name) => ({ name, key: name.toLowerCase() }))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
		.map(({ name }) => name);
}
