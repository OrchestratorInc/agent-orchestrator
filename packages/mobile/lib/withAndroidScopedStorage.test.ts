import { createRequire } from "node:module";
import { expect, it } from "vitest";
import app from "../app.json";

type Manifest = { manifest: { application?: { $: Record<string, string> }[] } };
const require = createRequire(import.meta.url);
const { dropLegacyStorage } = require("../plugins/withAndroidScopedStorage") as { dropLegacyStorage(manifest: Manifest): Manifest };

it("drops only the legacy storage flag", () => {
	const manifest = { manifest: { application: [{ $: { "android:name": ".MainApplication", "android:requestLegacyExternalStorage": "true" } }] } };
	expect(dropLegacyStorage(manifest)).toEqual({ manifest: { application: [{ $: { "android:name": ".MainApplication" } }] } });
	expect(dropLegacyStorage({ manifest: {} })).toEqual({ manifest: {} });
});

// The plugin listed first changes the manifest last, so it has to come before
// the one that sets the flag. Neither photo saving nor its prompt text is used.
it("runs after expo-media-library, which asks for no more than reading photos", () => {
	const plugins = app.expo.plugins as (string | [string, unknown])[];
	const at = (name: string) => plugins.findIndex((plugin) => (Array.isArray(plugin) ? plugin[0] : plugin) === name);
	expect(at("./plugins/withAndroidScopedStorage")).toBeGreaterThanOrEqual(0);
	expect(at("./plugins/withAndroidScopedStorage")).toBeLessThan(at("expo-media-library"));
	expect(plugins[at("expo-media-library")]).toEqual(["expo-media-library", { savePhotosPermission: false, granularPermissions: ["photo"] }]);
});
