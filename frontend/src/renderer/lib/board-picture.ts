import { artifactContentUrl } from "./artifact-content-url";

const MAX_SIDE = 1600;

/** A picture as the board's file keeps it, no larger than a board needs, with its size in pixels. */
export async function readPicture(file: Blob): Promise<{ src: string; w: number; h: number }> {
	const bitmap = await createImageBitmap(file);
	const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(bitmap.width * scale));
	canvas.height = Math.max(1, Math.round(bitmap.height * scale));
	canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	bitmap.close();
	return { src: canvas.toDataURL("image/webp", 0.85), w: canvas.width, h: canvas.height };
}

/** Whether the picture is in the board's file itself. */
export const isOwnPicture = (src: string) => /^data:image\//i.test(src);

/** Where a picture is read from: the file itself, or one beside it. Never the network. */
export function pictureUrl(src: string, board: { sessionId: string; path: string; rawUrl?: string }): string | undefined {
	if (isOwnPicture(src)) return src;
	if (/^[a-z][a-z0-9+.-]*:|^\/|\\/i.test(src)) return undefined;
	const folder = board.path.includes("/") ? board.path.slice(0, board.path.lastIndexOf("/") + 1) : "";
	let path: string;
	try {
		path = decodeURIComponent(src.replace(/^\.\//, ""));
	} catch {
		return undefined;
	}
	const own = artifactContentUrl(board.sessionId, board.path, board.rawUrl);
	const url = artifactContentUrl(board.sessionId, folder + path, board.rawUrl);
	return url === own ? undefined : url;
}
