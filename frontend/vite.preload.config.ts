import { defineConfig } from "vite";

export default defineConfig(({ mode }) => {
	if (!["preload", "annotate-preload", "privacy-guide-preload"].includes(mode)) throw new Error("Unknown preload");
	return {
		envDir: false,
		publicDir: false,
		build: {
			target: "node22",
			outDir: ".vite/build",
			emptyOutDir: false,
			ssr: "src/" + mode + ".ts",
			rollupOptions: {
				external: ["electron"],
				output: { format: "cjs", entryFileNames: mode + ".js", codeSplitting: false },
			},
		},
	};
});
