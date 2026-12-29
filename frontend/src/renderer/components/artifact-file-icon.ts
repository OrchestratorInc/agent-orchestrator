import { Archive, ChartBar, Code2, Database, File, FileCode2, FileText, Image, Music, Presentation, Table2, Video, type AppIcon } from "@/components/app-icons";
import type { TFunction } from "i18next";
import type { ArtifactKind } from "../types/workspace";
import { isDelimitedTextPath } from "../lib/delimited-text";
import { fileMediaKind } from "../lib/file-media";
import { isMermaidPath, isRasterImagePath, isSvgPath } from "../lib/image-files";
import { isMarkdownPreviewPath } from "../lib/markdown-frontmatter";

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|sql|css|scss|diff|patch)$/i;
const DATA = /\.(?:json|jsonl|ya?ml|toml|ini|conf|xml|env)$/i;
const SPREADSHEET = /\.(?:xlsx?|ods|numbers)$/i;
const SLIDES = /\.(?:pptx?|key|odp|slides\.html?)$/i;
const ARCHIVE = /\.(?:zip|tar|t?gz|bz2|xz|7z|rar)$/i;

export type ArtifactFileType = "slides" | "page" | "document" | "image" | "video" | "audio" | "diagram" | "spreadsheet" | "archive" | "data" | "code" | "pdf" | "file";

/** What an artifact is: pages and Markdown from the file's kind, everything else from its extension. */
export function artifactFileType({ kind, path }: { kind: ArtifactKind; path: string }): ArtifactFileType {
	if (SLIDES.test(path)) return "slides";
	if (kind === "html" || /\.html?$/i.test(path)) return "page";
	if (kind === "markdown" || isMarkdownPreviewPath(path)) return "document";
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

// Not a globe for pages: that marks a published artifact beside its time.
const ICONS: Record<ArtifactFileType, AppIcon> = {
	slides: Presentation,
	page: FileCode2,
	document: FileText,
	image: Image,
	video: Video,
	audio: Music,
	diagram: ChartBar,
	spreadsheet: Table2,
	archive: Archive,
	data: Database,
	code: Code2,
	pdf: File,
	file: File,
};

/**
 * The icon that names an artifact's file type wherever artifacts are listed:
 * the Summary list, the Artifacts page and gallery cards. PDFs and unknown
 * files share the plain file icon.
 */
export function artifactFileIcon(artifact: { kind: ArtifactKind; path: string }): AppIcon {
	return ICONS[artifactFileType(artifact)];
}

/** The word for what an artifact is, shown beside its name: "Image", "Slides", or "ICNS" for a type without one. */
export function artifactTypeLabel(t: TFunction, artifact: { kind: ArtifactKind; path: string }): string {
	const type = artifactFileType(artifact);
	if (type !== "file") return t(`artifacts.fileType.${type}`);
	const extension = /\.([a-z0-9]{1,8})$/i.exec(artifact.path)?.[1];
	return extension ? extension.toUpperCase() : t("artifacts.fileType.file");
}
