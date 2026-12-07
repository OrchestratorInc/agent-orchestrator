import type { FileMediaKind } from "../../../packages/shared/files/file-formats";

/** Custom Electron protocol for streaming user-opened local media files (desktop-only, token-gated). */
export const LOCAL_FILE_SCHEME = "ao-local-file";
export const LOCAL_FILE_HOST = "media";

export type LocalFileRoot = "workspace" | "artifact";

export type LocalFileInspectInput = {
	sessionId: string;
	path: string;
	/** Root for relative paths; defaults to the session workspace. */
	root?: LocalFileRoot;
};

export type LocalFileInspectResult =
	| {
		kind: "media";
		path: string;
		mediaKind: FileMediaKind;
		mediaUrl: string;
		size: number;
		mtimeMs: number;
	}
	| {
		kind: "text";
		path: string;
		content: string;
		size: number;
		mtimeMs: number;
		truncated: boolean;
	}
	| {
		kind: "binary";
		path: string;
		size: number;
		mtimeMs: number;
	}
	| {
		kind: "directory";
		path: string;
	};

export type OpenDefaultAppInput = {
	sessionId: string;
	path: string;
	/** Root for relative paths; defaults to the session workspace. */
	root?: LocalFileRoot;
};

export type OpenDefaultAppResult =
	| { outcome: "opened" }
	| { outcome: "revealed"; reason: "executable" };

/**
 * Common non-text, non-previewable binary extensions that Orchestrator cannot
 * render in-app. Clicking a chat link to one of these (even inside a workspace)
 * hands off directly to the OS default app instead of opening a dead binary tab.
 */
const UNPREVIEWABLE_BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
	// Office / documents
	".doc", ".docx", ".dotx", ".xls", ".xlsx", ".xlsm", ".xlsb", ".ppt", ".pptx", ".ppsx",
	".odt", ".ods", ".odp", ".odg", ".rtf", ".pages", ".numbers", ".key", ".epub", ".mobi",
	// Design / creative / 3D
	".fig", ".sketch", ".psd", ".psb", ".ai", ".xd", ".indd", ".afdesign", ".afphoto", ".afpub",
	".blend", ".c4d", ".fbx", ".glb", ".gltf", ".stl", ".3mf", ".usdz",
	// Unpreviewed raster / raw / HDR images
	".heic", ".heif", ".tif", ".tiff", ".raw", ".cr2", ".cr3", ".nef", ".arw", ".dng", ".exr", ".hdr", ".icns",
	// Archives / disk images / packages
	".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".cab",
	".dmg", ".pkg", ".mpkg", ".iso", ".img", ".deb", ".rpm", ".appimage", ".apk", ".ipa", ".whl", ".jar",
	// Databases / binary data
	".sqlite", ".sqlite3", ".db", ".duckdb", ".parquet", ".arrow", ".feather", ".avro", ".orc",
	".pickle", ".pkl", ".pt", ".pth", ".onnx", ".safetensors", ".gguf", ".bin", ".dat", ".wasm",
	// Fonts
	".ttf", ".otf", ".woff", ".woff2", ".eot",
	// Executables / bundles / installers
	".app", ".exe", ".msi", ".msp", ".dll", ".dylib", ".so", ".command", ".workflow", ".action",
]);

/** Whether a path's extension is a known binary format that Orchestrator does not preview in-app. */
export function isUnpreviewableBinaryPath(filePath: string): boolean {
	const name = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1);
	const dot = name.lastIndexOf(".");
	return dot > 0 && UNPREVIEWABLE_BINARY_EXTENSIONS.has(name.slice(dot).toLowerCase());
}
