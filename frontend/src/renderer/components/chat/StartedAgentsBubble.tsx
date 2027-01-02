import { Fragment, useMemo, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { MessageTimestamp } from "./ChatTimelineItems";
import { CopyButton } from "./CopyButton";
import { REPLY_BUBBLE_CLASS } from "./chatBubble";
import { COMPOSER_CHIP_CLASS } from "./ComposerChip";

/** Stands for the names in a translated sentence, so each language places them itself. */
const NAMES = "";

/** A started worker's or subagent's name in the sentence: the chat's session chip, its mark then its name. */
export const STARTED_AGENT_NAME_CLASS = cn(COMPOSER_CHIP_CLASS, "text-foreground");
export const STARTED_AGENT_MARK_CLASS = "size-icon-sm! shrink-0 self-center";

const LEADING_PUNCTUATION = /^\p{P}*/u;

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
	const [before, after = ""] = sentence(NAMES).split(NAMES);
	const list = useMemo(() => {
		const parts = [
			...new Intl.ListFormat(i18n.language, { style: "long", type: "conjunction" }).formatToParts(names.map((_, index) => String(index))),
			{ type: "literal", value: after },
		];
		return parts.map((part, index) => part.type === "element" ? (
			// A line can break after a chip, so the punctuation behind it shares its box.
			<span key={index} className="inline-flex max-w-full items-baseline">
				{names[Number(part.value)]}
				{LEADING_PUNCTUATION.exec(parts[index + 1]!.value)![0]}
			</span>
		) : <Fragment key={index}>{part.value.replace(LEADING_PUNCTUATION, "")}</Fragment>);
	}, [i18n.language, names, after]);
	// Copy takes the sentence as it reads, names and all.
	const words = useRef<HTMLParagraphElement>(null);
	return (
		<div className="group/started flex min-w-0 flex-1 items-center gap-1">
			<p ref={words} className={REPLY_BUBBLE_CLASS} {...rest}>
				{before}
				{list}
			</p>
			<div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-normal ease-out focus-within:opacity-100 group-hover/started:opacity-100 motion-reduce:transition-none" data-bubble-copy="">
				<div className="size-7 shrink-0">
					<CopyButton text={() => words.current?.textContent ?? ""} label="Copy message" compact />
				</div>
				{createdAt ? <MessageTimestamp createdAt={createdAt} timeOnly /> : null}
			</div>
		</div>
	);
}
