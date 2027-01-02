import type { components } from "../../api/schema";
import { apiClient, apiErrorCode, apiErrorMessage } from "./api-client";
import { apiErrorException } from "./api-error-exception";
import { clientForHost, connectedHost } from "./host-clients";
import type { HostId } from "./hosts";

export type LocalSkills = components["schemas"]["LocalSkillsResponse"];

export type HostSkillSkipReason = "folder" | "unreadable" | "full" | "refused" | "overridden";

/** A skill of this computer that sessions on the host do not get from it, and why. */
export interface HostSkillSkip {
	folder: string;
	reason: HostSkillSkipReason;
	message?: string;
}

/** outdated: the host's Orchestrator is older than skill sharing. viewOnly: it lets this computer only look. */
export interface HostSkillSync {
	state: "shared" | "outdated" | "viewOnly";
	skipped: HostSkillSkip[];
}

const STORAGE_KEY = "ao.shareSkillsWithRemoteHosts.hosts";
const SKILL_FOLDER = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;
const TAKE_BACK_TIMEOUT_MS = 10_000;

/** What storage refused to keep, so this run still takes its skills back. */
const unsaved = new Map<HostId, boolean>();

function readHolders(): Set<HostId> {
	let stored: string[] = [];
	try {
		const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
		if (Array.isArray(value)) stored = value.filter((id): id is string => typeof id === "string");
	} catch {
		// Storage can be blocked or hold something else; only this run's record counts then.
	}
	const holders = new Set(stored);
	for (const [hostId, holds] of unsaved) {
		if (holds) holders.add(hostId);
		else holders.delete(hostId);
	}
	return holders;
}

function noteHolder(hostId: HostId, holds: boolean): void {
	const holders = readHolders();
	if (holders.has(hostId) === holds) return;
	if (holds) holders.add(hostId);
	else holders.delete(hostId);
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...holders]));
		unsaved.clear();
	} catch {
		unsaved.set(hostId, holds);
	}
}

/** Whether the host may still have skills this computer sent, so they are taken back once it is reachable. */
export function hostMayHoldSkills(hostId: HostId): boolean {
	return readHolders().has(hostId);
}

/** The last work on each host. The next waits for it, so taking skills back never races a send. */
const turns = new Map<HostId, Promise<unknown>>();
const sending = new Map<HostId, AbortController>();
const leaving = new Set<HostId>();

function inTurn<T>(hostId: HostId, work: () => Promise<T>): Promise<T> {
	const previous = turns.get(hostId);
	const turn = previous ? previous.then(work, work) : work();
	turns.set(hostId, turn);
	const settled = () => {
		if (turns.get(hostId) === turn) turns.delete(hostId);
	};
	void turn.then(settled, settled);
	return turn;
}

/** This computer's own skills, as its daemon would pack them, and its id. */
export async function readLocalSkills(signal: AbortSignal): Promise<LocalSkills> {
	const { data, error } = await apiClient.GET("/api/v1/settings/cloud-skills/local", { signal });
	if (!data) throw apiErrorException(error, "This computer's skills could not be read.");
	return data;
}

/**
 * Brings the host's copies of this computer's skills up to date: sends new and
 * changed ones and removes the ones gone from here. A skill that exists here
 * but cannot be read keeps its copy there.
 */
export function shareSkillsWithHost(hostId: HostId, readLocal: () => Promise<LocalSkills>, signal: AbortSignal): Promise<HostSkillSync> {
	return inTurn(hostId, async () => {
		const send = new AbortController();
		const stop = () => send.abort(signal.reason);
		if (signal.aborted || leaving.has(hostId)) stop();
		else signal.addEventListener("abort", stop, { once: true });
		sending.set(hostId, send);
		try {
			send.signal.throwIfAborted();
			return await sendSkills(hostId, await readLocal(), send.signal);
		} finally {
			signal.removeEventListener("abort", stop);
			sending.delete(hostId);
		}
	});
}

