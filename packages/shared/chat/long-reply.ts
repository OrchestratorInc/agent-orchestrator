const LINK_TARGET = /\]\((?:[^()\s]|\([^()\s]*\))*\)|<(?:https?|ao):\/\/[^\s<>]+>|\b(?:https?|ao):\/\/[!-~]+/g;
const NOTE_LENGTH = 240;

type Item = { kind: "message"; role: string; text: string } | { kind: "activity" };

export function isLongReply(item: Item | undefined): boolean {
	return item?.kind === "message" && item.role === "assistant" && item.text.length > NOTE_LENGTH &&
		item.text.replace(LINK_TARGET, "").trim().length > NOTE_LENGTH;
}
