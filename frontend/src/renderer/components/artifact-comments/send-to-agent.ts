import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { sessionWorkerMessageMaxBytes, useSendToSessionWorker } from "../../hooks/useSendToSessionWorker";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { formatArtifactCommentThreadsMessages, type ArtifactCommentThread } from "../../../shared/artifact-comments";
import { isPendingId } from "./useArtifactComments";

/** Where Send to agent goes: the session that made the file. Present only when the app knows it. */
export type ArtifactCommentsSendTarget = {
	session: WorkspaceSession;
	hostId?: string;
	/** The file's path in the session's artifacts, as the agent knows it. */
	path: string;
	name: string;
};

const DELIVERED_KEY = "ao.artifactComments.delivered";
const MAX_DELIVERED_THREADS = 500;

/** By thread, the ids of the comments the agent got, oldest thread first. */
type Delivered = Record<string, string[]>;

function readDelivered(): Delivered {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(DELIVERED_KEY) ?? "null");
		if (!saved || typeof saved !== "object") return {};
		return Object.fromEntries(Object.entries(saved as Record<string, unknown>).filter((entry): entry is [string, string[]] =>
			Array.isArray(entry[1]) && entry[1].every((id) => typeof id === "string")));
	} catch {
		return {};
	}
}

type SendState = {
	delivered: Delivered;
	inFlight: ReadonlySet<string>;
	recordDelivered: (threads: readonly ArtifactCommentThread[]) => void;
	claim: (threadIds: readonly string[]) => string[];
	release: (threadIds: readonly string[]) => void;
};

/**
 * What this app sent of each published thread, kept across restarts, and the
 * threads on their way now, so two controls never send the same thread at once.
 */
export const useArtifactCommentSendStore = create<SendState>((set, get) => ({
	delivered: readDelivered(),
	inFlight: new Set(),
	recordDelivered: (threads) => {
		const next: Delivered = { ...get().delivered };
		for (const thread of threads) {
			delete next[thread.id];
			next[thread.id] = thread.comments.filter((comment) => !isPendingId(comment.id)).map((comment) => comment.id);
		}
		const kept = Object.fromEntries(Object.entries(next).slice(-MAX_DELIVERED_THREADS));
		try {
			window.localStorage.setItem(DELIVERED_KEY, JSON.stringify(kept));
		} catch {
			// Storage unavailable: the record lasts until the app restarts.
		}
		set({ delivered: kept });
	},
	claim: (threadIds) => {
		const busy = get().inFlight;
		const claimed = threadIds.filter((id) => !busy.has(id));
		if (claimed.length > 0) set({ inFlight: new Set([...busy, ...claimed]) });
		return claimed;
	},
	release: (threadIds) => set((state) => ({ inFlight: new Set([...state.inFlight].filter((id) => !threadIds.includes(id))) })),
}));

/**
 * Open threads the agent has not seen in full. Where this app sent a thread,
 * any comment not in what it sent; otherwise, by the control plane's mark,
 * never sent or with a comment since.
 */
export function unsentArtifactCommentThreads(threads: readonly ArtifactCommentThread[], delivered: Delivered): ArtifactCommentThread[] {
	return threads.filter((thread) => {
		if (thread.status !== "open" || isPendingId(thread.id)) return false;
		const live = thread.comments.filter((comment) => !comment.deleted && !isPendingId(comment.id));
		if (live.length === 0) return false;
		const sentIds = delivered[thread.id];
		if (sentIds) return live.some((comment) => !sentIds.includes(comment.id));
		if (!thread.sentToAgentAt) return true;
		const sent = Date.parse(thread.sentToAgentAt);
		return live.some((comment) => Date.parse(comment.createdAt) > sent);
	});
}

type SendThreads = (threads: readonly ArtifactCommentThread[], version: number) => Promise<number>;

/** Only fills the hook's slot while there is nowhere to send: nothing is sent then. */
const NO_SESSION = { id: "", title: "", workspaceId: "" } as WorkspaceSession;

/**
 * Sends published threads straight to the session that made the file, one
 * thread or many, in as few messages as fit. Each thread is recorded and
 * marked sent once its message went through, and a toast offers the chat.
 * Threads already on their way are skipped. Resolves how many threads went;
 * throws the send's error, with the threads before it marked.
 */
export function useSendArtifactCommentThreads(target: ArtifactCommentsSendTarget, markSent: (threadId: string) => Promise<unknown>): SendThreads;
export function useSendArtifactCommentThreads(target: ArtifactCommentsSendTarget | undefined, markSent: (threadId: string) => Promise<unknown>): SendThreads | null;
export function useSendArtifactCommentThreads(target: ArtifactCommentsSendTarget | undefined, markSent: (threadId: string) => Promise<unknown>): SendThreads | null {
	const { t } = useTranslation();
	const send = useSendToSessionWorker(target?.session ?? NO_SESSION, target?.hostId);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const navigateToSession = useNavigateToSession();
	if (!target) return null;
	return async (threads, version) => {
		const store = useArtifactCommentSendStore.getState();
		const claimed = store.claim(threads.map((thread) => thread.id));
		if (claimed.length === 0) return 0;
		const fallback = t("artifactComments.sendError");
		const maxBytes = sessionWorkerMessageMaxBytes(target.session);
		const byId = new Map(threads.map((thread) => [thread.id, thread]));
		let sent = 0;
		try {
			const messages = formatArtifactCommentThreadsMessages(claimed.map((id) => byId.get(id)!), { path: target.path, version }, { maxBytes });
			for (const { message, threadIds } of messages) {
				await send(message, fallback);
				sent += threadIds.length;
				store.recordDelivered(threadIds.map((id) => byId.get(id)!));
				// The message is out; a failed mark only leaves the thread without its label.
				await Promise.all(threadIds.map((id) => markSent(id).catch(() => undefined)));
			}
		} finally {
			store.release(claimed);
		}
		showGlobalToast(t("artifactComments.sentToast", { session: target.session.title || target.session.id }), undefined, {
			tone: "success",
			action: {
				label: t("artifactComments.openChat"),
				run: () => navigateToSession(target.session.workspaceId, target.session.id, target.hostId),
			},
		});
		return sent;
	};
}
