import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const sha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: here, encoding: "utf8" }).trim();
const root = mkdtempSync(join(tmpdir(), "mobile-journeys-"));
const tar = join(root, "source.tar");
execFileSync("git", ["archive", "-o", tar, sha, "packages/mobile", "packages/shared", "packages/cloud-client", "packages/product-ui/src"], { cwd: join(here, "../..") });
execFileSync("tar", ["-xf", tar, "-C", root]);
unlinkSync(tar);
const app = join(root, "packages/mobile");
function replace(file, match, replacement) {
	const path = join(app, file);
	const parts = readFileSync(path, "utf8").split(match);
	if (parts.length !== 2) throw new Error("Recheck journey adapter in " + file);
	writeFileSync(path, parts.join(replacement));
}

copyFileSync(join(here, "fixture.ts"), join(app, "lib/journey.ts"));
replace("lib/store.tsx", "export function AppProvider(", `import { fixture } from "./journey";
export function AppProvider({ children }: { children: ReactNode }) {
	return <AppContext.Provider value={fixture}><AppStoreChannelProvider value={fixture}>{children}</AppStoreChannelProvider></AppContext.Provider>;
}

function LiveProvider(`);
replace("lib/request.ts", "await send(input, { ...init, signal: controller.signal })", 'await answer(input, init)');
replace("lib/request.ts", "import { AoError }", 'import { answer } from "./journey";\nimport { AoError }');
replace("lib/cloud/CloudProvider.tsx", "export function CloudProvider(", `const disconnected: Partial<CloudState> = {
	status: "signed-out", account: null, me: null, org: null, error: null, notificationsUnread: 0,
	sessions: [], projects: [], connections: [], shared: [], sharedAccess: {}, chatHarnesses: [],
	watch: () => () => {}, refresh: async () => {}, refreshProjects: async () => {},
};
export function CloudProvider({ children }: { children: ReactNode }) {
	return <CloudContext.Provider value={disconnected as CloudState}>{children}</CloudContext.Provider>;
}

function LiveProvider(`);
const routes = join(app, "app");
renameSync(routes, join(root, "original"));
mkdirSync(routes);
for (const name of ["(tabs)", "session"]) renameSync(join(root, "original", name), join(routes, name));
copyFileSync(join(here, "layout.tsx"), join(routes, "_layout.tsx"));
replace("metro.config.js", "module.exports = config;", `const resolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (ctx, name, platform) => {
	if (["@bsky.app/react-native-uitextview", "expo-speech-recognition", "react-native-pdf-renderer"].includes(name)) {
		return { type: "sourceFile", filePath: path.join(__dirname, "expo-go.js") };
	}
	return resolve(ctx, name, platform);
};
module.exports = config;`);
writeFileSync(join(app, "expo-go.js"), 'export { Text as UITextView } from "react-native";');
writeFileSync(join(app, "app.json"), JSON.stringify({ expo: { name: "Synthetic journeys", slug: "mobile-journeys", plugins: ["expo-router"], updates: { enabled: false } } }));
unlinkSync(join(app, "app.config.js"));
writeFileSync(join(app, "tsconfig.journeys.json"), JSON.stringify({ extends: "./tsconfig.json", exclude: ["**/*.test.*", "node_modules"] }));
writeFileSync(join(app, "entry.js"), 'import "expo-router/entry";\n');
console.error("Synthetic export from " + sha);
console.error("Fixture SHA-256", createHash("sha256").update(readFileSync(join(app, "lib/journey.ts"))).digest("hex"));
console.log(app);
