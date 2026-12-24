import type { components } from "../../api/schema";

export type MoveLocalFile = components["schemas"]["ControllersMoveLocalFile"];
export type MoveLocalFileLimits = components["schemas"]["ControllersMoveLocalFileLimits"];

/** A file from outside the worktree the person chose to copy. */
export interface MoveLocalFileChoice {
	path: string;
	displayPath: string;
	artifactPath: string;
	size: number;
}

/** The most AO Cloud takes as a session's prompt, in UTF-8 bytes. */
const CLOUD_PROMPT_MAX_BYTES = 65_536;

const ARTIFACTS_DIR = "$AO_SESSION_ARTIFACTS_DIR";

/** Whether a file can be copied at all: not a secret, not too large, and with a name Cloud stores. */
export function localFileCopyable(file: MoveLocalFile): boolean {
	return !file.excluded && file.artifactPath !== "";
}

/** The files ticked before the person changes anything: every copyable one, in order, while they fit the limits. */
export function defaultLocalFileSelection(files: readonly MoveLocalFile[], limits: MoveLocalFileLimits): Set<string> {
	const selected = new Set<string>();
	let bytes = 0;
	for (const file of files) {
		if (!localFileCopyable(file) || selected.size >= limits.files || bytes + file.size > limits.totalBytes) continue;
		selected.add(file.path);
		bytes += file.size;
	}
	return selected;
}

/** How many copyable files are chosen, and their size. */
export function localFileSelectionTotals(files: readonly MoveLocalFile[], selected: ReadonlySet<string>): { count: number; bytes: number } {
	let count = 0;
	let bytes = 0;
	for (const file of files) {
		if (!selected.has(file.path) || !localFileCopyable(file)) continue;
		count++;
		bytes += file.size;
	}
	return { count, bytes };
}

export function localFileFits(file: MoveLocalFile, totals: { count: number; bytes: number }, limits: MoveLocalFileLimits): boolean {
	return totals.count < limits.files && totals.bytes + file.size <= limits.totalBytes;
}

export function chosenLocalFiles(files: readonly MoveLocalFile[], selected: ReadonlySet<string>): MoveLocalFileChoice[] {
	return files
		.filter((file) => selected.has(file.path) && localFileCopyable(file))
		.map(({ path, displayPath, artifactPath, size }) => ({ path, displayPath, artifactPath, size }));
}

function utf8Bytes(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

/**
 * The handoff note with what the Cloud agent needs to keep working on the
 * copied files: where each original path is now. Lines that would take the
 * prompt past Cloud's limit are summed up in one.
 */
export function withLocalFilesNote(note: string, copied: readonly Pick<MoveLocalFileChoice, "displayPath" | "artifactPath">[]): string {
	if (copied.length === 0) return note;
	const header =
		`\n\nFiles from outside the repository: this move copied ${copied.length === 1 ? "this file" : `these ${copied.length} files`} from the user's computer into this session's artifact folder (${ARTIFACTS_DIR}), where the user also sees ${copied.length === 1 ? "it" : "them"} as artifacts. ` +
		"The original paths do not exist here: read and edit the copies instead, wherever the conversation names an original. " +
		"Paths under the user's home folder (~) appear in the conversation as /ao-moved/home/. Changes are not copied back to the user's computer.";
	let text = note + header;
	let shown = 0;
	for (const file of copied) {
		const line = `\n- ${file.displayPath} -> ${ARTIFACTS_DIR}/${file.artifactPath}`;
		const rest = copied.length - shown - 1;
		const tail = rest > 0 ? `\n- and ${rest} more in ${ARTIFACTS_DIR}/local-files/` : "";
		if (utf8Bytes(text + line + tail) > CLOUD_PROMPT_MAX_BYTES) break;
		text += line;
		shown++;
	}
	if (shown < copied.length) {
		const tail = `\n- and ${copied.length - shown} more in ${ARTIFACTS_DIR}/local-files/`;
		if (utf8Bytes(text + tail) <= CLOUD_PROMPT_MAX_BYTES) text += tail;
	}
	return utf8Bytes(text) <= CLOUD_PROMPT_MAX_BYTES ? text : note;
}
