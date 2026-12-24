import { execFile } from "node:child_process";
import { promisify } from "node:util";

const WATCHER = "org.kde.StatusNotifierWatcher";

/** GNOME has no tray without an extension. Tiling compositors ignore minimize, so only GNOME can use it as the fallback. */
export function canMinimizeInsteadOfTray(env: NodeJS.ProcessEnv): boolean {
	return /gnome/i.test(env.XDG_CURRENT_DESKTOP ?? "");
}

export async function hasLinuxTrayHost(): Promise<boolean> {
	try {
		const { stdout } = await promisify(execFile)(
			"gdbus",
			["call", "--session", "--dest", WATCHER, "--object-path", "/StatusNotifierWatcher", "--method", "org.freedesktop.DBus.Properties.Get", WATCHER, "IsStatusNotifierHostRegistered"],
			{ timeout: 1_500 },
		);
		return stdout.trim() === "(<true>,)";
	} catch {
		return false;
	}
}

export function createLinuxTrayCloseGate(deps: {
	hasTrayHost: () => Promise<boolean>;
	close: () => void;
	minimize: () => void;
}) {
	let pending: object | null = null;
	let confirmed = false;

	return {
		/** True when the caller must prevent this close; the gate then closes or minimizes the window itself. */
		intercept(): boolean {
			if (confirmed) return false;
			if (pending) return true;
			const attempt = {};
			pending = attempt;
			void deps.hasTrayHost().then((hasHost) => {
				if (pending !== attempt) return;
				pending = null;
				if (hasHost) {
					confirmed = true;
					deps.close();
				} else {
					deps.minimize();
				}
			});
			return true;
		},
		reset(): void {
			pending = null;
			confirmed = false;
		},
	};
}
