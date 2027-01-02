// defineConfig comes from vitest/config (a superset of vite's) so the `test`
// block typechecks; vitest itself must be pointed at this file explicitly
// (package.json test script) because it only auto-discovers vite.config.*.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import type { ConfigEnv, Plugin, PluginOption, UserConfig } from "vite";
import { fileURLToPath, URL } from "node:url";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolveBrowserEngineAliases } from "./scripts/resolve-browser-engine.mjs";
import { ARTIFACT_SNAPSHOT_SCHEME } from "./src/shared/artifact-snapshot";
import { LOCAL_FILE_SCHEME } from "./src/shared/local-file";
import { DEFAULT_POSTHOG_HOST } from "./src/shared/posthog-config";
import { parseTeamsFlag } from "./src/shared/teams-flag";
import { devApiProxy } from "./vite.dev-api";
import { sentrySourceMaps } from "./vite.sentry";

const FRONTEND_ROOT = path.dirname(fileURLToPath(import.meta.url));

// Read once, when the renderer is built or served: a value that is neither
// "on" nor "off" stops here instead of shipping a build that guessed.
const TEAMS_FLAG = parseTeamsFlag(process.env.VITE_AO_TEAMS);

const POSTHOG_ORIGINS = (() => {
	const configured = process.env.VITE_AO_POSTHOG_HOST?.trim() || DEFAULT_POSTHOG_HOST;
	if (!configured) return [];
	let url: URL;
	try {
		url = new URL(configured);
	} catch {
		return [];
	}
	// posthog-js serves capture from api_host but fetches remote config from a
	// sibling "-assets" host it derives from the same name, so a CSP built only
	// from api_host blocks that request and logs a console error on every launch
	// of a packaged build. Capture is unaffected (it uses api_host), and AO
	// ignores what remote config offers, since replay, flags, and surveys are all
	// disabled in the client. Allowing the origin only silences the error; the
	// client settings still win over anything the server would say.
	//
	// The asset_host option deliberately does not cover this: per its own docs it
	// "only applies to /static/* asset paths; dynamic assets like remote config
	// continue to use the regular asset host derived from api_host".
	// Scoped to PostHog Cloud, matching what posthog-js itself does: it only
	// rewrites to an "-assets" sibling for *.posthog.com. A self-hosted instance
	// or a loopback capture endpoint serves everything from one origin, and
	// deriving there would emit a nonsense entry (127.0.0.1 would become
	// "127-assets.0.0.1").
	const origins = [url.origin];
	if (/\.posthog\.com$/i.test(url.hostname)) {
		const assetsHost = url.hostname.replace(/^([^.]+)\./, "$1-assets.");
		if (assetsHost !== url.hostname) origins.push(`${url.protocol}//${assetsHost}`);
	}
	return origins;
})();

function gitValue(args: string[], fallback: string): string {
	if (process.env.VITEST) return fallback;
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

const DEV_BUILD_INFO = {
	branch: gitValue(["branch", "--show-current"], "main"),
	commit: gitValue(["rev-parse", "--short", "HEAD"], "unknown"),
	worktree: gitValue(["rev-parse", "--show-toplevel"], "unknown"),
	isDirty: Boolean(gitValue(["status", "--porcelain", "--untracked-files=all"], "")),
};

// Cloud terminals attach over a ticketed wss:// dialed directly from the
// renderer (the WorkOS token stays in the main process; the single-use ticket
// is the socket's whole authorization — see lib/cloud-terminal-mux.ts), so the
// packaged CSP must allow the control-plane origin or every cloud terminal
// stays on "Connecting…" forever in built apps. The runtime URL is a daemon
// setting the build cannot read; list the baked defaults and fold in a
// developer's AO_CLOUD_CONTROL_PLANE_URL override so a custom control plane
// keeps a working terminal in packaged builds too.
// The hosted cloud control planes, plus AO_CLOUD_CONTROL_PLANE_URL when set.
const CLOUD_CP_ORIGINS = (() => {
	const origins = ["https://staging-api.aoagents.dev", "https://api.aoagents.dev"];
	const override = process.env.AO_CLOUD_CONTROL_PLANE_URL?.trim();
	if (!override) return origins;
	let url: URL;
	try {
		url = new URL(override);
	} catch {
		return origins;
	}
	const origin = `${url.protocol === "http:" ? "http:" : "https:"}//${url.host}`;
	if (!origins.includes(origin)) origins.push(origin);
	return origins;
})();

// Where published artifact links serve their files (one subdomain per link),
// framed by the Artifacts page's preview of a link shared with this person.
const SHARE_CONTENT_ORIGINS = ["https://*.orchestratorusercontent-staging.com", "https://*.orchestratorusercontent.com"];

// A video attached to a GitHub PR body redirects from github.com to this S3 host.
const GITHUB_VIDEO_ORIGINS = ["https://github.com", "https://github-production-user-asset-6210df.s3.amazonaws.com"];

const CLOUD_CP_WS_ORIGINS = CLOUD_CP_ORIGINS.map((origin) => origin.replace(/^http/, "ws"));

// CSP for the renderer. The daemon is loopback-only, so network access is
// pinned to 127.0.0.1 (REST + SSE over http, terminal mux over ws), plus the
// cloud control-plane websocket origins above. The policy is injected here
// rather than written into index.html so the serve variant can differ,
// relaxed only where the dev server itself needs it. Only the build injects
// it (injectCspMeta below is build-only), so the dev app runs with no CSP at
// all: a missing source works in dev and fails only in a packaged build, as
// the cloud-terminal block in #4666 and the blob: attachment tiles did. Check
// any new resource scheme against this list by hand.
export function inlineScriptHashes(html: string): string[] {
	const hashes: string[] = [];
	for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
		const hash = createHash("sha256").update(match[1].replace(/\r\n/g, "\n")).digest("base64");
		hashes.push(`'sha256-${hash}'`);
	}
	return hashes;
}

