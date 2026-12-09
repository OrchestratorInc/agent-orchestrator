import { useTranslation } from "react-i18next";
import { useSendToSessionWorker } from "../../hooks/useSendToSessionWorker";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { formatArtifactCommentThreadsMessages, type ArtifactCommentThread } from "../../../shared/artifact-comments";

/** Where Send to agent goes: the session that made the file. Present only when the app knows it. */
export type ArtifactCommentsSendTarget = {
	session: WorkspaceSession;
	hostId?: string;
	/** The file's path in the session's artifacts, as the agent knows it. */
	path: string;
	name: string;
};

/**
 * Sends published threads straight to the session that made the file, one
 * thread or many, in as few messages as fit. Each thread is marked sent once
 * its message went through, and a toast offers the chat. Resolves how many
 * threads went; throws the send's error, with the threads before it marked.
 */
export function useSendArtifactCommentThreads(target: ArtifactCommentsSendTarget, markSent: (threadId: string) => Promise<unknown>) {
	const { t } = useTranslation();
	const send = useSendToSessionWorker(target.session, target.hostId);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const navigateToSession = useNavigateToSession();
	return async (threads: readonly ArtifactCommentThread[], version: number): Promise<number> => {
		const fallback = t("artifactComments.sendError");
		let sent = 0;
		for (const { message, threadIds } of formatArtifactCommentThreadsMessages(threads, { path: target.path, version })) {
			await send(message, fallback);
			sent += threadIds.length;
			// The message is out; a failed mark only leaves the thread without its label.
			await Promise.all(threadIds.map((id) => markSent(id).catch(() => undefined)));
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
