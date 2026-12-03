// cloud_environment: which AO Cloud this app is configured for, on every desktop
// and daemon telemetry event, so events from a build pointed at a
// non-production cloud can be filtered out. Never the URL itself. Electron main
// derives it (main/cloud-environment.ts) and hands it to the renderer and the
// daemon (ports.ValidCloudEnvironment has the same vocabulary).
//
// - production: the AO Cloud API base a release build ships with;
// - other: any other configured AO Cloud API base;
// - none: no AO Cloud is configured.
export const CLOUD_ENVIRONMENTS = ["production", "other", "none"] as const;
export type CloudEnvironment = (typeof CLOUD_ENVIRONMENTS)[number];

const ENVIRONMENTS = new Set<string>(CLOUD_ENVIRONMENTS);

/** The value when it is in the vocabulary, else undefined (never passed on). */
export function cloudEnvironment(value: unknown): CloudEnvironment | undefined {
	return typeof value === "string" && ENVIRONMENTS.has(value) ? (value as CloudEnvironment) : undefined;
}
