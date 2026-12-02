import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID } from "../types/workspace";

// The Cloud state the chooser reads: Cloud on or off, signed in or not (ready),
// the active organization, and the features its offering lists.
const cloud = vi.hoisted(() => ({
	enabled: true,
	ready: true,
	org: { id: "org-1" } as { id: string } | undefined,
	features: ["standalone_agents"] as string[],
}));

vi.mock("../hooks/useCloudGate", () => ({
	useCloudGate: () => ({ cloudEnabled: cloud.enabled, localEnabled: true, client: "", loading: false }),
}));
vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ ready: cloud.ready, org: cloud.org, features: cloud.features, loaded: true }),
}));

import { StandaloneAgentPlacement } from "./StandaloneAgentPlacement";

const requestNewTask = vi.fn();

beforeEach(() => {
	cloud.enabled = true;
	cloud.ready = true;
	cloud.org = { id: "org-1" };
	cloud.features = ["standalone_agents"];
	requestNewTask.mockReset();
	useUiStore.setState({ standaloneAgentRequest: null, requestNewTask });
});

afterEach(() => cleanup());

function ask(hostId?: string) {
	act(() => useUiStore.getState().requestStandaloneAgent(hostId));
}

describe("StandaloneAgentPlacement", () => {
	it("asks Local or Cloud when Cloud starts standalone agents, and starts a local one on Local", () => {
		render(<StandaloneAgentPlacement />);
		ask();
		expect(requestNewTask).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog", { name: "Start a standalone agent" })).toBeTruthy();
		expect(screen.getByText("Where should this agent run?")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "On this computer" }));
		expect(requestNewTask).toHaveBeenCalledExactlyOnceWith(STANDALONE_WORKSPACE_ID);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("starts a Cloud standalone agent on Cloud", () => {
		render(<StandaloneAgentPlacement />);
		ask();
		fireEvent.click(screen.getByRole("button", { name: "Cloud" }));
		expect(requestNewTask).toHaveBeenCalledExactlyOnceWith(CLOUD_STANDALONE_WORKSPACE_ID);
	});

	it("starts nothing when the chooser is closed", () => {
		render(<StandaloneAgentPlacement />);
		ask();
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(requestNewTask).not.toHaveBeenCalled();
	});

	it("asks again on a repeat request", () => {
		render(<StandaloneAgentPlacement />);
		ask();
		fireEvent.click(screen.getByRole("button", { name: "Cloud" }));
		ask();
		fireEvent.click(screen.getByRole("button", { name: "On this computer" }));
		expect(requestNewTask.mock.calls).toEqual([[CLOUD_STANDALONE_WORKSPACE_ID], [STANDALONE_WORKSPACE_ID]]);
	});

	it.each([
		["signed out of Cloud", () => { cloud.ready = false; cloud.org = undefined; }],
		["the offering lacks standalone agents", () => { cloud.features = ["share"]; }],
		["Cloud is off", () => { cloud.enabled = false; }],
		["no organization is active", () => { cloud.org = undefined; }],
	])("starts a local standalone agent at once when %s", (_case, arrange) => {
		arrange();
		render(<StandaloneAgentPlacement />);
		ask();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(requestNewTask).toHaveBeenCalledExactlyOnceWith(STANDALONE_WORKSPACE_ID, undefined);
	});

	it("keeps a remote machine's scratchpad local, without asking", () => {
		render(<StandaloneAgentPlacement />);
		ask("box-a");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(requestNewTask).toHaveBeenCalledExactlyOnceWith(STANDALONE_WORKSPACE_ID, "box-a");
	});
});
