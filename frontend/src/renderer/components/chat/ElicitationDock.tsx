import { createContext, Fragment, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, CornerDownLeft, ExternalLink } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../../lib/bridge";
import {
	clearChatElicitationDraft,
	readChatElicitationDraft,
	writeChatElicitationDraft,
	type ChatDraftScope,
} from "../../lib/chat-drafts";
import { isWebLink } from "../../lib/external-link-policy";
import { cn } from "../../lib/utils";
import { useClipped } from "../../hooks/useClipped";
import { askedQuestion, type AskedQuestion } from "../../../../../packages/shared/chat/question";
import { ChatMarkdown } from "./ChatMarkdown";
import { CommentTarget } from "./AsideMarker";
import { CollapsibleHumanBody } from "./CollapsibleHumanBody";
import { AnsweredQuestions, AnsweredRows, cardPicks, cardQuestions, CardRow, PickBox } from "./BotQuestionCard";
import { BubbleReplies, humanBubbleClass, HumanMessage, humanMessageSource, MessageTimestamp, ShowMessageAuthors, SteerMessage } from "./ChatTimelineItems";
import { CopyButton } from "./CopyButton";
import { forgetQuestionDraft, keepQuestionDraft, questionDraft } from "./questionDrafts";
import { REPLY_BUBBLE_CLASS } from "./chatBubble";
import { slackAnswerLabel } from "./slack-labels";
import { AnsweredReview } from "./ReviewQuestion";
import { Folded } from "./WorkerUpdates";
import { reviewOffer } from "../../lib/review-offer";
import type { ConversationActivity, ConversationItem, ConversationMessage } from "../../types/conversation";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Input } from "../ui/input";
import { ShortcutCaps } from "../ui/kbd";
import { Pressable } from "../ui/pressable";
import { SiteLinkChip } from "./LinkSiteChip";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

export type InputAction = "accept" | "decline" | "cancel";
type InputValue = string | number | boolean | string[];
export type PropertyEntry = [string, Record<string, unknown>];

/** The form's own answer inputs; a task-list checkbox in the question's markdown is not one. */
const ANSWER = "[data-elicitation-answer]";

/**
 * Pending questions dock above the composer. After resolution, their prompt and
 * submitted answers remain readable in the transcript through ElicitationHistory.
 */
export function ElicitationDock({
	activity,
	harness,
	draftScope,
	currentPendingRequestIdRef,
	onResolve,
}: {
	activity: ConversationActivity;
	/** The session's agent. Antigravity's question fields are read only when it asked. */
	harness?: string;
	draftScope?: ChatDraftScope;
	currentPendingRequestIdRef?: { current: string | undefined };
	onResolve?: (
		requestId: string,
		action: InputAction,
		content?: Record<string, unknown>,
	) => Promise<unknown> | void;
}) {
	const requestId = activity.requestId;
	const unavailable = !requestId || !onResolve;
	const [submitting, setSubmitting] = useState(false);
	const dockRef = useRef<HTMLDivElement>(null);
	const [error, setError] = useState<string>();
	const resolvedRef = useRef(false);

	async function resolve(action: InputAction, content?: Record<string, unknown>) {
		if (!requestId || !onResolve || submitting) return;
		// Sending disables the focused control, which would drop focus to the page.
		if (dockRef.current?.contains(document.activeElement)) dockRef.current.focus();
		setSubmitting(true);
		setError(undefined);
		try {
			await onResolve(requestId, action, content);
			resolvedRef.current = true;
			forgetQuestionDraft(activity.id);
			if (draftScope) clearChatElicitationDraft(draftScope, requestId);
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "The answer could not be sent.");
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<div
			ref={dockRef}
			role="group"
			tabIndex={-1}
			aria-label="Agent question"
			data-testid="elicitation-dock"
			className="elicitation-dock cursor-chat-composer select-text outline-none animate-in fade-in-0 slide-in-from-bottom-1 duration-moderate flex max-h-[min(65vh,32rem)] flex-col overflow-hidden border border-transparent"
		>
			{activity.detail?.inputMode === "url" ? (
				<URLRequest activity={activity} disabled={submitting || unavailable} onResolve={resolve} />
			) : (
				<FormRequest
					submitting={submitting}
					activity={activity}
					harness={harness}
					draftScope={draftScope}
					currentPendingRequestIdRef={currentPendingRequestIdRef}
					resolvedRef={resolvedRef}
					disabled={submitting || unavailable}
					onResolve={resolve}
				/>
			)}

			{error ? (
				<p role="alert" className="shrink-0 px-3 pb-2 text-xs leading-snug text-destructive">
					{error}
				</p>
			) : null}
		</div>
	);
}

/** Copy (and a time) beside a question or answer bubble, shown while its row is hovered or focused. */
export const HISTORY_ACTIONS_CLASS = "flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-normal ease-out focus-within:opacity-100 group-hover/part:opacity-100 motion-reduce:transition-none";

export const QueuedAnswers = createContext<ReadonlySet<string>>(new Set());
export type AnswerLocation = { kind: "message" } | { kind: "cancelled"; item: ConversationMessage } | { kind: "delivered"; item: ConversationItem };
export const AnswerLocations = createContext<ReadonlyMap<string, AnswerLocation> | undefined>(undefined);

function RequestedUrl({ url }: { url: string }) {
	return isWebLink(url)
		? <p className="m-0"><SiteLinkChip href={url} /></p>
		: <p className="break-all text-muted-foreground">{url}</p>;
}

export function historyFields(activity: ConversationActivity): PropertyEntry[] {
	if (activity.detail?.schema || activity.detail?.inputMode === "url") return Object.entries(activity.detail.schema?.properties ?? {});
	return Object.entries(activity.inputResponse?.content ?? {}).flatMap(([name, value]): PropertyEntry[] =>
		typeof value === "string" || typeof value === "number" || typeof value === "boolean" || (Array.isArray(value) && value.every((part) => typeof part === "string"))
			? [[name, {}]] : []);
}

function AnswerTarget({ item, children }: { item?: ConversationItem; children: ReactNode }) {
	if (!item) return children;
	const source = item.kind === "message" ? item : item.detail;
	return (
		<CommentTarget finished kind={item.kind === "message" ? "user_message" : "steer"} sequence={item.sequence}
			text={source?.text ?? ""} asideId={source?.asideId} authorName={source?.authorName}>
			{children}
		</CommentTarget>
	);
}

function HistorySection({ source, className, children }: { source?: ConversationMessage; className: string; children: ReactNode }) {
	const history = (
		<section aria-label="Agent question history" className={className} data-chat-message-body={source ? "" : undefined} data-history-form={source ? "" : undefined}>
			{children}
		</section>
	);
	return source ? <div {...humanMessageSource(source)}>{history}</div> : history;
}

