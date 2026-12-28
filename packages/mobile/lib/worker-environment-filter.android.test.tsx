import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const select = vi.hoisted(() => vi.fn());

vi.mock("./ThemeProvider", () => ({
	useTheme: () => new Proxy({}, { get: (_, key) => `#${String(key)}` }),
	useThemeState: () => ({ scheme: "dark" }),
}));
vi.mock("./haptics", () => ({ haptics: { select, press: vi.fn() } }));
vi.mock("./toolbarIcon.android", () => ({ materialDrawable: (name: string) => `drawable:${name}` }));
vi.mock("@expo/ui/jetpack-compose", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Host: host("ComposeHost"),
		LazyRow: host("LazyRow"),
		Surface: host("Surface"),
		Row: host("ComposeRow"),
		Shape: { RoundedCorner: () => null },
		Box: host("ComposeBox"),
		Icon: host("Icon"),
		Text: host("ComposeText"),
	};
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
	testID: (tag: string) => ({ testID: tag }),
	semantics: (config: object) => ({ semantics: config }),
	size: (width: number, height: number) => ({ size: [width, height] }),
	clip: (shape: unknown) => ({ clip: shape }),
	background: (color: string) => ({ background: color }),
	Shapes: { Circle: "circle", RoundedCorner: (radius: number) => `rounded:${radius}` },
	padding: (...sides: number[]) => ({ padding: sides }),
	height: (value: number) => ({ height: value }),
	combinedClickable: (handlers: object) => ({ press: handlers }),
	selectable: (selected: boolean) => ({ selected }),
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
	return renderer!.root.findAllByType("Surface" as never);
}
type Press = { onClick: () => void; onLongClick: () => void };
function press(chip: ReactTestInstance): Press {
	return chip.props.modifiers.find((modifier: { press?: Press }) => modifier.press).press;
}
function spoken(chip: ReactTestInstance): string | undefined {
	return chip.props.modifiers.find((modifier: { semantics?: object }) => modifier.semantics)?.semantics.contentDescription;
}
function checks(chip: ReactTestInstance) {
	return chip.findAllByType("Icon" as never);
}
const chosen = () => chips().map((chip) => chip.props.modifiers.find((modifier: { selected?: boolean }) => "selected" in modifier).selected);
function label(chip: ReactTestInstance): string {
	return chip.findByType("ComposeText" as never).props.children;
}

describe("WorkerEnvironmentFilter on Android", () => {
	it("lists every environment, then each machine, and selects only the chosen one", async () => {
		await render("mac");
		expect(chips().map(label)).toEqual(["All machines", "Mac", "Dev box"]);
		expect(chosen()).toEqual([false, true, false]);
	});

	it("selects a machine, and goes back to every environment from the chosen one", async () => {
		const onSelect = await render("mac");
		act(() => press(chips()[2]).onClick());
		expect(onSelect).toHaveBeenLastCalledWith("dev");
		act(() => press(chips()[1]).onClick());
		expect(onSelect).toHaveBeenLastCalledWith("mac");
		act(() => renderer!.update(<WorkerEnvironmentFilter environments={environments} selectedEnvironmentId="mac" onSelectEnvironment={onSelect} onEditMachines={vi.fn()} />));
		act(() => press(chips()[1]).onClick());
		expect(onSelect).toHaveBeenLastCalledWith("all");
		expect(select).toHaveBeenCalledTimes(3);
	});

	// The board behind the chips is rebuilt for the new machine, which takes a
	// while on a phone; the tap must not wait on it to show where it went.
	it("checks the tapped machine at once, and follows the board once it has moved", async () => {
		const onSelect = vi.fn();
		await render("all", onSelect);
		act(() => press(chips()[2]).onClick());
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
		act(() => press(chips()[2]).onClick());
		const board = (selected: string) => <WorkerEnvironmentFilter environments={environments} selectedEnvironmentId={selected} onSelectEnvironment={onSelect} onEditMachines={vi.fn()} />;
		act(() => renderer!.update(board("dev")));
		// Dev went away, and the board fell back to every machine.
		act(() => renderer!.update(board("all")));
		expect(chosen()).toEqual([true, false, false]);
	});

	it("does nothing when every environment is chosen again", async () => {
		const onSelect = await render("all");
		act(() => press(chips()[0]).onClick());
		expect(onSelect).not.toHaveBeenCalled();
		expect(select).not.toHaveBeenCalled();
	});
});

// The machine's state on its chip: after the name, since Material keeps the
// leading place for the check.
it("puts a red or amber dot after the name of a machine that may not be current", async () => {
	await act(async () => {
		renderer = create(<WorkerEnvironmentFilter
			environments={[{ id: "mac", name: "Mac", freshness: "unreachable" }, { id: "pc", name: "PC", freshness: "lagging" }, { id: "vm", name: "VM", freshness: "live" }]}
			selectedEnvironmentId="mac"
			onSelectEnvironment={vi.fn()}
			onEditMachines={vi.fn()}
		/>);
	});
	const dot = (index: number) => chips()[index].findAllByType("ComposeBox" as never)[0]?.props.modifiers;
	expect(dot(1)).toEqual([{ size: [7, 7] }, { clip: "circle" }, { background: "#red" }, { testID: "worker-environment-freshness-mac" }]);
	expect(dot(2)).toContainEqual({ background: "#amber" });
	expect(chips()[3].findAllByType("ComposeBox" as never)).toHaveLength(0);
	// TalkBack hears the state with the name; a live chip keeps its label alone.
	expect(chips().map(spoken)).toEqual([undefined, "Mac, can't reach", "PC, updates delayed", undefined]);
	// The chosen chip keeps its check alongside the dot.
	expect(checks(chips()[1])).toHaveLength(1);
});
