import { askedQuestion } from "../../../shared/chat/question";
import { requestPresentation } from "./chatPresentation";
import { elicitationPromptCopy, groupedQuestionInputs, humanizeInputName, inputOptions, safeHttpURL } from "./elicitationModel";
import { pendingApproval, pendingInput, type ConversationActivity, type ConversationSnapshot, type InputProperty } from "./types";

/**
 * The pending request, shaped so it can take the composer's place.
 *
 * A blocking question is not a notification to go and find — it is the next
 * thing you have to do. So instead of a bar that points at a card further up
 * the timeline, the request becomes the input surface: the composer steps
 * aside, and the question, its options and a free-text row sit where you were
 * about to type anyway.
 *
 * Pure, so what each page asks and whether the card can answer it at all is
 * unit-tested rather than decided mid-render.
 */
export type RequestDockOption = {
	/** Decision id for an approval, enum value for an elicitation. */
	id: string;
	label: string;
	description?: string;
	/** An approval decision's meaning, when the agent sends one (see DecisionOption). */
	kind?: string;
};

export type RequestDockFreeText = {
	/** Schema property the typed answer belongs to. */
	name: string;
	placeholder: string;
	numeric: boolean;
	maxLength?: number;
	/** The limits the answer is held to before it is sent. */
	property: InputProperty;
};

export type RequestDockPage = {
	question: string;
	/** Background that helps answer it, quieter under the question. */
	context?: string;
	options: RequestDockOption[];
	/** The "Type your answer…" row, when this question accepts one. */
	freeText?: RequestDockFreeText;
	/** Schema property the options belong to. Absent for an approval. */
	propertyName?: string;
	/** This question takes several answers, so options toggle instead of submit. */
	multi: boolean;
	required: boolean;
};

export type RequestDockField = { name: string; property: InputProperty; required: boolean };

export type RequestDockModel = {
	kind: "approval" | "input";
	/** "Approval needed" / "Agent needs input". */
	title: string;
	pages: RequestDockPage[];
	requestId?: string;
	/** Where the full card sits, for the cases the dock hands back to it. */
	sequence: number;
	/** Why an approval is asked, beside what it asks to run. */
	reason?: string;
	/** The command an approval would run, verbatim. */
	command?: string;
	/** The address a link request asks to open. */
	url?: string;
	/** A short form's fields, in the schema's order. */
	fields?: RequestDockField[];
	/**
	 * False when the request is richer than the card can express: a long form,
	 * arrays of objects, an unsafe address. The card then names the request and
	 * sends you to the inline form, which owns the fields and the validation.
	 * Better to defer than to answer it wrongly.
	 */
	canAnswerInline: boolean;
	busy: boolean;
};

/** An approval is the cheaper of the two to answer, so it goes first. */
export function requestDockModel(
	snapshot: ConversationSnapshot | undefined,
	/** `inputInChat`: the conversation asks the question itself (see questionInChat). */
	pending: { approval: boolean; input: boolean; inputInChat?: boolean },
): RequestDockModel | null {
	if (!snapshot) return null;

	const approval = pendingApproval(snapshot);
	if (approval) {
		const decisions = approval.decisions ?? [];
		return {
			kind: "approval",
			title: requestPresentation("approval", true).title,
			...approvalCopy(approval, decisions.map((decision) => ({ id: decision.id, label: decision.label, kind: decision.kind }))),
			requestId: approval.requestId,
			sequence: approval.sequence,
			// An approval with no decisions cannot be answered from anywhere; the
			// inline card already explains that, so let it.
			canAnswerInline: decisions.length > 0 && Boolean(approval.requestId),
			busy: pending.approval,
		};
	}

	const input = pending.inputInChat ? undefined : pendingInput(snapshot);
	if (!input) return null;

	const title = requestPresentation("input", true).title;
	const base = {
		kind: "input" as const,
		title,
		requestId: input.requestId,
		sequence: input.sequence,
		busy: pending.input,
	};
	const prompt = elicitationPromptCopy(input.detail?.message || input.detail?.schema?.description || input.summary) ?? "";
	const defer = { ...base, pages: [{ question: prompt, options: [], multi: false, required: true }], canAnswerInline: false };

	if (!input.requestId) return defer;
	if (input.detail?.inputMode === "url") {
		const url = safeHttpURL(input.detail.url)?.href;
		return url ? { ...defer, pages: [{ ...defer.pages[0], question: prompt || "Open this link?" }], url, canAnswerInline: true } : defer;
	}

	const properties = Object.entries(input.detail?.schema?.properties ?? {});
	if (!properties.length) return defer;

	const required = input.detail?.schema?.required ?? [];
	const form = (): RequestDockModel => properties.length <= SHORT_FORM_FIELDS && properties.every(([, property]) => formField(property))
		? {
			...defer,
			pages: [{ ...defer.pages[0], question: prompt || input.detail?.schema?.title?.trim() || title, required: required.length > 0 }],
			fields: properties.map(([name, property]) => ({ name, property, required: required.includes(name) })),
			canAnswerInline: true,
		}
		: defer;
	// Only the question_N / question_N_custom convention pages cleanly; anything
	// else is a form.
	const groups = groupedQuestionInputs(properties);
	if (!groups) return form();

	const pages: RequestDockPage[] = [];
	for (const group of groups) {
		const [name, property] = group[0];
		const custom = group[1];
		if (!answerableProperty(property)) return form();
		const asked = askedQuestion(property.description?.trim() || property.title?.trim() || humanizeInputName(name), property._meta);
		pages.push({
			question: asked.title,
			context: asked.context,
			options: inputOptions(property).map((option) => ({ id: option.value, label: option.label, description: option.description })),
			freeText: custom ? freeTextFor(custom[0], custom[1]) : freeTextFor(name, property),
			propertyName: name,
			multi: property.type === "array",
			required: required.includes(name),
		});
	}

	// A page with neither options nor a typed answer asks nothing.
	if (pages.some((page) => !page.options.length && !page.freeText)) return defer;

	return { ...base, pages, canAnswerInline: true };
}

