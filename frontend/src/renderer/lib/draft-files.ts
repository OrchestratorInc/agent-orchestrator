import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { readAttachmentNames } from "./chat-attachment-names";
import { readBlobAsBase64, type OutgoingAttachment } from "./attachment-uploads";
import { attachmentName, attachmentURL, proseBesideImages, removeInlineImagePath, splitInlineImagePaths, stagedAttachmentParts } from "../components/chat/messageAttachments";

/**
 * Stands in for a session id in the attachment routes: files attached to a new
 * task wait here until it is sent, whatever project or worktree it ends up with
 * (attachmentstore.DraftFilesID). Starting the task copies in those its brief names.
 */
export const DRAFT_FILES_ID = "draft-files";

/**
 * A brief with its draft files read back, for a task on a machine that cannot
 * reach this daemon's files: the text no longer names them and they travel along.
 */
export async function briefWithDraftFiles(text: string, assetBaseUrl: string): Promise<{ text: string; files: OutgoingAttachment[] }> {
	const { body, attachments } = stagedAttachmentParts(text);
	const names = readAttachmentNames();
	const files = await Promise.all(attachments.map(async (path) => {
		// raw: a Markdown file is otherwise served rendered as HTML.
		const response = await fetch(`${attachmentURL(assetBaseUrl, DRAFT_FILES_ID, path)}?raw=true`);
		if (!response.ok) throw new AoError("DRAFT_FILE_UNREADABLE", "Could not read draft file");
		const file = await response.blob();
		return { mimeType: file.type.split(";")[0] || "application/octet-stream", data: await readBlobAsBase64(file), name: names[path] ?? attachmentName(path), file };
	}));
	const inline = splitInlineImagePaths(body, (path) => attachments.includes(path)).flatMap(({ path }) => path ?? []);
	return { text: inline.reduce(removeInlineImagePath, proseBesideImages(body, attachments)), files };
}
