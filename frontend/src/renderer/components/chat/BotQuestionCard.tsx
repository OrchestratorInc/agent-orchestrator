import { createContext, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Check } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import type { ConversationActivity } from "../../types/conversation";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Pressable } from "../ui/pressable";
import { ChatMarkdown } from "./ChatMarkdown";
import { answerText, enumOptions, questionForm, questionFormPrompt, type InputAction, type PropertyEntry } from "./ElicitationDock";

type Resolve = (requestId: string, action: InputAction, content?: Record<string, unknown>) => Promise<unknown> | void;

/**
 * The question a bot's chat draws as a card in the timeline, in place of the
 * dock above the composer: its activity id and how to answer it.
 */
export const BotQuestion = createContext<{ id: string; harness?: string; onResolve?: Resolve } | undefined>(undefined);

type CardQuestion = {
	name: string;
	prompt: string;
	options: ReturnType<typeof enumOptions>;
	multi: boolean;
	/** The field that takes a "Something else" answer, when the question has one. */
	other?: string;
	required: boolean;
};

/** The questions of a form, when every one is a choice a card can draw; otherwise the dock asks. */
export function cardQuestions(activity: ConversationActivity, harness?: string): CardQuestion[] | undefined {
	if (activity.detail?.inputMode === "url") return undefined;
	const schema = activity.detail?.schema;
	const properties = Object.entries(schema?.properties ?? {}) as PropertyEntry[];
	const form = questionForm(properties, harness);
	if (!form) return undefined;
	const required = new Set(schema?.required ?? []);
	const questions: CardQuestion[] = [];
	for (const group of form.groups) {
		const [question, other] = group;
		if (!question) return undefined;
		const options = enumOptions(question[1]);
		if (options.length === 0) return undefined;
		questions.push({
			name: question[0],
			prompt: questionFormPrompt(form, question, activity.detail?.message),
			options,
			multi: question[1].type === "array",
			other: other?.[0],
			required: required.has(question[0]),
		});
	}
	return questions;
}

const letter = (index: number) => String.fromCharCode(65 + (index % 26));

const blank = (value: unknown) => value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/**
 * A bot's question, asked in the chat as a card: one question at a time, its
 * options lettered, then "Something else" for an answer of the person's own.
 * Picking an option answers at once; a question that takes several picks has
 * Continue. A question already answered stays above as its own card.
 */
export function BotQuestionCard({ activity, harness, onResolve }: { activity: ConversationActivity; harness?: string; onResolve?: Resolve }) {
	const { t } = useTranslation();
	const questions = useMemo(() => cardQuestions(activity, harness) ?? [], [activity, harness]);
	const [values, setValues] = useState<Record<string, unknown>>({});
	const [step, setStep] = useState(0);
	const [writing, setWriting] = useState(false);
	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string>();
	const requestId = activity.requestId;
	const disabled = sending || !requestId || !onResolve;
	const question = questions[step];
	if (!question) return null;

	async function send(action: InputAction, content?: Record<string, unknown>) {
		if (!requestId || !onResolve) return;
		setSending(true);
		setError(undefined);
		try {
			// Stays sending once sent: the answered card takes this one's place.
			await onResolve(requestId, action, content);
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "The answer could not be sent.");
			setSending(false);
		}
	}

	function answer(next: Record<string, unknown>) {
		setValues(next);
		setWriting(false);
		setDraft("");
		if (step < questions.length - 1) {
			setStep(step + 1);
			return;
		}
		const answered = questions.some((entry) => !blank(next[entry.name]) || (entry.other !== undefined && !blank(next[entry.other])));
		void (answered ? send("accept", next) : send("decline"));
	}

	// One question's answer replaces whatever it had: a pick clears a typed answer, and the other way round.
	function withAnswer(field: string | undefined, value: unknown) {
		const next = { ...values };
		delete next[question!.name];
		if (question!.other) delete next[question!.other];
		if (field) next[field] = value;
		return next;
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

	function sendWritten(event: FormEvent) {
		event.preventDefault();
		if (disabled || !draft.trim()) return;
		answer(withAnswer(question!.other, draft.trim()));
	}

	const picked = (value: string) => question.multi
		? Array.isArray(values[question.name]) && (values[question.name] as string[]).includes(value)
		: values[question.name] === value;

	return (
		<div className="flex min-w-0 flex-col gap-2.5" data-bot-question="">
			{questions.slice(0, step).map((done) => (
				<AnsweredCard key={done.name} prompt={done.prompt} picks={cardPicks(done, values)} />
			))}
			<div role="group" aria-label={question.prompt} className="chat-question-card flex flex-col gap-0.5 p-1" data-testid="bot-question-card">
				<div className="flex items-start gap-2 px-2 pb-1 pt-1.5">
					<div className="min-w-0 flex-1">
						{questions.length > 1 ? (
							<p className="text-caption tabular-nums text-muted-foreground">{t("bots.question.pager", { current: step + 1, total: questions.length })}</p>
						) : null}
						<ChatMarkdown safeOrigin text={question.prompt} className="break-words text-sm font-medium text-foreground" />
					</div>
					<CloseButton size="icon-xs" aria-label={t("bots.question.cancel")} title={t("bots.question.cancel")} disabled={disabled} onClick={() => void send("cancel")} />
				</div>
				{question.options.map((option, index) => (
					<OptionRow
						key={option.value}
						mark={letter(index)}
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
						<form onSubmit={sendWritten} className="flex min-w-0 items-center gap-3 rounded-md px-2 py-1">
							<span aria-hidden="true" className="chat-question-mark grid size-6 shrink-0 place-items-center rounded-sm text-xs font-medium">{letter(question.options.length)}</span>
							<input
								// oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by the person's own click on the row
								autoFocus
								aria-label={t("bots.question.somethingElse")}
								className="h-7 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-passive"
								disabled={disabled}
								onChange={(event) => setDraft(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") setWriting(false);
								}}
								placeholder={t("bots.question.somethingElse")}
								value={draft}
							/>
							<Button type="submit" variant="primary" size="icon-xs" shape="pill" aria-label={t("bots.question.send")} disabled={disabled || !draft.trim()}>
								<ArrowUp aria-hidden="true" className="size-icon-xs" />
							</Button>
						</form>
					) : (
						<OptionRow mark={letter(question.options.length)} disabled={disabled} label={t("bots.question.somethingElse")} quiet onPick={() => setWriting(true)} />
					)
				) : null}
				{question.multi || !question.required ? (
					<div className="flex items-center justify-end gap-1 px-2 pb-1 pt-1">
						{question.required ? null : (
							<Button type="button" variant="quiet" size="sm" shape="pill" disabled={disabled} onClick={() => answer(withAnswer(undefined, undefined))}>
								{t("bots.question.skip")}
							</Button>
						)}
						{question.multi ? (
							<Button type="button" variant="primary" size="sm" shape="pill" disabled={disabled || blank(values[question.name])} loading={sending} onClick={() => answer(values)}>
								{t("bots.question.continue")}
							</Button>
						) : null}
					</div>
				) : null}
				{error ? <p role="alert" className="px-2 pb-1 text-xs text-destructive">{error}</p> : null}
			</div>
		</div>
	);
}

