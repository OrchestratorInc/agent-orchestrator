// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
	activeExperimentIds,
	availableExperiments,
	INITIAL_EXPERIMENTS,
	isExperimentOn,
	parseExperimentsState,
	serializeExperimentsState,
	withExperiment,
	withMasterSwitch,
	type ExperimentEnvironment,
} from "./model";
import { EXPERIMENTS, type ExperimentDefinition } from "./registry";

const A: ExperimentDefinition = { id: "alpha", title: "Alpha", description: "First.", addedIn: "2.5.0" };
const B: ExperimentDefinition = { id: "beta-two", title: "Beta", description: "Second.", addedIn: "2.5.0" };
const IOS_ONLY: ExperimentDefinition = { id: "ios-only", title: "iOS", description: "iOS.", platforms: ["ios"], addedIn: "2.5.0" };
const NATIVE: ExperimentDefinition = { id: "native", title: "Native", description: "Native.", nativeModule: "AONative", addedIn: "2.5.0" };
const DEV: ExperimentDefinition = { id: "dev", title: "Dev", description: "Dev.", devOnly: true, addedIn: "2.5.0" };

// The saved switches arrive only when a test releases them.
const storage = vi.hoisted(() => {
	let release: (raw: string | null) => void = () => {};
	const saved = new Promise<string | null>((resolve) => { release = resolve; });
	return { saved, release: (raw: string | null) => release(raw) };
});
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: () => storage.saved, setItem: async () => {} } }));
vi.mock("react-native", () => ({ NativeModules: {}, Platform: { OS: "ios" } }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));

const release: ExperimentEnvironment = { platform: "android", dev: false, hasNativeModule: () => false };
const ids = [A.id, B.id];

describe("experiments", () => {
	it("are all off until the master switch and the experiment are both turned on", () => {
		expect(isExperimentOn(INITIAL_EXPERIMENTS, A.id, [A, B])).toBe(false);
		const chosen = withExperiment(INITIAL_EXPERIMENTS, A.id, true);
		expect(isExperimentOn(chosen, A.id, [A, B])).toBe(false);
		const on = withMasterSwitch(chosen, true);
		expect(isExperimentOn(on, A.id, [A, B])).toBe(true);
		expect(isExperimentOn(on, B.id, [A, B])).toBe(false);
		expect(activeExperimentIds(withMasterSwitch(INITIAL_EXPERIMENTS, true), [A, B])).toEqual([]);
	});

	it("remember each choice while the master switch is off", () => {
		const on = withExperiment(withExperiment(withMasterSwitch(INITIAL_EXPERIMENTS, true), B.id, true), A.id, true);
		const off = withMasterSwitch(on, false);
		expect(activeExperimentIds(off, [A, B])).toEqual([]);
		expect(activeExperimentIds(withMasterSwitch(off, true), [A, B])).toEqual([A.id, B.id]);
	});

	it("survive a save and load, keeping only known experiments and real choices", () => {
		const state = withExperiment(withMasterSwitch(INITIAL_EXPERIMENTS, true), A.id, true);
		expect(parseExperimentsState(serializeExperimentsState(state), ids)).toEqual(state);
		expect(parseExperimentsState(JSON.stringify({ enabled: true, chosen: { alpha: true, removed: true, "beta-two": "yes" } }), ids))
			.toEqual({ enabled: true, chosen: { alpha: true } });
		for (const raw of [null, "", "{", "[]", "null", JSON.stringify({ enabled: "true", chosen: [] })]) {
			expect(parseExperimentsState(raw, ids)).toEqual(INITIAL_EXPERIMENTS);
		}
	});

	it("list only experiments this phone can run, and never run one it cannot", () => {
		expect(availableExperiments([A, IOS_ONLY, NATIVE, DEV], release)).toEqual([A]);
		expect(availableExperiments([A, IOS_ONLY, NATIVE, DEV], { platform: "ios", dev: true, hasNativeModule: (name) => name === "AONative" }))
			.toEqual([A, IOS_ONLY, NATIVE, DEV]);
		const chosen = withExperiment(withMasterSwitch(INITIAL_EXPERIMENTS, true), IOS_ONLY.id, true);
		expect(isExperimentOn(chosen, IOS_ONLY.id, availableExperiments([IOS_ONLY], release))).toBe(false);
	});

	// Start-up code runs before the saved switches arrive, when everything reads off.
	it("wait for the saved switches when asked, instead of reading off", async () => {
		vi.stubGlobal("__DEV__", true);
		const { experimentOn, experimentOnWhenLoaded } = await import("./store");
		const answer = experimentOnWhenLoaded("sample");
		expect(experimentOn("sample")).toBe(false);
		storage.release(JSON.stringify({ enabled: true, chosen: { sample: true } }));
		await expect(answer).resolves.toBe(true);
		expect(experimentOn("sample")).toBe(true);
		vi.unstubAllGlobals();
	});

	// Ids become telemetry property names (experiment_<id>) and a Sentry tag, so
	// they stay short, unique and plain.
	it("have unique, plain ids and words to show", () => {
		expect(new Set(EXPERIMENTS.map((experiment) => experiment.id)).size).toBe(EXPERIMENTS.length);
		for (const experiment of EXPERIMENTS) {
			expect(experiment.id).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
			expect(experiment.title.trim()).not.toBe("");
			expect(experiment.description.trim()).not.toBe("");
		}
	});
});
