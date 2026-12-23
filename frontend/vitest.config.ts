// `vitest run` only auto-loads vite.config.ts / vitest.config.ts — it never
// sees Forge's per-target vite.*.config.ts files, so the renderer config's
// `test` block (jsdom environment, setup file) was dead config and every
// DOM-touching test failed with "window is not defined". Re-export the
// renderer config so tests run under the same plugins and test settings.
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { selectVitestShard } from "../.github/scripts/ci-shard.mjs";
import rendererConfig from "./vite.renderer.config";

const frontendRoot = fileURLToPath(new URL(".", import.meta.url));

class DurationBalancedSequencer extends BaseSequencer {
	override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
		const shard = this.ctx.config.shard;
		if (!shard) return files;
		return selectVitestShard(files, shard.index - 1, shard.count, (spec) =>
			relative(frontendRoot, spec.moduleId).replaceAll("\\", "/"),
		);
	}
}

export default mergeConfig(
	rendererConfig,
	defineConfig({
		test: {
			sequence: {
				sequencer: DurationBalancedSequencer,
			},
		},
	}),
);
