import { createContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Check, ChevronLeft, ChevronRight } from "@/components/app-icons";
import { readChatElicitationDraft, type ChatDraftScope } from "../../lib/chat-drafts";
import { cn } from "../../lib/utils";
import { reviewOffer } from "../../lib/review-offer";
import type { ConversationActivity } from "../../types/conversation";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { ChatMarkdown } from "./ChatMarkdown";
import { BubbleCopyMenu } from "./BubbleCopyMenu";
import { MessageTimestamp } from "./ChatTimelineItems";
import { CopyButton } from "./CopyButton";
import { forgetQuestionDraft, keepQuestionDraft, questionDraft } from "./questionDrafts";
import type { AskedQuestion } from "../../../../../packages/shared/chat/question";
import { answerText, AskedText, DockText, enumOptions, HISTORY_ACTIONS_CLASS, initialValues, otherAnswerFields, otherAnswerLabel, questionAsked, questionForm, questionFormPrompt, type InputAction, type PropertyEntry } from "./ElicitationDock";

type Resolve = (requestId: string, action: InputAction, content?: Record<string, unknown>) => Promise<unknown> | void;

/** The open question a chat draws as a timeline card instead of the dock. */
export const BotQuestion = createContext<{
	id: string;
	harness?: string;
	draftScope?: ChatDraftScope;
	onResolve?: Resolve;
} | undefined>(undefined);

type CardQuestion = {
	name: string;
	/** Everything that was asked, which Copy takes. */
	prompt: string;
	asked: AskedQuestion;
	options: ReturnType<typeof enumOptions>;
	multi: boolean;
	/** The field that takes a "Something else" answer, when the question has one. */
	other?: string;
	/** What that field asks for, when the question says so itself. */
	otherLabel?: string;
	required: boolean;
};

/** A form's questions when a card can draw every one; undefined leaves it to the dock. */
export function cardQuestions(activity: ConversationActivity, harness?: string, use: "ask" | "show" = "ask"): CardQuestion[] | undefined {
	if (activity.detail?.inputMode === "url") return undefined;
	const schema = activity.detail?.schema;
	const properties = Object.entries(schema?.properties ?? {}) as PropertyEntry[];
	const form = questionForm(properties, harness);
	if (!form) return undefined;
	const required = new Set(schema?.required ?? []);
	const otherAnswers = otherAnswerFields(properties);
	const questions: CardQuestion[] = [];
	for (const group of form.groups) {
		const [question, other] = group;
		if (!question) return undefined;
		const options = enumOptions(question[1]);
		if (options.length === 0) return undefined;
		// Asking, the field must be marked as the question's typed answer (as the daemon reads it).
		if (other && (other[1].type !== "string" || (use === "ask" && otherAnswers.get(question[0]) !== other[0]))) return undefined;
		questions.push({
			name: question[0],
			prompt: questionFormPrompt(form, question, activity.detail?.message),
			asked: questionAsked(form, question, activity.detail?.message),
			options,
			multi: question[1].type === "array",
			other: other?.[0],
			otherLabel: other && otherAnswerLabel(other[1]),
			required: required.has(question[0]),
		});
	}
	return questions;
}

/** Whether the chat draws an open question in its timeline: a review offer always, a form a card can draw only in a Bubbles chat. */
export function asksInTimeline(activity: ConversationActivity, harness: string | undefined, bubbleChat: boolean): boolean {
	return Boolean(reviewOffer(activity)) || (bubbleChat && Boolean(cardQuestions(activity, harness)));
}

