import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID } from "../types/workspace";

// The Cloud state the chooser reads: Cloud on or off, signed in or not (ready),
// the active organization, and the features its offering lists.
const cloud = vi.hoisted(() => ({
	enabled: true,
	gateLoading: false,
	session: "authenticated" as "loading" | "authenticated" | "unauthenticated",
	offeringLoading: false,
	ready: true,
	org: { id: "org-1" } as { id: string } | undefined,
	features: ["standalone_agents"] as string[],
}));

vi.mock("../hooks/useCloudGate", () => ({
	useCloudGate: () => ({ cloudEnabled: cloud.enabled, localEnabled: true, client: "", loading: cloud.gateLoading }),
}));
vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ ready: cloud.ready, org: cloud.org, features: cloud.features, loaded: !cloud.offeringLoading, isLoading: cloud.offeringLoading }),
}));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: cloud.org, isLoading: false }) }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: cloud.session }) }));

import { STANDALONE_PLACEMENT_WAIT_MS, StandaloneAgentPlacement } from "./StandaloneAgentPlacement";

const requestNewTask = vi.fn();

beforeEach(() => {
	cloud.enabled = true;
	cloud.gateLoading = false;
	cloud.session = "authenticated";
	cloud.offeringLoading = false;
	cloud.ready = true;
	cloud.org = { id: "org-1" };
	cloud.features = ["standalone_agents"];
	requestNewTask.mockReset();
	useUiStore.setState({ standaloneAgentRequest: null, requestNewTask });
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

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
		["signed out of Cloud", () => { cloud.session = "unauthenticated"; cloud.ready = false; cloud.org = undefined; }],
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

	it("waits for the Cloud offering before choosing, so a request right after start-up still asks", () => {
		cloud.offeringLoading = true;
		cloud.features = [];
		const view = render(<StandaloneAgentPlacement />);
		ask();
		expect(requestNewTask).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).toBeNull();

		cloud.offeringLoading = false;
		cloud.features = ["standalone_agents"];
		view.rerender(<StandaloneAgentPlacement />);
		expect(screen.getByRole("dialog", { name: "Start a standalone agent" })).toBeTruthy();
		expect(requestNewTask).not.toHaveBeenCalled();
	});

	it("starts a local agent once Cloud answers without standalone agents, or its wait runs out", () => {
		vi.useFakeTimers();
		cloud.session = "loading";
		cloud.ready = false;
		render(<StandaloneAgentPlacement />);
		ask();
		expect(requestNewTask).not.toHaveBeenCalled();
		act(() => vi.advanceTimersByTime(STANDALONE_PLACEMENT_WAIT_MS));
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