export function ElicitationHistory({ activity, harness, sessionId, apiBaseUrl, renderHuman }: {
	activity: ConversationActivity;
	harness?: string;
	sessionId?: string;
	apiBaseUrl?: string | null;
	renderHuman?: (message: ConversationMessage, answer: ReactNode) => ReactNode;
}) {
	const { t } = useTranslation();
	const bubbles = useContext(BubbleReplies);
	const showAuthors = useContext(ShowMessageAuthors);
	const location = useContext(AnswerLocations)?.get(activity.requestId ?? "");
	const delivered = location?.kind === "delivered" ? location.item : undefined;
	const queued = useContext(QueuedAnswers).has(activity.requestId ?? "");
	const response = activity.inputResponse;
	const answered = !queued && (activity.status === "resolved" || activity.status === "completed") && response?.action === "accept";
	const outcome = queued ? t("chat.input.queued") : activity.status === "failed" ? "Question expired"
		: activity.status === "cancelled" || response?.action === "cancel" ? "Cancelled"
			: response?.action === "decline" ? "Skipped"
				: answered ? "Answered" : "Question closed";
	const schema = activity.detail?.schema;
	const properties = historyFields(activity);
	const form = questionForm(properties, harness);
	const groups = form?.groups;
	const message = activity.detail?.message ?? schema?.title ?? activity.summary;
	const content = answered ? response.content : undefined;
	// The line under the question is the answer, or how the question ended when
	// there is no answer to show. An answer needs no "Answered" label above it.
	const showsAnswers = answered && properties.length > 0;
	const slackPlace = answered ? response.slackPlace : undefined;
	const answeredFrom = slackPlace === undefined ? undefined : slackAnswerLabel(t, slackPlace);

	const offer = reviewOffer(activity);
	if (offer) {
		const card = <AnsweredReview activity={activity} offer={offer} content={content} ending={outcome} />;
		return delivered ? (
			<AnswerTarget item={delivered}>
				<div data-chat-focus-id={delivered.id}>{card}</div>
			</AnswerTarget>
		) : card;
	}
	// A bot keeps its own answer bubble beside the card. In normal chat the
	// card itself carries a linked delivery, including its status and actions.
	if ((bubbles || (!location && !response?.withdrawn)) && cardQuestions(activity, harness, "show")) {
		const card = <AnsweredQuestions activity={activity} harness={harness} content={content} ending={outcome === "Question closed" ? t("bots.question.unanswered") : outcome} answeredFrom={answeredFrom} />;
		if (!delivered || !sessionId) return card;
		return (
			<div className="space-y-3">
				{card}
				<AnswerTarget item={delivered}>
					{delivered.kind === "message"
						? <HumanMessage message={delivered} sessionId={sessionId} apiBaseUrl={apiBaseUrl} />
						: <SteerMessage activity={delivered} sessionId={sessionId} apiBaseUrl={apiBaseUrl} />}
				</AnswerTarget>
			</div>
		);
	}
	const asked: { key: string; prompt: string; fields: PropertyEntry[]; labelled: boolean }[] = form && groups
		? groups.flatMap((group) => (group[0] ? [{ key: group[0][0], prompt: questionFormPrompt(form, group[0], activity.detail?.message), fields: group, labelled: false }] : []))
		: [{ key: "question", prompt: message, fields: properties, labelled: properties.length > 1 }];
	const grouped = delivered?.kind === "message" && asked.length > 1 ? delivered : undefined;
	let offset = 0;
	const sourcePrompts = grouped && asked.map(({ prompt, fields }) => {
		const start = offset;
		const { title, context } = askedQuestion(prompt, fields[0]?.[1]._meta);
		const background = context && !grouped.text.startsWith(prompt, start) && grouped.text.startsWith(`${title} `, start) ? context : undefined;
		const text = background ? title : prompt;
		const values = fields.flatMap(([name]) => {
			const value = content?.[name];
			return Array.isArray(value) ? value : [value];
		}).filter((value): value is string => typeof value === "string" && value.trim() !== "");
		const line = `${text} ${values.join("; ")}\n`;
		offset += grouped.text.startsWith(line, start) ? line.length : `${text} ${values.map((value) => value.trim()).join("; ")}\n`.length;
		return { start, text, background };
	});
	const renderPrompt = (prompt: string, index: number) => {
		const source = sourcePrompts?.[index];
		const className = cn("whitespace-pre-wrap", bubbles && "break-words");
		return (
			<>
				<ChatMarkdown safeOrigin text={source?.text ?? prompt} sourceOffset={source?.start} className={className} />
				{source?.background ? (
					<div data-excerpt-exclude="" className="mt-2">
						<ChatMarkdown safeOrigin text={source.background} className={className} />
					</div>
				) : null}
			</>
		);
	};
	const firstAnswer = delivered && asked.find(({ fields }) => givenAnswers(fields, content).length > 0);
	if (bubbles) {
		return (
			<HistorySection source={grouped} className="flex min-w-0 flex-col gap-2.5">
				{asked.map((question, index) => {
					const answers = showsAnswers ? givenAnswers(question.fields, content) : [];
					const target = question.key === firstAnswer?.key ? delivered : undefined;
					return (
						<Fragment key={question.key}>
							{/* Each reads as a message, so each carries Copy on hover, as a reply's bubble does. */}
							<div className="group/part flex min-w-0 items-center gap-1">
								<div data-history-question="" data-history-prompt="" className={REPLY_BUBBLE_CLASS}>
									{renderPrompt(question.prompt, index)}
									{!form && schema?.description ? <ChatMarkdown safeOrigin text={schema.description} className="whitespace-pre-wrap break-words" /> : null}
									{!form && activity.detail?.inputMode === "url" && activity.detail.url ? <RequestedUrl url={activity.detail.url} /> : null}
								</div>
								<div className={HISTORY_ACTIONS_CLASS} data-bubble-copy="">
									<div className="size-7 shrink-0">
										<CopyButton text={question.prompt} label="Copy message as markdown" compact />
									</div>
									<MessageTimestamp createdAt={activity.createdAt} timeOnly />
								</div>
							</div>
							{answers.length > 0 ? (
								<div className="group/part flex items-center justify-end gap-1" data-history-answer="" data-chat-focus-id={target?.id} {...humanMessageSource(!grouped && target?.kind === "message" ? target : undefined)}>
									{/* The answer's own time is not recorded, so it shows Copy alone. */}
									<div className={HISTORY_ACTIONS_CLASS} data-bubble-actions="">
										<div className="size-7 shrink-0">
											<CopyButton text={answers.map(([name, property]) => `${question.labelled ? `${propertyLabel([name, property])}: ` : ""}${answerText(property, content?.[name])}`).join("\n")} label="Copy user message" compact />
										</div>
									</div>
									<div className={cn(humanBubbleClass(), "whitespace-pre-wrap")} data-chat-message-body={target?.kind === "message" ? "" : undefined}>
										{answers.map(([name, property]) => (
											<p key={name} data-history-value="">{question.labelled ? `${propertyLabel([name, property])}: ` : ""}{answerText(property, content?.[name])}</p>
										))}
									</div>
								</div>
							) : index === asked.length - 1 ? (
								// Not the user's words, so not their bubble: the bot says how its question ended.
								<div data-history-ending="" className={cn(REPLY_BUBBLE_CLASS, "text-muted-foreground")}>
									{showsAnswers ? (content ? "No answer provided" : "Answer unavailable") : outcome === "Question closed" ? "This question was not answered." : outcome}
								</div>
							) : null}
						</Fragment>
					);
				})}
				{answeredFrom ? <p className="self-end px-1 text-xs text-muted-foreground">{answeredFrom}</p> : null}
			</HistorySection>
		);
	}

	// Keep every part of a linked delivery mounted so Find and saved excerpts can reach any answer.
	const linked = delivered?.kind === "message";
	const elsewhere = location?.kind === "message";
	const cancelled = location?.kind === "cancelled" ? location.item : undefined;
	const ending = elsewhere || showsAnswers || cancelled || response?.withdrawn ? null : (
		<p className="px-1.5 pb-1 text-muted-foreground" data-history-ending="">
			{outcome === "Question closed" ? t("bots.question.unanswered") : outcome}
		</p>
	);
	const card = (
		<div className="chat-question-card flex min-w-0 flex-col gap-2 p-1.5 text-sm">
			{form && groups ? groups.map((group, index) => {
				const question = group[0];
				if (!question) return null;
				return (
					<div key={question[0]} data-history-question="" className="flex min-w-0 flex-col gap-1">
						<div className="px-1.5 pt-1">
							{grouped ? <div data-history-prompt="" className="text-xs text-muted-foreground">{renderPrompt(questionFormPrompt(form, question, activity.detail?.message), index)}</div>
								: <AskedText asked={questionAsked(form, question, activity.detail?.message)} />}
						</div>
						{showsAnswers && !elsewhere ? <HistoryAnswers properties={group} content={content} linked={linked} blank={groups.length > 1 && content ? t("bots.question.skipped") : undefined} /> : index === groups.length - 1 ? ending : null}
					</div>
				);
			}) : (
				<div data-history-question="" className="flex min-w-0 flex-col gap-1">
					<div className="px-1.5 pt-1">
						<AskedText asked={{ title: message }} />
						{schema?.description ? <DockText text={schema.description} className="text-muted-foreground" /> : null}
						{activity.detail?.inputMode === "url" && activity.detail.url ? (
							<p className="break-all text-xs text-muted-foreground">{activity.detail.url}</p>
						) : null}
					</div>
					{showsAnswers && !elsewhere ? <HistoryAnswers properties={properties} content={content} linked={linked} labelled={Boolean(schema)} /> : ending}
				</div>
			)}
			{cancelled && ((cancelled.answerEdited ?? cancelled.revision > 0) || !givenAnswers(properties, content).length) ? (
				<div className={ANSWER_ROW} data-history-answer="" data-checked=""><GivenAnswer text={cancelled.text} /></div>
			) : null}
			{cancelled || response?.withdrawn ? (
				<p className="px-1.5 pb-1 text-muted-foreground" data-history-ending="">{t("chat.action.status.cancelled")}</p>
			) : null}
			{answeredFrom ? <p className="px-1.5 pb-1 text-muted-foreground">{answeredFrom}</p> : null}
		</div>
	);
	const steer = delivered?.kind === "activity" ? delivered : undefined;
	const copy = steer?.detail?.text ?? givenAnswers(properties, content).map(([name, property]) => answerText(property, content?.[name])).join("\n");
	return (
		<section aria-label="Agent question history" className="min-w-0" data-chat-focus-id={steer?.id}>
			{linked && renderHuman ? renderHuman(delivered, card) : (
				<AnswerTarget item={steer}>
					{showAuthors && steer?.detail?.authorName ? (
						<p data-chat-message-author="" className="text-caption text-muted-foreground">{steer.detail.authorName}</p>
					) : null}
					{copy && !elsewhere ? <CardRow copy={copy} createdAt={activity.createdAt}>{card}</CardRow> : card}
				</AnswerTarget>
			)}
		</section>
	);
}