const blank = (value: unknown) => value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/** A bot's question as a card: one question at a time, options as rows, then "Something else". */
export function BotQuestionCard({ activity, harness, draftScope, onResolve }: { activity: ConversationActivity; harness?: string; draftScope?: ChatDraftScope; onResolve?: Resolve }) {
	const { t } = useTranslation();
	const properties = useMemo(() => Object.entries(activity.detail?.schema?.properties ?? {}) as PropertyEntry[], [activity.detail?.schema?.properties]);
	const questions = useMemo(() => cardQuestions(activity, harness) ?? [], [activity, harness]);
	const requestId = activity.requestId;
	// Answers given so far, here or in the dock, come back with the card.
	const [saved] = useState(() => questionDraft(activity.id));
	const [initialDraft] = useState(() =>
		draftScope && requestId ? readChatElicitationDraft(draftScope, requestId) : undefined,
	);
	const [values, setValues] = useState<Record<string, unknown>>(() => {
		if (saved) return saved.values;
		if (initialDraft) return initialDraft.values;
		return initialValues(properties);
	});
	const [step, setStep] = useState(() => {
		const initial = saved ? saved.step : (initialDraft?.activeQuestion ?? 0);
		return Math.min(initial, Math.max(questions.length - 1, 0));
	});
	const [draft, setDraft] = useState(() => {
		const other = questions[step]?.other;
		if (saved?.written && saved.written.field === other) return saved.written.text;
		const written = other ? values[other] : undefined;
		return typeof written === "string" ? written : undefined;
	});
	const writing = draft !== undefined;
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string>();
	const otherField = questions[step]?.other;
	const opened = useRef({ values, step, draft });
	useEffect(() => {
		const untouched = values === opened.current.values && step === opened.current.step && draft === opened.current.draft;
		if (untouched && !questionDraft(activity.id) && !initialDraft) return;
		keepQuestionDraft(activity.id, { values, step, written: otherField && draft !== undefined ? { field: otherField, text: draft } : undefined });
	}, [activity.id, values, step, otherField, draft, initialDraft]);
	const disabled = sending || !requestId || !onResolve;
	const contextId = useId();
	const groupRef = useRef<HTMLDivElement>(null);
	const shownStep = useRef(step);
	// Changing question unmounts the focused row, dropping focus out of the card: put it on the new question.
	useEffect(() => {
		if (shownStep.current === step) return;
		shownStep.current = step;
		const group = groupRef.current;
		if (!group || group.contains(document.activeElement)) return;
		(group.querySelector<HTMLElement>("[data-question-option][data-checked]") ?? group.querySelector<HTMLElement>("[data-question-option]"))?.focus();
	}, [step]);
	const question = questions[step];
	if (!question) return null;

	async function send(action: InputAction, content?: Record<string, unknown>) {
		if (!requestId || !onResolve) return;
		setSending(true);
		setError(undefined);
		try {
			// Stays sending once sent: the answered card takes this one's place.
			await onResolve(requestId, action, content);
			forgetQuestionDraft(activity.id);
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : t("bots.question.sendFailed"));
			setSending(false);
		}
	}

	// A question opens with its written answer back in the box, so it still reads as answered.
	function goTo(next: number, answers: Record<string, unknown>) {
		const other = questions[next]?.other;
		const written = other ? answers[other] : undefined;
		setDraft(typeof written === "string" ? written : undefined);
		setStep(next);
	}

	function answer(next: Record<string, unknown>) {
		setValues(next);
		if (step < questions.length - 1) {
			goTo(step + 1, next);
			return;
		}
		// The last answer keeps what was written until it is accepted, so a failed send can be retried.
		const answered = questions.some((entry) => !blank(next[entry.name]) || (entry.other !== undefined && !blank(next[entry.other])));
		void (answered ? send("accept", next) : send("decline"));
	}

	// A single choice has one answer: a pick clears a typed answer, and the other way round.
	function withAnswer(field: string | undefined, value: unknown) {
		const next = { ...values };
		delete next[question!.name];
		if (question!.other) delete next[question!.other];
		if (field) next[field] = value;
		return next;
	}

	// What is answered so far, with any text still being typed under "Something else".
	function withDraft() {
		if (!question!.other || draft === undefined) return values;
		if (question!.multi) return withWritten();
		return draft.trim() ? withAnswer(question!.other, draft.trim()) : values;
	}

	// Back to the question before: what was answered stays, typed text included, so it opens as left.
	function back() {
		setError(undefined);
		const kept = withDraft();
		setValues(kept);
		goTo(Math.max(step - 1, 0), kept);
	}

	// 1-9 pick the matching option and 0 opens "Something else", as in the dock; typing in the box is left alone.
	function pickByNumber(event: KeyboardEvent<HTMLDivElement>) {
		if (disabled || event.metaKey || event.ctrlKey || event.altKey || event.target instanceof HTMLInputElement || !/^[0-9]$/.test(event.key)) return;
		if (event.key === "0") {
			if (!question!.other) return;
			event.preventDefault();
			setDraft((current) => current ?? "");
			return;
		}
		const option = question!.options[Number(event.key) - 1];
		if (!option) return;
		event.preventDefault();
		pick(option.value);
	}

	function pick(value: string) {
		if (disabled) return;
		if (!question!.multi) {
			answer(withAnswer(question!.name, value));
			return;
		}
		const picked = Array.isArray(values[question!.name]) ? (values[question!.name] as string[]) : [];
		setValues({ ...values, [question!.name]: picked.includes(value) ? picked.filter((item) => item !== value) : [...picked, value] });
	}

	// Multiple choice keeps its picks and the written answer together.
	function withWritten() {
		const next = { ...values };
		const text = draft?.trim();
		if (text) next[question!.other!] = text;
		else delete next[question!.other!];
		return next;
	}

	function sendWritten(event: FormEvent) {
		event.preventDefault();
		if (disabled || !draft?.trim()) return;
		answer(question!.multi ? withWritten() : withAnswer(question!.other, draft.trim()));
	}

	const otherLabel = question.otherLabel ?? t("bots.question.somethingElse");
	const picked = (value: string) => question.multi
		? Array.isArray(values[question.name]) && (values[question.name] as string[]).includes(value)
		: values[question.name] === value;

	return (
		<div className="flex min-w-0 flex-col gap-1" data-bot-question="" data-chat-focus-id={activity.id}>
			<CardRow copy={questionAsChecklist(question.prompt, question.options, cardPicks(question, values))} createdAt={activity.createdAt}>
			<div ref={groupRef} role="group" aria-label={question.asked.title} aria-describedby={question.asked.context ? contextId : undefined} className="chat-question-card flex flex-col gap-1 p-1.5" data-testid="bot-question-card" onKeyDown={pickByNumber}>
				<div className="px-1.5 pb-1.5 pt-1">
					<ChatMarkdown safeOrigin text={question.asked.title} className="whitespace-pre-wrap break-words text-sm leading-body-md text-foreground" />
					{question.asked.context ? <div id={contextId} className="mt-1"><DockText text={question.asked.context} className="leading-4 text-muted-foreground" /></div> : null}
				</div>
				{question.options.map((option) => (
					<OptionRow
						key={option.value}
						checked={picked(option.value)}
						disabled={disabled}
						label={option.label}
						description={option.description}
						role={question.multi ? "checkbox" : "radio"}
						onPick={() => pick(option.value)}
					/>
				))}
				{question.other ? (
					writing ? (
						<form onSubmit={sendWritten} className="chat-question-option flex min-w-0 items-center gap-2 rounded-md py-1 pl-3 pr-1">
							<input
								// oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by the person's own click on the row
								autoFocus
								aria-label={otherLabel}
								className="h-7 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-passive"
								disabled={disabled}
								onChange={(event) => setDraft(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") setDraft(undefined);
								}}
								placeholder={otherLabel}
								value={draft}
							/>
							<Button type="submit" variant="primary" size="icon-sm" className="rounded-xs" aria-label={t("bots.question.send")} disabled={disabled || !draft?.trim()}>
								<ArrowUp aria-hidden="true" className="size-icon-xs" />
							</Button>
						</form>
					) : (
						<OptionRow disabled={disabled} label={otherLabel} quiet onPick={() => setDraft("")} />
					)
				) : null}
				{error ? <p role="alert" className="px-1.5 pb-1 text-xs text-destructive">{error}</p> : null}
				{/* Where the question stands on the left; Back, Skip and the next step on the right. */}
				<div className="flex items-center justify-between gap-3 pt-2">
					<span className="pl-1.5"><PagerDots total={questions.length} at={step} /></span>
					<div className="flex items-center gap-1.5">
						{step > 0 ? (
							<Button type="button" variant="secondary" size="sm" className="rounded-md" disabled={sending} onClick={back}>
								{t("bots.question.back")}
							</Button>
						) : null}
						{/* A required question can't be left blank, so its Skip dismisses the question, like the dock's close. */}
						<Button type="button" variant="secondary" size="sm" className="rounded-md" disabled={disabled} onClick={() => (question.required ? void send("cancel") : answer(withAnswer(undefined, undefined)))}>
							{t("bots.question.skip")}
						</Button>
						{question.multi ? (
							<Button type="button" variant="primary" size="sm" className="rounded-md" disabled={disabled || (blank(values[question.name]) && !draft?.trim())} loading={sending} onClick={() => answer(question.other ? withWritten() : values)}>
								{t("bots.question.continue")}
							</Button>
						) : null}
					</div>
				</div>
			</div>
			</CardRow>
		</div>
	);
}

