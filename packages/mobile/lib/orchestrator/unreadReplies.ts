// How many of an orchestrator's replies nobody has read, as desktop's sidebar
// counts them: past the read mark its machine or Cloud keeps for every client. For
// a Cloud one, what this phone showed counts too, until Cloud answers with it.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";
import { isCloudHost } from "../cloud/mapping";
import type { HostedProjectRow } from "../hostedRows";
import type { LatestMessage } from "./latestMessage";

export type UnreadReplies = { count: number; more: boolean };
type CloudReadMarks = { baseline: number; readAt: Readonly<Record<string, number>> };

const STORAGE_KEY = "ao.orchestrator.cloudReads";
const NONE: UnreadReplies = { count: 0, more: false };

/** Undefined until the saved marks are read; what was said before this phone first kept them counts as read. */
let marks: CloudReadMarks | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function put(next: CloudReadMarks, save: boolean): void {
	marks = next;
	for (const listener of listeners) listener();
	if (save) void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next)).catch(() => {});
}

function load(): Promise<void> {
	loading ??= AsyncStorage.getItem(STORAGE_KEY).catch(() => null).then((raw) => {
		let saved: Partial<CloudReadMarks> | null = null;
		try {
			saved = raw ? (JSON.parse(raw) as Partial<CloudReadMarks>) : null;
		} catch {}
		if (typeof saved?.baseline === "number" && saved.readAt && typeof saved.readAt === "object") put({ baseline: saved.baseline, readAt: saved.readAt }, false);
		else put({ baseline: Date.now(), readAt: {} }, true);
	});
	return loading;
}

/** This phone showed a Cloud orchestrator's chat up to `at`. */
export async function markCloudRepliesRead(sessionId: string, at: number): Promise<void> {
	await load();
	if (!marks || (marks.readAt[sessionId] ?? marks.baseline) >= at) return;
	put({ ...marks, readAt: { ...marks.readAt, [sessionId]: at } }, true);
}

export function useCloudReadMarks(): CloudReadMarks | undefined {
	return useSyncExternalStore((listener) => {
		void load();
		listeners.add(listener);
		return () => { listeners.delete(listener); };
	}, () => marks);
}

export const readUntilOf = (readAt: string | null | undefined): number => (readAt ? Date.parse(readAt) || 0 : 0);

export function unreadReplies(row: HostedProjectRow, latest: LatestMessage | null | undefined, cloudMarks: CloudReadMarks | undefined): UnreadReplies {
	const { link } = row;
	if (!link?.id) return NONE;
	const cloud = isCloudHost(row.project.hostId);
	if (cloud ? !cloudMarks : link.unread !== true) return NONE;
	const shared = readUntilOf(link.readAt);
	const readUntil = cloud ? Math.max(shared, cloudMarks!.readAt[link.id] ?? cloudMarks!.baseline) : shared;
	const replies = latest?.replies ?? [];
	const count = replies.filter((at) => at > readUntil).length;
	if (count) return { count, more: Boolean(latest?.truncated) && count === replies.length };
	return cloud ? NONE : { count: 1, more: false };
}

export function unreadLabel({ count, more }: UnreadReplies): string {
	return count > 99 ? "99+" : `${count}${more ? "+" : ""}`;
}
