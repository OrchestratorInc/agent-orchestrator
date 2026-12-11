import { describe, expect, it } from "vitest";
import { sentrySourceMaps, stampAssetDebugIds } from "./vite.sentry";

describe("release source maps", () => {
	it("emits nothing for a build that is not published", () => {
		expect(sentrySourceMaps({})).toEqual({ sourcemap: false, plugins: [] });
	});

	it("emits hidden maps with the Sentry debug ID plugin for a published build", () => {
		const config = sentrySourceMaps({ AO_PUBLISHED_BUILD: "1" });
		expect(config.sourcemap).toBe("hidden");
		expect(config.plugins.length).toBeGreaterThan(0);
	});
});

describe("worker source map debug IDs", () => {
	it("copies a worker asset's debug ID into its source map", () => {
		const id = "d9b22dcc-39f9-46a0-bc62-993fb2c3bedc";
		const bundle = {
			"assets/w-1.js": { type: "asset", fileName: "assets/w-1.js", source: `self.x=1;\n//# debugId=${id}\n` },
			"assets/w-1.js.map": { type: "asset", fileName: "assets/w-1.js.map", source: JSON.stringify({ version: 3, file: "w-1.js" }) },
			"assets/plain.js": { type: "asset", fileName: "assets/plain.js", source: "self.y=1;" },
			"assets/plain.js.map": { type: "asset", fileName: "assets/plain.js.map", source: JSON.stringify({ version: 3 }) },
		};
		stampAssetDebugIds(bundle as never);
		expect(JSON.parse(bundle["assets/w-1.js.map"].source)).toMatchObject({ debugId: id, debug_id: id });
		expect(JSON.parse(bundle["assets/plain.js.map"].source)).toEqual({ version: 3 });
	});
});
