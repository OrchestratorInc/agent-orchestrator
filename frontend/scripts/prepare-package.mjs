import { buildEnvironment } from "./build-environment.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { packager } from "@electron/packager";
import { FuseVersion, FuseV1Options, flipFuses } from "@electron/fuses";
import { version, electronZipDir } from "./electron-archive.mjs";

const { productName } = JSON.parse(readFileSync("package.json", "utf8"));
const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
const licenses = [];
for (const [dir, pkg] of Object.entries(packages)) {
	if (!dir || dir.startsWith("../") || pkg.link || (pkg.dev && dir !== "node_modules/electron") || pkg.optional) continue;
	if (!/^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+\/?)+$/.test(dir) || dir.split("/").includes("..")) throw new Error("Invalid dependency directory");
	const file = readdirSync(dir).find(name => /^(license|copying)(\.\w+)?$/i.test(name));
	const name = dir.split("node_modules/").at(-1);
	licenses.push(name + " " + pkg.version + " (" + pkg.license + ")");
	if (file) licenses.push(readFileSync(path.join(dir, file), "utf8"));
	else if (name === "react-remove-scroll-bar" && pkg.license === "MIT") {
		licenses.push(readFileSync("node_modules/react-remove-scroll/LICENSE", "utf8"));
	} else if (!pkg.license) throw new Error("Missing license for " + name);
}
const staging = mkdtempSync(path.join(tmpdir(), "ao-staging-"));
const notices = path.join(staging, "THIRD-PARTY-LICENSES.txt");
writeFileSync(notices, licenses.join("\n\n"));
const daemon = path.join(staging, "daemon");
const bin = process.platform === "win32" ? "ao.exe" : "ao";
mkdirSync(daemon);
const bins = [bin, ...["ao-chat-host", "ao-mcp"].map(name => process.platform === "win32" ? name + ".exe" : name)];
for (const name of bins) copyFileSync(path.join("daemon", name), path.join(daemon, name));
if (!existsSync("resources/acp-runtime/claude-host.mjs")) throw new Error("Prepare the pinned ACP runtime before packaging.");
const [dir] = await packager({
	dir: ".",
	out: "out",
	name: productName,
	appBundleId: "local.orchestrator.desktop",
	asar: true,
	overwrite: true,
	electronVersion: version,
	electronZipDir,
	prune: false,
	ignore: file => file !== "" && file !== "/package.json" && file !== "/.vite" && !file.startsWith("/.vite/"),
	extraResource: [daemon, notices, path.resolve("../LICENSE"), path.resolve("resources/acp-runtime"), ...(process.platform === "darwin" ? [path.resolve("wake-helper"), path.resolve("dictation-helper")] : [])],
	icon: path.resolve("assets/icon"),
	osxSign: false,
}).finally(() => rmSync(staging, { recursive: true, force: true }));
const mac = process.platform === "darwin";
const binary = path.join(dir, mac ? productName + ".app" : process.platform === "win32" ? productName + ".exe" : productName);
await flipFuses(binary, {
	version: FuseVersion.V1,
	[FuseV1Options.RunAsNode]: false,
	[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
	[FuseV1Options.EnableNodeCliInspectArguments]: false,
	[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
	[FuseV1Options.OnlyLoadAppFromAsar]: true,
	[FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
});
if (mac) {
	const runtimeBinLinks = path.join(binary, "Contents", "Resources", "acp-runtime", "node_modules", ".bin");
	rmSync(runtimeBinLinks, { recursive: true, force: true });
	for (const name of bins) {
	const seal = spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", path.join(binary, "Contents", "Resources", "daemon", name)], { stdio: "inherit", env: buildEnvironment() });
	if (seal.error) throw seal.error;
	if (seal.status !== 0) process.exit(seal.status ?? 1);
	}
	const result = spawnSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", binary], { stdio: "inherit", env: buildEnvironment() });
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
	const check = spawnSync("/bin/bash", ["scripts/verify-mac-artifact.sh", "--local", binary], { stdio: "inherit", env: buildEnvironment() });
	if (check.error) throw check.error;
	if (check.status !== 0) process.exit(check.status ?? 1);
}
console.log(binary);
