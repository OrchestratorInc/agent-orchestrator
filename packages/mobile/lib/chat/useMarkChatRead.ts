import { useEffect, useRef } from "react";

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
	const id = row?.id;
	const replyAt = row?.unread === true ? row.replyAt ?? null : null;
	useEffect(() => {
		if (!viewing) {
			sent.current = null;
			return;
		}
		if (!id || !replyAt) return;
		const key = `${id}\n${replyAt}`;
		if (sent.current === key) return;
		sent.current = key;
		markRead(id, replyAt).catch(() => {
			if (sent.current === key) sent.current = null;
		});
	}, [id, markRead, replyAt, viewing]);
}
