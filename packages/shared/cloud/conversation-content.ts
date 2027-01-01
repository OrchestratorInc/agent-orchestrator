import type { FromAside as CloudCpFromAside, TimelineMention, ExcerptSnapshot, ExcerptSnapshot as ChatExcerptSnapshot } from "./conversation-types";
type ChatExcerptRange = { start: number; end: number; offsetUnit: "utf-16" };
const EXCERPT_TURN_BYTES = 16 * 1024;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;
/** The thread a user message carries when "Also send to agent" sent it, or undefined. */
export function fromAsideOf(payload: Record<string, unknown> | null | undefined): CloudCpFromAside | undefined {
	const value = payload?.fromAside;
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.asideId !== "string" || !Array.isArray(raw.comments)) return undefined;
	const comments = raw.comments.flatMap((comment) => {
		if (!comment || typeof comment !== "object") return [];
		const { authorUserId, authorName, text, createdAt } = comment as Record<string, unknown>;
		return typeof authorName === "string" && typeof text === "string"
			? [{ ...(typeof authorUserId === "string" ? { authorUserId } : {}), authorName, text, ...(typeof createdAt === "string" ? { createdAt } : {}) }]
			: [];
	});
	const kind = raw.anchorKind;
	const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
	const commentCount = count(raw.commentCount);
	const omittedComments = count(raw.omittedComments);
	return {
		asideId: raw.asideId,
		...(typeof raw.quote === "string" && raw.quote !== "" ? { quote: raw.quote } : {}),
		...(kind === "user_message" || kind === "steer" || kind === "agent_message" ? { anchorKind: kind } : {}),
		...(typeof raw.anchorExcerpt === "string" && raw.anchorExcerpt !== "" ? { anchorExcerpt: raw.anchorExcerpt } : {}),
		...(typeof raw.requestText === "string" && raw.requestText !== "" ? { requestText: raw.requestText } : {}),
		...(raw.sinceSent === true ? { sinceSent: true } : {}),
		...(typeof raw.previouslySentAt === "string" ? { previouslySentAt: raw.previouslySentAt } : {}),
		...(commentCount !== undefined ? { commentCount } : {}),
		...(omittedComments ? { omittedComments } : {}),
		comments,
	};
}
/** The mentions an event records, each with the name it had when sent; anything malformed is left out. */
export function parseEventMentions(value: unknown): TimelineMention[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry): TimelineMention[] => {
		if (!entry || typeof entry !== "object") return [];
		const mention = entry as Record<string, unknown>;
		if (mention.kind !== "person" && mention.kind !== "team" && mention.kind !== "orchestrator") return [];
		if (typeof mention.id !== "string" || mention.id === "") return [];
		if (typeof mention.name !== "string" || mention.name === "") return [];
		return [{ kind: mention.kind, id: mention.id, name: mention.name }];
	});
}
export function isExcerptSnapshot(value: unknown): value is ChatExcerptSnapshot {
	if (!value || typeof value !== "object") return false;
	const s = value as ChatExcerptSnapshot;
	const validRange = (r: ChatExcerptRange | undefined) =>
		r === undefined || (r !== null && r.offsetUnit === "utf-16" && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) && r.start >= 0 && r.end > r.start);
	return (
		s.version === 1 &&
		typeof s.rawText === "string" &&
		["exact", "block", "legacy"].includes(s.captureMode) &&
		(s.referenceFormat === undefined || s.referenceFormat === "numbered-v1") &&
		(s.containsFlowchart === undefined || typeof s.containsFlowchart === "boolean") &&
		(s.sourceTurnId === undefined || typeof s.sourceTurnId === "string") &&
		(s.contextOmitted === undefined || typeof s.contextOmitted === "boolean") &&
		(s.badgeOnly === undefined || (typeof s.badgeOnly === "boolean" && (!s.badgeOnly || isFlowchartOnlySnapshot(s)))) &&
		(s.rawText.length > 0 || s.captureMode === "legacy") &&
		validRange(s.sourceRange) &&
		validRange(s.renderedRange) &&
		validRange(s.diagramRange) &&
		(!s.diagramRange || (s.containsFlowchart === true && s.sourceRange !== undefined && s.diagramRange.start >= s.sourceRange.start && s.diagramRange.end <= s.sourceRange.end)) &&
		(!s.sourceRange || s.sourceRange.end - s.sourceRange.start === s.rawText.length) &&
		[s.prefix, s.suffix].every((text) => text === undefined || (typeof text === "string" && Array.from(text).length <= 64)) &&
		(s.turn === undefined ||
			(s.turn !== null &&
				typeof s.turn.id === "string" &&
				s.turn.id.length > 0 &&
				s.turn.id === s.sourceTurnId &&
				(s.turn.truncated === undefined || typeof s.turn.truncated === "boolean") &&
				Array.isArray(s.turn.messages) &&
				s.turn.messages.length > 0 &&
				s.turn.messages.length <= 128 &&
				s.turn.messages.every((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string") &&
				["user", "assistant"].every((role) => s.turn!.messages.filter((m) => m.role === role).reduce((n, m) => n + utf8Bytes(m.text), 0) <= EXCERPT_TURN_BYTES + 12)))
	);
}
/** Empty readable text is valid only for a captured diagram with raw context. */
export function isFlowchartOnlySnapshot(snapshot: Omit<ExcerptSnapshot, "version"> | undefined): boolean {
	return (
		snapshot?.badgeOnly === true &&
		snapshot.containsFlowchart === true &&
		snapshot.captureMode === "block" &&
		typeof snapshot.rawText === "string" &&
		snapshot.rawText.trim().length > 0
	);
}
