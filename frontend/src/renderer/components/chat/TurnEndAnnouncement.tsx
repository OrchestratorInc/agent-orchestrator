import { useEffect, useRef, useState, type RefObject } from "react";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { ConversationItem } from "../../types/conversation";
import { turnOutcomeLabel, type TurnEnding } from "./ChatTimelineItems";
import { pullRequestChipLabel } from "./PullRequestLink";

const SPOKEN_MAX_CHARS = 1_000;
const CLEAR_AFTER_MS = 5_000;

const INLINE_PARENTS = new Set(["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference", "tableCell"]);

function htmlText(html: string): string {
	const { body } = new DOMParser().parseFromString(html, "text/html");
	for (const element of body.querySelectorAll("*")) element.append(" ");
	return body.textContent ?? "";
}

function spokenNode(node: Root | RootContent): string {
	if (node.type === "code" || node.type === "definition") return "";
	if (node.type === "break") return " ";
	if (node.type === "html") return htmlText(node.value);
	if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
	if ("value" in node) return node.value;
	if (!("children" in node)) return "";
	const text = node.children.map((child) => spokenNode(child as RootContent)).join(INLINE_PARENTS.has(node.type) ? "" : " ");
	if (node.type !== "link" && node.type !== "linkReference") return text;
	const pullRequest = pullRequestChipLabel(node.type === "link" ? node.url : text, text);
	return pullRequest ? `${pullRequest.repo ?? ""}#${pullRequest.number}` : text;
}

export function spokenText(markdown: string): string {
	const text = spokenNode(unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root).replace(/\s+/g, " ").trim();
	return text.length > SPOKEN_MAX_CHARS ? `${text.slice(0, SPOKEN_MAX_CHARS)}…` : text;
}

function outcomeText(row: HTMLElement | null | undefined): string | undefined {
	const actions = row?.querySelector<HTMLElement>("[data-turn-actions]")?.innerText;
	return actions ? row?.innerText.replace(actions, "") : row?.innerText;
}

type Turn = { key: string; turnId?: string; live?: boolean; earlierSegment?: true; outcome?: TurnEnding; switchReplacesOutcome?: boolean; items: ConversationItem[] };

/** The log itself is not a live region: streaming and scrolling redraw it all the time. */
export function TurnEndAnnouncement({ quiet, turns, viewportRef }: {
	/** Some replies are hidden from this chat, so only one on the page is read. */
	quiet: boolean;
	turns: Turn[];
	viewportRef: RefObject<HTMLElement | null>;
}) {
	const running = useRef(new Set<string>());
	const [ended, setEnded] = useState<{ count: number; texts: string[] }>();
	useEffect(() => {
		const texts = new Set<string>();
		for (const turn of turns) {
			// A switch to another agent can still fail, and the stop shows again.
			if (turn.switchReplacesOutcome && turn.outcome && turn.outcome.state !== "completed") continue;
			// A sent message keeps its key when the daemon gives its turn an id; a steered turn keeps its id.
			const ids = turn.turnId ? [turn.key, turn.turnId] : [turn.key];
			if (turn.live) ids.forEach((id) => running.current.add(id));
			else if (turn.earlierSegment) {
				if (turn.turnId && running.current.delete(turn.key)) running.current.add(turn.turnId);
			} else if (turn.outcome && ids.filter((id) => running.current.delete(id)).length > 0) {
				const row = viewportRef.current?.querySelector(`[data-chat-turn="${CSS.escape(turn.key)}"]`);
				const reply = turn.items.findLast((item) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "");
				const shown = reply && (row ? row.querySelector(`[data-chat-focus-id="${CSS.escape(reply.id)}"]`) : !quiet);
				const stopped = row?.querySelector<HTMLElement>("[data-turn-outcome]") ?? row?.querySelector<HTMLElement>("[data-compaction-failed], [data-login-status]");
				const text = turn.outcome.state !== "completed"
					? stopped ? outcomeText(stopped) : quiet ? undefined : turnOutcomeLabel(turn.outcome)
					: shown && reply.kind === "message" ? spokenText(reply.text) : row?.querySelector("[data-turn-without-reply]")?.textContent;
				if (text?.trim()) texts.add(text.trim());
			}
		}
		if (texts.size > 0) setEnded((current) => ({ count: (current?.count ?? 0) + 1, texts: [...texts] }));
	}, [quiet, turns, viewportRef]);
	useEffect(() => {
		if (!ended?.texts.length) return;
		const clear = window.setTimeout(() => setEnded({ ...ended, texts: [] }), CLEAR_AFTER_MS);
		return () => window.clearTimeout(clear);
	}, [ended]);
	useEffect(() => {
		const seen = running.current;
		return () => seen.clear();
	}, []);
	return <div className="sr-only" role="status">{ended?.texts.map((text) => <p key={`${ended.count}:${text}`}>{text}</p>)}</div>;
}
