export type DaemonLaunchSpec = {
	command: string;
	args: string[];
	cwd: string;
	shell: boolean;
	source: "configured" | "bundled" | "dev";
};

function joinPath(...segments: string[]): string {
	return segments.map((segment) => segment.replace(/[/\\]+$/, "")).join("/");
}

export function bundledDaemonBinaryName(platform: NodeJS.Platform): string {
	return platform === "win32" ? "ao.exe" : "ao";
}

/**
 * What a user sees when the packaged app's daemon executable is not on disk.
 * It points at reinstalling, not at rebuilding: only installed apps get here.
 */
export function bundledDaemonMissingMessage(command: string, platform: NodeJS.Platform): string {
	const base = `Orchestrator's background service is missing from this install (expected at ${command}). Reinstall Orchestrator to restore it.`;
	if (platform !== "win32") return base;
	return `${base} If antivirus software quarantined ${bundledDaemonBinaryName(platform)}, restore it or allow it, then choose Retry.`;
}

export function resolveDaemonLaunch(
	env: Record<string, string | undefined>,
	isPackaged: boolean,
	resourcesPath: string,
	appPath: string,
	homeDir: string,
	platform: NodeJS.Platform,
): DaemonLaunchSpec | null {
	const configuredCommand = env.AO_DAEMON_COMMAND?.trim();
	if (configuredCommand) {
		return {
			command: configuredCommand,
			args: [],
			// A packaged app's appPath is the app.asar archive, a file, so spawning
			// there fails with ENOTDIR. Run from the home directory instead: it
			// always exists, and nothing creates ~/.ao before a configured launch.
			cwd: isPackaged ? homeDir : appPath,
			shell: true,
			source: "configured",
		};
	}

	if (!isPackaged) {
		// Run the daemon predev already built rather than `go run`, so the daemon's
		// parent is Electron itself, as in the packaged app; the diagnostics view
		// counts the daemon's parent tree as the rest of AO.
		return {
			command: env.AO_DEV_DAEMON_BINARY?.trim() || joinPath(appPath, "daemon", bundledDaemonBinaryName(platform)),
			args: ["daemon"],
			cwd: appPath,
			shell: false,
			source: "dev",
		};
	}

	return {
		command: joinPath(resourcesPath, "daemon", bundledDaemonBinaryName(platform)),
		args: ["daemon"],
		cwd: joinPath(homeDir, ".ao"),
		shell: false,
		source: "bundled",
	};
}

export type BundledDaemonProbe = {
	executablePath?: string;
	appImagePath?: string;
};

/**
 * Identity check for a bundled daemon. Under AppImage the executable path is a
 * random /tmp/.mount_* path regenerated on every launch, so identity is the
 * stable outer .AppImage file path the daemon reports (AO_APPIMAGE, echoed as
 * appImagePath) — compared against this process's own APPIMAGE. Outside
 * AppImage the packaged executable path is stable and compared directly.
 *
 * Returns an error message, or null when the probed daemon belongs to this
 * install. A probe that cannot prove its identity (missing field) fails closed.
 */
export function bundledDaemonIdentityError(
	probe: BundledDaemonProbe,
	expectedCommand: string,
	appImagePath: string | undefined,
	samePath: (a: string, b: string) => boolean,
): string | null {
	if (appImagePath) {
		if (!probe.appImagePath) {
			return "An older Orchestrator daemon is already running, but it does not report its install identity. Stop it and restart this app.";
		}
		if (!samePath(probe.appImagePath, appImagePath)) {
			return `Another Orchestrator daemon is already running from ${probe.appImagePath}; expected ${appImagePath}. Stop the other daemon before using this app.`;
		}
		return null;
	}
	if (!probe.executablePath) {
		return "An older Orchestrator daemon is already running, but it does not report its binary path. Stop it and restart this app.";
	}
	if (!samePath(probe.executablePath, expectedCommand)) {
		return `Another Orchestrator daemon is already running from ${probe.executablePath}; expected ${expectedCommand}. Stop the other daemon before using this app.`;
	}
	return null;
}
