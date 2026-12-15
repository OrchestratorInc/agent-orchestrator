import { useEffect, useRef } from "react";

export interface ChatReadRow {
	id: string;
	unread?: boolean;
	replyAt?: string | null;
}

// Reading a worker's chat reads its reply: while the chat is on screen, an
// unread worker is marked read up to the reply the machine reported, once per
// reply. A reply that lands while reading makes the worker unread again on the
// machine, and is marked read in turn. A failed send is tried again the next
// time the chat comes on screen.
export function useMarkChatRead(
	viewing: boolean,
	row: ChatReadRow | undefined,
	markRead: (id: string, replyAt: string) => Promise<void>,
): void {
	const sent = useRef<string | null>(null);
	const id = row?.id;
	const replyAt = row?.unread === true ? row.replyAt ?? null : null;
	useEffect(() => {
		if (!viewing || !id || !replyAt) return;
		const key = `${id}\n${replyAt}`;
		if (sent.current === key) return;
		sent.current = key;
		markRead(id, replyAt).catch(() => {
			if (sent.current === key) sent.current = null;
		});
	}, [id, markRead, replyAt, viewing]);
}