function OptionRow({ checked, disabled, label, description, quiet, role, onPick }: {
	checked?: boolean;
	disabled: boolean;
	label: string;
	description?: string;
	/** "Something else": a prompt to write, not an answer. */
	quiet?: boolean;
	role?: "radio" | "checkbox";
	onPick: () => void;
}) {
	return (
		<Pressable
			role={role}
			aria-checked={role ? Boolean(checked) : undefined}
			disabled={disabled}
			onClick={onPick}
			className="chat-question-option flex min-w-0 items-center gap-3 rounded-md px-3 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring/40"
			data-question-option=""
			data-checked={checked ? "" : undefined}
		>
			{/* Multiple choice shows a box on every row; one choice reads by its tint alone. */}
			{role === "checkbox" ? <PickBox checked={Boolean(checked)} /> : null}
			<OptionText label={label} description={description} tone={quiet ? "quiet" : "normal"} />
		</Pressable>
	);
}

/** Where a card stands among its questions: a dot each, the current one lit (the count, for a screen reader). */
function PagerDots({ total, at }: { total: number; at: number }) {
	const { t } = useTranslation();
	return (
		<div className="flex items-center gap-1.5" data-question-pager="">
			{total > 1 ? (
				<>
					<span className="sr-only">{t("bots.question.pager", { current: at + 1, total })}</span>
					{Array.from({ length: total }, (_, index) => (
						<span key={index} aria-hidden="true" className={cn("size-1.5 rounded-full", index === at ? "bg-muted-foreground" : "bg-border-strong")} />
					))}
				</>
			) : null}
		</div>
	);
}

