import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	currentHostId: "mac" as string | undefined,
	refreshHost: vi.fn(async (_hostId: string) => {}),
}));

vi.mock("./store", () => ({ useApp: () => ({ currentHostId: fixtures.currentHostId, refreshHost: fixtures.refreshHost }) }));
vi.mock("./ui", async () => {
	const React = await import("react");
	return {
		Button: "Button",
		EmptyState: (props: { action?: React.ReactNode }) => React.createElement("EmptyState", props, props.action),
	};
});

import { MachineOfflineState } from "./MachineOfflineState";

let screen: ReactTestRenderer;
const retryButton = () => screen.root.findAll((node) => (node.type as unknown) === "Button" && node.props.title === "Retry")[0];

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.currentHostId = "mac";
	fixtures.refreshHost.mockReset();
	fixtures.refreshHost.mockImplementation(async () => {});
});
afterEach(() => { act(() => screen?.unmount()); vi.unstubAllGlobals(); });

describe("MachineOfflineState", () => {
	it("says the machine is offline and asks it again from Retry", async () => {
		let answer!: () => void;
		fixtures.refreshHost.mockImplementation(() => new Promise<void>((resolve) => { answer = resolve; }));
		act(() => { screen = create(<MachineOfflineState message="Files load once the app reconnects." />); });
		const state = screen.root.findByType("EmptyState" as never);
		expect(state.props.title).toBe("Machine offline");
		expect(state.props.message).toBe("Files load once the app reconnects.");
		act(() => retryButton().props.onPress());
		expect(fixtures.refreshHost).toHaveBeenCalledWith("mac");
		expect(retryButton().props.loading).toBe(true);
		await act(async () => answer());
		expect(retryButton().props.loading).toBe(false);
	});

	it("stops spinning when the retry fails", async () => {
		fixtures.refreshHost.mockRejectedValue(new Error("unreachable"));
		act(() => { screen = create(<MachineOfflineState message="m" />); });
		await act(async () => retryButton().props.onPress());
		expect(retryButton().props.loading).toBe(false);
	});

	it("offers no Retry when no machine is paired", () => {
		fixtures.currentHostId = undefined;
		act(() => { screen = create(<MachineOfflineState message="m" />); });
		expect(retryButton()).toBeUndefined();
	});
});
