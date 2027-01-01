type Properties = Record<string, { description?: string; title?: string }>;

export function inputAnswerText(content: Record<string, unknown>, properties?: Properties): string {
	const keys = Object.keys(properties ?? content).filter((key) => /^question_\d+$/.test(key)).sort((a, b) => Number(a.slice(9)) - Number(b.slice(9)));
	const fields = keys.length ? keys : Object.keys(content).filter((key) => key !== "offered");
	return fields.flatMap((key) => {
		const text = [content[key], ...(keys.length ? [content[key + "_custom"]] : [])].flat()
			.filter((value) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")
			.map((value) => String(value).trim()).filter(Boolean).join("; ");
		const title = properties?.[key]?.description ?? properties?.[key]?.title;
		return text ? [fields.length > 1 && title ? `${title} ${text}` : text] : [];
	}).join("\n");
}

export function answerRow(requestId: string, text: string, turnId: string | undefined, sequence: number, createdAt: string) {
	const clientMessageId = "input-answer:" + requestId;
	return {
		kind: "activity", id: clientMessageId, turnId, sequence, revision: 1, createdAt,
		activityKind: "system", status: "completed", summary: text,
		detail: { event: "steer", origin: "human", clientMessageId, text },
	} as const;
}

export type PendingAnswer = { row: ReturnType<typeof answerRow>; requestId: string; revision: number };

type AnswerItem = {
	kind: string; requestId?: string; status?: string; createdAt: string; sequence: number; revision: number;
	inputResponse?: { action: string };
	detail?: { inputAsync?: boolean; schema?: { properties?: Properties } };
};

export function pendingAnswer(items: readonly AnswerItem[], requestId: string, content: Record<string, unknown>) {
	const question = items.find((item) => item.kind === "activity" && item.requestId === requestId && item.status === "pending");
	if (!question || !(question.detail?.inputAsync || requestId.startsWith("ao-ask-"))) return;
	const text = inputAnswerText(content, question.detail?.schema?.properties);
	const last = items.at(-1)!;
	if (!text) return;
	return { requestId, revision: question.revision, row: answerRow(requestId, text, undefined, last.sequence + 0.5, last.createdAt) };
}

export function withPendingAnswer<T extends AnswerItem>(items: T[], echo: PendingAnswer | undefined, answered: (item: T) => string | undefined) {
	if (!echo) return items;
	const question = items.find((item) => item.kind === "activity" && item.requestId === echo.requestId);
	if (!question || items.some((item) => answered(item) === echo.requestId)) return items;
	if (question.status !== "pending" && !(question.inputResponse?.action === "accept" && question.revision === echo.revision)) return items;
	return [...items, echo.row];
}