/** Quiet arrows around the count, which page through a finished card. */
function QuestionArrows({ total, at, onGo }: { total: number; at: number; onGo: (at: number) => void }) {
	const { t } = useTranslation();
	const previous = useRef<HTMLButtonElement>(null);
	const next = useRef<HTMLButtonElement>(null);
	// An arrow that reaches the end is disabled and would drop focus: hand it to the other one.
	useLayoutEffect(() => {
		if (at === total - 1 && document.activeElement === next.current) previous.current?.focus({ preventScroll: true });
		if (at === 0 && document.activeElement === previous.current) next.current?.focus({ preventScroll: true });
	}, [at, total]);
	return (
		<div className="flex items-center gap-0.5 tabular-nums">
			<Button ref={previous} type="button" variant="quiet" size="icon-xs" disabled={at === 0} aria-label={t("bots.question.previousQuestion")} onClick={() => onGo(at - 1)}>
				<ChevronLeft aria-hidden="true" className="size-icon-sm" />
			</Button>
			<span aria-live="polite" className="min-w-12 text-center">{t("bots.question.pager", { current: at + 1, total })}</span>
			<Button ref={next} type="button" variant="quiet" size="icon-xs" disabled={at === total - 1} aria-label={t("bots.question.nextQuestion")} onClick={() => onGo(at + 1)}>
				<ChevronRight aria-hidden="true" className="size-icon-sm" />
			</Button>
		</div>
	);
}

