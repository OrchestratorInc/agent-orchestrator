// AO-owned prompt suffixes, not general markdown. Desktop chat, spawn, older
// image-only prompts and earlier mobile builds each shipped their own wording;
// durable history keeps all of them, so the transcript must accept every form.
// Mirrors frontend/src/renderer/components/chat/messageAttachments.ts.
const ATTACHMENT_REFERENCE_BLOCK =
	/(?:^|\n\n)(?:Attached files \(read these files in the workspace(?: for context)?\)|Attached images \(read these files in the workspace for visual context\)|Attached files are available in the worktree):\n((?:- [^\n]+(?:\n|$))+)$/;
const REFERENCE_BLOCKS_PER_MESSAGE = 2;
const STAGED_ATTACHMENT_PATH = /^\.ao\/attachments\/(?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const IMAGE_ATTACHMENT_PATH = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

export function stagedAttachmentParts(text: string): { body: string; attachments: string[] } {
	const { body, attachments } = editableMessageText(text);
	return attachments.length ? { body: labelInlineImages(body, attachments), attachments } : { body, attachments };
}

/**
 * The prompt as the person wrote it, split from AO's staged-path block. An edit
 * changes only the body; `withEditedBody` puts the same files back.
 */
export function editableMessageText(text: string): { body: string; attachments: string[] } {
	let body = text;
	let attachments: string[] = [];
	for (let block = 0; block < REFERENCE_BLOCKS_PER_MESSAGE; block++) {
		const match = ATTACHMENT_REFERENCE_BLOCK.exec(body);
		if (!match?.[1]) break;
		const paths = match[1].trimEnd().split("\n").map((line) => line.slice(2));
		// Only reinterpret paths AO itself stages: prose quoting the same wording about
		// docs/screenshot.png must stay readable text.
		if (paths.some((path) => !STAGED_ATTACHMENT_PATH.test(path))) break;
		attachments = [...paths, ...attachments];
		body = body.slice(0, match.index);
	}
	return { body, attachments };
}

export function withEditedBody(body: string, attachments: string[]): string {
	return attachments.length ? withAttachmentReferences(body, attachments) : body.trimEnd();
}

// Desktop's composer writes an inline image chip as its staged path. Every
// caller here only displays the body, so those paths read as `[Image N]`,
// numbered like the image tiles. Mirrors desktop's labelInlineImages.
const INLINE_IMAGE_PATH = /(?<!\/)\.ao\/attachments\/(?:attachment|image)-[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g|gif|webp|bmp)(?![A-Za-z0-9_-])/gi;

function labelInlineImages(body: string, attachments: string[]): string {
	const images = attachments.filter(isImageAttachment);
	if (images.length === 0) return body;
	return body.replace(INLINE_IMAGE_PATH, (path) => images.includes(path) ? `[Image ${images.indexOf(path) + 1}]` : path);
}

/** Appends staged paths using desktop's wording, so either surface renders them. */
export function withAttachmentReferences(text: string, paths: string[]): string {
	if (paths.length === 0) return text;
	const body = text.trim();
	return `${body}${body ? "\n\n" : ""}Attached files (read these files in the workspace):\n${paths.map((path) => `- ${path}`).join("\n")}`;
}

export type AttachmentImageSource = { uri: string; headers: Record<string, string> };

/**
 * Whether two sources are the same image load. A recorded failure only sticks to
 * the load that failed: a new address (endpoint race) or a rotated password is a
 * fresh attempt. Compared by value so the credential never becomes a React key.
 */
export function isSameAttachmentLoad(a: AttachmentImageSource | undefined, b: AttachmentImageSource): boolean {
	return a !== undefined && a.uri === b.uri && a.headers.Authorization === b.headers.Authorization;
}

const ATTACHMENT_THUMBNAIL_EDGE = 1024;

/** The tile's scaled copy; a daemon without thumbnails ignores the parameter and sends the photo. */
export function attachmentThumbnailSource(source: AttachmentImageSource): AttachmentImageSource {
	return { ...source, uri: `${source.uri}${source.uri.includes("?") ? "&" : "?"}thumb=${ATTACHMENT_THUMBNAIL_EDGE}` };
}

/** Image tiles stay compact so a message still reads as a message; a lone image gets more room. */
export function attachmentTileSize(imageCount: number): number {
	return imageCount > 1 ? 104 : 160;
}

export function isImageAttachment(path: string): boolean {
	return IMAGE_ATTACHMENT_PATH.test(path);
}

export function attachmentName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}
