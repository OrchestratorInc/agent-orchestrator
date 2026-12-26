import { useEffect, useRef, useState, type RefObject } from "react";
import type { ConversationItem } from "../../types/conversation";

const SPOKEN_MAX_CHARS = 1_000;
const CLEAR_AFTER_MS = 5_000;

export function spokenText(markdown: string): string {
	const text = markdown
		.replace(/^[ \t]*(```|~~~)[\s\S]*?(^[ \t]*\1|$(?![\s\S]))/gm, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^[ \t]*(#{1,6}|>|[-*+])[ \t]+/gm, "")
		.replace(/\*\*|__|`|(?<!\w)[*_]|[*_](?!\w)/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > SPOKEN_MAX_CHARS ? `${text.slice(0, SPOKEN_MAX_CHARS)}…` : text;
}

function outcomeText(row: HTMLElement | null | undefined): string | undefined {
	const actions = row?.querySelector<HTMLElement>("[data-turn-actions]")?.innerText;
	return actions ? row?.innerText.replace(actions, "") : row?.innerText;
}

type Turn = { key: string; live?: boolean; outcome?: { state: string }; items: ConversationItem[] };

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
			if (turn.live) running.current.add(turn.key);
			else if (turn.outcome && running.current.delete(turn.key)) {
				const row = viewportRef.current?.querySelector(`[data-chat-turn="${CSS.escape(turn.key)}"]`);
				const reply = turn.items.findLast((item) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "");
				const shown = reply && (row ? row.querySelector(`[data-chat-focus-id="${CSS.escape(reply.id)}"]`) : !quiet);
				const text = turn.outcome.state !== "completed"
					? outcomeText(row?.querySelector<HTMLElement>("[data-turn-outcome]"))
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
