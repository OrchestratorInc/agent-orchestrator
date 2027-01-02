import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ShellRunner } from "../shared/shell-env";

type SpawnProcess = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
type KillProcess = (pid: number, signal: NodeJS.Signals) => void;

const STDOUT_DRAIN_MS = 50;

export type LoginShellRunnerOptions = {
	spawnProcess?: SpawnProcess;
	killProcess?: KillProcess;
	platform?: NodeJS.Platform;
	acceptNonZeroExit?: boolean;
};

// Run the user's login shell to dump its env. stdin is ignored so an rc that
// reads input hits EOF instead of hanging; stderr is ignored to drop banner
// noise. The runner resolves null on spawn errors and timeouts. Callers can opt
// in to stdout from a nonzero exit when they validate the output themselves.
//
// On POSIX the probe runs detached, which puts it in its own session with no
// controlling terminal. Otherwise an interactive shell (`-i`) started from a
// terminal claims the terminal's foreground process group with tcsetpgrp(), and
// a timeout SIGKILL leaves it un-restored: the app is then in a background group
// and the next TTY read stops it with SIGTTIN (exit 149). Timeouts kill the
// whole process group so rc-spawned helpers do not outlive the probe.
export function createLoginShellRunner(timeoutMs: number, options: LoginShellRunnerOptions = {}): ShellRunner {
	const spawnProcess = options.spawnProcess ?? spawn;
	const killProcess = options.killProcess ?? ((pid, signal) => process.kill(pid, signal));
	const ownProcessGroup = (options.platform ?? process.platform) !== "win32";
	return (shellPath, args) =>
		new Promise((resolve) => {
			let settled = false;
			const finish = (value: string | null) => {
				if (settled) return;
				settled = true;
				resolve(value);
			};
			let child: ChildProcess;
			try {
				child = spawnProcess(shellPath, args, {
					stdio: ["ignore", "pipe", "ignore"],
					windowsHide: true,
					...(ownProcessGroup ? { detached: true } : {}),
				});
			} catch {
				finish(null);
				return;
			}
			const timer = setTimeout(() => {
				let groupKilled = false;
				if (ownProcessGroup && child.pid) {
					try {
						killProcess(-child.pid, "SIGKILL");
						groupKilled = true;
					} catch {
						// The group may already be gone; fall back to the child itself.
					}
				}
				if (!groupKilled) child.kill("SIGKILL");
				finish(null);
			}, timeoutMs);
			let stdout = "";
			const decoder = new StringDecoder("utf8");
			child.stdout?.on("data", (chunk: Buffer) => {
				stdout += decoder.write(chunk);
			});
			child.once("error", () => {
				clearTimeout(timer);
				finish(null);
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				if (settled) return;
				const acceptOutput = code === 0 || (code !== null && options.acceptNonZeroExit);
				if (!acceptOutput) return finish(null);
				// A background process started by the profile can keep stdout open after the shell exits.
				const drain = setTimeout(() => finish(stdout), STDOUT_DRAIN_MS);
				child.once("close", () => {
					clearTimeout(drain);
					finish(stdout);
				});
			});
		});
}
