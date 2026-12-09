import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const key = process.env.AO_RELEASE_POSTHOG_KEY?.trim();
if (!key) throw new Error("AO_RELEASE_POSTHOG_KEY is required for release verification");
const containsKey = (file) => readFileSync(file).includes(Buffer.from(key));
if (!containsKey(join(root, "daemon", process.platform === "win32" ? "ao.exe" : "ao"))) {
	throw new Error("Release daemon is missing the PostHog key");
}
if (!process.argv.includes("--daemon-only")) {
	if (!containsKey(join(root, ".vite", "build", "main.js"))) {
		throw new Error("Release main bundle is missing the PostHog key");
	}
	const assets = join(root, ".vite", "renderer", "main_window", "assets");
	if (!readdirSync(assets).some((file) => file.endsWith(".js") && containsKey(join(assets, file)))) {
		throw new Error("Release renderer bundle is missing the PostHog key");
	}
}
console.log("Release telemetry credentials verified");
