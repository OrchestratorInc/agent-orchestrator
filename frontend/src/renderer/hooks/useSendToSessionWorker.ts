import { useQueryClient } from "@tanstack/react-query";
import { SEND_MESSAGE_MAX_BYTES } from "../../../../packages/shared/review/review-messages";
import { trackCloudTurn } from "../lib/cloud-sent-messages";
import { apiErrorException } from "../lib/api-error-exception";
import type { WorkspaceSession } from "../types/workspace";
import { clientForSessionHost } from "../lib/host-clients";
import { useCloudCp } from "./useCloudCp";

/**
 * The longest message useSendToSessionWorker can deliver to this session, in
 * UTF-8 bytes: only a terminal session's /send has a limit. Cloud and chat
 * messages have none, so this is undefined for them.
 */
export function sessionWorkerMessageMaxBytes(session: Pick<WorkspaceSession, "cloud" | "mode">): number | undefined {
	return session.cloud || session.mode === "chat" ? undefined : SEND_MESSAGE_MAX_BYTES;
}

/**
 * Forwards review comments to the session's worker agent the way its mode takes a message:
 * Cloud through the control plane, a chat session as a conversation message,
 * a terminal session as typed input.
 */
export function useSendToSessionWorker(session: WorkspaceSession, hostId?: string) {
	const queryClient = useQueryClient();
	const { client: cloudClient } = useCloudCp();
	return async (message: string, fallbackError: string) => {
		if (session.cloud) {
			await trackCloudTurn(queryClient, session.cloud.orgId, session.id,
				cloudClient.sendSessionMessage(session.cloud.orgId, session.id, { text: message }, { quotesOthers: true }));
			return;
		}
		if (session.mode === "chat") {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/conversation/messages", {
				params: { path: { sessionId: session.id } },
				body: { text: message, clientMessageId: crypto.randomUUID() },
			});
			if (error) throw apiErrorException(error, fallbackError);
			return;
		}
		const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/send", {
			params: { path: { sessionId: session.id } },
			body: { message, userAuthored: true },
		});
		if (error) throw apiErrorException(error, fallbackError);
	};
}
