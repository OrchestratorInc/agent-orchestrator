import { stageConversationAttachments, sendConversationMessage } from "../chat/api";
import type { ChatImage } from "../chat/types";
import { withAttachmentReferences } from "../chat/messageAttachments";
import type { ServerConfig } from "../config";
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
 * Sends a share into a running chat the way its own composer does: every file
 * is staged in the workspace and named in the message, and images also travel
 * inline when the harness can see them. A worker mid-turn queues it.
 */
export async function sendShare(cfg: ServerConfig, share: ShareSend): Promise<void> {
	const files: ChatImage[] = await Promise.all(share.files.map(async (file) => ({ mimeType: file.mimeType, data: await file.readData() })));
	let text = share.text.trim();
	if (files.length) {
		const paths = await stageConversationAttachments(cfg, share.sessionId, files);
		text = withAttachmentReferences(text, paths);
	}
	const attachments = inlineImages(files, share.takesImages);
	await sendConversationMessage(cfg, share.sessionId, {
		text,
		clientMessageId: share.clientMessageId,
		...(attachments ? { attachments } : {}),
	});
}
