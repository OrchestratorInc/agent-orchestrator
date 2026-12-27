import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MAX_GLIBC = "2.34";
export const DEFAULT_MAX_GLIBCXX = "3.4.29";

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

export function compareVersions(a, b) {
	const pa = String(a).split(".").map(Number);
	const pb = String(b).split(".").map(Number);
	const len = Math.max(pa.length, pb.length);
	for (let i = 0; i < len; i++) {
		const da = pa[i] ?? 0;
		const db = pb[i] ?? 0;
		if (da !== db) return da - db;
	}
	return 0;
}

export function parseVersionNeeds(readelfOutput) {
	const match = /Version needs section '\.gnu\.version_r'[\s\S]*?(?=\n\S|$)/.exec(readelfOutput);
	if (!match) {
		return { glibc: [], glibcxx: [], maxGlibc: null, maxGlibcxx: null };
	}
	const glibcSet = new Set();
	const glibcxxSet = new Set();
	for (const [, family, version] of match[0].matchAll(/\bName:\s+(GLIBC|GLIBCXX)_(\d+(?:\.\d+)*)\b/g)) {
		if (family === "GLIBC") glibcSet.add(version);
		else glibcxxSet.add(version);
	}
	const glibc = [...glibcSet].sort(compareVersions);
	const glibcxx = [...glibcxxSet].sort(compareVersions);
	return {
		glibc,
		glibcxx,
		maxGlibc: glibc.at(-1) ?? null,
		maxGlibcxx: glibcxx.at(-1) ?? null,
	};
}

export function isElfFile(filePath) {
	const stat = lstatSync(filePath);
	if (!stat.isFile()) return false;
	const fd = openSync(filePath, "r");
	try {
		const head = Buffer.alloc(4);
		return readSync(fd, head, 0, 4, 0) === 4 && head.equals(ELF_MAGIC);
	} finally {
		closeSync(fd);
	}
}

export function collectElfFiles(targets) {
	const files = [];
	const visit = (entryPath) => {
		const stat = lstatSync(entryPath);
		if (stat.isSymbolicLink()) return;
		if (stat.isDirectory()) {
			for (const entry of readdirSync(entryPath).sort()) {
				visit(join(entryPath, entry));
			}
			return;
		}
		if (stat.isFile() && isElfFile(entryPath)) files.push(entryPath);
	};
	for (const target of targets) visit(resolve(target));
	return files;
}

export function readElfVersionNeeds(filePath) {
	const result = spawnSync("readelf", ["-V", "-W", filePath], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	// readelf exits 0 on a truncated file and only reports it on stderr.
	if (result.error || result.status !== 0 || /\bError:/.test(result.stderr)) {
		throw new Error(`readelf could not read ${filePath}: ${result.error?.message ?? result.stderr.trim()}`);
	}
	return parseVersionNeeds(result.stdout);
}

export function checkLinuxAbi({
	targets,
	maxGlibc = DEFAULT_MAX_GLIBC,
	maxGlibcxx = DEFAULT_MAX_GLIBCXX,
	inspect = readElfVersionNeeds,
}) {
	const files = collectElfFiles(targets);
	if (files.length === 0) {
		throw new Error(`No ELF binaries found under: ${targets.join(", ")}`);
	}
	let maxGlibcSeen = null;
	let maxGlibcxxSeen = null;
	const violations = [];
	for (const file of files) {
		const needs = inspect(file);
		if (needs.maxGlibc) {
			if (!maxGlibcSeen || compareVersions(needs.maxGlibc, maxGlibcSeen) > 0) {
				maxGlibcSeen = needs.maxGlibc;
			}
			if (compareVersions(needs.maxGlibc, maxGlibc) > 0) {
				violations.push({ file, symbol: "GLIBC", version: needs.maxGlibc, limit: maxGlibc });
			}
		}
		if (needs.maxGlibcxx) {
			if (!maxGlibcxxSeen || compareVersions(needs.maxGlibcxx, maxGlibcxxSeen) > 0) {
				maxGlibcxxSeen = needs.maxGlibcxx;
			}
			if (compareVersions(needs.maxGlibcxx, maxGlibcxx) > 0) {
				violations.push({ file, symbol: "GLIBCXX", version: needs.maxGlibcxx, limit: maxGlibcxx });
			}
		}
	}
	return { checked: files.length, maxGlibcSeen, maxGlibcxxSeen, violations };
}

function parseArgs(argv) {
	let maxGlibc = DEFAULT_MAX_GLIBC;
	let maxGlibcxx = DEFAULT_MAX_GLIBCXX;
	const targets = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--max-glibc") {
			maxGlibc = argv[++i];
		} else if (arg === "--max-glibcxx") {
			maxGlibcxx = argv[++i];
		} else if (arg.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}`);
		} else {
			targets.push(arg);
		}
	}
	if (targets.length === 0) {
		throw new Error("Usage: check-linux-abi.mjs [--max-glibc 2.34] [--max-glibcxx 3.4.29] <path>...");
	}
	return { maxGlibc, maxGlibcxx, targets };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const { maxGlibc, maxGlibcxx, targets } = parseArgs(process.argv.slice(2));
		const result = checkLinuxAbi({ targets, maxGlibc, maxGlibcxx });
		if (result.violations.length > 0) {
			for (const v of result.violations) {
				console.error(`${v.file}: requires ${v.symbol}_${v.version} (max allowed ${v.symbol}_${v.limit})`);
			}
			process.exit(1);
		}
		console.log(
			`Verified ${result.checked} ELF binaries (max GLIBC=${result.maxGlibcSeen ?? "none"} <= ${maxGlibc}, max GLIBCXX=${result.maxGlibcxxSeen ?? "none"} <= ${maxGlibcxx})`,
		);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
