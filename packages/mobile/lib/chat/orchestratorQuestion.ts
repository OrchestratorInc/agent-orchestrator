import { useEffect, useRef, useState } from "react";
import { askedQuestion, type AskedQuestion } from "../../../shared/chat/question";
import { reviewOffer } from "./reviewQuestion";
import { humanizeInputName, inputOptions, type InputPropertyEntry } from "./elicitationModel";
import { type ConversationActivity, type ConversationItem, type ConversationSnapshot, type InputProperty } from "./types";

/** What an orchestrator's chat asks as a card, and how it reads once answered (the desktop's BotQuestionCard). */
export type CardQuestion = {
	name: string;
	prompt: string;
	asked: AskedQuestion;
	options: ReturnType<typeof inputOptions>;
	multi: boolean;
	/** The field that takes a "Something else" answer, when the question has one. */
	other?: { name: string; label: string; maxLength?: number };
	required: boolean;
};

/**
 * The field names an agent's question tool gives each question and its written
 * answer. Any MCP form may name its fields `q1`, `q2`, so that one is Antigravity's only.
 */
const QUESTION_FIELDS: { pattern: RegExp; promptInTitle: boolean; harness?: string }[] = [
	{ pattern: /^question_(\d+)(_custom)?$/, promptInTitle: false },
	{ pattern: /^q(\d+)(_other)?$/, promptInTitle: true, harness: "agy" },
];

type QuestionField = { prompt: string; question: InputPropertyEntry; other?: InputPropertyEntry };

function questionFields(activity: ConversationActivity, harness: string | undefined): QuestionField[] | undefined {
	const properties = Object.entries(activity.detail?.schema?.properties ?? {});
	if (!properties.length) return undefined;
	for (const scheme of QUESTION_FIELDS) {
		if (scheme.harness && scheme.harness !== harness) continue;
		const groups = new Map<number, { question?: InputPropertyEntry; other?: InputPropertyEntry }>();
		const fits = properties.every((entry) => {
			const match = scheme.pattern.exec(entry[0]);
			if (!match) return false;
			const index = Number(match[1]);
			groups.set(index, { ...groups.get(index), [match[2] ? "other" : "question"]: entry });
			return true;
		});
		const ordered = [...groups].sort(([left], [right]) => left - right).map(([, group]) => group);
		if (!fits || ordered.some((group) => !group.question)) continue;
		// A single question's prompt comes as the message, unless the field carries it.
		const message = ordered.length === 1 && !scheme.promptInTitle ? activity.detail?.message?.trim() : undefined;
		return ordered.map(({ question, other }) => {
			const [name, property] = question!;
			return { prompt: property.description?.trim() || message || property.title?.trim() || humanizeInputName(name), question: question!, other };
		});
	}
	return undefined;
}

const writtenAnswerMark = (property: InputProperty) => property._meta?._askUserQuestionCustomAnswer as { isCustomAnswer?: unknown; questionId?: unknown; label?: unknown } | undefined;

function writtenAnswerLabel(property: InputProperty): string {
	const label = writtenAnswerMark(property)?.label;
	return typeof label === "string" && label.trim() ? label.trim() : "Something else";
}

/** The daemon reads the same mark: only a field that carries it takes a written answer. */
function isWrittenAnswerTo(property: InputProperty, question: string): boolean {
	const mark = writtenAnswerMark(property);
	return mark?.isCustomAnswer === true && mark.questionId === question;
}

/** A request's questions when a card can draw every one; undefined leaves it to the request card. */
export function cardQuestions(activity: ConversationActivity, harness?: string, use: "ask" | "show" = "ask"): CardQuestion[] | undefined {
	if (activity.detail?.inputMode === "url") return undefined;
	const fields = questionFields(activity, harness);
	const required = activity.detail?.schema?.required ?? [];
	const questions = fields?.flatMap(({ prompt, question: [name, property], other }): CardQuestion[] => {
		const options = inputOptions(property);
		if (!options.length || (other && (other[1].type !== "string" || (use === "ask" && !isWrittenAnswerTo(other[1], name))))) return [];
		return [{ name, prompt, asked: askedQuestion(prompt, property._meta), options, multi: property.type === "array", other: other && { name: other[0], label: writtenAnswerLabel(other[1]), maxLength: other[1].maxLength }, required: required.includes(name) }];
	});
	return questions?.length === fields?.length ? questions : undefined;
}