/** The most fields the card takes; a longer form has no room above the keyboard. */
const SHORT_FORM_FIELDS = 3;

function formField(property: InputProperty): boolean {
	return property.type !== "array" || inputOptions(property).length > 0;
}

const GENERIC_APPROVAL_SUMMARY = "Permission required";

function approvalCopy(approval: ConversationActivity, options: RequestDockOption[]): Pick<RequestDockModel, "pages" | "reason" | "command"> {
	const command = approval.detail?.command?.trim() || undefined;
	const reason = approval.detail?.reason?.trim() || approvalPlan(approval);
	const summary = approval.summary && approval.summary !== GENERIC_APPROVAL_SUMMARY ? approval.summary : undefined;
	const subject = approval.detail?.subjectKind;
	const question = command && (!subject || subject === "command") ? "Allow this command?"
		: summary ?? (subject === "file_change" ? "Do you want to allow these file changes?" : reason ?? requestPresentation("approval", true).title);
	return {
		pages: [{ question, options, multi: false, required: true }],
		reason: reason === question ? undefined : reason,
		command,
	};
}

/** The plan an agent asks to carry out, sent as a switch_mode request's input. */
function approvalPlan(approval: ConversationActivity): string | undefined {
	if (approval.detail?.toolKind !== "switch_mode") return undefined;
	const plan = (approval.detail.input as { plan?: unknown } | undefined)?.plan;
	return typeof plan === "string" ? plan.trim() || undefined : undefined;
}

/**
 * An approval's decisions, laid out by what the agent says they mean: the plain
 * no and yes side by side, anything longer-lasting on a row of its own. Without
 * those meanings nothing is guessed: every decision gets a row, none stands out.
 */
export function approvalLayout(options: RequestDockOption[]): { rows: RequestDockOption[]; deny?: RequestDockOption; allow?: RequestDockOption } {
	const deny = options.find((option) => option.kind === "reject_once") ?? options.find((option) => option.kind?.startsWith("reject"));
	const allow = options.find((option) => option.kind === "allow_once");
	if (!deny || !allow) return { rows: options };
	return { rows: options.filter((option) => option !== deny && option !== allow), deny, allow };
}

/**
 * The card renders a list of choices and one text row. A boolean is a switch and
 * an array of objects is a form — neither survives that shape.
 */
function answerableProperty(property: InputProperty): boolean {
	if (property.type === "boolean") return false;
	if (property.type === "array" && !inputOptions(property).length) return false;
	return true;
}

/** A typed answer is offered for free-text properties, never for a closed enum. */
function freeTextFor(name: string, property: InputProperty): RequestDockFreeText | undefined {
	if (inputOptions(property).length) return undefined;
	if (property.type === "boolean" || property.type === "array") return undefined;
	return {
		name,
		placeholder: property.title?.trim() || "Type your answer…",
		numeric: property.type === "number" || property.type === "integer",
		maxLength: property.maxLength,
		property,
	};
}

/** Share of the space above the keyboard the card may take; the chat keeps the rest. */
const REQUEST_CARD_SHARE = 0.5;
/** Enough for the header, a couple of lines of question and one answer row. */
const REQUEST_CARD_MIN_HEIGHT = 180;

/**
 * The tallest the card may grow.
 *
 * The card stands in for the composer, and the composer's dock keeps its full
 * height while the chat above it is the only thing that shrinks. So an uncapped
 * card with a long question (an approval with no reason falls back to the raw
 * command, verbatim) pushes the chat to nothing and its own answers off the
 * bottom of the screen. Capped, the question scrolls inside the card instead.
 */
export function requestCardMaxHeight(windowHeight: number, keyboardHeight: number): number {
	const room = Math.max(0, windowHeight - Math.max(0, keyboardHeight));
	return Math.max(REQUEST_CARD_MIN_HEIGHT, Math.round(room * REQUEST_CARD_SHARE));
}
