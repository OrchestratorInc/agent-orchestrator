import { execFile } from "node:child_process";
import { access, appendFile, lstat, mkdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { CliLinkIo } from "../shared/cli-link";
import type { CliShadowIo } from "../shared/cli-shadow";

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function nodeCliLinkIo(): CliLinkIo {
	return {
		resolve: (value) => path.resolve(value),
		parent: (value) => path.dirname(value),
		join: (directory, name) => path.join(directory, name),
		async lstat(value) {
			try {
				const stat = await lstat(value);
				return { symbolicLink: stat.isSymbolicLink() };
			} catch (error) {
				if (missing(error)) return null;
				throw error;
			}
		},
		readlink,
		async readText(value) {
			try {
				return await readFile(value, "utf8");
			} catch (error) {
				if (missing(error)) return null;
				throw error;
			}
		},
		async writeText(value, text) {
			await mkdir(path.dirname(value), { recursive: true });
			const staged = `${value}.${randomUUID()}.tmp`;
			try {
				await writeFile(staged, text, { mode: 0o600, flag: "wx" });
				await rename(staged, value);
			} finally {
				await rm(staged, { force: true }).catch(() => undefined);
			}
		},
		async remove(value) {
			await rm(value, { force: false });
		},
		symlink,
		rename,
		async mkdir(value) {
			await mkdir(value, { recursive: true });
		},
		async appendText(value, text) {
			await mkdir(path.dirname(value), { recursive: true });
			await appendFile(value, text);
		},
		async canWrite(value) {
			try {
				await access(value, constants.W_OK);
				return true;
			} catch {
				return false;
			}
		},
		async canExecute(value) {
			try {
				await access(value, constants.X_OK);
				return true;
			} catch {
				return false;
			}
		},
		realpath: async (value) => {
			try {
				return await realpath(value);
			} catch {
				return null;
			}
		},
		version: (executable) => readCliVersion(executable),
	};
}

export function nodeCliShadowIo(): CliShadowIo {
	const io = nodeCliLinkIo();
	return {
		...io,
		async identity(value) {
			try {
				const entry = await lstat(value, { bigint: true });
				const target = await stat(value, { bigint: true });
				return [entry, target].map((s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`).join("/");
			} catch {
				return null;
			}
		},
		// A shell skips a directory named ao, though it passes an X_OK check.
		async isExecutableFile(value) {
			try {
				return (await stat(value)).isFile() && (await io.canExecute(value));
			} catch {
				return false;
			}
		},
	};
}

export function readCliVersion(executable: string): Promise<string> {
	return promisify(execFile)(executable, ["version"], {
		env: { PATH: path.dirname(executable) },
		timeout: 5000,
		maxBuffer: 1024 * 1024,
	}).then(({ stdout }) => {
		const line = stdout.trim().split("\n")[0]?.trim();
		if (!line) throw new Error(`The CLI at ${executable} did not report a version.`);
		return line;
	});
}
