// The experiments Settings › Experimental lists. Each one is off until the
// person turns on both the master switch and the experiment itself.
//
// Plain data with no React Native import, so the model, its tests and the
// telemetry allowlist (events.ts) can all read it.
//
// Adding one: give it a new id (it becomes the telemetry property
// `experiment_<id>` and part of the Sentry tag) and record the release it
// first ships in. Leave out devOnly, or store builds never list it. Remove the
// entry, and every check of it, once the feature ships to everyone or is
// dropped.
//
// Checking one (store.ts):
// - In a component, useExperiment(id). It follows the switches as they change.
// - In code that runs at start-up, await experimentOnWhenLoaded(id). The
//   saved switches arrive a moment after launch, and until then every
//   experiment reads off.
// - Elsewhere outside React, experimentOn(id), read each time it matters.
//   An answer kept from earlier misses a switch turned on or off since.
//
// Native code: the switches gate only what JS reaches, so native code must
// run only when JS calls it while the experiment is on. Set nativeModule so
// an over-the-air update reaching an older store build hides the experiment
// rather than calling a module that is not there. Some native changes take
// effect as soon as a build contains them, whatever the switches say, so they
// reach everyone on that build:
// - permissions and their Info.plist or AndroidManifest entries, which can
//   prompt the person or show in the store listing
// - entitlements and capabilities
// - widgets, extensions and Live Activities
// - background tasks and app delegate or lifecycle hooks
// - config plugin changes to the native projects
// Keep those out of an experiment, or make the native side off by default
// until JS turns it on.
//
// The switches live on the phone only. An experiment that needs something
// new from the daemon or Cloud still copes with ones that lack it.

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
	 * build or the other platform, does not list it. See "Native code" above
	 * for what this does not cover.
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
	{
		id: "model-picker",
		title: "Model picker",
		description: "Picks the agent and model from a sliding picker in chat and New task, with every model each agent offers.",
		addedIn: "2.5.0",
	},
];

export const EXPERIMENT_IDS: readonly string[] = EXPERIMENTS.map((experiment) => experiment.id);
