import { stageConversationAttachments, sendConversationMessage } from "../chat/api";
import type { ChatImage } from "../chat/types";
import { withAttachmentReferences } from "../chat/messageAttachments";
import type { ServerConfig } from "../config";
import { sniffImageMimeType } from "../imageMime";
import type { PickedSpawnAttachment } from "../spawn-attachments";
import { inlineImages } from "./shareTargets";

export type ShareSend = {
	sessionId: string;
	text: string;
	files: readonly PickedSpawnAttachment[];
	/** The harness reads images itself (the conversation's "images" capability). */
	takesImages: boolean;
	clientMessageId: string;
};

/**
 * What a send already did, kept across a retry of the same message: the daemon
 * matches a retry by its id, and only the same staged paths make the same message.
 */
export type ShareSendMemo = { paths?: string[]; attachmentIds?: string[] };

/**
 * Sends a share into a running chat the way its own composer does: every file
 * is staged in the workspace and named in the message, and images also travel
 * inline when the harness can see them. A worker mid-turn queues it.
 */
export async function sendShare(cfg: ServerConfig, share: ShareSend, memo: ShareSendMemo = {}, onStaged?: (paths: string[]) => Promise<void>): Promise<void> {
	// Typed by the bytes, as the composer does: a picker can label a re-encoded JPEG by its source's type.
	const files: ChatImage[] = await Promise.all(share.files.map(async (file) => {
		const data = await file.readData();
		const sniffed = file.mimeType.startsWith("image/") ? sniffImageMimeType(data) : undefined;
		return { mimeType: sniffed ?? file.mimeType, data };
	}));
	let text = share.text.trim();
	if (files.length) {
		if (!memo.paths) {
			memo.paths = await stageConversationAttachments(cfg, share.sessionId, files);
			await onStaged?.(memo.paths);
		}
		text = withAttachmentReferences(text, memo.paths);
	}
	const attachments = inlineImages(files, share.takesImages);
	await sendConversationMessage(cfg, share.sessionId, {
		text,
		clientMessageId: share.clientMessageId,
		...(attachments ? { attachments } : {}),
	});
}
