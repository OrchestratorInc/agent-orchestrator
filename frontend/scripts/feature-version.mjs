// Pure version math shared by the feature-build CI workflow. Kept dependency-free
// ESM so `node scripts/feature-version.mjs` runs it directly in CI and vitest
// unit-tests it. The app does NOT compute versions; it only reads its injected
// app.getVersion(), so this lives in scripts/, not src/.

import { computeNightlyVersion } from "./nightly-version.mjs";

// computeFeatureVersion builds X.Y.(Z+1)-pr<pr>.<YYYYMMDDHHMM>+<shortSha>: the
// nightly version with pr<pr> as the prerelease identifier, which the update
// channel filters on. The updater refuses a version below the installed one.
export function computeFeatureVersion(baseVersion, pr, shortSha, nowIso) {
	return computeNightlyVersion(baseVersion, new Date(nowIso), shortSha).replace("-nightly.", `-pr${pr}.`);
}

// parseFeatureBuild extracts { pr, base } from a feature version string.
// Accepts versions with or without a leading `v` and with or without build
// metadata (the `+sha` suffix). Returns null for non-feature versions.
export function parseFeatureBuild(version) {
	const bare = String(version).replace(/^(desktop-)?v/, "");
	// Match: <base>-pr<digits>.<timestamp>[+<meta>]
	const m = /^(.+)-pr(\d+)\.\d{12}/.exec(bare);
	if (!m) return null;
	return { base: m[1], pr: Number(m[2]) };
}

// CLI entry for CI: node scripts/feature-version.mjs <baseVersion> <pr> <shortSha>
if (import.meta.url === `file://${process.argv[1]}`) {
	const [, , baseVersion, pr, shortSha] = process.argv;
	if (!baseVersion || !pr || !shortSha) {
		process.stderr.write("usage: node feature-version.mjs <baseVersion> <pr> <shortSha>\n");
		process.exit(2);
	}
	process.stdout.write(computeFeatureVersion(baseVersion, pr, shortSha, new Date().toISOString()));
}
