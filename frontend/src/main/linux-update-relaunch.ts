import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, lstatSync, openSync, statSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { isAppImageMountPath, systemToolEnv } from "./linux-url-handler";
import type { AppLocale } from "../shared/ui-locale";
import { trayCatalogs, type TrayMessageKey } from "./tray-catalog.generated";
import type { RelaunchMarker } from "./update-relaunch-flag";

let messages = trayCatalogs.en;

export function setAppImageLocale(locale: AppLocale): void {
	messages = trayCatalogs[locale] ?? trayCatalogs.en;
}

export function appImageMessage(key: TrayMessageKey): string {
	return messages[key];
}

export function getAppImageInstallBlocker(image: string | undefined): string | undefined {
	if (image === undefined) return undefined;
	const appDir = process.env.APPDIR;
	const extracted = appDir && path.basename(appDir).startsWith("appimage_extracted_") &&
		process.execPath.startsWith(appDir + path.sep);
	if (!isAppImageMountPath(process.execPath) && !extracted) {
		return messages["settings.updates.appImage.direct"];
	}
	const blocker = messages["settings.updates.appImage.blocked"];
	try {
		if (!path.isAbsolute(image) || isAppImageMountPath(image)) return blocker;
		const file = lstatSync(image);
		if (!file.isFile()) return blocker;
		const directory = path.dirname(image);
		const parent = statSync(directory);
		const uid = process.geteuid?.();
		if ((parent.mode & 0o1000) && parent.uid !== uid && file.uid !== uid) return blocker;
		accessSync(image, constants.R_OK | constants.X_OK);
		accessSync(directory, constants.W_OK | constants.X_OK);
		return undefined;
	} catch {
		return blocker;
	}
}

const watchRelaunch = `
marker="$AO_RESTART_MARKER"
expected="$AO_RESTART_CONTENTS"
image="$AO_RESTART_IMAGE"
delay="$AO_RESTART_DELAY"
message="$AO_RESTART_MESSAGE"
checksum="$AO_RESTART_SHA512"
unset AO_RESTART_MARKER AO_RESTART_CONTENTS AO_RESTART_IMAGE AO_RESTART_DELAY AO_RESTART_MESSAGE AO_RESTART_SHA512
wait_for_window() {
	/bin/sleep "$delay"
	[ "$(/bin/cat -- "$marker")" = "$expected" ] || exit 0
}
read -r cancelled && exit 0
exec 4< "$marker" || exit 0
wait_for_window
if [ -n "$checksum" ] && [ -f /proc/self/fd/3 ] &&
	printf '%s  /proc/self/fd/3\\n' "$checksum" | /usr/bin/sha512sum --check --status &&
	[ "$image" -ef /proc/self/fd/3 ] && [ "$marker" -ef /proc/self/fd/4 ]; then
	AO_APPIMAGE_RETRY="$expected" APPIMAGE_SILENT_INSTALL=true /proc/self/fd/3 4<&- &
	wait_for_window
fi
[ "$marker" -ef /proc/self/fd/4 ] || exit 0
/usr/bin/notify-send Orchestrator "$message" ||
	/usr/bin/zenity --warning --title=Orchestrator --text="$message" ||
	/usr/bin/kdialog --sorry "$message" ||
	/usr/bin/xmessage -center "$message"
`;

export function watchAppImageRelaunch(
	image: string,
	marker: RelaunchMarker,
	sha512: string | undefined,
	delaySeconds = 12,
) {
	try {
		const fd = openSync(image, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const watcher = spawn("/bin/sh", ["-c", watchRelaunch], {
				detached: true,
				stdio: ["pipe", "ignore", "ignore", fd],
				env: {
					...systemToolEnv(process.env),
					AO_RESTART_MARKER: path.resolve(marker.file),
					AO_RESTART_CONTENTS: marker.contents,
					AO_RESTART_IMAGE: image,
					AO_RESTART_SHA512: sha512 ? Buffer.from(sha512, "base64").toString("hex") : "",
					AO_RESTART_DELAY: String(delaySeconds),
					AO_RESTART_MESSAGE: messages["settings.updates.appImage.reopen"],
				},
			});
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
