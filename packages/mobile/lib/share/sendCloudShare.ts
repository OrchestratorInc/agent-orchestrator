import { AoError } from "../../../shared/telemetry/ao-error";
import { base64Bytes, MAX_CLOUD_ATTACHMENTS, uploadCloudSource, type CloudUploadDeps, type CloudUploadSource } from "../cloud/attachments";
import { hiddenCloudTurns } from "../cloud/chatBranches";
import { readCloudChatEvents } from "../cloud/chatHistory";
import type { CloudClient } from "../cloud/client";
import { cloudConversationSnapshot } from "../cloud/conversation";
import type { CloudSession } from "../cloud/types";
import { sniffImageBytes } from "../imageMime";
import type { PickedSpawnAttachment } from "../spawn-attachments";
import type { ShareSendMemo } from "./sendShare";
import { lastReplyMarkdown } from "./shareTargets";

export type CloudShareSend = {
	orgId: string;
	sessionId: string;
	text: string;
	files: readonly PickedSpawnAttachment[];
	/** The largest file the organization's plan takes; undefined when it takes none. */
	maxBytes: number | undefined;
	clientMessageId: string;
};

function uploadSource(file: PickedSpawnAttachment, readBytes: CloudUploadDeps["readBytes"]): CloudUploadSource {
	const source: CloudUploadSource = {
		name: file.name,
		mimeType: file.mimeType,
		size: file.bytes,
		// A file the share kept on the phone is read as bytes; otherwise from its base64.
		// An image is then typed by those bytes: the upload names its type after reading.
		read: async () => {
			const bytes = file.previewUri ? await readBytes(file.previewUri) : base64Bytes(await file.readData());
			if (file.mimeType.startsWith("image/")) source.mimeType = sniffImageBytes(bytes) ?? file.mimeType;
			return bytes;
		},
	};
	return source;
}

/**
 * Sends a share into a Cloud chat the way its own composer does: each file is
 * uploaded to the session within the plan's limit, then the message names them.
 * The message id keys the send, so a retry never posts it twice.
 */
export async function sendCloudShare(
	client: Pick<CloudClient, "uploadAttachment" | "sendMessage">,
	share: CloudShareSend,
	deps: Pick<CloudUploadDeps, "readBytes" | "sha256">,
	memo: ShareSendMemo = {},
): Promise<void> {
	const text = share.text.trim();
	if (share.files.length && share.maxBytes === undefined) throw new AoError("CLOUD_ATTACHMENTS_UNAVAILABLE", "This organization's plan doesn't take attachments.");
	if (share.files.length > MAX_CLOUD_ATTACHMENTS) throw new AoError("CLOUD_ATTACHMENTS_TOO_MANY", `A message can carry up to ${MAX_CLOUD_ATTACHMENTS} files.`);
	if (!memo.attachmentIds) {
		const uploadedIds: string[] = [];
		for (const file of share.files) {
			const uploaded = await uploadCloudSource(client, { orgId: share.orgId, sessionId: share.sessionId }, uploadSource(file, deps.readBytes), share.maxBytes!, deps.sha256);
			uploadedIds.push(uploaded.id);
		}
		memo.attachmentIds = uploadedIds;
	}
	const attachmentIds = memo.attachmentIds;
	if (!text && !attachmentIds.length) return;
	await client.sendMessage(share.orgId, share.sessionId, { text, ...(attachmentIds.length ? { attachmentIds } : {}) }, share.clientMessageId);
}

/**
 * A Cloud session's newest reply, read the way its chat reads the latest
 * events: the newest page, or the whole history from a control plane that
 * can't read back.
 */
export async function cloudLastReply(client: Pick<CloudClient, "listChatEvents" | "getChatBranches">, orgId: string, session: CloudSession): Promise<string> {
	const read = await readCloudChatEvents(client, orgId, session.id, []);
	const hiddenTurnIds = await hiddenCloudTurns(client, orgId, session.id, read.events);
	return lastReplyMarkdown(cloudConversationSnapshot(session, read.events, { hiddenTurnIds }).items);
}