/** The newest open question; one asked by a turn goes before one asked between turns. */
function newestQuestion(items: readonly ConversationItem[]): ConversationActivity | undefined {
	return items.reduce<ConversationActivity | undefined>((newest, item) => {
		if (item.kind !== "activity" || item.activityKind !== "user_input" || item.status !== "pending") return newest;
		if (!newest || Boolean(item.turnId) !== Boolean(newest.turnId)) return !newest || item.turnId ? item : newest;
		return item.sequence > newest.sequence ? item : newest;
	}, undefined);
}

/** The open question a chat asks in the conversation, instead of over the message box: an orchestrator's, or any agent's about a review. */
export function questionInChat(snapshot: ConversationSnapshot | undefined, orchestratorChat: boolean): ConversationActivity | undefined {
	const input = snapshot ? newestQuestion(snapshot.items) : undefined;
	if (!input?.requestId) return undefined;
	return reviewOffer(input) || (orchestratorChat && cardQuestions(input, snapshot?.harness)) ? input : undefined;
}

/**
 * The question an orchestrator's chat opens at, as it stood when `opening` was
 * first live. `readOlder` finds one older than the loaded history, where the
 * snapshot does not carry it.
 */
export function useOpeningQuestion(opening: string, snapshot: ConversationSnapshot | undefined, live: boolean, readOlder?: () => Promise<ConversationSnapshot | undefined>): string | undefined {
	const [found, setFound] = useState<{ opening: string; id?: string; older?: boolean }>();
	const looksOlder = found?.opening === opening && found.older === true;
	const latestReadOlder = useRef(readOlder);
	useEffect(() => { latestReadOlder.current = readOlder; });
	useEffect(() => {
		if (!looksOlder) return;
		let current = true;
		void latestReadOlder.current?.().then((older) => { if (current) setFound({ opening, id: questionInChat(older, true)?.id }); }, () => {});
		return () => { current = false; };
	}, [looksOlder, opening]);
	if (found?.opening === opening) return found.id;
	if (!snapshot || !live) return undefined;
	const id = questionInChat({ ...snapshot, items: [...(snapshot.openQuestions ?? []), ...snapshot.items] }, true)?.id;
	setFound({ opening, id, older: !id && snapshot.hasMoreBefore && Boolean(readOlder) });
	return id;
}

export type InputAnswers = Record<string, unknown>;

export const isBlank = (value: unknown) => value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/** Whether any question has an answer: a form with none is declined, not accepted. */
export function anyAnswered(questions: readonly CardQuestion[], answers: InputAnswers): boolean {
	return questions.some((question) => !isBlank(answers[question.name]) || (question.other && !isBlank(answers[question.other.name])));
}

/** The answers with one question's set anew. One choice has one answer: a pick clears what was written, and the other way round. */
export function withAnswer(answers: InputAnswers, question: CardQuestion, field?: string, value?: unknown): InputAnswers {
	const next = { ...answers };
	delete next[question.name];
	if (question.other) delete next[question.other.name];
	if (field) next[field] = value;
	return next;
}

/** The answers with what is written under "Something else"; several choices keep their picks beside it. */
export function withWritten(answers: InputAnswers, question: CardQuestion, text: string | undefined): InputAnswers {
	const field = question.other?.name;
	const written = text?.trim();
	if (!field || (!written && !question.multi)) return answers;
	if (!question.multi) return withAnswer(answers, question, field, written);
	const next = { ...answers };
	if (written) next[field] = written;
	else delete next[field];
	return next;
}

/** An option without the "(Recommended)" that only helped while choosing. */
export const plainOption = (label: string) => label.replace(/\s*\(recommended\)\s*$/i, "");

