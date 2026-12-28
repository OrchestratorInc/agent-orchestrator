import { defineConfig } from "vite";
import { sentrySourceMaps } from "./vite.sentry";

const sentry = sentrySourceMaps();

// Keep node:sqlite external so Electron loads its built-in SQLite module at runtime.
export default defineConfig({
	// Set only by the release build (build-artifacts.yml). Without it a packaged
	// copy never initializes Sentry (src/shared/sentry-config.ts).
	define: {
		"process.env.AO_PUBLISHED_BUILD": JSON.stringify(process.env.AO_PUBLISHED_BUILD === "1" ? "1" : ""),
	},
	plugins: sentry.plugins,
	build: {
		sourcemap: sentry.sourcemap,
		rollupOptions: {
			external: ["node:sqlite"],
		},
	},
});
