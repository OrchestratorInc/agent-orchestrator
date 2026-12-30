import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [, , platform, app, file] = process.argv;
assert(["android", "ios"].includes(platform) && app && file, "Provide platform, temporary mobile directory and compiled JS bundle");
const bundle = readFileSync(file);
assert(bundle.includes("journey.invalid") && bundle.includes("journey-qa") && !bundle.includes("sourceMappingURL"), "Expected the synthetic export without a source map");
const hostUri = "127.0.0.1:8178";
const manifest = {
	id: randomUUID(), createdAt: new Date().toISOString(), runtimeVersion: "exposdk:58.0.0",
	launchAsset: { key: "bundle", contentType: "application/javascript", url: "http://" + hostUri + "/index.bundle?platform=" + platform },
	assets: [], metadata: {},
	extra: {
		expoClient: { name: "Synthetic journeys", slug: "mobile-journeys", version: "1.0.0", sdkVersion: "58.0.0", platforms: ["ios", "android"], hostUri },
		expoGo: { debuggerHost: hostUri, developer: { tool: "expo-cli", projectRoot: "." }, mainModuleName: "entry", packagerOpts: { dev: false } },
		scopeKey: "@anonymous/mobile-journeys",
	},
};
const assets = new Map([
	["/", ["application/expo+json", Buffer.from(JSON.stringify(manifest))]],
	["/index.bundle", ["application/javascript", bundle]],
]);
function add(name, type) {
	assets.set("/assets/" + name, [type, readFileSync(join(app, name))]);
}
for (const face of ["400Regular", "500Medium", "600SemiBold", "700Bold"]) {
	add("assets/fonts/dm-sans/DMSans_" + face + ".ttf", "font/ttf");
}
add("node_modules/@expo-google-fonts/geist-mono/400Regular/GeistMono_400Regular.ttf", "font/ttf");
add("assets/agents/codex.png", "image/png");
for (const scale of ["", "@1.5x", "@2x", "@3x", "@4x"]) add("assets/icons/pull-request" + scale + ".png", "image/png");
if (platform === "android") {
	add("node_modules/@expo-google-fonts/material-symbols/400Regular/MaterialSymbols_400Regular.ttf", "font/ttf");
	for (const icon of ["add", "filter_list", "folder", "notifications", "settings", "stacks", "unfold_more"]) {
		add("assets/icons/" + icon + ".xml", "application/xml");
	}
}

createServer((req, res) => {
	const asset = assets.get(req.url.split("?")[0]);
	if (!asset || req.method !== "GET") return res.writeHead(404).end();
	const [type, bytes] = asset;
	res.writeHead(200, {
		"expo-protocol-version": "0", "expo-sfv-version": "0",
		"Content-Type": type, "Content-Length": bytes.length, "Cache-Control": "no-store",
	}).end(bytes);
}).listen(8178, "127.0.0.1", () => console.log(platform, hostUri, createHash("sha256").update(bundle).digest("hex")));