/** What was answered to a question: the options picked, by value, and what was written instead. */
export function answersTo(question: CardQuestion, answers: InputAnswers | undefined): { picked: string[]; written: string[] } {
	const value = answers?.[question.name];
	const given = (Array.isArray(value) ? value : [value]).filter((item) => !isBlank(item)).map(String);
	const isOption = (item: string) => question.options.some((option) => option.value === item);
	const other = question.other ? answers?.[question.other.name] : undefined;
	return {
		picked: given.filter(isOption),
		written: [...given.filter((item) => !isOption(item)), ...(typeof other === "string" && other.trim() ? [other.trim()] : [])],
	};
}

export function answerWords(property: InputProperty, value: unknown): string {
	const options = inputOptions(property);
	return (Array.isArray(value) ? value : [value]).map((item) => {
		if (typeof item === "boolean") return item ? "Yes" : "No";
		const option = options.find((candidate) => candidate.value === item);
		return option ? plainOption(option.label) : String(item);
	}).join(", ");
}

/** An answer in words. A plain form's fields keep their names, which tell them apart. */
export type AnswerGiven = { label?: string; text: string };

/** A request as it was said: each question with the answers it got. */
export function askedAndAnswered(activity: ConversationActivity, harness: string | undefined): { key: string; asked: string; question: AskedQuestion; answered: AnswerGiven[] }[] {
	const answers = givenAnswers(activity);
	const given = (entries: InputPropertyEntry[], labelled: boolean) => !answers ? [] : entries.flatMap(([name, property]): AnswerGiven[] => isBlank(answers[name]) ? []
		: [{ label: labelled ? property.title?.trim() || humanizeInputName(name) : undefined, text: answerWords(property, answers[name]) }]);
	const fields = questionFields(activity, harness);
	if (fields) {
		return fields.map(({ prompt, question, other }) => ({
			key: question[0],
			asked: prompt,
			question: askedQuestion(prompt, question[1]._meta),
			answered: given(other ? [question, other] : [question], false),
		}));
	}
	const { message, schema, url } = activity.detail ?? {};
	const title = message || schema?.title || activity.summary;
	const context = [schema?.description, url].filter(Boolean).join("\n\n") || undefined;
	return [{
		key: "question",
		asked: [title, context].filter(Boolean).join("\n\n"),
		question: { title, context },
		answered: given(Object.entries(schema?.properties ?? {}), true),
	}];
}

/** What was sent as the answer; undefined when the request ended without one. */
export function givenAnswers(activity: ConversationActivity): InputAnswers | undefined {
	const settled = activity.status === "resolved" || activity.status === "completed";
	return settled && activity.inputResponse?.action === "accept" ? activity.inputResponse.content ?? {} : undefined;
}

/** How a request ended without an answer to show. */
export function questionEnding(activity: ConversationActivity, unanswered = "This question was not answered."): string {
	const action = activity.inputResponse?.action;
	if (activity.status === "failed") return "Question expired";
	if (activity.status === "cancelled" || action === "cancel") return "Cancelled";
	if (action === "decline") return "Skipped";
	if (action !== "accept") return unanswered;
	if (!Object.keys(activity.detail?.schema?.properties ?? {}).length) return "Answered";
	return activity.inputResponse?.content ? "No answer provided" : "Answer unavailable";
}

/** Answers given so far to an open question, kept while its card is off screen. */
export type QuestionDraft = { answers: InputAnswers; step: number; written?: string };

const drafts = new Map<string, QuestionDraft>();
const KEPT_DRAFTS = 20;

export function questionDraft(activityId: string): QuestionDraft | undefined {
	return drafts.get(activityId);
}

export function keepQuestionDraft(activityId: string, draft: QuestionDraft): void {
	drafts.delete(activityId);
	drafts.set(activityId, draft);
	if (drafts.size > KEPT_DRAFTS) drafts.delete(drafts.keys().next().value!);
}

export function forgetQuestionDraft(activityId: string): void {
	drafts.delete(activityId);
}
