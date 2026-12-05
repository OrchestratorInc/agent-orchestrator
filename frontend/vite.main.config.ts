import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import {
	buildExternalEngineNodePathBanner,
	resolveBrowserEngineAliases,
	resolveExternalBrowserEngineNodeModules,
} from "./scripts/resolve-browser-engine.mjs";
import { sentrySourceMaps } from "./vite.sentry";

const frontendRoot = path.dirname(fileURLToPath(import.meta.url));
const sentry = sentrySourceMaps();
const externalEngineBanner = buildExternalEngineNodePathBanner(
	resolveExternalBrowserEngineNodeModules(frontendRoot),
);

// better-sqlite3 is a native module rebuilt for Electron by Forge, and
// quickjs-emscripten-core / @jitl/quickjs-wasmfile-release-sync load Emscripten
// .wasm binaries beside their CJS modules. Keep both out of Vite's bundle so
// dev and packaged apps load them directly from node_modules (unpacked outside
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
	},
	plugins: sentry.plugins,
	build: {
		sourcemap: sentry.sourcemap,
		rollupOptions: {
			external: [
				"better-sqlite3",
				"quickjs-emscripten-core",
				/^@jitl\/quickjs-/,
			],
			...(externalEngineBanner ? { output: { banner: externalEngineBanner } } : {}),
		},
	},
});
