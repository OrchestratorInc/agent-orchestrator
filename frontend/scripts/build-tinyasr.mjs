import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM = "https://github.com/dkaraush/tinyasr.git";
const REVISION = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84";

const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const crate = path.join(frontend, "native", "tinyasr-runner");
const upstream = path.join(crate, "upstream");
const stamp = path.join(upstream, ".revision");
const output = path.join(frontend, "tinyasr");
const binary = process.platform === "win32" ? "ao-tinyasr.exe" : "ao-tinyasr";

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: "inherit", windowsHide: true, ...options });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} ${args[0]} exited ${result.status ?? result.signal}`);
}

// Upstream's repository holds 2 GB of models, so fetch only the pinned commit's source folder.
function fetchUpstream() {
	if (existsSync(stamp) && readFileSync(stamp, "utf8") === REVISION) return;
	const staging = mkdtempSync(path.join(crate, ".upstream-"));
	try {
		const git = (...args) => run("git", ["-c", "core.autocrlf=false", "-c", "advice.detachedHead=false", ...args], { cwd: staging });
		git("init", "--quiet");
		git("sparse-checkout", "set", "--no-cone", "/src/", "/Cargo.toml", "/LICENSE");
		git("remote", "add", "origin", UPSTREAM);
		git("fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", REVISION);
		git("checkout", "--quiet", REVISION);
		rmSync(path.join(staging, ".git"), { recursive: true, force: true });
		writeFileSync(path.join(staging, ".revision"), REVISION);
		rmSync(upstream, { recursive: true, force: true });
		renameSync(staging, upstream);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function build() {
	fetchUpstream();
	const target = path.resolve(crate, process.env.CARGO_TARGET_DIR || "target");
	run("cargo", ["build", "--release", "--locked", "--target-dir", target], {
		cwd: crate,
		env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: "11.0" },
	});
	copyFileSync(path.join(target, "release", binary), path.join(output, binary));
	copyFileSync(path.join(upstream, "LICENSE"), path.join(output, "LICENSE"));
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--if-supported")) {
	console.error("Usage: build-tinyasr.mjs [--if-supported]");
	process.exit(2);
}
const published = process.env.AO_PUBLISHED_BUILD === "1";
const hasCargo = spawnSync("cargo", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;

mkdirSync(output, { recursive: true });
copyFileSync(path.join(crate, "NOTICE"), path.join(output, "NOTICE"));
try {
	for (const name of ["LICENSE", binary]) rmSync(path.join(output, name), { force: true });
	if (hasCargo || published) build();
	else console.warn("Rust is not installed, so this build leaves out the TinyASR speech engine. Install it from https://rustup.rs to include it.");
} catch (error) {
	console.error(`TinyASR speech engine build failed: ${error.message}`);
	if (args[0] !== "--if-supported") process.exit(1);
}
