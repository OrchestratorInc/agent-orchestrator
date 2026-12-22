// defineConfig comes from vitest/config (a superset of vite's) so the `test`
// block typechecks; vitest itself must be pointed at this file explicitly
// (package.json test script) because it only auto-discovers vite.config.*.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import { fileURLToPath, URL } from "node:url";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { ARTIFACT_SNAPSHOT_SCHEME } from "./src/shared/artifact-snapshot";
import { LOCAL_FILE_SCHEME } from "./src/shared/local-file";
function gitValue(args: string[], fallback: string): string {
	try {
		const value = execFileSync("git", args, {
			cwd: fileURLToPath(new URL("../", import.meta.url)),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return value || fallback;
	} catch {
		return fallback;
	}
}

function gitIsDirty(): boolean {
	try {
		return execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
			cwd: fileURLToPath(new URL("../", import.meta.url)),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim().length > 0;
	} catch {
		return false;
	}
}

const DEV_BUILD_INFO = {
	branch: gitValue(["branch", "--show-current"], "main"),
	commit: gitValue(["rev-parse", "--short", "HEAD"], "unknown"),
	worktree: gitValue(["rev-parse", "--show-toplevel"], "unknown"),
	isDirty: gitIsDirty(),
};

export function inlineScriptHashes(html: string): string[] {
	const hashes: string[] = [];
	for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
		const hash = createHash("sha256").update(match[1]).digest("base64");
		hashes.push(`'sha256-${hash}'`);
	}
	return hashes;
}

export function contentSecurityPolicy(mode: "build" | "serve", scriptHashes: readonly string[] = []): string {
	const scriptSrc = [
		"script-src 'self' 'wasm-unsafe-eval'",
		mode === "serve" ? "'unsafe-inline'" : "",
		...scriptHashes,
	]
		.filter(Boolean)
		.join(" ");
	return [
		"default-src 'self'",
		// 'wasm-unsafe-eval' lets @pierre/highlights compile its WebAssembly module;
		// it does not permit JS eval. react-refresh injects its inline preamble in
		// serve mode; a hash is impractical because the preamble changes with the
		// plugin version. Packaged builds allow only hashed inline scripts (e.g.
		// the pre-paint theme bootstrap in index.html).
		scriptSrc,
		"style-src 'self' 'unsafe-inline'",
		`img-src 'self' data: blob: http://127.0.0.1:* http://*.localhost:* ${ARTIFACT_SNAPSHOT_SCHEME}: ${LOCAL_FILE_SCHEME}:`,
		`media-src 'self' blob: http://127.0.0.1:* http://*.localhost:* ${LOCAL_FILE_SCHEME}:`,
		"font-src 'self' data:",
		`connect-src 'self' data: blob: ${LOCAL_FILE_SCHEME}: http://127.0.0.1:* ws://127.0.0.1:* http://*.localhost:*`,
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-src 'self' http://127.0.0.1:* http://*.localhost:*",
	].join("; ");
}

const injectCspMeta: Plugin = {
	name: "inject-csp-meta",
	apply: "build",
	transformIndexHtml: {
		order: "post",
		handler(html) {
			return [
				{
					tag: "meta",
					attrs: {
						"http-equiv": "Content-Security-Policy",
						content: contentSecurityPolicy("build", inlineScriptHashes(html)),
					},
					injectTo: "head-prepend",
				},
			];
		},
	},
};

const productUiReactBoundary: Plugin = {
	name: "product-ui-react-boundary",
	enforce: "pre",
	async resolveId(source, importer) {
		if (!importer?.includes("/packages/product-ui/")) {
			return null;
		}
		const remap =
			source === "react" ||
			source.startsWith("react/") ||
			source === "react-dom" ||
			source.startsWith("react-dom/") ||
			source === "motion" ||
			source.startsWith("motion/");
		if (!remap) {
			return null;
		}
		return this.resolve(
			source,
			fileURLToPath(new URL("./src/renderer/main.tsx", import.meta.url)),
			{ skipSelf: true },
		);
	},
};

const stripGithubMarkdownHas: Plugin = {
	name: "strip-github-markdown-has",
	enforce: "pre",
	transform(code, id) {
		if (!id.replace(/\\/g, "/").includes("github-markdown-css/github-markdown.css")) return null;
		// github-markdown-css ships four `:has(>p,>div,...)` / `:has(+.zeroclipboard-container)`
		// rules for GitHub.com clipboard widgets. Bare `p` and `div` inside `:has()`
		// register in Blink's global ancestor-invalidation filter and add ~0.5 ms to
		// every DOM insert anywhere in the app even when no markdown file is open.
		return {
			code: code
				.replace(/\.markdown-body\s+a:has\([^}]*\}\s*/g, "")
				.replace(/\.markdown-body\s+\.highlight\s+pre:has\([^}]*\}\s*/g, ""),
			map: null,
		};
	},
};

