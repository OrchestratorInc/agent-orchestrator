import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build, loadConfigFromFile, mergeConfig, preview } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
process.env.VITE_NO_ELECTRON = "1";

function walkFiles(dir, predicate) {
	const found = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...walkFiles(full, predicate));
		else if (predicate(entry.name)) found.push(full);
	}
	return found;
}

const loaded = await loadConfigFromFile(
	{ command: "build", mode: "production" },
	join(root, "vite.renderer.config.ts"),
);
if (!loaded) throw new Error("Renderer configuration did not load");

const inputs = {
	index: join(root, "index.html"),
	"artifact-snapshot": join(root, "artifact-snapshot.html"),
};
for (const file of walkFiles(join(root, "e2e"), (name) => name.endsWith(".html"))) {
	const key = relative(root, file).replace(/\.html$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
	inputs[key] = file;
}

const rendererRoot = resolve(root, "src", "renderer");
const dynamicSpecModules = new Set();
for (const spec of walkFiles(join(root, "e2e"), (name) => name.endsWith(".spec.ts"))) {
	const src = readFileSync(spec, "utf8");
	for (const match of src.matchAll(/["'](\/src\/renderer\/[^"']+\.tsx?)["']/g)) {
		const relPath = match[1].slice(1);
		const full = resolve(root, relPath);
		if (full.startsWith(`${rendererRoot}${sep}`) && existsSync(full) && statSync(full).isFile()) {
			dynamicSpecModules.add(relative(root, full).replaceAll("\\", "/"));
		}
	}
}
for (const relPath of dynamicSpecModules) {
	const key = relPath.replace(/\.tsx?$/, "").replace(/[^a-zA-Z0-9_-]/g, "_");
	inputs[key] = join(root, relPath);
}

const outDir = await mkdtemp(join(tmpdir(), "ao-renderer-smoke-"));
const cleanup = () => {
	try {
		rmSync(outDir, { recursive: true, force: true });
	} catch {}
};
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });
const config = mergeConfig(loaded.config, {
	configFile: false,
	root,
	build: {
		outDir,
		manifest: true,
		minify: /min/.test(process.env.AO_VARIANT ?? ""),
		cssMinify: /min/.test(process.env.AO_VARIANT ?? ""),
		sourcemap: false,
		rollupOptions: {
			input: inputs,
			preserveEntrySignatures: "exports-only",
		},
	},
});

await build(config);

// Copy raw assets fetched directly by E2E harnesses so vite preview serves them
// with full HTTP Range / 206 support (required for audio/video seek tests).
const assetsSrc = join(root, "src/renderer/assets");
if (existsSync(assetsSrc)) {
	cpSync(assetsSrc, join(outDir, "src/renderer/assets"), { recursive: true });
}
for (const file of walkFiles(join(root, "e2e"), (name) => !/\.(html|tsx?|mts|cts|mjs|cjs|js)$/.test(name))) {
	const dest = join(outDir, relative(root, file));
	mkdirSync(dirname(dest), { recursive: true });
	cpSync(file, dest);
}

const manifest = JSON.parse(readFileSync(join(outDir, ".vite/manifest.json"), "utf8"));
const rewriteMap = new Map();
for (const relPath of dynamicSpecModules) {
	const entry = manifest[relPath];
	if (entry?.file) {
		const builtSrc = readFileSync(join(outDir, entry.file), "utf8");
		const hasDefault = /\bexport\s+(?:default\b|\{[^}]*\bas\s+default\b)/.test(builtSrc);
		rewriteMap.set(`/${relPath}`, { url: `/${entry.file}`, hasDefault });
	}
}

const server = await preview({
	...config,
	plugins: [
		...(config.plugins ?? []),
		{
			name: "ao-smoke-dynamic-spec-imports",
			configurePreviewServer(srv) {
				srv.middlewares.use((req, res, next) => {
					if (/plain/.test(process.env.AO_VARIANT ?? "")) delete req.headers["accept-encoding"];
					const rawUrl = req.url ?? "";
					const qIdx = rawUrl.indexOf("?");
					let pathname;
					try {
						pathname = decodeURIComponent(qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx));
					} catch {
						next();
						return;
					}
					const target = rewriteMap.get(pathname);
					if (target) {
						res.statusCode = 200;
						res.setHeader("Content-Type", "application/javascript; charset=utf-8");
						const defaultLine = target.hasDefault ? `export { default } from ${JSON.stringify(target.url)};\n` : "";
						res.end(`export * from ${JSON.stringify(target.url)};\n${defaultLine}`);
						return;
					}
					next();
				});
			},
		},
	],
	preview: { host: "127.0.0.1", port: Number(process.env.AO_E2E_PORT ?? 5173), strictPort: true },
});
server.printUrls();
if (!process.env.AO_VARIANT) {
	const { spawn } = await import("node:child_process");
	const kids = [["plain", 5191], ["min", 5192], ["minplain", 5193]].map(([v, port]) => spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, AO_VARIANT: v, AO_E2E_PORT: String(port) }, stdio: "ignore" }));
	process.on("exit", () => kids.forEach((k) => k.kill()));
}