/** The box in front of an option of a question that takes several picks: the shared checkbox's look, drawn (a button cannot hold a button). */
export function PickBox({ checked }: { checked: boolean }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"grid size-4 shrink-0 place-items-center rounded-sm border",
				checked ? "border-primary bg-primary text-primary-foreground" : "border-border-strong bg-input/90",
			)}
			data-pick-box=""
			data-picked-mark={checked ? "" : undefined}
		>
			{checked ? <Check className="size-icon-xs stroke-[2.5]" /> : null}
		</span>
	);
}

function OptionText({ label, description, tone }: { label: string; description?: string; tone: "normal" | "quiet" }) {
	return (
		<span className="min-w-0 flex-1">
			<span className={cn("block break-words text-sm", tone === "quiet" ? "text-passive" : "text-foreground")}>{label}</span>
			{description ? <span className="block text-xs text-muted-foreground">{description}</span> : null}
		</span>
	);
}

/** A question card with a reply bubble's hover actions: Copy and the time. */
export function CardRow({ copy, createdAt, children }: { copy: string; createdAt?: string; children: ReactElement }) {
	return (
		<div className="group/part flex min-w-0 items-center gap-1" data-bubble-row="">
			{/* Right-click gives the message's own menu (Copy), not the text selection or the annotation box, as on a bubble. */}
			<BubbleCopyMenu text={copy}>{children}</BubbleCopyMenu>
			<div className={HISTORY_ACTIONS_CLASS} data-bubble-copy="">
				<div className="size-7 shrink-0">
					<CopyButton text={copy} label="Copy message as markdown" compact />
				</div>
				{createdAt ? <MessageTimestamp createdAt={createdAt} timeOnly /> : null}
			</div>
		</div>
	);
}

/** A question as Markdown: the prompt, then every option as a checklist item, ticked when picked. */
function questionAsChecklist(prompt: string, options: CardQuestion["options"], picks: CardPicks, ending?: string): string {
	const items = [
		...options.map((option) => `- [${picks.picked.includes(option.value) ? "x" : " "}] ${plainOption(option.label)}`),
		...picks.written.map((text) => `- [x] ${text}`),
	];
	const unanswered = picks.picked.length === 0 && picks.written.length === 0;
	return [prompt, items.join("\n"), unanswered && ending ? ending : ""].filter(Boolean).join("\n\n");
}

/** An option's label without the "(Recommended)" that only helped while choosing. */
const plainOption = (label: string) => label.replace(/\s*\(recommended\)\s*$/i, "");

/** What was answered to one question: the options picked, by value, and any answer written instead. */
type CardPicks = { picked: readonly string[]; written: readonly string[] };

function cardPicks(question: CardQuestion, content: Record<string, unknown> | undefined): CardPicks {
	const value = content?.[question.name];
	const values = Array.isArray(value) ? value : blank(value) ? [] : [value];
	const property = { type: question.multi ? "array" : "string", oneOf: question.options.map((option) => ({ const: option.value, title: option.label })) };
	const picked: string[] = [];
	const written: string[] = [];
	for (const item of values) {
		if (typeof item === "string" && question.options.some((option) => option.value === item)) picked.push(item);
		else written.push(answerText(property, item));
	}
	const other = question.other ? content?.[question.other] : undefined;
	if (typeof other === "string" && other.trim()) written.push(other.trim());
	return { picked, written };
}

