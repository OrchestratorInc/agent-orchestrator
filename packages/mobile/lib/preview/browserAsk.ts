// Named and static: a dynamic import of react-native reads every lazy export,
// and PushNotificationIOS throws when read (found live saving a download).
import { Platform, Share } from "react-native";
import type { BrowserCommand, BrowserDialog, BrowserDownload, BrowserPickedFile } from "../browserTransport";

/**
 * What the phone answers when the page asks something, and how it picks and
 * saves files. The sheets themselves are per platform (BrowserAsk).
 */

type AuthDialog = Extract<BrowserDialog, { kind: "auth" }>;
type SelectDialog = Extract<BrowserDialog, { kind: "select" }>;
type FileChooserDialog = Extract<BrowserDialog, { kind: "filechooser" }>;

export function answerDialog(accept: boolean, promptText?: string): BrowserCommand {
	return { type: "dialog", payload: promptText === undefined ? { accept } : { accept, promptText } };
}

/** Sent straight to the host: neither this nor its caller keeps or logs it. */
export function answerAuth(dialog: AuthDialog, credentials: { username: string; password: string } | null): BrowserCommand {
	return credentials
		? { type: "auth", payload: { origin: dialog.origin, username: credentials.username, password: credentials.password } }
		: { type: "auth", payload: { origin: dialog.origin, cancel: true } };
}

/** Null for an option the page doesn't offer, or has disabled. */
export function answerSelect(dialog: SelectDialog, index: number): BrowserCommand | null {
	const option = dialog.options[index];
	if (!Number.isInteger(index) || !option || option.disabled) return null;
	return { type: "select", payload: { id: dialog.id, index, ...(dialog.ctx !== undefined ? { ctx: dialog.ctx } : {}) } };
}

function hostOf(origin: string): string {
	try {
		return new URL(origin).host || origin;
	} catch {
		return origin;
	}
}

export function askTitle(dialog: BrowserDialog): string {
	switch (dialog.kind) {
		case "alert": return "The page says";
		case "confirm": return "The page asks";
		case "prompt": return "The page asks";
		case "beforeunload": return "Leave this page?";
		case "auth": return `Sign in to ${hostOf(dialog.origin).slice(0, 200)}`;
		case "select": return "Choose an option";
		case "filechooser": return dialog.multiple ? "The page asks for files" : "The page asks for a file";
	}
}

export function authMessage(dialog: AuthDialog): string {
	const lines = [dialog.failed ? "That username or password didn't work." : "", dialog.realm ? `The site says: ${dialog.realm}` : ""];
	return lines.filter(Boolean).join("\n");
}

export function downloadLabel(download: BrowserDownload): string {
	if (!download.size) return download.name;
	const units = ["B", "KB", "MB", "GB"];
	let size = download.size;
	let unit = 0;
	while (size >= 1024 && unit < units.length - 1) {
		size /= 1024;
		unit++;
	}
	return `${download.name} · ${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`;
}

