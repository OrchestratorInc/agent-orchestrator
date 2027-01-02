import { fileMediaKind, isDelimitedTextPath, isMermaidPath, isRasterImagePath, isSvgPath } from "../files/file-formats";

/** An artifact's file name as a person would say it: `year-review.slides.html` is "Year review". */
export function artifactTitle(name: string): string {
	const file = name.split("/").pop() || name;
	const title = file.replace(/\.[a-z0-9]+$/i, "").replace(/\.slides$/i, "").replace(/[-_\s]+/g, " ").trim();
	if (!title) return name;
	return title === title.toLowerCase() ? title.charAt(0).toUpperCase() + title.slice(1) : title;
}

export function isSlideDeckPath(path: string): boolean {
	return /\.slides\.html?$/i.test(path);
}

export function isSheetPath(path: string): boolean {
	return /\.sheet\.html?$/i.test(path);
}

export function isBoardPath(path: string): boolean {
	return /\.board\.html?$/i.test(path);
}

/** Published links have no viewer for these yet, so they are not published. */
export function isSlidesOrSheet(path: string): boolean {
	return isSlideDeckPath(path) || isSheetPath(path) || isBoardPath(path);
}

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|sql|css|scss|diff|patch)$/i;
const DATA = /\.(?:json|jsonl|ya?ml|toml|ini|conf|xml|env)$/i;
const SPREADSHEET = /\.(?:xlsx?|ods|numbers)$/i;
const SLIDES = /\.(?:pptx?|key|odp|slides\.html?)$/i;
const ARCHIVE = /\.(?:zip|tar|t?gz|bz2|xz|7z|rar)$/i;

export type ArtifactFileType = "slide" | "page" | "document" | "image" | "video" | "audio" | "diagram" | "spreadsheet" | "archive" | "data" | "code" | "pdf" | "file";

/** What an artifact is: pages and Markdown from the file's kind, everything else from its extension. */
export function artifactFileType({ kind, path }: { kind: "html" | "markdown" | "file"; path: string }): ArtifactFileType {
	if (SLIDES.test(path)) return "slide";
	if (kind === "html" || /\.html?$/i.test(path)) return "page";
	if (kind === "markdown" || /\.(?:md|markdown)$/i.test(path)) return "document";
	if (isRasterImagePath(path) || isSvgPath(path)) return "image";
	const media = fileMediaKind(path);
	if (media === "video") return "video";
	if (media === "audio") return "audio";
	if (media === "pdf") return "pdf";
	if (isMermaidPath(path)) return "diagram";
	if (isDelimitedTextPath(path) || SPREADSHEET.test(path)) return "spreadsheet";
	if (ARCHIVE.test(path)) return "archive";
	if (DATA.test(path)) return "data";
	if (CODE.test(path)) return "code";
	return "file";
}

/** The extension in capitals, which names a type that has no word: "ICNS". */
export function artifactExtensionWord(path: string): string | undefined {
	return /\.([a-z0-9]{1,8})$/i.exec(path)?.[1]?.toUpperCase();
}
