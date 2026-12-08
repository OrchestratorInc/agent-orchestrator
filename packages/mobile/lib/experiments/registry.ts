// The experiments Settings › Experimental lists. Each one is off until the
// person turns on both the master switch and the experiment itself.
//
// Plain data with no React Native import, so the model, its tests and the
// telemetry allowlist (events.ts) can all read it.
//
// Adding one: give it a new id (it becomes the telemetry property
// `experiment_<id>` and part of the Sentry tag), read it with
// useExperiment(id), and record the release it first ships in. Remove the
// entry, and every check of it, once the feature ships to everyone or is
// dropped.

export type ExperimentPlatform = "ios" | "android";

export type ExperimentDefinition = {
	/** Short, unique and plain: lowercase letters, digits and dashes. */
	readonly id: string;
	readonly title: string;
	/** One line saying what turning it on changes. */
	readonly description: string;
	/** Only these platforms list it; every platform when absent. */
	readonly platforms?: readonly ExperimentPlatform[];
	/**
	 * The native module it needs. A build without that module, an older store
	 * build or the other platform, does not list it.
	 */
	readonly nativeModule?: string;
	/** Listed in development builds only. */
	readonly devOnly?: boolean;
	/** The app version it first shipped in, so old experiments get noticed and removed. */
	readonly addedIn: string;
};

export const EXPERIMENTS: readonly ExperimentDefinition[] = [
	{
		id: "sample",
		title: "Sample experiment",
		description: "Changes nothing. Here so development builds can try the Experimental page.",
		devOnly: true,
		addedIn: "2.5.0",
	},
];

export const EXPERIMENT_IDS: readonly string[] = EXPERIMENTS.map((experiment) => experiment.id);