/**
 * A Claude question already reads as the answer's label, so its answers
 * drop the field name. Generic forms keep it to tell their
 * fields apart. Option descriptions and the "(Recommended)" tag only help while
 * choosing, so neither is repeated here.
 */
function HistoryAnswers({ properties, content, labelled = false, blank, linked }: {
	linked: boolean;
	properties: PropertyEntry[];
	content?: Record<string, unknown>;
	labelled?: boolean;
	/** What an unanswered question says, when others in its card were answered. */
	blank?: string;
}) {
	const answers = givenAnswers(properties, content);
	if (answers.length === 0) {
		return <p className="px-1.5 pb-1 text-muted-foreground" data-history-ending="">{blank ?? (content ? "No answer provided" : "Answer unavailable")}</p>;
	}
	function optionsFor([name, property]: PropertyEntry, other?: string) {
		const options = enumOptions(property);
		if (!options.length) return null;
		const multi = property.type === "array";
		const picks = cardPicks({ name, other, options, multi }, content);
		return <AnsweredRows options={options} picks={picks} multi={multi} />;
	}
	if (!labelled && properties[0] && (!properties[1] || properties[1][1].type === "string")) {
		const rows = optionsFor(properties[0], properties[1]?.[0]);
		if (rows) return rows;
	}
	const rows = answers.map(([name, property]) => {
		const value = <GivenAnswer linked={linked} text={answerText(property, content?.[name])} />;
		if (!labelled) return <div key={name} className={ANSWER_ROW} data-history-answer="" data-checked="">{value}</div>;
		const options = optionsFor([name, property]);
		return (
			<div key={name} className={options ? "flex min-w-0 flex-col gap-1" : ANSWER_ROW} data-history-answer={options ? undefined : ""} data-checked={options ? undefined : ""}>
				<dt className="text-xs leading-relaxed text-muted-foreground">{propertyLabel([name, property])}</dt>
				<dd className="flex flex-col gap-1">{options ?? value}</dd>
			</div>
		);
	});
	return labelled ? <dl className="flex flex-col gap-1">{rows}</dl> : rows;
}

/** The person's answer reads as the pick on a bot's answered card (AnsweredRow): an option row in the accent wash. */
const ANSWER_ROW = "chat-question-option min-w-0 rounded-md px-3 py-2";

/** What the person answered: the text to find when scanning back, so it wears the chat's own size. */
function GivenAnswer({ text, linked }: { text: string; linked?: boolean }) {
	if (linked) return <CollapsibleHumanBody stateKey={text}><p data-history-value="" className="whitespace-pre-wrap break-words">{text}</p></CollapsibleHumanBody>;
	return <Folded watch={text}><DockText text={text} size={CHAT_TEXT_SIZE} className="whitespace-normal text-sm text-foreground [&_p]:whitespace-pre-wrap" /></Folded>;
}

/** A settled question: a quiet line above its answer, cut to two lines with the rest and any background one click away. */
export function AskedText({ asked }: { asked: AskedQuestion }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const title = useRef<HTMLDivElement>(null);
	const clipped = useClipped(title, open, asked.title);
	return (
		<div className="min-w-0 text-muted-foreground" data-asked-text="">
			<div className="flex min-w-0 items-start gap-1">
				<div ref={title} className={cn("min-w-0", !open && "line-clamp-2")}><DockText text={asked.title} className="text-muted-foreground" /></div>
				{clipped || asked.context ? (
					<Pressable
						aria-expanded={open}
						aria-label={t(open ? "shell.showLess" : "shell.showMore")}
						onClick={() => setOpen(!open)}
						className="grid size-5 shrink-0 place-items-center rounded-md transition-colors hover:bg-interactive-hover hover:text-foreground"
					>
						<ChevronDown aria-hidden="true" className={cn("size-icon-xs transition-transform motion-reduce:transition-none", open && "rotate-180")} />
					</Pressable>
				) : null}
			</div>
			{open && asked.context ? <DockText text={asked.context} className="mt-1 text-muted-foreground" /> : null}
		</div>
	);
}

/** The fields the user gave an answer for. */
export function givenAnswers(properties: PropertyEntry[], content?: Record<string, unknown>): PropertyEntry[] {
	return properties.filter(([name]) => {
		const value = content?.[name];
		return value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0);
	});
}

export function answerText(property: Record<string, unknown>, value: unknown): string {
	const options = enumOptions(property);
	function label(value: unknown): string {
		if (typeof value === "boolean") return value ? "Yes" : "No";
		if (typeof value === "number") return String(value);
		if (typeof value !== "string") return "Answer unavailable";
		const option = options.find((option) => option.value === value);
		return option ? option.label.replace(/\s*\(recommended\)\s*$/i, "") : value;
	}
	return Array.isArray(value) ? value.map(label).join(", ") : label(value);
}

