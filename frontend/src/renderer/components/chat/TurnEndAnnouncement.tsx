import { useEffect, useRef, useState, type RefObject } from "react";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { ConversationItem } from "../../types/conversation";
import { turnOutcomeLabel, type TurnEnding } from "./ChatTimelineItems";

const SPOKEN_MAX_CHARS = 1_000;
const CLEAR_AFTER_MS = 5_000;

const INLINE_PARENTS = new Set(["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference", "tableCell"]);

function spokenNode(node: Root | RootContent): string {
	if (node.type === "code" || node.type === "definition") return "";
	if (node.type === "html" || node.type === "break") return " ";
	if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
	if ("value" in node) return node.value;
	if (!("children" in node)) return "";
	return node.children.map((child) => spokenNode(child as RootContent)).join(INLINE_PARENTS.has(node.type) ? "" : " ");
}

export function spokenText(markdown: string): string {
	const text = spokenNode(unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root).replace(/\s+/g, " ").trim();
	return text.length > SPOKEN_MAX_CHARS ? `${text.slice(0, SPOKEN_MAX_CHARS)}…` : text;
}

function outcomeText(row: HTMLElement | null | undefined): string | undefined {
	const actions = row?.querySelector<HTMLElement>("[data-turn-actions]")?.innerText;
	return actions ? row?.innerText.replace(actions, "") : row?.innerText;
}

type Turn = { key: string; turnId?: string; live?: boolean; earlierSegment?: true; outcome?: TurnEnding; items: ConversationItem[] };

/** The log itself is not a live region: streaming and scrolling redraw it all the time. */
export function TurnEndAnnouncement({ quiet, turns, viewportRef }: {
	/** Some replies are hidden from this chat, so only one on the page is read. */
	quiet: boolean;
	turns: Turn[];
	viewportRef: RefObject<HTMLElement | null>;
}) {
	const running = useRef(new Set<string>());
	const [ended, setEnded] = useState<{ count: number; text: string }>();
	useEffect(() => {
		for (const turn of turns) {
			const id = turn.turnId ?? turn.key;
			if (turn.live) running.current.add(id);
			else if (turn.outcome && !turn.earlierSegment && running.current.delete(id)) {
				const row = viewportRef.current?.querySelector(`[data-chat-turn="${CSS.escape(turn.key)}"]`);
				const reply = turn.items.findLast((item) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "");
				const shown = reply && (row ? row.querySelector(`[data-chat-focus-id="${CSS.escape(reply.id)}"]`) : !quiet);
				const text = turn.outcome.state !== "completed"
					? row ? outcomeText(row.querySelector<HTMLElement>("[data-turn-outcome]")) : quiet ? undefined : turnOutcomeLabel(turn.outcome)
					: shown && reply.kind === "message" ? spokenText(reply.text) : undefined;
				if (text?.trim()) setEnded((current) => ({ count: (current?.count ?? 0) + 1, text: text.trim() }));
			}
		}
	}, [quiet, turns, viewportRef]);
	useEffect(() => {
		if (!ended?.text) return;
		const clear = window.setTimeout(() => setEnded({ ...ended, text: "" }), CLEAR_AFTER_MS);
		return () => window.clearTimeout(clear);
	}, [ended]);
	useEffect(() => {
		const seen = running.current;
		return () => seen.clear();
	}, []);
	return <div className="sr-only" role="status">{ended?.text ? <p key={ended.count}>{ended.text}</p> : null}</div>;
}
