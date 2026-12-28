import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, lstatSync, openSync } from "node:fs";
import path from "node:path";
import type { RelaunchMarker } from "./update-relaunch-flag";

export function getAppImageInstallBlocker(image: string | undefined): string | undefined {
	if (image === undefined) return undefined;
	const blocker = "Orchestrator can't replace its AppImage. Check that the file exists and you can write to it and its folder, then reopen it and try again.";
	try {
		if (!path.isAbsolute(image) || !lstatSync(image).isFile()) return blocker;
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
remaining=30
while kill -0 "$3" 2>/dev/null; do
	[ "$remaining" -gt 0 ] || exit 0
	remaining=$((remaining - 1))
	/bin/sleep 1
done
wait_for_window "$1" "$2" "$5"
if [ "$4" -ef /proc/self/fd/3 ]; then
	APPIMAGE_SILENT_INSTALL=true /proc/self/fd/3 &
	wait_for_window "$1" "$2" "$5"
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
	fromPID = process.pid,
	delaySeconds = 12,
) {
	try {
		const fd = openSync(image, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const watcher = spawn("/bin/sh", [
				"-c", watchRelaunch, "ao-update", marker.file, marker.contents, String(fromPID), image, String(delaySeconds),
			], { detached: true, cwd: "/", stdio: ["ignore", "ignore", "ignore", fd] });
			watcher.on("error", (error) => console.warn("Could not verify the AppImage restart", error));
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
