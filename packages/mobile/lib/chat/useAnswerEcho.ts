import { useCallback, useMemo, useState } from "react";
import { pendingAnswer, withPendingAnswer, type PendingAnswer } from "../../../shared/chat/input-answer";
import { answeredQuestionRequestId } from "./timelineModel";
import type { ConversationSnapshot, InputResponse } from "./types";

export function useAnswerEcho(snapshot: ConversationSnapshot | undefined | null, resolve: (id: string, action: InputResponse["action"], content?: Record<string, unknown>) => Promise<void>) {
	const [echo, setEcho] = useState<PendingAnswer>();
	const resolveInput = useCallback(async (id: string, action: InputResponse["action"], content?: Record<string, unknown>) => {
		const row = snapshot && action === "accept" && content ? pendingAnswer(snapshot.items, id, content) : undefined;
		if (row) setEcho(row);
		try {
			await resolve(id, action, content);
		} catch (error) {
			setEcho((current) => current === row ? undefined : current);
			throw error;
		}
	}, [snapshot, resolve]);
	const shown = useMemo(() => {
		if (!snapshot) return snapshot;
		const items = withPendingAnswer(snapshot.items, echo, answeredQuestionRequestId);
		return items === snapshot.items ? snapshot : { ...snapshot, items };
	}, [snapshot, echo]);
	return [shown, resolveInput] as const;
}