/** Wrapped is framed with srcdoc, which inherits this policy, so its own script needs a hash here too. */
const WRAPPED_PAGE = fileURLToPath(new URL("./src/renderer/components/wrapped/template.html", import.meta.url));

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
		// Repository avatars can come from self-hosted SCM instances whose origins
		// are only known at runtime. Keep the broad exception limited to images;
		// scripts, connections, frames, and other resource classes remain scoped.
		//
		// blob: in img-src, media-src and connect-src is for object URLs the
		// renderer makes from bytes it already holds: a file the user just sent
		// draws its tile from the composer's copy (sent-attachment-previews.ts),
		// and copying an image re-encodes it through one. Only the renderer's own
		// scripts can mint a blob: URL, so it opens no network access.
		//
		// The snapshot scheme is where main serves the cached artifact previews that gallery cards
		// show as plain images (main/artifact-snapshots.ts). 'self' is only the app:// origin, so
		// without it every cached card is refused in a packaged build and falls back to live.
		`img-src 'self' data: blob: http://127.0.0.1:* http://*.localhost:* https: ${ARTIFACT_SNAPSHOT_SCHEME}: ${LOCAL_FILE_SCHEME}:`,
		// A cloud session's audio and video artifacts stream from its control plane;
		// a shared video plays from its link's file host, which redirects to the
		// video host (both under the share content origins).
		// Local outside-workspace media streams from the token-gated ao-local-file: protocol.
		[`media-src 'self' blob: http://127.0.0.1:* http://*.localhost:* ${LOCAL_FILE_SCHEME}:`, ...CLOUD_CP_ORIGINS, ...SHARE_CONTENT_ORIGINS, ...GITHUB_VIDEO_ORIGINS].join(" "),
		"font-src 'self' data:",
		[
			"connect-src",
			"'self'",
			"data:",
			// A just-sent PDF or text file is read from its object URL (see img-src).
			"blob:",
			// Outside-workspace PDFs are fetched by PDF.js from the token-gated local-file protocol.
			`${LOCAL_FILE_SCHEME}:`,
			"http://127.0.0.1:*",
			"ws://127.0.0.1:*",
			// Session artifact files are read from the daemon's artifact preview
			// origin (ao-preview-artifact.<id>.localhost:<port>), a subdomain of
			// localhost that 'self' and 127.0.0.1 do not cover.
			"http://*.localhost:*",
			// Vite serves on localhost, which 'self' does not cover for the ws://
			// HMR socket.
			mode === "serve" ? "ws://localhost:*" : "",
			...POSTHOG_ORIGINS,
			...CLOUD_CP_WS_ORIGINS,
			// Cloud dictation streams audio straight to its provider (dictation-direct.ts).
			"wss://api.elevenlabs.io",
		]
			.filter(Boolean)
			.join(" "),
		"object-src 'none'",
		"base-uri 'self'",
		// Agent HTML renders (RenderFrame) are the only frames: sandboxed pages
		// served by the loopback daemon.
		// 'self' lets dev:web, whose API base is relative, frame a page; the page
		// keeps its own sandbox from the daemon's CSP header either way.
		// *.localhost is the inline-artifact origin an HTML artifact is framed from.
		// A cloud session's HTML artifact is framed from its control plane, whose
		// response CSP sandboxes it.
		["frame-src 'self' http://127.0.0.1:* http://*.localhost:*", ...CLOUD_CP_ORIGINS, ...SHARE_CONTENT_ORIGINS].join(" "),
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
						content: contentSecurityPolicy("build", [...inlineScriptHashes(html), ...inlineScriptHashes(readFileSync(WRAPPED_PAGE, "utf8"))]),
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

