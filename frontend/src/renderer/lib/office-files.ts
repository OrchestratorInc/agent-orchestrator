export type OfficeKind = "docx" | "xlsx" | "pptx";

/**
 * An Office file the artifact viewer draws. Kept apart from fileMediaKind,
 * which the mobile app shares and which would make it offer a preview it
 * cannot draw.
 */
export function officeKind(path: string): OfficeKind | undefined {
	return /\.(docx|xlsx|pptx)$/i.exec(path)?.[1].toLowerCase() as OfficeKind | undefined;
}

/** The largest Office file read into memory for preview. */
export const MAX_OFFICE_BYTES = 100 * 1024 * 1024;