/** The full question stays visible above its answers, with its background under it and the step count beside it. */
function DockHeader({
	id,
	contextId,
	title,
	context,
	pager,
	onDismiss,
	disabled,
	collapsed,
	onToggleCollapsed,
}: {
	id?: string;
	contextId?: string;
	title: string;
	context?: string;
	pager?: string;
	/** Cancel lives in the header as a quiet close, not as a footer pill. */
	onDismiss?: () => void;
	disabled?: boolean;
	/** Folds the answers away so the transcript above can be read first. */
	collapsed?: boolean;
	onToggleCollapsed?: () => void;
}) {
	return (
		<div className="flex shrink-0 items-start gap-1 py-2 pl-4 pr-2">
			{/* A long question scrolls inside its own cap so the answers and actions below keep their room. */}
			<div
				data-testid="elicitation-question"
				className="chat-composer-scrollbar max-h-[min(25vh,8rem)] min-w-0 flex-1 overflow-y-auto overscroll-contain wrap-anywhere py-1"
			>
				<div id={id}><DockText text={title} size="var(--text-sm)" className="text-sm font-medium leading-snug text-foreground" /></div>
				{context ? <div id={contextId} className="mt-1"><DockText text={context} className="leading-4 text-muted-foreground" /></div> : null}
			</div>
			{pager ? <span className="shrink-0 px-1 py-1.5 text-xs leading-4 tabular-nums text-muted-foreground">{pager}</span> : null}
			{onToggleCollapsed ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Pressable
							aria-label={collapsed ? "Expand question" : "Collapse question"}
							aria-expanded={!collapsed}
							onClick={onToggleCollapsed}
							className="grid size-control-md shrink-0 place-items-center rounded-(--radius-control) text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
						>
							<ChevronDown aria-hidden="true" className={cn("size-icon-sm transition-transform", collapsed && "-rotate-90")} />
						</Pressable>
					</TooltipTrigger>
					<TooltipContent>{collapsed ? "Expand" : "Collapse"}</TooltipContent>
				</Tooltip>
			) : null}
			{onDismiss ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<CloseButton
							size="icon-sm"
							aria-label="Cancel"
							disabled={disabled}
							onClick={onDismiss}
						/>
					</TooltipTrigger>
					<TooltipContent>Cancel</TooltipContent>
				</Tooltip>
			) : null}
		</div>
	);
}

function DockFooter({ children }: { children: ReactNode }) {
	return <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 px-2 pb-2 pt-1">{children}</div>;
}

function URLRequest({
	activity,
	disabled,
	onResolve,
}: {
	activity: ConversationActivity;
	disabled: boolean;
	onResolve: (action: InputAction, content?: Record<string, unknown>) => Promise<void>;
}) {
	const rawURL = activity.detail?.url ?? "";
	const parsed = safeExternalURL(rawURL);
	const [opening, setOpening] = useState(false);
	const [openError, setOpenError] = useState<string>();

	async function consent() {
		if (!parsed || opening) return;
		setOpening(true);
		setOpenError(undefined);
		try {
			// Opening is the consented action. Tell the provider only after Electron
			// accepted it, so an OS-level refusal is never reported as success.
			await aoBridge.app.openExternal(parsed.href);
			await onResolve("accept");
		} catch {
			setOpenError("The link could not be opened. Nothing was approved.");
		} finally {
			setOpening(false);
		}
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<DockHeader title={activity.detail?.message || activity.summary} />
			<div
				data-testid="elicitation-scroll-body"
				className="chat-composer-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain"
			>
				{parsed ? (
					<div className="flex min-h-10 min-w-0 items-center gap-2.5 px-3 py-2">
						<div className="min-w-0 flex-1">
							<p className="truncate text-xs leading-relaxed text-foreground">{parsed.hostname}</p>
							<p className="mt-0.5 break-all font-mono text-caption leading-relaxed text-muted-foreground">
								{parsed.href}
							</p>
						</div>
					</div>
				) : (
					<p role="alert" className="px-3 py-2 text-xs leading-snug text-destructive">
						The provider supplied an unsafe or invalid URL. It was not opened.
					</p>
				)}
			</div>
			{/* Pinned beside the actions it reports on, so a long URL cannot scroll it out of view. */}
			{openError ? (
				<p role="alert" className="shrink-0 px-3 pb-1 pt-1.5 text-xs leading-snug text-destructive">
					{openError}
				</p>
			) : null}
			<DockFooter>
				<div className="flex items-center gap-1.5">
					<Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => onResolve("cancel")}>
						Cancel
					</Button>
					<Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => onResolve("decline")}>
						Decline
					</Button>
				</div>
				<Button
					loading={opening} loadingLabel="Opening"
					type="button"
					variant="accent"
					size="sm"
					disabled={disabled || !parsed}
					onClick={() => void consent()}
				>
					<ExternalLink aria-hidden="true" className="size-icon-sm" />
					Open {parsed?.hostname ?? "link"}
				</Button>
			</DockFooter>
		</div>
	);
}

const DRAFT_SAVE_DEBOUNCE_MS = 150;

