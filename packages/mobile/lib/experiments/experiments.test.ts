// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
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

type Phone = {
	getItem?: () => Promise<string | null>;
	setItem?: (key: string, value: string) => Promise<void>;
	os?: "ios" | "android";
	dev?: boolean;
	nativeModules?: readonly string[];
};

// A fresh store on a phone of the test's choosing, listing A, B, IOS_ONLY, NATIVE and DEV.
async function storeOn(phone: Phone = {}) {
	vi.resetModules();
	vi.stubGlobal("__DEV__", phone.dev ?? false);
	vi.doMock("@react-native-async-storage/async-storage", () => ({ default: {
		getItem: phone.getItem ?? (async () => null),
		setItem: phone.setItem ?? (async () => {}),
	} }));
	vi.doMock("react-native", () => ({ NativeModules: {}, Platform: { OS: phone.os ?? "android" } }));
	vi.doMock("expo", () => ({
		requireOptionalNativeModule: (name: string) => (phone.nativeModules?.includes(name) ? {} : null),
	}));
	const experiments = [A, B, IOS_ONLY, NATIVE, DEV];
	vi.doMock("./registry", () => ({ EXPERIMENTS: experiments, EXPERIMENT_IDS: experiments.map((experiment) => experiment.id) }));
	return import("./store");
}

function deferred() {
	let resolve: (raw: string | null) => void = () => {};
	const promise = new Promise<string | null>((done) => { resolve = done; });
	return { promise, resolve };
}

const ALL_ON = JSON.stringify({ enabled: true, chosen: { alpha: true, "beta-two": true, "ios-only": true, native: true, dev: true } });