const PRESERVED_SYNTAX_THEME_MODULES = new Set([
	"index",
	"loader",
	"github-light",
	"github-dark",
	"pierre-light",
	"pierre-dark",
]);
const PRUNED_THEME_ID = "\0ao-pruned-syntax-theme";

function isPrunableSyntaxThemeSpecifier(source: string): boolean {
	const match = /^(?:@shikijs\/themes|shiki\/themes|@pierre\/theme|@pierre\/highlights\/themes)\/([^/]+)$/.exec(source);
	if (!match?.[1]) return false;
	const name = match[1].replace(/\.[cm]?js$/, "");
	return !PRESERVED_SYNTAX_THEME_MODULES.has(name);
}

function isPrunableSyntaxThemePath(id: string): boolean {
	const normalized = id.replace(/\\/g, "/").split("?")[0] ?? "";
	const match = /\/node_modules\/(?:@shikijs\/themes\/dist|@pierre\/theme\/dist|@pierre\/highlights\/dist\/themes)\/([^/]+)\.[cm]?js$/.exec(normalized);
	if (!match?.[1]) return false;
	return !PRESERVED_SYNTAX_THEME_MODULES.has(match[1]);
}

// AO renders diffs and file views exclusively with github-light / github-dark
// (and @pierre/diffs defaults pierre-light / pierre-dark). Stub out the ~140
// other Shiki, @pierre/theme, and @pierre/highlights theme modules behind
// dynamic imports so Vite does not emit unused theme chunks into the bundle.
const pruneUnusedSyntaxThemes: Plugin = {
	name: "ao-prune-unused-syntax-themes",
	apply: "build",
	enforce: "pre",
	resolveId(source) {
		if (isPrunableSyntaxThemeSpecifier(source)) return PRUNED_THEME_ID;
		return null;
	},
	load(id) {
		if (id === PRUNED_THEME_ID || isPrunableSyntaxThemePath(id)) {
			return "export default undefined;";
		}
		return null;
	},
};

// Electron Chromium loads woff2 natively; strip legacy woff and truetype
// fallbacks from KaTeX CSS so the build skips 40 unused font files (~0.8 MB).
const katexWoff2Only: Plugin = {
	name: "ao-katex-woff2-only",
	apply: "build",
	enforce: "pre",
	transform(code, id) {
		const normalized = id.replace(/\\/g, "/").split("?")[0] ?? "";
		if (!/\/katex\/dist\/katex(?:\.min)?\.css$/.test(normalized)) return null;
		const next = code.replace(
			/,\s*url\([^)]+\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g,
			"",
		);
		if (next === code) return null;
		return { code: next, map: null };
	},
};

// AO_REACT_COMPILER=0 disables the React 19 compiler for bisecting.
const REACT_COMPILER_ENABLED = process.env.AO_REACT_COMPILER !== "0";



