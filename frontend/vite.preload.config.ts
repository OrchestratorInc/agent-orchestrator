import { defineConfig } from "vite";
import { sentrySourceMaps } from "./vite.sentry";

const sentry = sentrySourceMaps();

// Forge's VitePlugin handles the rest of the preload build configuration.
// Release builds add hidden source maps and Sentry debug IDs, as for main.
export default defineConfig({
	plugins: sentry.plugins,
	build: {
		sourcemap: sentry.sourcemap,
	},
});
