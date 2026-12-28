import { mergeConversationPages, type ConversationPage } from "./snapshot";
import type { ConversationItem } from "./types";

export function conversationTailFloor(page: ConversationPage): number {
	if (page.items.length === 0) return 0;
	const live = new Set(page.turns.filter((turn) => turn.state === "queued" || turn.state === "running").map((turn) => turn.id));
	const newest = page.items.findLast((item) => item.turnId)?.turnId;
	if (newest) live.add(newest);
	let floor = page.latestSequence;
	for (const item of page.items) {
		if (unsettledActivity(item) || (item.turnId && live.has(item.turnId))) floor = Math.min(floor, item.sequence - 1);
	}
	return floor;
}

export function settledConversationFloor(page: ConversationPage): number {
	let floor = page.latestSequence;
	for (const item of page.items) {
		const unsettled = item.kind === "activity" ? unsettledActivity(item) : Boolean(item.streaming);
		if (unsettled) floor = Math.min(floor, item.sequence - 1);
	}
	return floor;
}

function unsettledActivity(item: ConversationItem): boolean {
	return item.kind === "activity" && (item.status === "running" || item.status === "pending");
}

export type SettledConversationRows = { through: number; digest: string };

// FNV-1a 64 in 32-bit halves: must match settledRowsDigest in backend conversations.go.
const FNV64_OFFSET_HI = 0xcbf29ce4;
const FNV64_OFFSET_LO = 0x84222325;
const FNV64_PRIME_LO = 0x1b3;
const TWO_32 = 0x1_0000_0000;

function utf8Bytes(text: string): number[] {
	const out: number[] = [];
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x80) out.push(code);
		else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
		else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
		else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
	}
	return out;
}

export function settledRowsDigest(page: ConversationPage, after: number, through: number): string {
	let count = 0;
	let hi = FNV64_OFFSET_HI;
	let lo = FNV64_OFFSET_LO;
	const rows = page.items.filter((item) => item.sequence > after && item.sequence <= through).sort((a, b) => a.sequence - b.sequence);
	for (const item of rows) {
		count++;
		for (const byte of utf8Bytes(`${item.id}:${item.sequence}:${item.revision};`)) {
			lo = (lo ^ byte) >>> 0;
			const low = lo * FNV64_PRIME_LO;
			const high = hi * FNV64_PRIME_LO + Math.floor(low / TWO_32) + ((lo << 8) >>> 0);
			hi = high >>> 0;
			lo = low >>> 0;
		}
	}
	return `${count}-${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`;
}

export function settledConversationRows(page: ConversationPage, floor: number): SettledConversationRows | undefined {
	const through = settledConversationFloor(page);
	if (through <= floor || !page.items.some((item) => item.sequence > floor && item.sequence <= through)) return undefined;
	return { through, digest: settledRowsDigest(page, floor, through) };
}

export type ConversationTailRequest = { floor: number; settled?: SettledConversationRows };

export type ConversationTailEcho = { afterSequence?: number; settledThrough?: number };

export function mergeConversationTail(prior: ConversationPage, tail: ConversationPage, request: ConversationTailRequest, echo: ConversationTailEcho): ConversationPage | undefined {
	const { floor } = request;
	if (echo.afterSequence !== floor) return undefined;
	if (echo.settledThrough && echo.settledThrough !== request.settled?.through) return undefined;
	const settled = echo.settledThrough ? request.settled : undefined;
	if (tail.conversationId !== prior.conversationId || tail.activeBranchId !== prior.activeBranchId || tail.hasMoreBefore) return undefined;
	if (tail.compactedAt !== prior.compactedAt || tail.nativeForkAvailableAfterSequence !== prior.nativeForkAvailableAfterSequence) return undefined;
	if (tail.latestSequence < prior.latestSequence) return undefined;
	if (settled && (settled.through <= floor || settledRowsDigest(prior, floor, settled.through) !== settled.digest)) return undefined;
	const keptThrough = settled?.through ?? floor;
	const kept: ConversationItem[] = [];
	const keptTurnIds = new Set<string | undefined>();
	const priorIds = new Set<string>();
	const floorTurnIds = new Set<string | undefined>();
	for (const item of prior.items) {
		priorIds.add(item.id);
		if (item.sequence <= floor) floorTurnIds.add(item.turnId);
		if (item.sequence <= keptThrough) {
			kept.push(item);
			keptTurnIds.add(item.turnId);
		}
	}
	const priorTurns = new Map(prior.turns.map((turn) => [turn.id, turn]));
	for (const turn of tail.turns) {
		const before = priorTurns.get(turn.id);
		if (Boolean(before?.rolledBack) !== Boolean(turn.rolledBack)) return undefined;
		if (floorTurnIds.has(turn.id) && before?.state !== turn.state) return undefined;
	}
	const reported = new Set(tail.turns.map((turn) => turn.id));
	const newest = prior.items.findLast((item) => item.turnId)?.turnId;
	if (prior.turns.some((turn) => (turn.state === "queued" || turn.state === "running" || turn.id === newest) && !reported.has(turn.id))) return undefined;
	if (tail.items.some((item) => item.kind === "activity" && item.activityKind === "plan" && Boolean(item.detail?.spansTurns) && !priorIds.has(item.id))) return undefined;
	const merged = mergeConversationPages([
		{ ...tail, items: tail.items.filter((item) => item.sequence > keptThrough) },
		{ ...prior, items: kept, turns: prior.turns.filter((turn) => keptTurnIds.has(turn.id)) },
	]);
	return merged && { ...merged, oldestSequence: prior.oldestSequence, hasMoreBefore: prior.hasMoreBefore };
}
