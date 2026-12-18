import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

// React Native's Android networking has no timeout at all, so a request whose
// answer never comes waits forever. Every network call goes through
// lib/request.ts, which gives each one a deadline and a cancel signal. These
// files call the global fetch for something else, on purpose.
const ALLOWED = new Map([
	["lib/request.ts", "the request layer itself"],
	["lib/sentry.ts", "Sentry's own transport, gated by the telemetry switch"],
	["lib/chat/ChatComposer.tsx", "reads a picked file from the phone (file://), not the network"],
	["lib/chat/ReviewerComposer.tsx", "reads a picked file from the phone (file://), not the network"],
]);

const root = join(__dirname, "..");
function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sources(path);
		return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
	});
}

it("sends every network request through the request layer", () => {
	const bare = [...sources(join(root, "lib")), ...sources(join(root, "app"))]
		.map((path) => relative(root, path))
		.filter((path) => !ALLOWED.has(path))
		.filter((path) => /(?<![\w.$])fetch\s*\(/.test(readFileSync(join(root, path), "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "")));
	expect(bare).toEqual([]);
});