function FormRequest({
	submitting,
	activity,
	harness,
	draftScope,
	currentPendingRequestIdRef,
	resolvedRef,
	disabled,
	onResolve,
}: {
	activity: ConversationActivity;
	harness?: string;
	submitting: boolean;
	draftScope?: ChatDraftScope;
	currentPendingRequestIdRef?: { current: string | undefined };
	resolvedRef: { current: boolean };
	disabled: boolean;
	onResolve: (action: InputAction, content?: Record<string, unknown>) => Promise<void>;
}) {
	const { t } = useTranslation();
	const schema = activity.detail?.schema;
	const properties = useMemo(() => Object.entries(schema?.properties ?? {}), [schema?.properties]);
	const form = useMemo(() => questionForm(properties, harness), [properties, harness]);
	const questionGroups = form?.groups;
	const otherAnswers = useMemo(() => otherAnswerFields(properties), [properties]);
	const required = useMemo(() => new Set(schema?.required ?? []), [schema?.required]);
	const requestId = activity.requestId;
	const [saved] = useState(() => questionDraft(activity.id));
	const [initialDraft] = useState(() =>
		draftScope && requestId ? readChatElicitationDraft(draftScope, requestId) : undefined,
	);
	const [values, setValues] = useState<Record<string, InputValue>>(() => {
		if (saved) return saved.values as Record<string, InputValue>;
		if (initialDraft) return initialDraft.values;
		return initialValues(properties);
	});
	const [missing, setMissing] = useState<Set<string>>(new Set());
	const [activeQuestion, setActiveQuestion] = useState(() => {
		const maxQuestion = Math.max(0, (questionGroups?.length ?? 1) - 1);
		const step = saved ? saved.step : (initialDraft?.activeQuestion ?? 0);
		return Math.min(step, maxQuestion);
	});
	const opened = useRef({ values, step: activeQuestion });
	useEffect(() => {
		const untouched = values === opened.current.values && activeQuestion === opened.current.step;
		if (untouched && !questionDraft(activity.id) && !initialDraft) return;
		keepQuestionDraft(activity.id, untouched ? { ...questionDraft(activity.id), values, step: activeQuestion } : { values, step: activeQuestion });
	}, [activity.id, values, activeQuestion, initialDraft]);
	const [collapsed, setCollapsed] = useState(false);
	const [draftError, setDraftError] = useState<string>();
	const isPending = activity.status === "pending";
	const isPendingRef = useRef(isPending);
	isPendingRef.current = isPending;
	const hasEditedRef = useRef(
		Boolean(
			saved &&
			(!initialDraft ||
				saved.step !== initialDraft.activeQuestion ||
				JSON.stringify(saved.values) !== JSON.stringify(initialDraft.values)),
		),
	);
	const pendingDraftRef = useRef<{ values: Record<string, InputValue>; activeQuestion: number } | null>(null);

	useEffect(() => {
		if (!isPending) {
			pendingDraftRef.current = null;
			return;
		}
		if (!draftScope || !requestId || !hasEditedRef.current || resolvedRef.current) return;
		const nextDraft = { values, activeQuestion };
		pendingDraftRef.current = nextDraft;
		const timer = setTimeout(() => {
			pendingDraftRef.current = null;
			if (resolvedRef.current || !isPendingRef.current || (currentPendingRequestIdRef && currentPendingRequestIdRef.current !== requestId)) return;
			const result = writeChatElicitationDraft(draftScope, {
				requestId,
				values: nextDraft.values,
				activeQuestion: nextDraft.activeQuestion,
			});
			setDraftError(
				result.ok ? undefined : t("bots.question.draftSaveFailed"),
			);
		}, DRAFT_SAVE_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [activeQuestion, currentPendingRequestIdRef, draftScope, isPending, requestId, resolvedRef, t, values]);

	useEffect(() => {
		return () => {
			// oxlint-disable-next-line react-hooks/exhaustive-deps -- unmount flush must read latest ref values
			if (!draftScope || !requestId || resolvedRef.current || !isPendingRef.current || !pendingDraftRef.current || (currentPendingRequestIdRef && currentPendingRequestIdRef.current !== requestId)) return;
			const pending = pendingDraftRef.current;
			pendingDraftRef.current = null;
			writeChatElicitationDraft(draftScope, {
				requestId,
				values: pending.values,
				activeQuestion: pending.activeQuestion,
			});
		};
	}, [currentPendingRequestIdRef, draftScope, requestId, resolvedRef]);
	const visibleProperties = questionGroups?.[activeQuestion] ?? properties;
	const hasPreviousQuestion = questionGroups !== undefined && activeQuestion > 0;
	const hasNextQuestion = questionGroups !== undefined && activeQuestion < questionGroups.length - 1;
	const headerId = useId();
	const contextId = useId();
	const formRef = useRef<HTMLFormElement>(null);
	const shownQuestion = useRef(activeQuestion);

	// A changed question takes focus, so it is read out and the next number key and Enter reach it.
	useEffect(() => {
		if (shownQuestion.current === activeQuestion) return;
		shownQuestion.current = activeQuestion;
		const form = formRef.current;
		if (!form) return;
		(form.querySelector<HTMLInputElement>(`${ANSWER}:checked`) ?? form.querySelector<HTMLElement>(ANSWER))?.focus();
	}, [activeQuestion]);

	useEffect(() => {
		const form = formRef.current;
		const field = form?.querySelector<HTMLElement>("[data-elicitation-text]");
		if (form && field && focusIsFree(form)) field.focus();
	}, [activeQuestion]);

	// Claude puts a single prompt in message and each prompt of a multi-question
	// form in its field description; its field title is only a short topic label.
	// Antigravity puts every prompt in the field title.
	const question = questionGroups ? visibleProperties[0] : undefined;
	const asked: AskedQuestion = form && question
		? questionAsked(form, question, activity.detail?.message)
		: { title: activity.detail?.message ?? schema?.title ?? activity.summary };
	const pager =
		questionGroups && questionGroups.length > 1
			? `${activeQuestion + 1} of ${questionGroups.length}`
			: undefined;

	// Number keys pick the matching choice and 0 jumps to "Other", the same
	// shortcuts the rows print. Typing in a text field is left alone.
	function pickByNumber(event: KeyboardEvent<HTMLFormElement>) {
		if (!questionGroups || disabled || event.nativeEvent.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
		const onChoice = event.target instanceof HTMLInputElement
			&& (event.target.type === "radio" || event.target.type === "checkbox");
		if ((event.target instanceof HTMLInputElement && !onChoice) || event.target instanceof HTMLTextAreaElement) return;
		const form = event.currentTarget;
		// Browsers don't submit a form when Enter is pressed on a radio.
		if (event.key === "Enter" && onChoice) {
			event.preventDefault();
			form.requestSubmit();
			return;
		}
		if (!/^[0-9]$/.test(event.key)) return;
		const target = event.key === "0"
			? form.querySelector<HTMLElement>(`textarea${ANSWER}, ${ANSWER}[type=number]`)
			: form.querySelectorAll<HTMLInputElement>(`${ANSWER}[type=radio], ${ANSWER}[type=checkbox]`)[Number(event.key) - 1];
		if (!target) return;
		event.preventDefault();
		if (event.key === "0") target.focus();
		else target.click();
	}

	function submit(event: FormEvent) {
		event.preventDefault();
		// A marked Other answer stands in for its question's choice; the daemon
		// accepts it in the question's place on the same marker.
		const absent = new Set(
			visibleProperties
				.filter(([name]) => {
					if (!required.has(name) || !isBlank(values[name])) return false;
					const other = otherAnswers.get(name);
					return other === undefined || isBlank(values[other]);
				})
				.map(([name]) => name),
		);
		setMissing(absent);
		if (absent.size > 0) {
			const answers = [...(formRef.current?.querySelectorAll<HTMLElement>(ANSWER) ?? [])];
			answers.find((input) => absent.has(input.dataset.elicitationAnswer ?? ""))?.focus();
			return;
		}
		if (hasNextQuestion) {
			hasEditedRef.current = true;
			setActiveQuestion((current) => current + 1);
			return;
		}
		void onResolve("accept", values);
	}

	// On a form of several questions, Skip leaves only the shown question blank,
	// as the phone's card does: it moves on, and on the last question sends what
	// was answered. A required question has no Skip; the close still ends the
	// form. Anywhere else, Skip declines the whole request.
	const skipsOneQuestion = questionGroups !== undefined && questionGroups.length > 1;
	const canSkip = !skipsOneQuestion || !visibleProperties.some(([name]) => required.has(name));

	function skip() {
		if (!skipsOneQuestion) {
			void onResolve("decline");
			return;
		}
		const next = { ...values };
		// Cleared, not reset: a schema default would send the question as answered.
		for (const [name, property] of visibleProperties) {
			if (property.type === "array") next[name] = [];
			else delete next[name];
		}
		hasEditedRef.current = true;
		setValues(next);
		setMissing(new Set());
		if (hasNextQuestion) {
			setActiveQuestion((current) => current + 1);
			return;
		}
		// With every question left blank, the whole form was skipped.
		const answered = properties.some(([name]) => !isBlank(next[name]));
		void (answered ? onResolve("accept", next) : onResolve("decline"));
	}

	return (
		<form ref={formRef} onSubmit={submit} onKeyDown={pickByNumber} className="flex min-h-0 flex-1 flex-col">
			<DockHeader
				id={headerId}
				contextId={contextId}
				title={asked.title}
				context={asked.context}
				pager={pager}
				disabled={disabled}
				onDismiss={() => void onResolve("cancel")}
				collapsed={collapsed}
				onToggleCollapsed={questionGroups ? () => setCollapsed((current) => !current) : undefined}
			/>
			{collapsed ? null : (
				<>
				{/* A focused row's ring draws 2px outside it, and the Other row's field sits 4px
				    inside its row. The padding keeps that ring clear at either end of the list, and
				    the scroll padding wherever focus scrolls a row in. Both leave room to spare,
				    because scroll offsets round to whole pixels. */}
				<div
					data-testid="elicitation-scroll-body"
					className="chat-composer-scrollbar min-h-0 flex-1 scroll-py-2 overflow-y-auto overscroll-contain py-1"
				>
					{!questionGroups && schema?.description ? (
						<DockText text={schema.description} size="var(--text-caption)" className="px-3 pb-1 text-caption text-muted-foreground" />
					) : null}
					<div className={cn(questionGroups ? "flex flex-col gap-1" : "flex flex-col gap-3 px-2")}>
						{visibleProperties.map(([name, property], index) => (
							<FormField
								key={name}
								name={name}
								property={property}
								value={values[name]}
								required={required.has(name)}
								invalid={missing.has(name)}
								disabled={disabled}
								// Inside a Claude question the header is the prompt, so the first
								// field borrows it as its accessible name instead of printing it.
								labelledBy={questionGroups && index === 0 ? headerId : undefined}
								describedBy={asked.context && index === 0 ? contextId : undefined}
								rows={Boolean(questionGroups)}
								otherOf={questionGroups && index > 0 ? otherKind(visibleProperties[0], name, otherAnswers) : undefined}
								onChange={(value) => {
									// A choice and its marked "Other" answer are alternatives: picking
									// one clears the other so it is always clear which one is sent.
									// Unmarked fields are independent, whatever their names.
									const question = [...otherAnswers].find(([, other]) => other === name)?.[0];
									const sibling = question ?? otherAnswers.get(name);
									hasEditedRef.current = true;
									setValues((current) => {
										const next: Record<string, InputValue> = { ...current, [name]: value };
										const singleChoice = sibling && !Array.isArray(current[question ?? name]) && !Array.isArray(value);
										if (singleChoice && !isBlank(value) && sibling in current) delete next[sibling];
										return next;
									});
									setMissing((current) => {
										if (!current.has(name)) return current;
										const next = new Set(current);
										next.delete(name);
										return next;
									});
								}}
							/>
						))}
					</div>
				</div>
				{draftError ? (
					<p role="alert" className="shrink-0 px-3 pb-1 pt-1.5 text-xs leading-snug text-destructive">
						{draftError}
					</p>
				) : null}
				<DockFooter>
					<div className="flex items-center gap-1">
						{hasPreviousQuestion ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										type="button"
										variant="quiet"
										size="icon-sm"
										aria-label="Back"
										disabled={disabled}
										onClick={() => {
											setMissing(new Set());
											hasEditedRef.current = true;
											setActiveQuestion((current) => current - 1);
										}}
									>
										<ChevronLeft aria-hidden="true" className="size-icon-md" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>Back</TooltipContent>
							</Tooltip>
						) : null}
						{questionGroups && questionGroups.length > 1 ? (
							<div className="flex items-center gap-1 pl-2 pr-1" aria-hidden="true">
								{questionGroups.map((group, step) => (
									<Pressable
										key={group[0]?.[0] ?? step}
										tabIndex={-1}
										disabled={disabled || step >= activeQuestion}
										onClick={() => {
											setMissing(new Set());
											hasEditedRef.current = true;
											setActiveQuestion(step);
										}}
										className={cn(
											"size-1.5 rounded-full transition-colors",
											step === activeQuestion
												? "bg-foreground"
												: step < activeQuestion
													? "bg-logo-accent hover:bg-logo-accent-bright"
													: "bg-border-strong",
										)}
									/>
								))}
							</div>
						) : null}
						{canSkip ? (
							<Button
								type="button"
								variant="quiet"
								size="sm"
								disabled={disabled}
								onClick={skip}
							>
								Skip
							</Button>
						) : null}
					</div>
					{/* Sending an answer is the composer's send, so it wears the composer's send colour. */}
					<Button
						type="submit"
						variant="primary"
						size="sm"
						className="min-w-20"
						disabled={disabled}
						loading={submitting} loadingLabel="Sending"
						aria-label={submitting ? "Sending answer" : undefined}
					>
						{hasNextQuestion ? "Next" : "Continue"}
						<kbd aria-hidden="true" className="rounded-xs bg-primary-foreground/15 p-0.5">
							<CornerDownLeft className="size-icon-xs" />
						</kbd>
					</Button>
				</DockFooter>
				</>
			)}
		</form>
	);
}

function FormField({
	name,
	property,
	value,
	required,
	invalid,
	disabled,
	labelledBy,
	describedBy,
	rows,
	otherOf,
	onChange,
}: {
	name: string;
	property: Record<string, unknown>;
	value: InputValue | undefined;
	required: boolean;
	invalid: boolean;
	disabled: boolean;
	/** Use the dock header as this field's name instead of drawing a legend. */
	labelledBy?: string;
	/** The question's background, read after its name. */
	describedBy?: string;
	/** Draw choices and free text as dock rows rather than a labelled form field. */
	rows?: boolean;
	/** A question's "Other" answer: marked like its choices when it replaces them, unmarked when it is kept beside them. */
	otherOf?: OtherKind;
	onChange: (value: InputValue) => void;
}) {
	const { t } = useTranslation();
	const label = propertyLabel([name, property]);
	const description = typeof property.description === "string" ? property.description : undefined;
	const id = `${useId()}-${name}`;
	const errorId = `${id}-error`;
	const notes = [describedBy, invalid ? errorId : undefined].filter(Boolean).join(" ") || undefined;
	const options = enumOptions(property);
	const multi = property.type === "array";

	if (options.length > 0) {
		return (
			<fieldset
				className="min-w-0"
				disabled={disabled}
				aria-required={required || undefined}
				aria-invalid={invalid || undefined}
				aria-labelledby={labelledBy}
				aria-describedby={notes}
			>
				{labelledBy ? null : (
					<legend className="max-w-full wrap-anywhere px-1 pb-1 text-control font-medium text-foreground">
						{label}
						{required ? " *" : ""}
					</legend>
				)}
				{description && !labelledBy ? (
					<DockText text={description} size="var(--text-caption)" className="px-3 pb-1 text-caption text-muted-foreground" />
				) : null}
				<div className={cn("flex flex-col gap-1", rows && "px-2")}>
					{options.map((option, index) => {
						const checked = multi
							? Array.isArray(value) && value.includes(option.value)
							: value === option.value;
						return (
							<AnswerLabel
								key={option.value}
								checked={checked}
								className="chat-question-option relative flex min-w-0 items-start gap-3 rounded-(--radius-control) px-2 py-2 wrap-anywhere transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/40"
							>
								<span className="mt-0.5">
									<ChoiceMark kind={multi ? "checkbox" : "radio"} checked={checked} />
								</span>
								<span className="peer min-w-0 flex-1">
									<span className="relative z-1 block w-fit max-w-full">
										<span className="block text-sm leading-5 text-foreground">{option.label}</span>
										{option.description ? (
											<span className="mt-0.5 block break-words text-xs leading-4 text-muted-foreground">
												{option.description}
											</span>
										) : null}
									</span>
								</span>
								{index < 9 ? <ShortcutCaps keys={[String(index + 1)]} className="select-none" /> : null}
								<input
									data-elicitation-answer={name}
									type={multi ? "checkbox" : "radio"}
									name={name}
									value={option.value}
									checked={checked}
									onChange={() =>
										onChange(multi ? toggleValue(Array.isArray(value) ? value : [], option.value) : option.value)
									}
									// Invisible but laid over the row, so a pointer beside the text lands on the real radio.
									// It steps aside while the text is pressed, so a highlight can run past the text's end.
									className="absolute inset-0 m-0 size-full opacity-0 peer-active:pointer-events-none"
								/>
							</AnswerLabel>
						);
					})}
				</div>
				{invalid ? (
					<p id={errorId} role="alert" className="px-3 pt-1 text-xs text-destructive">
						Choose an answer.
					</p>
				) : null}
			</fieldset>
		);
	}

	if (property.type === "boolean") {
		return (
			<>
				<AnswerLabel
					className={cn(
						"flex min-h-10 min-w-0 items-center gap-2.5 rounded-(--radius-control) py-2 transition-colors hover:bg-interactive-hover",
						rows ? "mx-2 px-2" : "px-3",
					)}
				>
					<input
						data-elicitation-answer={name}
						type="checkbox"
						checked={value === true}
						disabled={disabled}
						aria-required={required || undefined}
						aria-invalid={invalid || undefined}
						aria-describedby={notes}
						onChange={(event) => onChange(event.target.checked)}
						className="size-3 shrink-0 accent-[var(--logo-accent)]"
					/>
					<span className="min-w-0 flex-1">
						<span className="block text-xs leading-relaxed text-foreground">{label}</span>
						{description ? (
							<span className="mt-0.5 block text-caption leading-relaxed text-muted-foreground">
								{description}
							</span>
						) : null}
					</span>
				</AnswerLabel>
				{invalid ? (
					<p id={errorId} role="alert" className={cn("px-3 text-xs text-destructive", rows ? "pb-1" : "pt-1")}>
						This field is required.
					</p>
				) : null}
			</>
		);
	}

	const text = typeof value === "string" || typeof value === "number" ? value : "";
	const answer = {
		"data-elicitation-answer": name,
		"data-elicitation-text": rows && !otherOf ? "" : undefined,
		id,
		placeholder: otherOf ? t("bots.question.ownAnswer") : rows ? `${label}…` : undefined,
		"aria-labelledby": labelledBy,
		"aria-required": required || undefined,
		"aria-invalid": invalid || undefined,
		"aria-describedby": notes,
		value: text,
		disabled,
	};
	const control = property.type === "number" || property.type === "integer" ? (
		<Input
			{...answer}
			type="number"
			min={typeof property.minimum === "number" ? property.minimum : undefined}
			max={typeof property.maximum === "number" ? property.maximum : undefined}
			step={property.type === "integer" ? 1 : "any"}
			onChange={(event) => onChange(event.target.value === "" ? "" : Number(event.target.value))}
		/>
	) : (
		<AnswerTextarea {...answer} field={property} variant={otherOf ? "inline" : "answer"} onChange={(event) => onChange(event.target.value)} />
	);
	const error = invalid ? (
		<p id={errorId} role="alert" className="mt-1 px-2 text-xs text-destructive">
			This field is required.
		</p>
	) : null;

	if (otherOf) {
		const picked = otherOf !== "independent" && String(text).trim() !== "";
		return (
			<>
				<div
					data-own-answer-picked={picked || undefined}
					className={cn(
						"mx-2 mt-0.5 flex min-w-0 items-start gap-3 rounded-(--radius-control) px-2 py-1 transition-colors",
						picked && "bg-logo-accent/[0.1]",
					)}
				>
					<span className="mt-2">
						{otherOf === "independent" ? <span aria-hidden="true" className="block size-4" /> : <ChoiceMark kind={otherOf} checked={picked} />}
					</span>
					<label htmlFor={id} className="sr-only">
						{label}
						{required ? " *" : ""}
					</label>
					<div className="min-w-0 flex-1">{control}</div>
					<ShortcutCaps keys={["0"]} className="mt-1.5" />
				</div>
				{error}
			</>
		);
	}

	return (
		<div className={cn("min-w-0", rows && "px-2")}>
			{!labelledBy ? (
				<label htmlFor={id} className="mb-1.5 block wrap-anywhere text-control font-medium text-foreground">
					{label}
					{required ? " *" : ""}
					{description ? <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{description}</span> : null}
				</label>
			) : null}
			{control}
			{error}
		</div>
	);
}

export function AnswerTextarea({ field, onEscape, ...props }: ComponentPropsWithoutRef<typeof Textarea> & {
	field?: Record<string, unknown>;
	onEscape?: () => void;
}) {
	return (
		<Textarea
			{...props}
			rows={1}
			minLength={typeof field?.minLength === "number" ? field.minLength : undefined}
			maxLength={typeof field?.maxLength === "number" ? field.maxLength : undefined}
			onKeyDown={(event) => {
				if (event.nativeEvent.isComposing || event.keyCode === 229) return;
				if (event.key === "Escape" && onEscape) {
					event.preventDefault();
					event.stopPropagation();
					onEscape();
					return;
				}
				if (event.key !== "Enter" || event.shiftKey) return;
				event.preventDefault();
				event.currentTarget.form?.requestSubmit();
			}}
		/>
	);
}

/** A label whose text can be highlighted without picking its control. */
function AnswerLabel({ className, checked, children }: { className: string; checked?: boolean; children: ReactNode }) {
	const pressed = useRef({ x: 0, y: 0 });
	return (
		<label
			className={className}
			data-checked={checked ? "" : undefined}
			onMouseDown={(event) => {
				pressed.current = { x: event.clientX, y: event.clientY };
			}}
			onClick={(event) => {
				if (event.target instanceof HTMLInputElement) return;
				// Chromium drops a label click once a slip of the pointer selects a letter, so pick here.
				event.preventDefault();
				if (event.detail > 2) return;
				const moved = Math.hypot(event.clientX - pressed.current.x, event.clientY - pressed.current.y);
				if ((moved > 4 || event.shiftKey) && window.getSelection()?.isCollapsed === false) return;
				const control = event.currentTarget.control;
				control?.focus();
				control?.click();
			}}
		>
			{children}
		</label>
	);
}

function ChoiceMark({ kind, checked }: { kind: "radio" | "checkbox"; checked: boolean }) {
	if (kind === "checkbox") return <PickBox checked={checked} />;
	return (
		<span
			aria-hidden="true"
			className={cn("grid size-4 shrink-0 place-items-center rounded-full border bg-input/90 transition-colors", checked ? "border-primary" : "border-border-strong")}
		>
			{checked ? <span className="size-2 rounded-full bg-primary" /> : null}
		</span>
	);
}

type OtherKind = "radio" | "checkbox" | "independent";

function otherKind(question: PropertyEntry | undefined, field: string, otherAnswers: Map<string, string>): OtherKind {
	if (!question || otherAnswers.get(question[0]) !== field) return "independent";
	return question[1].type === "array" ? "checkbox" : "radio";
}

function focusIsFree(form: HTMLElement): boolean {
	const active = document.activeElement;
	return !active || active === document.body || form.contains(active);
}

function questionPrompt(question: PropertyEntry, message?: string): string {
	const description = question[1].description;
	return (typeof description === "string" && description.trim() ? description : undefined) ?? message ?? propertyLabel(question);
}

function propertyLabel([name, property]: PropertyEntry): string {
	return typeof property.title === "string" && property.title ? property.title : humanize(name);
}

export function enumOptions(property: Record<string, unknown>): Array<{ value: string; label: string; description?: string }> {
	const source = Array.isArray(property.oneOf)
		? property.oneOf
		: property.type === "array" && isRecord(property.items) && Array.isArray(property.items.anyOf)
			? property.items.anyOf
			: Array.isArray(property.enum)
				? property.enum.map((value) => ({ const: value, title: String(value) }))
				: [];
	return source.flatMap((entry) => {
		if (!isRecord(entry) || typeof entry.const !== "string") return [];
		return [{
			value: entry.const,
			label: typeof entry.title === "string" ? entry.title : entry.const,
			description: typeof entry.description === "string" ? entry.description : undefined,
		}];
	});
}

/**
 * Field names an AskUserQuestion bridge gives each question and its free-text
 * "Other" field. claude-agent-acp writes `question_<n>` / `question_<n>_custom`
 * and carries a single question's prompt in `message`. Antigravity (`agy acp`)
 * writes `q<n>` / `q<n>_other`, puts the prompt in the field title and sends only
 * "The agent has N questions." as `message`. Any MCP form may name its fields
 * `q1`, `q2`, so that scheme applies only when Antigravity asked.
 */
const QUESTION_FIELD_SCHEMES: Array<{ pattern: RegExp; promptInTitle: boolean; harness?: string }> = [
	{ pattern: /^question_(\d+)(_custom)?$/, promptInTitle: false },
	{ pattern: /^q(\d+)(_other)?$/, promptInTitle: true, harness: "agy" },
];

type QuestionForm = { groups: PropertyEntry[][]; promptInTitle: boolean };

/** A question form shows one question, with its Other field, at a time. */
export function questionForm(properties: PropertyEntry[], harness?: string): QuestionForm | undefined {
	for (const scheme of QUESTION_FIELD_SCHEMES) {
		if (scheme.harness !== undefined && scheme.harness !== harness) continue;
		const groups = questionGroups(properties, scheme.pattern);
		if (groups) return { groups, promptInTitle: scheme.promptInTitle };
	}
	return undefined;
}

/** The question a pending request opens on, to read aloud: a half-answered form opens on a later one. */
export function questionAnnouncement(activity: ConversationActivity, harness?: string, draftScope?: ChatDraftScope): string {
	const schema = activity.detail?.schema;
	const form = questionForm(Object.entries(schema?.properties ?? {}), harness);
	const step =
		questionDraft(activity.id)?.step ??
		(draftScope && activity.requestId ? readChatElicitationDraft(draftScope, activity.requestId)?.activeQuestion : undefined) ??
		0;
	const shown = form?.groups[Math.min(step, form.groups.length - 1)]?.[0];
	return form && shown ? questionFormPrompt(form, shown, activity.detail?.message) : activity.detail?.message ?? schema?.title ?? activity.summary;
}

/** The prompt above a question: its description, else a single question's message, else its title. */
export function questionFormPrompt(form: QuestionForm, question: PropertyEntry, message?: string): string {
	return questionPrompt(question, form.groups.length === 1 && !form.promptInTitle ? message : undefined);
}

/** The same prompt as its card shows it: the question, and its background when it has one. */
export function questionAsked(form: QuestionForm, question: PropertyEntry, message?: string): AskedQuestion {
	return askedQuestion(questionFormPrompt(form, question, message), question[1]._meta);
}

function questionGroups(properties: PropertyEntry[], pattern: RegExp): PropertyEntry[][] | undefined {
	if (properties.length === 0) return undefined;

	const groups = new Map<number, { question?: PropertyEntry; custom?: PropertyEntry }>();
	for (const entry of properties) {
		const match = pattern.exec(entry[0]);
		if (!match) return undefined;
		const index = Number(match[1]);
		const group = groups.get(index) ?? {};
		if (match[2]) {
			group.custom = entry;
		} else {
			group.question = entry;
		}
		groups.set(index, group);
	}

	const ordered: PropertyEntry[][] = [];
	for (const [, group] of [...groups.entries()].sort(([left], [right]) => left - right)) {
		if (!group.question) return undefined;
		ordered.push(group.custom ? [group.question, group.custom] : [group.question]);
	}
	return ordered;
}

/**
 * Marks the free-text "Other" field an AskUserQuestion bridge (claude-agent-acp)
 * adds after each question. The daemon recognises the same marker
 * (`askUserQuestionCustomAnswerMetaKey` in chatdriver/acp).
 */
const CUSTOM_ANSWER_META_KEY = "_askUserQuestionCustomAnswer";

/** Each marked question mapped to the field that answers it in free text. */
export function otherAnswerFields(properties: PropertyEntry[]): Map<string, string> {
	const names = new Set(properties.map(([name]) => name));
	const fields = new Map<string, string>();
	for (const [name, property] of properties) {
		const marker = isRecord(property._meta) ? property._meta[CUSTOM_ANSWER_META_KEY] : undefined;
		if (!isRecord(marker) || marker.isCustomAnswer !== true || typeof marker.questionId !== "string") continue;
		if (marker.questionId !== name && names.has(marker.questionId)) fields.set(marker.questionId, name);
	}
	return fields;
}

export function otherAnswerLabel(property: PropertyEntry[1]): string | undefined {
	const marker = isRecord(property._meta) ? property._meta[CUSTOM_ANSWER_META_KEY] : undefined;
	return isRecord(marker) && typeof marker.label === "string" && marker.label.trim() ? marker.label.trim() : undefined;
}

export function initialValues(properties: PropertyEntry[]): Record<string, InputValue> {
	const values: Record<string, InputValue> = {};
	for (const [name, property] of properties) {
		if (property.type === "array") {
			const defaults = Array.isArray(property.default) ? property.default : [];
			const offered = new Set(enumOptions(property).map((option) => option.value));
			values[name] = [...new Set(defaults.filter((value) => offered.has(value)))];
		} else if (
			typeof property.default === "string" ||
			typeof property.default === "number" ||
			typeof property.default === "boolean"
		) {
			values[name] = property.default;
		}
	}
	return values;
}

function safeExternalURL(raw: string): URL | undefined {
	try {
		const url = new URL(raw);
		return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
	} catch {
		return undefined;
	}
}

function toggleValue(values: string[], value: string): string[] {
	return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function isEmpty(value: InputValue | undefined): boolean {
	return value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
}

/** Empty, or text that is only whitespace, which the adapter ignores as an Other answer. */
function isBlank(value: InputValue | undefined): boolean {
	return typeof value === "string" ? value.trim() === "" : isEmpty(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function humanize(value: string): string {
	return value.replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

const CHAT_TEXT_SIZE = "var(--chat-font-size, var(--font-size-md))";
const SMALL_TEXT_SIZES = new Set(["var(--text-xs)", "var(--text-caption)"]);

/**
 * An agent's words in the dock, as markdown like the reply around it: code,
 * paths and links read as their chips. Sized by its spot, not the reply's.
 */
export function DockText({ text, className, size = "var(--text-xs)" }: { text: string; className?: string; size?: string }) {
	return (
		<div style={{ "--chat-readable-font-size": size } as CSSProperties}>
			{/* Pre-wrap: the agent's own line breaks ("Pick one:\nA) keep\nB) delete") stay.
			    Safe origin: a question can come from an MCP server, not just the agent. */}
			<ChatMarkdown safeOrigin text={text} className={cn("whitespace-pre-wrap text-xs leading-relaxed text-inherit break-words", SMALL_TEXT_SIZES.has(size) && "chat-md-small", className)} />
		</div>
	);
}
