import { artifactKey, SHARED_WITH_ME_GROUP_ID, type ArtifactGroup, type ArtifactRow } from "./artifacts";

/** One artifact a picker can offer: the composer's Artifacts menu and Browse all, and the command palette. */
export type PickerArtifact = {
	key: string;
	row: ArtifactRow;
	/** The project (or Scratchpad, or kept/no-project) group's name; the sharer's line for a shared link. */
	groupName: string;
	shared: boolean;
	/** When this person last opened it here, epoch ms; undefined when never. */
	openedAt?: number;
	/** The file's last change, epoch ms. */
	updatedAt: number;
};

/** Where the picker is opened from: its session's artifacts, then its project's, rank first. */
export type PickerContext = { sessionId?: string; projectId?: string };

/**
 * Every artifact a picker can offer, flattened from the artifact groups. A
 * bundle row stands for a directory, which cannot be one attached file, so it
 * is left out unless `includeBundles` (a picker that opens artifacts, such as
 * the command palette, rather than attaching them).
 */
export function pickerArtifacts(groups: readonly ArtifactGroup[], opened: ReadonlyMap<string, number>, { includeBundles = false }: { includeBundles?: boolean } = {}): PickerArtifact[] {
	return groups.flatMap((group) => group.rows.flatMap((row): PickerArtifact[] => {
		if (row.bundle && !includeBundles) return [];
		const key = artifactKey(row);
		const updatedAt = Date.parse(row.updatedAt) || 0;
		return [{
			key,
			row,
			groupName: group.id === SHARED_WITH_ME_GROUP_ID ? row.sessionTitle : group.name,
			shared: Boolean(row.shared),
			...(opened.has(key) ? { openedAt: opened.get(key) } : {}),
			updatedAt,
		}];
	}));
}

/** The time a picker sorts and shows: the later of the last open here and the last change. */
export function pickerTime(item: Pick<PickerArtifact, "openedAt" | "updatedAt">): number {
	return Math.max(item.openedAt ?? 0, item.updatedAt);
}

/** Whether a row's time is its last open (shown as "Opened …"), not its last change. */
export function pickerTimeIsOpen(item: Pick<PickerArtifact, "openedAt" | "updatedAt">): boolean {
	return item.openedAt !== undefined && item.openedAt >= item.updatedAt;
}

function contextRank(item: PickerArtifact, context: PickerContext): number {
	if (context.sessionId && item.row.sessionId === context.sessionId) return 2;
	if (context.projectId && item.row.projectId === context.projectId) return 1;
	return 0;
}

/**
 * Orders artifacts for a picker with nothing typed: most recent first, by the
 * later of this person's last open and the file's last change, so a file just
 * opened or just written leads. Equal times put the open session's first,
 * then its project's.
 */
export function rankArtifacts(items: readonly PickerArtifact[], context: PickerContext = {}): PickerArtifact[] {
	return [...items].sort((left, right) =>
		pickerTime(right) - pickerTime(left)
		|| contextRank(right, context) - contextRank(left, context)
		|| left.row.name.localeCompare(right.row.name));
}

/**
 * A text in lower case, with where each of its UTF-16 units came from in the
 * original, so a match in it maps back even where lower case is longer ("İ"
 * lowers to "i" plus a combining dot).
 */
function lowered(text: string): { lower: string; from: number[] } {
	let lower = "";
	const from: number[] = [];
	let at = 0;
	for (const char of text) {
		const part = char.toLowerCase();
		lower += part;
		for (let unit = 0; unit < part.length; unit += 1) from.push(at);
		at += char.length;
	}
	from.push(text.length);
	return { lower, from };
}

/**
 * Every place a query appears in a text, case-insensitively (as lower case
 * compares), overlapping ones included, as offsets into the text itself.
 */
function queryMatches(text: string, query: string): [number, number][] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const { lower, from } = lowered(text);
	const matches: [number, number][] = [];
	for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
		const start = from[at]!;
		// The end of the original character the match's last unit came from.
		const lastFrom = from[at + needle.length - 1]!;
		const end = lastFrom + (text.codePointAt(lastFrom)! > 0xffff ? 2 : 1);
		if (matches.at(-1)?.[0] !== start) matches.push([start, end]);
	}
	return matches;
}

/** Whether a match at `at` starts a word: after a separator, or a capital after a lower-case letter. */
function startsWord(text: string, at: number): boolean {
	return /[\s\-_./()[\]]/.test(text[at - 1] ?? "") || /\p{Ll}\p{Lu}/u.test(text.slice(at - 1, at + 1));
}

/** How well a name matches a query: 3 starts with it, 2 a word in it does, 1 contains it, 0 not at all. */
export function nameMatchScore(name: string, query: string): number {
	if (!query.trim()) return 1;
	const matches = queryMatches(name, query);
	if (matches.length === 0) return 0;
	if (matches[0]![0] === 0) return 3;
	// Any occurrence may start a word, not only the first.
	return matches.some(([at]) => startsWord(name, at)) ? 2 : 1;
}

/** Where a query appears in a name, for showing the match in bold; undefined when it does not. */
export function nameMatchRange(name: string, query: string): [number, number] | undefined {
	const matches = queryMatches(name, query);
	// The occurrence that ranked it: one starting a word, else the first.
	return matches.find(([at]) => at === 0 || startsWord(name, at)) ?? matches[0];
}

/**
 * The artifacts whose name matches `query`, best match first; equal matches
 * keep the picker's order (rankArtifacts). Also matches the project or
 * sharer's name and the session's title, ranked below every name match.
 */
export function searchArtifacts(ranked: readonly PickerArtifact[], query: string): PickerArtifact[] {
	const needle = query.trim();
	if (!needle) return [...ranked];
	const scored: { item: PickerArtifact; score: number; index: number }[] = [];
	ranked.forEach((item, index) => {
		const byName = nameMatchScore(item.row.name, needle);
		const byPlace = queryMatches(item.groupName, needle).length > 0 || queryMatches(item.row.sessionTitle, needle).length > 0;
		const score = byName > 0 ? byName + 1 : byPlace ? 1 : 0;
		if (score > 0) scored.push({ item, score, index });
	});
	return scored.sort((left, right) => right.score - left.score || left.index - right.index).map(({ item }) => item);
}

/** The submenu's two lists: what was opened or changed last, and links shared with this person not already in the first. */
export function artifactMenuSections(ranked: readonly PickerArtifact[], limits: { recent: number; shared: number }) {
	const recent = ranked.slice(0, limits.recent);
	const listed = new Set(recent.map((item) => item.key));
	const shared = ranked
		.filter((item) => item.shared && !listed.has(item.key))
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.slice(0, limits.shared);
	return { recent, shared };
}

export type ArtifactDateBucket = "today" | "week" | "earlier";

/** The Browse all list's heading for a time: today, within the last seven days, or earlier. */
export function artifactDateBucket(time: number, now: Date = new Date()): ArtifactDateBucket {
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (time >= startOfToday) return "today";
	if (time >= startOfToday - 6 * 24 * 60 * 60 * 1000) return "week";
	return "earlier";
}

/** The project the picker's session belongs to, read off its artifacts. */
export function contextProjectId(items: readonly PickerArtifact[], sessionId: string | undefined): string | undefined {
	if (!sessionId) return undefined;
	return items.find((item) => item.row.sessionId === sessionId && item.row.projectId)?.row.projectId;
}
