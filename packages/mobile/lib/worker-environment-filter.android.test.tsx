import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const select = vi.hoisted(() => vi.fn());

vi.mock("./ThemeProvider", () => ({
	useTheme: () => new Proxy({}, { get: (_, key) => `#${String(key)}` }),
}));
vi.mock("./haptics", () => ({ haptics: { select, press: vi.fn() } }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("react-native", () => ({
	Pressable: "Pressable",
	ScrollView: "ScrollView",
	StyleSheet: { create: (styles: object) => styles },
	Text: "Text",
	View: "View",
}));

import { WorkerEnvironmentFilter } from "./worker-environment-filter.android";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	select.mockClear();
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const environments = [{ id: "mac", name: "Mac" }, { id: "dev", name: "Dev box" }];

async function render(selectedEnvironmentId: string, onSelectEnvironment = vi.fn()) {
	await act(async () => {
		renderer = create(<WorkerEnvironmentFilter environments={environments} selectedEnvironmentId={selectedEnvironmentId} onSelectEnvironment={onSelectEnvironment} onEditMachines={vi.fn()} />);
	});
	return onSelectEnvironment;
}
function chips(): ReactTestInstance[] {
	return renderer!.root.findAllByType("Pressable" as never);
}
const chosen = () => chips().map((chip) => chip.props.accessibilityState.checked);
function label(chip: ReactTestInstance): string {
	return chip.findByType("Text" as never).props.children;
}

describe("WorkerEnvironmentFilter on Android", () => {
	it("lists every environment, then each machine, and selects only the chosen one", async () => {
		await render("mac");
		expect(chips().map(label)).toEqual(["All machines", "Mac", "Dev box"]);
		expect(chosen()).toEqual([false, true, false]);
	});

	it("selects a machine, and goes back to every environment from the chosen one", async () => {
		const onSelect = await render("mac");
		act(() => chips()[2].props.onPress());
		expect(onSelect).toHaveBeenLastCalledWith("dev");
		act(() => chips()[1].props.onPress());
		expect(onSelect).toHaveBeenLastCalledWith("mac");
		act(() => renderer!.update(<WorkerEnvironmentFilter environments={environments} selectedEnvironmentId="mac" onSelectEnvironment={onSelect} onEditMachines={vi.fn()} />));
		act(() => chips()[1].props.onPress());
		expect(onSelect).toHaveBeenLastCalledWith("all");
		expect(select).toHaveBeenCalledTimes(3);
	});

	// The board behind the chips is rebuilt for the new machine, which takes a
	// while on a phone; the tap must not wait on it to show where it went.
	it("checks the tapped machine at once, and follows the board once it has moved", async () => {
		const onSelect = vi.fn();
		await render("all", onSelect);
		act(() => chips()[2].props.onPress());
		expect(onSelect).toHaveBeenCalledWith("dev");
		expect(chosen()).toEqual([false, false, true]);
		// The board settles somewhere else (that machine went away meanwhile).
		act(() => renderer!.update(<WorkerEnvironmentFilter environments={environments} selectedEnvironmentId="mac" onSelectEnvironment={onSelect} onEditMachines={vi.fn()} />));
		expect(chosen()).toEqual([false, true, false]);
	});

	// The chips stay mounted across board changes, so a tap from long ago must
	// not come back when the board returns to where that tap started.
	it("forgets a tap once the board has moved, even when it moves back", async () => {
		const onSelect = vi.fn();
		await render("all", onSelect);
		act(() => chips()[2].props.onPress());
		const board = (selected: string) => <WorkerEnvironmentFilter environments={environments} selectedEnvironmentId={selected} onSelectEnvironment={onSelect} onEditMachines={vi.fn()} />;
		act(() => renderer!.update(board("dev")));
		// Dev went away, and the board fell back to every machine.
		act(() => renderer!.update(board("all")));
		expect(chosen()).toEqual([true, false, false]);
	});

	it("does nothing when every environment is chosen again", async () => {
		const onSelect = await render("all");
		act(() => chips()[0].props.onPress());
		expect(onSelect).not.toHaveBeenCalled();
		expect(select).not.toHaveBeenCalled();
	});
});

// The machine's state on its chip: after the name, since Material keeps the
// leading place for the check.
it("puts an orange or quiet dot after the name of a machine that may not be current", async () => {
	await act(async () => {
		renderer = create(<WorkerEnvironmentFilter
			environments={[{ id: "mac", name: "Mac", freshness: "unreachable" }, { id: "pc", name: "PC", freshness: "lagging" }, { id: "vm", name: "VM", freshness: "live" }]}
			selectedEnvironmentId="mac"
			onSelectEnvironment={vi.fn()}
			onEditMachines={vi.fn()}
		/>);
	});
	const dot = (index: number) => chips()[index].findAllByType("View" as never)[0];
	expect(dot(1).props.testID).toBe("worker-environment-freshness-mac");
	expect(dot(1).props.style).toContainEqual({ backgroundColor: "#orange" });
	expect(dot(2).props.style).toContainEqual({ backgroundColor: "#textTertiary" });
	expect(dot(3)).toBeUndefined();
	expect(chips().map((chip) => chip.props.accessibilityLabel)).toEqual(["All machines", "Mac, can't reach", "PC, updates delayed", "VM"]);
	expect(chips()[1].findByType("AppSymbol" as never).props.name).toBe("checkmark");
});
