import { Fragment, useContext, useMemo, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { BubbleLeadReply, LiveWorkingMarkOverride, MessageTimestamp } from "./ChatTimelineItems";
import { CopyButton } from "./CopyButton";
import { REPLY_BUBBLE_CLASS } from "./chatBubble";

/** Stands for the names in a translated sentence, so each language places them itself. */
const NAMES = "";

/** A started worker's or subagent's name in the sentence: its mark, then its underlined name. */
export const STARTED_AGENT_NAME_CLASS = "underline decoration-foreground/40 underline-offset-2 hover:decoration-foreground";
export const STARTED_AGENT_MARK_CLASS = "mr-1 inline-block size-icon-sm align-text-bottom";

/**
 * In a bubbles chat (a bot's), what the turn started, said in a reply bubble:
 * "I started A, B and C." `sentence` is the translated sentence with `{{list}}`
 * where the names go; each name opens the worker or subagent it stands for.
 * The bubble lines up under the turn's replies, and carries the chat's face
 * only when the turn drew no reply to carry it.
 */
export function StartedAgentsBubble({ sentence, names, createdAt, ...rest }: {
	sentence: (list: string) => string;
	names: ReactNode[];
	/** When the first of them started, shown beside the bubble's Copy. */
	createdAt?: string;
	"data-testid"?: string;
}) {
	const { i18n } = useTranslation();
	const face = useContext(LiveWorkingMarkOverride);
	const leadReply = useContext(BubbleLeadReply);
	const list = useMemo(() => {
		const parts = new Intl.ListFormat(i18n.language, { style: "long", type: "conjunction" }).formatToParts(names.map((_, index) => String(index)));
		return parts.map((part, index) => <Fragment key={index}>{part.type === "element" ? names[Number(part.value)] : part.value}</Fragment>);
	}, [i18n.language, names]);
	const [before, after = ""] = sentence(NAMES).split(NAMES);
	// Copy takes the sentence as it reads, names and all.
	const words = useRef<HTMLParagraphElement>(null);
	const bubble = (
		<div className="group/started flex min-w-0 flex-1 items-center gap-1">
			<p ref={words} className={REPLY_BUBBLE_CLASS} {...rest}>
				{before}
				{list}
				{after}
			</p>
			<div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-normal ease-out focus-within:opacity-100 group-hover/started:opacity-100 motion-reduce:transition-none" data-bubble-copy="">
				<div className="size-7 shrink-0">
					<CopyButton text={() => words.current?.textContent ?? ""} label="Copy message" compact />
				</div>
				{createdAt ? <MessageTimestamp createdAt={createdAt} /> : null}
			</div>
		</div>
	);
	if (face === undefined) return bubble;
	return (
		<div className="flex items-start gap-2">
			<span className="flex w-5 shrink-0 justify-center self-end pb-2.5">{leadReply === undefined ? face : null}</span>
			{bubble}
		</div>
	);
}
