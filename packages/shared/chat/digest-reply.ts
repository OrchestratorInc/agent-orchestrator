export const DIGEST_MARKER = "[digest]";

// Must match the daemon's `domain.MentionsQuestion`.
const QUESTION = /？|\?[*_)\]"'”’`」』）】》〉»›]*(?:[”’」』）】》〉»›]|\s|$)/;

export const mentionsQuestion = (reply: string) => QUESTION.test(reply.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1"));

export function withoutDigestMarker(text: string): string {
	const trimmed = text.trimStart();
	return trimmed.slice(0, DIGEST_MARKER.length).toLowerCase() === DIGEST_MARKER ? trimmed.slice(DIGEST_MARKER.length).trimStart() : text;
}

export function shownReplyText(text: string, { yours, streaming }: { yours: boolean; streaming?: boolean }): string | undefined {
	const start = text.trimStart().toLowerCase();
	if (streaming && start.length < DIGEST_MARKER.length && DIGEST_MARKER.startsWith(start)) return start ? undefined : text;
	const rest = withoutDigestMarker(text);
	if (rest === text) return text;
	return yours || mentionsQuestion(rest) ? rest : undefined;
}

type Written = { origin?: string; authoredByUser?: boolean; senderSessionId?: string; text?: string };

const RELAYED = /^\[via [^\]\n]+\]/;

const relayed = ({ text }: Written) => RELAYED.test(text ?? "");

export const isUsersPrompt = (message: Written) =>
	message.authoredByUser === true ||
	(!message.senderSessionId && (message.origin === "human" || (message.origin === "automation" && relayed(message))));

export const isUsersSteer = (detail: Written) =>
	detail.authoredByUser === true || (!detail.senderSessionId && (detail.origin !== "automation" || relayed(detail)));

type Reply = { kind: string; role?: string; text?: string; streaming?: boolean; turnId?: string };

const stripped = new WeakMap<object, object>();

type LoadedTurn = { hasHumanPrompt?: boolean; hasEventPrompt?: boolean };

export const isUnloadedAOTurn = (turn: LoadedTurn | undefined, hasMoreBefore: boolean) =>
	!turn?.hasHumanPrompt && Boolean(turn?.hasEventPrompt || hasMoreBefore);

export function shownDigestReplies<T extends Reply>(items: readonly T[], yourTurns: ReadonlySet<string>, { keepStreaming = false } = {}): readonly T[] {
	let changed = false;
	const shown: T[] = [];
	for (const item of items) {
		if (item.kind !== "message" || item.role !== "assistant" || item.text === undefined) {
			shown.push(item);
			continue;
		}
		const text = shownReplyText(item.text, { yours: item.turnId !== undefined && yourTurns.has(item.turnId), streaming: item.streaming });
		if (text === item.text || (text === undefined && keepStreaming && item.streaming)) {
			shown.push(item);
			continue;
		}
		changed = true;
		if (text === undefined) continue;
		let copy = stripped.get(item) as T | undefined;
		if (!copy) stripped.set(item, (copy = { ...item, text }));
		shown.push(copy);
	}
	return changed ? shown : items;
}