export default defineConfig({
	envDir: false,
	define: {
		"import.meta.env.VITE_AO_GIT_BRANCH": JSON.stringify(DEV_BUILD_INFO.branch),
		"import.meta.env.VITE_AO_GIT_COMMIT": JSON.stringify(DEV_BUILD_INFO.commit),
		"import.meta.env.VITE_AO_GIT_WORKTREE": JSON.stringify(DEV_BUILD_INFO.worktree),
		"import.meta.env.VITE_AO_GIT_DIRTY": JSON.stringify(String(DEV_BUILD_INFO.isDirty)),
		"import.meta.env.VITE_AO_TEAMS": JSON.stringify("off"),
	},
	// "@/" → the renderer root (src/renderer), the shadcn/ui import convention.
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src/renderer", import.meta.url)),
			"@aoagents/product-ui": fileURLToPath(
				new URL("../packages/product-ui/src/index.ts", import.meta.url),
			),
			// The alias above resolves product-ui to its source, so that package's
			// own imports resolve from packages/product-ui/ — which only has a
			// node_modules if `npm ci` was run there too. CI does that; a
			// frontend-only install does not, and the failure mode is quiet: every
			// test importing product-ui dies at transform time with "failed to
			// resolve clsx", which reads as pre-existing breakage rather than a
			// missing install. Point both runtime deps at the frontend copies so
			// one install is enough.
			clsx: fileURLToPath(new URL("./node_modules/clsx", import.meta.url)),
			"tailwind-merge": fileURLToPath(
				new URL("./node_modules/tailwind-merge", import.meta.url),
			),
		},
	},
	// The app, plus the hidden page main renders cached artifact previews in.
	build: {
		outDir: ".vite/renderer/main_window",
		sourcemap: false,
		rollupOptions: {
			input: {
				index: fileURLToPath(new URL("./index.html", import.meta.url)),
				"artifact-snapshot": fileURLToPath(new URL("./artifact-snapshot.html", import.meta.url)),
			},
		},
	},
	worker: { plugins: () => [pruneUnusedSyntaxThemes] },
	server: { host: "127.0.0.1" },
	plugins: [
		TanStackRouterVite({
			routesDirectory: "./src/renderer/routes",
			generatedRouteTree: "./src/renderer/routeTree.gen.ts",
			target: "react",
			autoCodeSplitting: true,
		}),
		productUiReactBoundary,
		stripGithubMarkdownHas,
		pruneUnusedSyntaxThemes,
		katexWoff2Only,
		react(),
		...(REACT_COMPILER_ENABLED
			? [
					Promise.resolve(
						babel({
							presets: [reactCompilerPreset({ target: "19" })],
							// Keep node_modules excluded and skip unit/E2E test files so test
							// harnesses mutating mock objects are not auto-memoized.
							exclude: [/[\\/]node_modules[\\/]/, /\.(?:test|spec)\.[cm]?[jt]sx?(?:$|\?)/],
						}),
					).then((plugin) =>
						Object.assign(plugin, {
							// Run on production builds and Vitest; skip in Vite dev serve unless
							// AO_REACT_COMPILER=1 so dev:web / renderer-smoke cold starts stay fast.
							apply: (_config: unknown, env: { command: string }) =>
								env.command === "build" || Boolean(process.env.VITEST) || process.env.AO_REACT_COMPILER === "1",
						}),
					),
				]
			: []),
		tailwindcss(),
		injectCspMeta,
	],
	test: {
		environment: "jsdom",
		silent: "passed-only",
		testTimeout: 20_000,
		// Anchor node_modules at any depth: a bare "node_modules/**" replaces
		// vitest's default "**/node_modules/**" and only matches the root.
		// The docs site is its own package with its own Vitest config and
		// dependencies; the docs CI step runs its tests.
		exclude: ["**/node_modules/**", "dist/**", "dist-electron/**", "e2e/**", "src/docs/**"],
		globals: true,
		setupFiles: "./src/renderer/test/setup.ts",
	},
});