// The spreadsheet grid is built on a newer lucide-react than the app's, and names
// two icons this one lacks. Both are in its own toolbar, which the app hides.
const NEWER_LUCIDE_ICONS = { ArrowsToAxisHorizontal: "MoveHorizontal", ScanSquare: "Scan" };
const sheetGridIcons: Plugin = {
	name: "sheet-grid-icons",
	transform(code, id) {
		if (!/@ironcalc\/workbook\/dist\/ironcalc\.js/.test(id)) return null;
		return { code: Object.entries(NEWER_LUCIDE_ICONS).reduce((next, [missing, own]) => next.replace(`${missing} as `, `${own} as `), code), map: null };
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

// Run on production builds and Vitest; skip in Vite dev serve unless
// AO_REACT_COMPILER=1 so dev:web / renderer-smoke cold starts stay fast.
const compilesReact = (command: ConfigEnv["command"]) =>
	REACT_COMPILER_ENABLED &&
	(command === "build" || Boolean(process.env.VITEST) || process.env.AO_REACT_COMPILER === "1");

function reactWhen(plugins: PluginOption[], active: (command: ConfigEnv["command"]) => boolean): PluginOption[] {
	return (plugins as Plugin[]).map((plugin) => {
		const { apply } = plugin;
		return Object.assign(plugin, {
			apply: (config: UserConfig, env: ConfigEnv) =>
				active(env.command) && (typeof apply === "function" ? apply(config, env) : !apply || apply === env.command),
		});
	});
}

const sentry = sentrySourceMaps();
const devApi = devApiProxy();

export default defineConfig({
	define: {
		"import.meta.env.VITE_AO_GIT_BRANCH": JSON.stringify(DEV_BUILD_INFO.branch),
		"import.meta.env.VITE_AO_GIT_COMMIT": JSON.stringify(DEV_BUILD_INFO.commit),
		"import.meta.env.VITE_AO_GIT_WORKTREE": JSON.stringify(DEV_BUILD_INFO.worktree),
		"import.meta.env.VITE_AO_GIT_DIRTY": JSON.stringify(String(DEV_BUILD_INFO.isDirty)),
		"import.meta.env.VITE_AO_TEAMS": JSON.stringify(TEAMS_FLAG),
		"import.meta.env.VITE_AO_SKIP_INTRO": JSON.stringify(process.env.AO_DEV_SKIP_INTRO ?? ""),
	},
	// "@/" → the renderer root (src/renderer), the shadcn/ui import convention.
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src/renderer", import.meta.url)),
			...resolveBrowserEngineAliases(FRONTEND_ROOT),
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
	// Pre-bundled, it would go past sheetGridIcons.
	optimizeDeps: { exclude: ["@ironcalc/workbook"], include: ["@ironcalc/workbook > react-colorful"] },
	// The app, plus the hidden page main renders cached artifact previews in.
	build: {
		sourcemap: sentry.sourcemap,
		rollupOptions: {
			input: {
				index: fileURLToPath(new URL("./index.html", import.meta.url)),
				"artifact-snapshot": fileURLToPath(new URL("./artifact-snapshot.html", import.meta.url)),
			},
		},
	},
	// Workers (the diff parser) build with their own plugin list, so they need
	// their own Sentry plugin to get a debug ID; build.sourcemap covers their maps.
	worker: {
		plugins: () => [pruneUnusedSyntaxThemes, ...sentrySourceMaps().plugins],
	},
	// Dev proxy for VITE_NO_ELECTRON=1 browser preview — forwards /api and /mux
	// to the daemon named by AO_DEV_API_TARGET. The daemon still refuses the
	// browser's own same-origin requests (cors.go), so only header-less tooling
	// gets through. Unset, nothing is forwarded (vite.dev-api.ts).
	server: {
		proxy: devApi.proxy,
	},
	plugins: [
		TanStackRouterVite({
			routesDirectory: "./src/renderer/routes",
			generatedRouteTree: "./src/renderer/routeTree.gen.ts",
			target: "react",
			autoCodeSplitting: true,
		}),
		productUiReactBoundary,
		sheetGridIcons,
		stripGithubMarkdownHas,
		pruneUnusedSyntaxThemes,
		katexWoff2Only,
		...reactWhen(
			react({
				compiler: { target: "19" },
				// Keep node_modules excluded and skip unit/E2E test files so test
				// harnesses mutating mock objects are not auto-memoized.
				exclude: [/[\\/]node_modules[\\/]/, /\.(?:test|spec)\.[cm]?[jt]sx?(?:$|\?)/],
			}),
			compilesReact,
		),
		...reactWhen(react(), (command) => !compilesReact(command)),
		tailwindcss(),
		injectCspMeta,
		...devApi.plugins,
		...sentry.plugins,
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
