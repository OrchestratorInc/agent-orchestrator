import type { ArtifactCommentsPickKind } from "../../../shared/artifact-comments";

/**
 * How a published file takes comments: on elements of a Markdown or HTML
 * page and on lines of a text or table page (the bridge in the frame picks),
 * or on a point, rectangle or moment of an image or video (the app picks).
 */
export type ArtifactCommentsKind = ArtifactCommentsPickKind | "image" | "video";

// The share host's rendering (control plane shareRenderOf): images and
// videos are served as uploaded; audio, PDF and Mermaid take no comments;
// any other file is a text or table page.
const IMAGE_FILE = /\.(apng|avif|bmp|gif|ico|jpe?g|jfif|png|webp|svg)$/i;
const VIDEO_FILE = /\.(m4v|mov|mp4|ogv|webm|avi|mkv)$/i;
const NO_COMMENTS_FILE = /\.(aac|flac|m4a|mp3|oga|ogg|opus|wav|pdf|mmd|mermaid)$/i;

export function artifactCommentsKind(path: string): ArtifactCommentsKind | null {
	if (/\.(md|markdown)$/i.test(path)) return "markdown";
	if (/\.html?$/i.test(path)) return "html";
	if (IMAGE_FILE.test(path)) return "image";
	if (VIDEO_FILE.test(path)) return "video";
	if (NO_COMMENTS_FILE.test(path)) return null;
	return "text";
}

/** Whether comment mode picks something here; elsewhere selecting text or lines needs no mode. */
export function localCommentsPickable(path: string): boolean {
	const kind = artifactCommentsKind(path);
	return kind === "markdown" || kind === "html" || kind === "image" || kind === "video" || /\.(csv|tsv)$/i.test(path);
}