function OptionRow({ mark, checked, disabled, label, description, quiet, role, onPick }: {
	mark: string;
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
			className="group flex min-w-0 items-start gap-3 rounded-md px-2 py-1.5 transition-colors hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring/40"
			data-question-option=""
			data-checked={checked ? "" : undefined}
		>
			<span aria-hidden="true" className={cn("chat-question-mark grid size-6 shrink-0 place-items-center rounded-sm text-xs font-medium", checked && "chat-question-mark-on")}>
				{checked ? <Check className="size-icon-sm" /> : mark}
			</span>
			<span className="min-w-0 flex-1 pt-0.5">
				<span className={cn("block text-sm", quiet ? "text-passive" : "text-foreground")}>{label}</span>
				{description ? <span className="block text-xs text-muted-foreground">{description}</span> : null}
			</span>
		</Pressable>
	);
}

/** What was picked or written for one question, as the card shows it. */
function cardPicks(question: CardQuestion, content: Record<string, unknown> | undefined): string[] {
	const value = content?.[question.name];
	const property = { type: question.multi ? "array" : "string", oneOf: question.options.map((option) => ({ const: option.value, title: option.label })) };
	const picks = Array.isArray(value) ? value.map((item) => answerText(property, item)) : blank(value) ? [] : [answerText(property, value)];
	const written = question.other ? content?.[question.other] : undefined;
	return typeof written === "string" && written.trim() ? [...picks, written.trim()] : picks;
}

/**
 * A question once it is answered or closed: still one card, its prompt and
 * what was picked, ticked; or, with no pick, how it ended.
 */
export function AnsweredCard({ prompt, picks, ending }: { prompt: string; picks: readonly string[]; ending?: string }) {
	return (
		<div className="chat-question-card flex flex-col gap-0.5 p-1" data-history-question="" data-testid="bot-question-answered">
			<ChatMarkdown safeOrigin text={prompt} className="break-words px-2 pb-1 pt-1.5 text-sm font-medium text-muted-foreground" />
			{picks.map((pick, index) => (
				<div key={index} className="flex min-w-0 items-start gap-3 px-2 py-1.5" data-history-answer="">
					<span aria-hidden="true" className="chat-question-mark chat-question-mark-on grid size-6 shrink-0 place-items-center rounded-sm">
						<Check className="size-icon-sm" />
					</span>
					<span className="min-w-0 flex-1 break-words pt-0.5 text-sm text-foreground">{pick}</span>
				</div>
			))}
			{picks.length === 0 && ending ? <p className="px-2 pb-1.5 text-sm text-muted-foreground" data-history-ending="">{ending}</p> : null}
		</div>
	);
}

/**
 * The cards of a question history in a bot's chat: one per question, each with
 * its pick. A form that ended unanswered was seen up to its first question, so
 * that card alone says how it ended.
 */
export function AnsweredQuestions({ activity, harness, content, ending }: {
	activity: ConversationActivity;
	harness?: string;
	/** What was sent; absent when the form ended without an answer. */
	content?: Record<string, unknown>;
	ending: string;
}) {
	const questions = cardQuestions(activity, harness);
	if (!questions) return null;
	const shown = content ? questions : questions.slice(0, 1);
	return (
		<section aria-label="Agent question history" className="flex min-w-0 flex-col gap-2.5">
			{shown.map((question) => (
				<AnsweredCard key={question.name} prompt={question.prompt} picks={cardPicks(question, content)} ending={content ? "Skipped" : ending} />
			))}
		</section>
	);
}

