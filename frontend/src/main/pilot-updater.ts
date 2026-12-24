import { execFile, type ExecFileException } from "node:child_process";
import path from "node:path";

// Pilot mode: the desktop app follows the `main` branch of the fork through the
// `ao-pilot update` program. It builds from source on this machine. It does not
// use electron-updater and it never reads a release feed.

export interface PilotUpdateDeps {
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	execPath: string;
	pid: number;
	/** Runs a program. It rejects on a non-zero exit. */
	run: (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
}

export interface PilotCheck {
	current: string;
	target: string;
	newer: boolean;
	message: string;
}

export function isPilotMode(env: NodeJS.ProcessEnv): boolean {
	return Boolean(env.AO_QUEUE_WORKER_CONFIG && env.AO_PILOT_HOST_ID);
}

// The settings that the updater needs to start the pilot again. They are paths
// and ids. The list holds no secret name.
const RELAUNCH_ENV = ["AO_DATA_DIR", "AO_RUN_FILE", "AO_PORT", "AO_QUEUE_WORKER_CONFIG", "AO_PILOT_HOST_ID", "AO_PILOT_DIR"];
// An agent session or an AO terminal must not start an update.
const BLOCKED_ENV = ["AO_SESSION_ID", "AO_SHELL_TERMINAL"];

export function pilotDir(d: PilotUpdateDeps): string {
	const fromEnv = d.env.AO_PILOT_DIR?.trim();
	if (fromEnv) return path.resolve(fromEnv);
	// The app lives in <pilot>/desktop/app.
	return path.resolve(path.dirname(d.execPath), "..", "..");
}

export function pilotUpdaterPath(d: PilotUpdateDeps): string {
	return path.join(pilotDir(d), "bin", d.platform === "win32" ? "ao-pilot.exe" : "ao-pilot");
}

function updaterEnv(d: PilotUpdateDeps): NodeJS.ProcessEnv {
	const env = { ...d.env };
	for (const name of BLOCKED_ENV) delete env[name];
	return env;
}

export function relaunchArgs(d: PilotUpdateDeps): string[] {
	const args = ["update", "relaunch", "--pilot-dir", pilotDir(d), "--exe", d.execPath, "--app-pid", String(d.pid)];
	if (d.env.AO_PILOT_DIR === undefined) {
		// The app keeps its own working folder.
		args.push("--dir", path.dirname(d.execPath));
	}
	for (const name of RELAUNCH_ENV) {
		const value = d.env[name]?.trim();
		if (value) args.push("--env", `${name}=${value}`);
	}
	return args;
}

export async function checkPilotUpdate(d: PilotUpdateDeps): Promise<PilotCheck> {
	const out = await d.run(pilotUpdaterPath(d), ["update", "check", "--json", "--pilot-dir", pilotDir(d)], updaterEnv(d));
	const parsed = JSON.parse(out) as Partial<PilotCheck>;
	if (typeof parsed.target !== "string" || typeof parsed.newer !== "boolean") throw new Error("ao-pilot update check gave an unexpected answer.");
	return { current: parsed.current ?? "", target: parsed.target, newer: parsed.newer, message: parsed.message ?? "" };
}

/** Builds the new version in the staging folder. It changes no installed file. */
export async function buildPilotUpdate(d: PilotUpdateDeps): Promise<{ target: string; alreadyCurrent: boolean }> {
	const out = await d.run(pilotUpdaterPath(d), ["update", "build", "--gui", "--json", "--pilot-dir", pilotDir(d)], updaterEnv(d));
	const parsed = JSON.parse(out) as { target?: string; alreadyCurrent?: boolean };
	if (typeof parsed.target !== "string") throw new Error("ao-pilot update build gave an unexpected answer.");
	return { target: parsed.target, alreadyCurrent: parsed.alreadyCurrent === true };
}

/**
 * Starts the install helper. The caller must quit the app after this resolves.
 * The helper waits for the app and the pilot daemon to exit. It never ends them.
 */
export async function startPilotInstall(d: PilotUpdateDeps): Promise<void> {
	const env = updaterEnv(d);
	const exe = pilotUpdaterPath(d);
	await d.run(exe, relaunchArgs(d), env);
	await d.run(exe, ["update", "apply", "--detach", "--pilot-dir", pilotDir(d)], env);
}

export function shortCommit(sha: string): string {
	return sha.slice(0, 12);
}

/** The real runner. It uses no shell, so a value never becomes a command. */
export function runProgram(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { env, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err: ExecFileException | null, stdout, stderr) => {
			if (err) reject(new Error((stderr || err.message).toString().trim().split("\n").slice(-3).join(" ")));
			else resolve(stdout.toString());
		});
	});
}
