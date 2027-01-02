import { Archive, ChartBar, Code2, Database, File, FileCode2, FileText, Image, Music, Presentation, Table2, Video, type AppIcon } from "@/components/app-icons";
import type { TFunction } from "i18next";
import type { ArtifactKind } from "../types/workspace";
import { artifactFileType } from "../lib/artifacts";
import { artifactExtensionWord, type ArtifactFileType } from "../../../../packages/shared/artifacts/artifact-names";

// Not a globe for pages: that marks a published artifact beside its time.
const ICONS: Record<ArtifactFileType, AppIcon> = {
	slide: Presentation,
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

/** The word for what an artifact is, shown beside its name: "Image", "Slide", or "ICNS" for a type without one. */
export function artifactTypeLabel(t: TFunction, artifact: { kind: ArtifactKind; path: string }): string {
	const type = artifactFileType(artifact);
	if (type !== "file") return t(`artifacts.fileType.${type}`);
	return artifactExtensionWord(artifact.path) ?? t("artifacts.fileType.file");
}
