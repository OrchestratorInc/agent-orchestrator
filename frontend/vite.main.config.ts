import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import {
	buildExternalEngineNodePathBanner,
	resolveBrowserEngine,
	resolveBrowserEngineAliases,
	resolveExternalBrowserEngineNodeModules,
} from "./scripts/resolve-browser-engine.mjs";
import { sentrySourceMaps } from "./vite.sentry";

const frontendRoot = path.dirname(fileURLToPath(import.meta.url));
const sentry = sentrySourceMaps();
const browserEngine = resolveBrowserEngine(frontendRoot);
const hasPrivateBrowserEngine = browserEngine !== null;
const browserEngineVersion = browserEngine
	? JSON.parse(readFileSync(path.join(browserEngine.root, "package.json"), "utf8")).version
	: "";
const externalEngineBanner = buildExternalEngineNodePathBanner(
	resolveExternalBrowserEngineNodeModules(frontendRoot),
);
const rollupOutput = {
	...(externalEngineBanner ? { banner: externalEngineBanner } : {}),
	// Official release builds upload .vite/build/*.js.map as a public workflow
	// artifact for Sentry. Strip sourcesContent whenever the private browser
	// engine resolves so its source is never embedded in the public artifact
	// while keeping mappings, names, and Sentry debug IDs intact.
	...(hasPrivateBrowserEngine && sentry.sourcemap ? { sourcemapExcludeSources: true } : {}),
};

// Keep node:sqlite external so Electron loads its built-in SQLite module at runtime.
// quickjs-emscripten-core / @jitl/quickjs-wasmfile-release-sync load Emscripten
// .wasm binaries beside their CJS modules. Keep them out of the bundle too, so dev
// and packaged apps load them directly from node_modules (unpacked outside
// app.asar for worker_threads).
export default defineConfig({
	resolve: {
		alias: {
			...resolveBrowserEngineAliases(frontendRoot),
		},
	},
	// Set only by the release build (build-artifacts.yml). Without it a packaged
	// copy never initializes Sentry (src/shared/sentry-config.ts).
	define: {
		"process.env.AO_PUBLISHED_BUILD": JSON.stringify(process.env.AO_PUBLISHED_BUILD === "1" ? "1" : ""),
		"process.env.AO_BROWSER_ENGINE_VERSION": JSON.stringify(browserEngineVersion),
	},
	plugins: sentry.plugins,
	build: {
		sourcemap: sentry.sourcemap,
		rollupOptions: {
			external: [
				"node:sqlite",
				"quickjs-emscripten-core",
				/^@jitl\/quickjs-/,
			],
			...(Object.keys(rollupOutput).length > 0 ? { output: rollupOutput } : {}),
		},
	},
});
