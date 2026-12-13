import { act, create } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({ items: new Map<string, string>() }));
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: vi.fn(async (key: string) => storage.items.get(key) ?? null),
		setItem: vi.fn(async (key: string, value: string) => { storage.items.set(key, value); }),
		removeItem: vi.fn(async (key: string) => { storage.items.delete(key); }),
	},
}));

import { resetExperimentsForTest, setExperiment, useExperiment } from "./experiments";

async function read(): Promise<{ value: () => boolean; unmount: () => void }> {
	let seen = false;
	function Probe() {
		seen = useExperiment("modelPicker");
		return null;
	}
	let root: ReturnType<typeof create> | undefined;
	await act(async () => { root = create(<Probe />); });
	return { value: () => seen, unmount: () => root!.unmount() };
}

describe("experiments", () => {
	beforeEach(() => {
		storage.items.clear();
		resetExperimentsForTest();
	});

	it("are off until switched on", async () => {
		const probe = await read();
		expect(probe.value()).toBe(false);
		probe.unmount();
	});

	it("keep a switch across launches", async () => {
		const probe = await read();
		await act(async () => setExperiment("modelPicker", true));
		expect(probe.value()).toBe(true);
		expect(storage.items.get("ao.experiment.modelPicker")).toBe("1");
		probe.unmount();

		resetExperimentsForTest();
		const again = await read();
		expect(again.value()).toBe(true);
		await act(async () => setExperiment("modelPicker", false));
		expect(again.value()).toBe(false);
		expect(storage.items.has("ao.experiment.modelPicker")).toBe(false);
		again.unmount();
	});
});
