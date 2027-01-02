import { useEffect, useRef, useState } from "react";

export const MARK_READ_RETRY_MS = [2_000, 5_000, 15_000] as const;

export interface ChatReadRow {
	id: string;
	unread?: boolean;
	replyAt?: string | null;
}

export function useMarkChatRead(
	viewing: boolean,
	row: ChatReadRow | undefined,
	markRead: (id: string, replyAt: string) => Promise<void>,
): void {
	const sent = useRef<string | null>(null);
	const failures = useRef<{ key: string; count: number } | null>(null);
	const [retry, setRetry] = useState(0);
	const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(retryTimer.current), []);
	const id = row?.id;
	const replyAt = row?.unread === true ? row.replyAt ?? null : null;
	useEffect(() => {
		if (!viewing) {
			sent.current = null;
			failures.current = null;
			clearTimeout(retryTimer.current);
			return;
		}
		if (!id || !replyAt) return;
		const key = `${id}\n${replyAt}`;
		if (sent.current === key) return;
		sent.current = key;
		clearTimeout(retryTimer.current);
		markRead(id, replyAt).catch(() => {
			if (sent.current !== key) return;
			sent.current = null;
			const count = failures.current?.key === key ? failures.current.count + 1 : 1;
			failures.current = { key, count };
			const delay = MARK_READ_RETRY_MS[count - 1];
			if (delay !== undefined) retryTimer.current = setTimeout(() => setRetry((n) => n + 1), delay);
		});
	}, [id, markRead, replyAt, viewing, retry]);
}