async function sendSkills(hostId: HostId, local: LocalSkills, signal: AbortSignal): Promise<HostSkillSync> {
	const client = clientForHost(hostId);
	const { device } = local;
	const skipped: HostSkillSkip[] = local.unreadable.map(({ folder, reason }) => ({ folder, reason: "unreadable", message: reason }));
	const listed = await client.GET("/api/v1/received-skills/{device}", { params: { path: { device } }, signal });
	if (apiErrorCode(listed.error) === "ROUTE_NOT_FOUND") return { state: "outdated", skipped: [] };
	if (!listed.data) throw apiErrorException(listed.error, "The host's skills could not be read.");
	const held = new Map(listed.data.skills.map((skill) => [skill.folder, skill]));
	const here = new Set([...local.skills, ...local.unreadable].map((skill) => skill.folder));
	// Before sending: a folder renamed only in case is one folder on some disks.
	for (const folder of held.keys()) {
		if (here.has(folder)) continue;
		const { error, response } = await client.DELETE("/api/v1/received-skills/{device}/{folder}", { params: { path: { device, folder } }, signal });
		if (apiErrorCode(error) === "VIEW_ONLY") return { state: "viewOnly", skipped: [] };
		if (!response.ok) throw apiErrorException(error, "A skill could not be removed from the host.");
	}
	let refusedBytes = Number.POSITIVE_INFINITY;
	// Updates go first, so a new skill cannot take the room they need.
	const updatesFirst = [...local.skills].sort((a, b) => Number(held.has(b.folder)) - Number(held.has(a.folder)));
	for (const skill of updatesFirst) {
		const { folder } = skill;
		const current = held.get(folder);
		if (current?.hash === skill.hash) {
			if (current.overridden) skipped.push({ folder, reason: "overridden" });
			continue;
		}
		if (!SKILL_FOLDER.test(folder)) {
			skipped.push({ folder, reason: "folder" });
			continue;
		}
		if (!current && skill.bytes >= refusedBytes) {
			skipped.push({ folder, reason: "full" });
			continue;
		}
		const bundle = await apiClient.GET("/api/v1/settings/cloud-skills/local/{folder}/bundle", { params: { path: { folder } }, parseAs: "blob", signal });
		const hash = bundle.response.headers.get("X-AO-Skill-SHA256");
		if (bundle.error || !bundle.data || !hash) {
			skipped.push({ folder, reason: "unreadable", ...(bundle.error?.message ? { message: bundle.error.message } : {}) });
			continue;
		}
		// Noted before the send: one that is never answered may still arrive.
		noteHolder(hostId, true);
		const sent = await client.PUT("/api/v1/received-skills/{device}/{folder}", {
			params: { path: { device, folder }, header: { "X-AO-Skill-SHA256": hash } },
			// A Blob reaches Electron's request hooks by reference; a byte array is copied into the main process.
			body: bundle.data,
			bodySerializer: (body: unknown) => body as BodyInit,
			headers: { "Content-Type": "application/gzip" },
			signal,
		});
		if (sent.data) {
			if (sent.data.overridden) skipped.push({ folder, reason: "overridden" });
			continue;
		}
		const code = apiErrorCode(sent.error);
		if (code === "VIEW_ONLY") return { state: "viewOnly", skipped: [] };
		if (code === "SKILL_LIBRARY_FULL") {
			refusedBytes = Math.min(refusedBytes, skill.bytes);
			skipped.push({ folder, reason: "full" });
		} else if (code?.startsWith("SKILL_")) {
			skipped.push({ folder, reason: "refused", message: apiErrorMessage(sent.error) });
		} else {
			throw apiErrorException(sent.error, "A skill could not be sent to the host.");
		}
	}
	return { state: "shared", skipped };
}

/**
 * Removes this computer's skills from the host. The host is told even when it
 * has none: that also stops a send it is still storing. The record goes only
 * once it answers that it has none.
 */
export function takeSkillsBackFromHost(hostId: HostId, readLocal: () => Promise<LocalSkills>, signal: AbortSignal): Promise<void> {
	return inTurn(hostId, async () => {
		if (!hostMayHoldSkills(hostId)) return;
		signal.throwIfAborted();
		const { device } = await readLocal();
		const client = clientForHost(hostId);
		const listed = await client.GET("/api/v1/received-skills/{device}", { params: { path: { device } }, signal });
		if (!listed.data) throw apiErrorException(listed.error, "The host's skills could not be read.");
		const { error, response } = await client.DELETE("/api/v1/received-skills/{device}", { params: { path: { device } }, signal });
		const none = listed.data.skills.length === 0;
		if (!response.ok && !(none && apiErrorCode(error) === "VIEW_ONLY")) throw apiErrorException(error, "The skills could not be removed from the host.");
		if (none) noteHolder(hostId, false);
	});
}

/**
 * Runs `remove`, which forgets the host, after taking this computer's skills
 * back from it. A host that is away keeps them until it is added and connects
 * again: without its connection nothing here can reach it.
 */
export async function takeSkillsBackBeforeRemoval(hostId: HostId, remove: () => Promise<void>): Promise<void> {
	const mayHold = hostMayHoldSkills(hostId) || sending.has(hostId);
	leaving.add(hostId);
	sending.get(hostId)?.abort();
	try {
		if (mayHold && connectedHost(hostId)) {
			const deadline = AbortSignal.timeout(TAKE_BACK_TIMEOUT_MS);
			// Waiting for this host's earlier work does not end with the signal.
			const expired = new Promise<void>((resolve) => deadline.addEventListener("abort", () => resolve(), { once: true }));
			await Promise.race([takeSkillsBackFromHost(hostId, () => readLocalSkills(deadline), deadline).catch(() => undefined), expired]);
		}
		await remove();
	} finally {
		leaving.delete(hostId);
	}
}