afterEach(() => { vi.unstubAllGlobals(); });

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
		const saved = deferred();
		const getItem = vi.fn(() => saved.promise);
		const store = await storeOn({ getItem });
		const answer = store.experimentOnWhenLoaded(A.id);
		expect(store.experimentOn(A.id)).toBe(false);
		saved.resolve(ALL_ON);
		await expect(answer).resolves.toBe(true);
		expect(store.experimentOn(A.id)).toBe(true);
		await store.loadExperiments();
		expect(getItem).toHaveBeenCalledTimes(1);
	});

	// What a person who never opened Settings › Experimental, or whose phone lost
	// the saved switches, gets: nothing runs, and nothing throws.
	it("stay off with nothing saved, unreadable storage or damaged data", async () => {
		for (const getItem of [async () => null, async () => "{", async () => "null", () => Promise.reject(new Error("disk"))]) {
			const store = await storeOn({ getItem });
			await expect(store.experimentOnWhenLoaded(A.id)).resolves.toBe(false);
			expect(store.activeExperiments()).toEqual([]);
		}
	});

	it("keep working when the switches cannot be saved", async () => {
		const store = await storeOn({ setItem: () => Promise.reject(new Error("disk full")) });
		await store.loadExperiments();
		store.setExperimentsEnabled(true);
		store.setExperiment(A.id, true);
		expect(store.experimentOn(A.id)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	it("keep a switch flipped before the saved switches arrive, and the saved ones it didn't touch", async () => {
		const saved = deferred();
		const setItem = vi.fn(async (_key: string, _value: string) => {});
		const store = await storeOn({ getItem: () => saved.promise, setItem });
		store.setExperimentsEnabled(true);
		store.setExperiment(B.id, false);
		expect(setItem).not.toHaveBeenCalled();
		saved.resolve(JSON.stringify({ enabled: false, chosen: { alpha: true, "beta-two": true } }));
		await store.loadExperiments();
		expect(store.activeExperiments()).toEqual([A.id]);
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(JSON.parse(setItem.mock.calls[0][1])).toEqual({ enabled: true, chosen: { alpha: true, "beta-two": false } });
	});

	it("never save over switches they could not read, and read them again", async () => {
		const getItem = vi.fn()
			.mockRejectedValueOnce(new Error("busy"))
			.mockResolvedValueOnce(JSON.stringify({ enabled: false, chosen: { alpha: true } }));
		const setItem = vi.fn(async (_key: string, _value: string) => {});
		const store = await storeOn({ getItem, setItem });
		await store.loadExperiments();
		store.setExperimentsEnabled(true);
		expect(setItem).not.toHaveBeenCalled();
		await store.loadExperiments();
		expect(getItem).toHaveBeenCalledTimes(2);
		expect(store.activeExperiments()).toEqual([A.id]);
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(JSON.parse(setItem.mock.calls[0][1])).toEqual({ enabled: true, chosen: { alpha: true } });
	});

	it("never run one this phone cannot, even when it was saved on", async () => {
		const store = await storeOn({ getItem: async () => ALL_ON });
		await store.loadExperiments();
		expect(store.experimentsAvailable().map((experiment) => experiment.id)).toEqual([A.id, B.id]);
		expect(store.activeExperiments()).toEqual([A.id, B.id]);
		for (const id of [IOS_ONLY.id, NATIVE.id, DEV.id, "removed"]) expect(store.experimentOn(id)).toBe(false);

		const devPhone = await storeOn({ getItem: async () => ALL_ON, os: "ios", dev: true, nativeModules: ["AONative"] });
		await devPhone.loadExperiments();
		expect(devPhone.activeExperiments()).toEqual([A.id, B.id, IOS_ONLY.id, NATIVE.id, DEV.id]);
	});

	it("tell listeners about every change", async () => {
		const store = await storeOn({ getItem: async () => ALL_ON });
		const listener = vi.fn();
		const unsubscribe = store.subscribeExperiments(listener);
		await store.loadExperiments();
		store.setExperimentsEnabled(false);
		expect(store.experimentOn(A.id)).toBe(false);
		store.setExperimentsEnabled(true);
		expect(store.experimentOn(A.id)).toBe(true);
		expect(listener).toHaveBeenCalledTimes(3);
		unsubscribe();
		store.setExperiment(A.id, false);
		expect(listener).toHaveBeenCalledTimes(3);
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

	// #13724 kept the V2 switch under its own key; #13786 went back to this store.
	it("carry over a V2 choice saved by a build with its own V2 setting, once, after an app update", async () => {
		const phoneWith = (saved: Record<string, string>) => {
			const storage = new Map(Object.entries(saved));
			return async (unreadable?: string) => {
				vi.resetModules();
				vi.stubGlobal("__DEV__", true);
				vi.doMock("@react-native-async-storage/async-storage", () => ({ default: {
					getItem: async (key: string) => {
						if (key === unreadable) throw new Error("disk");
						return storage.get(key) ?? null;
					},
					setItem: async (key: string, value: string) => void storage.set(key, value),
					removeItem: async (key: string) => void storage.delete(key),
				} }));
				vi.doMock("react-native", () => ({ NativeModules: {}, Platform: { OS: "android" } }));
				vi.doMock("expo", () => ({ requireOptionalNativeModule: () => null }));
				vi.doUnmock("./registry");
				return import("./store");
			};
		};
		const own = (enabled: boolean, on: boolean) => JSON.stringify({ enabled, chosen: { "orchestrator-v2": on } });
		for (const [saved, expected] of [
			[{ "ao.orchestratorV2": "1" }, true],
			[{ "ao.orchestratorV2": "0" }, false],
			[{ "ao.experiments": own(true, true) }, true],
			[{ "ao.experiments": own(true, false) }, false],
			[{ "ao.experiments": own(true, true), "ao.orchestratorV2": "1" }, true],
			[{ "ao.experiments": own(true, false), "ao.orchestratorV2": "1" }, false],
			[{}, false],
		] as const) {
			const launch = phoneWith(saved as Record<string, string>);
			await expect((await launch()).experimentOnWhenLoaded("orchestrator-v2")).resolves.toBe(expected);
			await expect((await launch()).experimentOnWhenLoaded("orchestrator-v2")).resolves.toBe(expected);
		}
		const launch = phoneWith({ "ao.orchestratorV2": "1" });
		const store = await launch();
		await store.loadExperiments();
		store.setExperiment("orchestrator-v2", false);
		await expect((await launch()).experimentOnWhenLoaded("orchestrator-v2")).resolves.toBe(false);

		const unreadable = phoneWith({ "ao.experiments": own(true, true) });
		await expect((await unreadable("ao.orchestratorV2")).experimentOnWhenLoaded("orchestrator-v2")).resolves.toBe(true);

		const masterOff = await phoneWith({ "ao.experiments": JSON.stringify({ enabled: false, chosen: { sample: true } }), "ao.orchestratorV2": "1" })();
		await masterOff.loadExperiments();
		expect(masterOff.activeExperiments()).toEqual(["orchestrator-v2"]);
	});
});
