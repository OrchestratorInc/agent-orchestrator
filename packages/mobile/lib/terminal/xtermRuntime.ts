import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import xtermAsset from "../../assets/generated/xterm.webjs";

let loaded: string | undefined;
let loading: Promise<string> | undefined;

/**
 * xterm.js, its addons and stylesheet, read from the asset the build ships (see
 * metro.config.js). Kept once read: it is a few hundred kilobytes, and a theme
 * change remounts the terminal, which should draw at once rather than wait on
 * the file again.
 */
export function loadXtermRuntime(): Promise<string> {
	if (loaded !== undefined) return Promise.resolve(loaded);
	loading ??= (async () => {
		try {
			const asset = Asset.fromModule(xtermAsset);
			await asset.downloadAsync();
			if (!asset.localUri) throw new Error("The terminal isn't available.");
			loaded = await new File(asset.localUri).text();
			return loaded;
		} finally {
			// A failed read is retried by the next caller rather than remembered.
			loading = undefined;
		}
	})();
	return loading;
}

/** The runtime if it has been read already, so a remount can render without waiting. */
export function loadedXtermRuntime(): string | undefined {
	return loaded;
}
