import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, lstatSync, openSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { isAppImageMountPath, systemToolEnv } from "./linux-url-handler";
import type { RelaunchMarker } from "./update-relaunch-flag";

export function getAppImageInstallBlocker(image: string | undefined): string | undefined {
	if (image === undefined) return undefined;
	const appDir = process.env.APPDIR;
	const extracted = appDir && path.basename(appDir).startsWith("appimage_extracted_") &&
		process.execPath.startsWith(appDir + path.sep);
	if (!isAppImageMountPath(process.execPath) && !extracted) {
		return "Orchestrator is running outside this AppImage. Open the Orchestrator AppImage directly to update it.";
	}
	const blocker = "Orchestrator can't replace its AppImage. Check that the file exists and you can write to it and its folder, then reopen it and try again.";
	try {
		if (!path.isAbsolute(image) || isAppImageMountPath(image) || !lstatSync(image).isFile()) return blocker;
		accessSync(image, constants.W_OK | constants.X_OK);
		accessSync(path.dirname(image), constants.W_OK | constants.X_OK);
		return undefined;
	} catch {
		return blocker;
	}
}

const watchRelaunch = `
wait_for_window() {
	/bin/sleep "$3"
	[ "$(/bin/cat "$1")" = "$2" ] || exit 0
}
read -r cancelled && exit 0
wait_for_window "$1" "$2" "$4"
if [ "$3" -ef /proc/self/fd/3 ]; then
	APPIMAGE_SILENT_INSTALL=true /proc/self/fd/3 &
	wait_for_window "$1" "$2" "$4"
fi
/bin/rm -f -- "$1"
message="Orchestrator didn't reopen after updating. Open the updated AppImage to continue."
/usr/bin/notify-send Orchestrator "$message" ||
	/usr/bin/zenity --warning --title=Orchestrator --text="$message" ||
	/usr/bin/kdialog --sorry "$message" ||
	/usr/bin/xmessage -center "$message"
`;

export function watchAppImageRelaunch(
	image: string,
	marker: RelaunchMarker,
	delaySeconds = 12,
) {
	try {
		const fd = openSync(image, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const watcher = spawn("/bin/sh", [
				"-c", watchRelaunch, "ao-update", marker.file, marker.contents, image, String(delaySeconds),
			], { detached: true, cwd: "/", env: systemToolEnv(process.env), stdio: ["pipe", "ignore", "ignore", fd] });
			watcher.on("error", (error) => console.warn("Could not verify the AppImage restart", error));
			if (watcher.stdin instanceof Socket) watcher.stdin.unref();
			watcher.unref();
			return watcher;
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		console.warn("Could not verify the AppImage restart", error);
		return undefined;
	}
}
