import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// Orchestrator's browser script engine (browser_run) is a private package. A
// build without access to it leaves the folder out, and the app then does not
// offer scripts. AO_REQUIRE_BROWSER_ENGINE=1 makes that an error.
const PACKAGE = "@orchestratorinc/browser-engine";
const VERSION = "0.6.0";
const INTEGRITY = "sha512-DuI930SEbiFRnabBZku+lXTaxQQpTZ5A6DeaGVQewUXiVA2WIeFiJsyYQTIRVB1thEjthSB4f7EPaWXSMm1TBg==";
const OUTPUT_DIR = path.resolve("browser-engine");
const ENTRY = "dist/host/index.js";
const CONTRACT = path.resolve("src/main/browser-host/script-engine-contract.ts");
const quiet = process.argv.includes("--quiet");
const required = process.env.AO_REQUIRE_BROWSER_ENGINE === "1";
const token = process.env.AO_BROWSER_ENGINE_TOKEN?.trim();

if ((await installedVersion()) !== VERSION) {
	if (!token) {
		const message = `${PACKAGE} ${VERSION} is not included: set AO_BROWSER_ENGINE_TOKEN to a GitHub token that can read it`;
		if (required) throw new Error(message);
		await rm(OUTPUT_DIR, { recursive: true, force: true });
		if (!quiet) console.log(message);
		process.exit(0);
	}
	await install();
}
if (!quiet) console.log(`Prepared ${PACKAGE} ${VERSION}`);

async function install() {
	const headers = { Authorization: `Bearer ${token}` };
	const manifest = await (await request(`https://npm.pkg.github.com/${PACKAGE.replace("/", "%2f")}`, headers)).json();
	const tarball = manifest.versions?.[VERSION]?.dist?.tarball;
	if (!tarball) throw new Error(`${PACKAGE} ${VERSION} is not published`);
	const archive = Buffer.from(await (await request(tarball, headers)).arrayBuffer());
	const actual = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
	if (actual !== INTEGRITY) throw new Error(`${PACKAGE} ${VERSION} checksum mismatch: expected ${INTEGRITY}, received ${actual}`);

	const staging = `${OUTPUT_DIR}.download`;
	await rm(staging, { recursive: true, force: true });
	await mkdir(staging, { recursive: true });
	try {
		await writeFile(path.join(staging, "engine.tgz"), archive);
		execFileSync("tar", ["-xzf", "engine.tgz"], { cwd: staging });
		await access(path.join(staging, "package", ENTRY));
		const [published, copied] = await Promise.all([
			readFile(path.join(staging, "package/src/host/contract.ts"), "utf8"),
			readFile(CONTRACT, "utf8"),
		]);
		if (published !== copied.replaceAll("\r\n", "\n"))
			throw new Error(`${path.relative(process.cwd(), CONTRACT)} differs from ${PACKAGE} ${VERSION}; copy src/host/contract.ts from the package`);
		await rm(OUTPUT_DIR, { recursive: true, force: true });
		await rename(path.join(staging, "package"), OUTPUT_DIR);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function request(url, headers) {
	for (let attempt = 1; ; attempt += 1) {
		const response = await fetch(url, { headers }).catch((error) => ({ ok: false, status: error.message }));
		if (response.ok) return response;
		if (attempt === 3) throw new Error(`download ${PACKAGE}: ${response.status}`);
		await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
	}
}

async function installedVersion() {
	try {
		return JSON.parse(await readFile(path.join(OUTPUT_DIR, "package.json"), "utf8")).version;
	} catch {
		return undefined;
	}
}