/** An answered or closed question: every option listed, the pick ticked, or how it ended. */
export function AnsweredCard({ prompt, asked, options, picks, ending, createdAt, multi = false, copy, footer }: {
	prompt: string;
	asked: AskedQuestion;
	options: CardQuestion["options"];
	picks: CardPicks;
	ending?: string;
	createdAt?: string;
	multi?: boolean;
	/** What Copy takes, when the card stands for more than its own question. */
	copy?: string;
	/** The card's bottom row: how the question was settled, and the arrows when there are several. */
	footer?: ReactNode;
}) {
	return (
		<CardRow copy={copy ?? questionAsChecklist(prompt, options, picks, ending)} createdAt={createdAt}>
		<div className="chat-question-card flex flex-col gap-1 p-1.5" data-history-question="" data-testid="bot-question-answered">
			<div className="px-1.5 pb-1 pt-1"><AskedText key={prompt} asked={asked} /></div>
			{picks.picked.length === 0 && picks.written.length === 0 && ending ? <p className="px-1.5 pb-1 text-sm text-muted-foreground" data-history-ending="">{ending}</p> : (
				<>
					{/* An option is matched by its value; "(Recommended)" only helped while choosing. */}
					{options.map((option) => (
						<AnsweredRow key={option.value} label={plainOption(option.label)} picked={picks.picked.includes(option.value)} ticked={multi} />
					))}
					{/* A written answer is not one of the options: it gets a row of its own. */}
					{picks.written.map((pick, index) => <AnsweredRow key={`written-${index}`} label={pick} picked ticked={multi} />)}
				</>
			)}
			{footer}
		</div>
		</CardRow>
	);
}

function AnsweredRow({ label, picked, ticked }: { label: string; picked: boolean; /** Only a question that takes several picks draws a box on every row. */ ticked: boolean }) {
	const { t } = useTranslation();
	return (
		<div className="chat-question-option flex min-w-0 items-center gap-3 rounded-md px-3 py-2" data-history-answer={picked ? "" : undefined} data-checked={picked ? "" : undefined}>
			{ticked ? <PickBox checked={picked} /> : null}
			<span className={cn("min-w-0 flex-1 whitespace-pre-wrap break-words text-sm", picked ? "text-foreground" : "text-passive")}>{label}</span>
			{picked ? <span className="sr-only">{t("bots.question.picked")}</span> : null}
		</div>
	);
}

/** A chat's question history: one card that steps through the form's questions. */
export function AnsweredQuestions({ activity, harness, content, ending, answeredFrom }: {
	activity: ConversationActivity;
	harness?: string;
	/** What was sent; absent when the form ended without an answer. */
	content?: Record<string, unknown>;
	ending: string;
	/** Says where in Slack it was answered. */
	answeredFrom?: string;
}) {
	const { t } = useTranslation();
	const [at, setAt] = useState(0);
	const questions = cardQuestions(activity, harness, "show");
	if (!questions) return null;
	const shown = content ? questions : questions.slice(0, 1);
	const question = shown[Math.min(at, shown.length - 1)]!;
	const picks = cardPicks(question, content);
	const answered = picks.picked.length + picks.written.length > 0;
	return (
		<section aria-label={t("bots.question.history")} className="flex min-w-0 flex-col gap-1" data-answered-questions="">
			<AnsweredCard
				prompt={question.prompt}
				asked={question.asked}
				options={question.options}
				picks={picks}
				ending={content ? undefined : ending}
				createdAt={activity.createdAt}
				multi={question.multi}
				// One card is one message: Copy takes every question in it.
				copy={content ? shown.map((entry) => questionAsChecklist(entry.prompt, entry.options, cardPicks(entry, content), t("bots.question.skipped"))).join("\n\n") : undefined}
				footer={content ? (
					<div className="flex items-center justify-between gap-3 pt-2 text-xs text-muted-foreground">
						<span className="flex h-7 items-center gap-1 pl-1.5">
							{answered ? <Check aria-hidden="true" className="size-icon-xs" /> : null}
							{t(answered ? "bots.question.answered" : "bots.question.skipped")}
						</span>
						{shown.length > 1 ? <QuestionArrows total={shown.length} at={at} onGo={setAt} /> : null}
					</div>
				) : undefined}
			/>
			{answeredFrom ? <p className="px-1 text-xs text-muted-foreground">{answeredFrom}</p> : null}
		</section>
	);
}
