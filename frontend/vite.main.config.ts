import { builtinModules } from "node:module";
import { defineConfig } from "vite";

export default defineConfig({
	envDir: false,
	define: { MAIN_WINDOW_VITE_DEV_SERVER_URL: "undefined", MAIN_WINDOW_VITE_NAME: JSON.stringify("main_window") },
	publicDir: false,
	resolve: { conditions: ["node"] },
	build: {
		target: "node22",
		outDir: ".vite/build",
		emptyOutDir: true,
		ssr: "src/main.ts",
		rollupOptions: {
			external: ["electron", "bufferutil", "utf-8-validate", ...builtinModules, /^node:/],
			output: { format: "cjs", entryFileNames: "main.js" },
		},
	},
	ssr: { noExternal: true },
});
