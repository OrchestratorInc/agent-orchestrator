import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

// Same salt and shape as the daemon (backend/internal/adapters/telemetry/
// machine.go), so the renderer and the daemon on one computer report the same
// machine_id_hash. Changing it re-keys every machine.
const MACHINE_HASH_SALT = "ao-telemetry-machine-v1:";

/**
 * 16 hex characters of a salted SHA-256 of the OS machine identifier; the raw
 * identifier never leaves the computer. It only shows many install IDs minted
 * on one machine (a script, or someone wiping ~/.ao to test first run), so
 * that test traffic can be filtered out of install and retention numbers.
 */
export function hashMachineId(raw: string | undefined): string | undefined {
	const id = raw?.trim().toLowerCase();
	if (!id) return undefined;
	return createHash("sha256").update(MACHINE_HASH_SALT + id).digest("hex").slice(0, 16);
}

/** IOPlatformUUID out of `ioreg -rd1 -c IOPlatformExpertDevice`. */
export function parseIoregPlatformUuid(out: string): string | undefined {
	return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1];
}

/** MachineGuid out of `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid`. */
export function parseRegMachineGuid(out: string): string | undefined {
	return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(out)?.[1];
}

type Deps = {
	run: (file: string, args: string[]) => Promise<string>;
	read: (file: string) => Promise<string>;
};

const defaultDeps: Deps = {
	run: (file, args) =>
		new Promise((resolve, reject) => {
			execFile(file, args, { timeout: 2000, windowsHide: true, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
		}),
	read: (file) => readFile(file, "utf8"),
};

async function readMachineId(platform: NodeJS.Platform, deps: Deps): Promise<string | undefined> {
	if (platform === "darwin") return parseIoregPlatformUuid(await deps.run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]));
	if (platform === "win32") {
		// The full path, not a `reg` found on PATH. /reg:64 reads the 64-bit
		// view, as the daemon does, whatever this process's bitness.
		const reg = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\reg.exe`;
		return parseRegMachineGuid(await deps.run(reg, ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"]));
	}
	if (await inSystemdContainer(deps.read)) return undefined;
	for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
		try {
			const id = (await deps.read(file)).trim();
			if (id) return id;
		} catch {
			// Try the next location.
		}
	}
	return undefined;
}

/**
 * True when /run/systemd/container names a container manager (lxc,
 * systemd-nspawn, ...), which the env-var check misses for services. Its image
 * ships one machine ID, so no hash. WSL is a real machine for this purpose.
 * Only the hash looks at it; is_container is unchanged.
 */
export async function inSystemdContainer(read: Deps["read"]): Promise<boolean> {
	try {
		const kind = (await read("/run/systemd/container")).trim();
		return kind !== "" && kind !== "wsl";
	} catch {
		return false;
	}
}

let cached: Promise<string | undefined> | undefined;

/** The machine's hash, read once per app run. Never rejects; undefined when the OS gives no ID. */
export function readMachineIdHash(platform: NodeJS.Platform, deps: Deps = defaultDeps): Promise<string | undefined> {
	if (deps !== defaultDeps) return readMachineId(platform, deps).then(hashMachineId, () => undefined);
	cached ??= readMachineId(platform, deps).then(hashMachineId, () => undefined);
	return cached;
}