const EXTENSION_TYPES: Record<string, string> = {
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic",
	".mp4": "video/mp4", ".mov": "video/quicktime", ".pdf": "application/pdf", ".csv": "text/csv", ".txt": "text/plain",
	".json": "application/json", ".zip": "application/zip", ".doc": "application/msword",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export type PickerOptions = { photos: boolean; mediaTypes: Array<"images" | "videos">; documentTypes: string | string[] };

/** The phone's pickers for the page's `accept`: Photos only when it takes images or video. */
export function pickerFor(accept: string): PickerOptions {
	const parts = accept.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
	const any: PickerOptions = { photos: true, mediaTypes: ["images", "videos"], documentTypes: "*/*" };
	// Anything goes, or a type the phone can't name: no filter is better than
	// one that hides a file the page takes.
	if (!parts.length || parts.includes("*/*")) return any;
	const mapped = parts.map((part) => (part.startsWith(".") ? EXTENSION_TYPES[part] : part));
	if (mapped.some((type) => !type)) return any;
	const types = mapped as string[];
	const mediaTypes: Array<"images" | "videos"> = [];
	if (types.some((type) => type.startsWith("image/"))) mediaTypes.push("images");
	if (types.some((type) => type.startsWith("video/"))) mediaTypes.push("videos");
	return { photos: mediaTypes.length > 0, mediaTypes, documentTypes: [...new Set(types)] };
}

type PickedAsset = { uri: string; fileName?: string | null; name?: string; mimeType?: string | null };
export type Pickers = {
	launchImageLibraryAsync(options: Record<string, unknown>): Promise<{ canceled: boolean; assets: PickedAsset[] | null }>;
	getDocumentAsync(options: Record<string, unknown>): Promise<{ canceled: boolean; assets: PickedAsset[] | null }>;
};

async function loadPickers(): Promise<Pickers> {
	const [ImagePicker, DocumentPicker] = await Promise.all([import("expo-image-picker"), import("expo-document-picker")]);
	return {
		launchImageLibraryAsync: (options) => ImagePicker.launchImageLibraryAsync(options) as ReturnType<Pickers["launchImageLibraryAsync"]>,
		getDocumentAsync: (options) => DocumentPicker.getDocumentAsync(options) as ReturnType<Pickers["getDocumentAsync"]>,
	};
}

/** The files the person picked, or none if they cancelled. */
export async function pickFiles(source: "photos" | "files", dialog: FileChooserDialog, pickers?: Pickers): Promise<BrowserPickedFile[]> {
	const use = pickers ?? await loadPickers();
	const options = pickerFor(dialog.accept);
	const result = source === "photos"
		? await use.launchImageLibraryAsync({ mediaTypes: options.mediaTypes, allowsMultipleSelection: dialog.multiple, quality: 1 })
		: await use.getDocumentAsync({ multiple: dialog.multiple, copyToCacheDirectory: true, type: options.documentTypes });
	if (result.canceled || !result.assets) return [];
	return result.assets.map((asset) => ({
		uri: asset.uri,
		name: safeName(asset.fileName ?? asset.name ?? asset.uri.split("/").pop() ?? "file"),
		...(asset.mimeType ? { type: asset.mimeType } : {}),
	}));
}

/** The page names the file: only its last part, with no way out of the folder. */
function safeName(name: string): string {
	const last = name.split(/[\\/]/).pop() ?? "";
	const clean = Array.from(last).filter((char) => char.charCodeAt(0) >= 0x20 && char !== "\u007f").join("").trim().replace(/^\.+/, "").trim();
	return clean.slice(0, 200) || "download";
}

/** A fetch with no new bytes for this long is given up on. */
export const DOWNLOAD_STALL_MS = 30_000;

/** What a fetch reports to its watchdog, and how the watchdog stops it. */
export type DownloadWatch = { onProgress(bytesWritten: number): void; signal: AbortSignal };

export type DownloadSaver = {
	/** Fetches the file into `folder` in the app's own cache; `size` is what arrived. */
	download(url: string, headers: Record<string, string>, name: string, folder: string, watch: DownloadWatch): Promise<{ uri: string; size: number }>;
	/** Hands it to the person: the Share sheet on iOS, a folder they pick on Android. */
	keep(uri: string, name: string): Promise<void>;
	/** Removes a save's cache folder, whatever became of it. */
	discard?(folder: string): void;
};

async function loadSaver(): Promise<DownloadSaver> {
	const { Directory, File, Paths } = await import("expo-file-system");
	return {
		async download(url, headers, name, folder, watch) {
			const directory = new Directory(Paths.cache, "browser-downloads", folder);
			directory.create({ intermediates: true, idempotent: true });
			const task = File.createDownloadTask(url, new File(directory, name), {
				headers,
				signal: watch.signal,
				onProgress: ({ bytesWritten }) => watch.onProgress(bytesWritten),
			});
			const file = await task.downloadAsync();
			if (!file) throw new TypeError("The download was paused");
			return { uri: file.uri, size: file.size ?? 0 };
		},
		async keep(uri, name) {
			if (Platform.OS === "ios") {
				await Share.share({ url: uri, title: name });
				return;
			}
			const folder = await Directory.pickDirectoryAsync();
			// Copied natively into the folder, which creates the file there under
			// the cached copy's name (the download's): reading it into JS first
			// could exhaust memory on a large file, and a document made in advance
			// can't be copied over.
			await new File(uri).copy(folder);
		},
		discard(folder) {
			try { new Directory(Paths.cache, "browser-downloads", folder).delete(); } catch { /* the cache is cleared in time anyway */ }
		},
	};
}

/** Fetches, stopping a fetch that brings no new bytes for DOWNLOAD_STALL_MS. */
async function fetchWatched(
	use: DownloadSaver, url: string, headers: Record<string, string>, name: string, folder: string, shownName: string,
): Promise<{ uri: string; size: number }> {
	const abort = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => abort.abort(), DOWNLOAD_STALL_MS);
	};
	let last = -1;
	arm();
	try {
		return await use.download(url, headers, name, folder, {
			signal: abort.signal,
			onProgress: (bytes) => { if (bytes > last) { last = bytes; arm(); } },
		});
	} catch (error) {
		if (abort.signal.aborted) throw new TypeError(`The download of ${shownName} stalled. Try again.`);
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/** Downloads being saved: a second Save of one would empty its cache file mid-copy. */
const saving = new Set<string>();
let saveCount = 0;

export async function saveDownload(
	download: BrowserDownload,
	request: (id: string) => Promise<{ url: string; headers: Record<string, string> }>,
	saver?: DownloadSaver,
): Promise<void> {
	// Held until this save is over, its fetch stopped included: until then a
	// second Save of the download is refused.
	if (saving.has(download.id)) throw new TypeError(`${download.name} is already being saved.`);
	saving.add(download.id);
	// Each save in a folder of its own, so no two ever share a file, and a
	// stopped fetch still writing its last bytes can't reach the next one.
	const folder = `${Date.now().toString(36)}-${++saveCount}`;
	let use: DownloadSaver | undefined;
	try {
		use = saver ?? await loadSaver();
		const name = safeName(download.name);
		const { url, headers } = await request(download.id);
		const file = await fetchWatched(use, url, headers, name, folder, download.name);
		// The host lists a download once it is complete, with its final size (an
		// empty file's is 0): a fetch of any other size is never handed over.
		if (file.size !== download.size) throw new TypeError(`The download of ${download.name} was incomplete.`);
		await use.keep(file.uri, name);
	} finally {
		use?.discard?.(folder);
		saving.delete(download.id);
	}
}
