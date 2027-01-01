import { useCallback, useSyncExternalStore } from "react";

/**
 * A new bot's setup on its page: questions asked one at a time, each answer
 * kept as a record in the thread. Every bot is an orchestrator, so the only
 * question is its repos. The answers themselves are saved through the bots
 * API; this keeps which questions were answered and how they read, per bot on
 * this machine, so a bot left half-answered reopens on the open one.
 */
export type BotSetupStep = "repos";
export type BotSetupLater = { later: true };
/**
 * A repo the setup put on GitHub, kept so the answer can say where it went:
 * matched to its row by folder `path`, and `private` only when the daemon said.
 */
export type BotSetupRepoOnGitHub = { path?: string; name: string; repository: string; url?: string; private?: boolean };
/** `paths` are the picked folders, in the order of `names`. */
export type BotSetupReposAnswer = BotSetupLater | { names: string[]; paths?: string[]; onGitHub?: BotSetupRepoOnGitHub[] };
export type BotSetupRecord = {
	repos?: BotSetupReposAnswer;
	done?: boolean;
	/** Its repos were asked in the New orchestrator pop-up: the chat opens on a plain hello, with no record of the answer. */
	page?: boolean;
	/** Just made in that pop-up: a loader covers its chat until there is something to read. */
	starting?: boolean;
	/** Its chat came up and said nothing, as on a host that predates the hello: the plain hello stands in. */
	quiet?: boolean;
};

export function isLater(answer: object | undefined): answer is BotSetupLater {
	return Boolean(answer && "later" in answer);
}

/** The questions this setup asks, in order. */
export function setupSteps(_record: BotSetupRecord): BotSetupStep[] {
	return ["repos"];
}

/** The first question not answered yet; none once setup is done. */
export function openSetupStep(record: BotSetupRecord): BotSetupStep | undefined {
	return setupSteps(record).find((step) => !record[step]);
}

/** The record with this answer. */
export function answerSetup<S extends BotSetupStep>(record: BotSetupRecord, step: S, answer: NonNullable<BotSetupRecord[S]>): BotSetupRecord {
	const next: BotSetupRecord = { ...record, [step]: answer };
	next.done = openSetupStep(next) === undefined;
	return next;
}

/** Reopens one answered question; the other answers stay. */
export function reopenSetupStep(record: BotSetupRecord, step: BotSetupStep): BotSetupRecord {
	const next: BotSetupRecord = { ...record, done: false };
	delete next[step];
	return next;
}

/** A record saved while setup still asked a role (and, before that, a job). */
type StoredBotSetupRecord = BotSetupRecord & { role?: unknown; job?: unknown };

/** Drops the role and job answers older records kept: neither is asked now. */
function withoutRole({ role: _role, job: _job, ...record }: StoredBotSetupRecord): BotSetupRecord {
	if (record.done === false && record.repos) record.done = true;
	return record;
}

const STORAGE_PREFIX = "ao.bots.setup.";
const listeners = new Set<() => void>();
const cache = new Map<string, BotSetupRecord | undefined>();

function parse(raw: string | null): BotSetupRecord | undefined {
	if (!raw) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		return value && typeof value === "object" && !Array.isArray(value) ? withoutRole(value as StoredBotSetupRecord) : undefined;
	} catch {
		return undefined;
	}
}

export function readBotSetup(botId: string): BotSetupRecord | undefined {
	if (!cache.has(botId)) {
		let raw: string | null = null;
		try {
			raw = window.localStorage.getItem(STORAGE_PREFIX + botId);
		} catch {
			raw = null;
		}
		cache.set(botId, parse(raw));
	}
	return cache.get(botId);
}

export function writeBotSetup(botId: string, record: BotSetupRecord | undefined) {
	cache.set(botId, record);
	try {
		if (record) window.localStorage.setItem(STORAGE_PREFIX + botId, JSON.stringify(record));
		else window.localStorage.removeItem(STORAGE_PREFIX + botId);
	} catch {
		// Storage may be unavailable; the record still holds for this run.
	}
	for (const listener of listeners) listener();
}

/** For one made on the phone or another desktop, which keeps no record here: its repos were left for later. */
export const MADE_ELSEWHERE: BotSetupRecord = { page: true, repos: { later: true }, done: true, starting: true };

/** Whether this is the empty record older versions saved for an orchestrator made elsewhere. */
export function isUnansweredSetup(record: BotSetupRecord): boolean {
	return Object.keys(record).length === 0;
}

/** Forgets a deleted bot's setup. */
export function forgetBotSetup(botId: string) {
	writeBotSetup(botId, undefined);
}

/** Drops what was read from storage, for tests that reset it. */
export function resetBotSetupCache() {
	cache.clear();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** This bot's setup record, and a setter that saves it. */
export function useBotSetupRecord(botId: string | undefined): [BotSetupRecord | undefined, (record: BotSetupRecord) => void] {
	const record = useSyncExternalStore(subscribe, () => (botId ? readBotSetup(botId) : undefined));
	const set = useCallback((next: BotSetupRecord) => {
		if (botId) writeBotSetup(botId, next);
	}, [botId]);
	return [record, set];
}

export type BotRepoCandidate = { path: string; name: string; lastUsed: boolean };

function baseName(path: string) {
	return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

/**
 * The repos the repo question offers: those the user worked in, most recently
 * added first (the first marked last used), then local projects.
 */
export function botRepoCandidates(
	recent: readonly { path: string; name: string; addedAt?: string }[],
	projects: readonly { path: string; name: string }[],
	limit = 3,
): BotRepoCandidate[] {
	const used = recent
		.map((repo) => ({ path: repo.path, name: repo.name || baseName(repo.path), at: Date.parse(repo.addedAt ?? "") || 0 }))
		.sort((left, right) => right.at - left.at);
	const out: BotRepoCandidate[] = [];
	const seen = new Set<string>();
	for (const repo of used) {
		if (seen.has(repo.path)) continue;
		seen.add(repo.path);
		out.push({ path: repo.path, name: repo.name, lastUsed: out.length === 0 });
	}
	for (const project of projects) {
		if (!project.path || seen.has(project.path)) continue;
		seen.add(project.path);
		out.push({ path: project.path, name: project.name || baseName(project.path), lastUsed: false });
	}
	return out.slice(0, limit);
}
