import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ensureTwin = vi.hoisted(() => vi.fn(async () => "twin"));
vi.mock("../hooks/useCloudTwin", () => ({ useEnsureCloudTwin: () => ensureTwin }));

import type { RunsOnChoices } from "../hooks/useRunsOn";
import { SEPARATE_PLACES } from "../lib/orchestrator-places";
import { type RunsOnGate, useRunsOnPick } from "../lib/runs-on";
import type { WorkspaceSummary } from "../types/workspace";
import { renderWithApp } from "./cloud-suggestions/__tests__/helpers";
import { RunsOnPicker } from "./RunsOnPicker";

const project = (id: string, over: object = {}) => ({ id, name: id, path: "", sessions: [], ...over }) as unknown as WorkspaceSummary;
const computer = project("ops");
const cloud = project("twin", { kind: "cloud" });
const host = project("ops-far", { hostId: "h1" });
const choices = (over: Partial<RunsOnChoices> = {}): RunsOnChoices => ({
	places: SEPARATE_PLACES, home: computer, setting: "", auto: { place: "computer" }, full: undefined, stillFull: async () => over.full,
	options: [
		{ id: "computer", kind: "computer", project: computer },
		{ id: "cloud", kind: "cloud", project: cloud },
		{ id: "h1", kind: "host", name: "build-server", project: host },
		{ id: "h2", kind: "host", name: "gpu-box", offline: true, project: host },
	],
	...over,
});
const onGo = vi.fn();
const gate = createRef<RunsOnGate>() as { current: RunsOnGate | undefined };
const show = (over: Partial<RunsOnChoices> = {}, on = computer) => renderWithApp(<RunsOnPicker choices={choices(over)} project={on} gate={gate} onGo={onGo} />);
const open = async () => userEvent.click(screen.getByRole("button", { name: /^Runs on/ }));
const option = (name: string | RegExp) => screen.findByRole("menuitem", { name });

beforeEach(() => {
	onGo.mockReset();
	ensureTwin.mockReset().mockResolvedValue("twin");
	useRunsOnPick.setState({ key: "", picked: undefined }, true);
});

describe("RunsOnPicker", () => {
	it("lists Auto, this computer, Cloud and every remote host by name, with an offline one greyed", async () => {
		show();
		expect(screen.getByRole("button", { name: "Runs on: Auto: This computer" })).toBeVisible();
		await open();
		for (const name of ["Auto", "This computer", "Cloud", "build-server"]) expect(await option(name)).toBeVisible();
		expect(await option("gpu-box (offline)")).toHaveAttribute("aria-disabled", "true");
	});

	it("switches the page to the place picked, by its own project", async () => {
		show();
		await open();
		await userEvent.click(await option("build-server"));
		expect(onGo).toHaveBeenCalledWith("h1", "ops-far");
	});

	it("opens on the orchestrator's setting, once", () => {
		show({ setting: "cloud" });
		expect(onGo).toHaveBeenCalledTimes(1);
		expect(onGo).toHaveBeenCalledWith(undefined, "twin");
	});

	it("keeps the pick when the orchestrator moves to another of its places", () => {
		const places = { ...SEPARATE_PLACES, rowKey: (key: string) => (key === "twin" ? "ops" : key) };
		show({ places });
		useRunsOnPick.setState({ picked: "h1" });
		show({ places, home: cloud });
		expect(useRunsOnPick.getState()).toMatchObject({ key: "ops", picked: "h1" });
	});

	it("makes the project's place in Cloud on the first pick, and says when it can't", async () => {
		const options = choices().options.map((each) => (each.id === "cloud" ? { ...each, project: undefined } : each));
		show({ options });
		await open();
		await userEvent.click(await option("Cloud"));
		await waitFor(() => expect(onGo).toHaveBeenCalledWith(undefined, "twin"));
		ensureTwin.mockRejectedValueOnce(new Error("No access to o/ao"));
		onGo.mockReset();
		await open();
		await userEvent.click(await option("Cloud"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Runs on: Auto: This computer" })).toBeEnabled());
		expect(onGo).not.toHaveBeenCalled();
	});

	it("asks when Cloud is picked and the plan is full, and runs here if told to", async () => {
		show({ full: "slots" }, cloud);
		await open();
		await userEvent.click(await option("Cloud"));
		expect(await screen.findByRole("heading", { name: "Your Cloud plan is full" })).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Run on this computer" }));
		expect(onGo).toHaveBeenLastCalledWith(undefined, "ops");
	});

	it("goes to Cloud without asking when the plan has room again", async () => {
		show({ full: "slots", stillFull: async () => undefined });
		await open();
		await userEvent.click(await option("Cloud"));
		await waitFor(() => expect(onGo).toHaveBeenCalledWith(undefined, "twin"));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("lets a send through on Auto, and asks first only when both places are full", async () => {
		const view = show();
		await expect(gate.current!.before()).resolves.toBe(true);
		view.unmount();
		show({ full: "slots", auto: { place: "computer", why: "cloudFull", ask: true } });
		let answer: Promise<boolean>;
		act(() => { answer = gate.current!.before(); });
		expect(await screen.findByText(/Your computer is busy too/)).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Run here anyway" }));
		await expect(answer!).resolves.toBe(true);
		act(() => { answer = gate.current!.before(); });
		await userEvent.click(await screen.findByRole("button", { name: "Wait" }));
		await expect(answer!).resolves.toBe(false);
	});

	it("offers this computer when Cloud refuses a start for its plan, not for other failures", async () => {
		show({}, cloud);
		act(() => useRunsOnPick.setState({ refused: "REPO_NOT_FOUND" }));
		expect(screen.queryByRole("dialog")).toBeNull();
		act(() => useRunsOnPick.setState({ refused: "WORKER_SLOTS_FULL" }));
		await userEvent.click(await screen.findByRole("button", { name: "Run on this computer" }));
		expect(onGo).toHaveBeenLastCalledWith(undefined, "ops");
	});

	it("still knows the pick, and asks, when Cloud refuses while a send has taken it off the page", async () => {
		const view = show({}, cloud);
		await open();
		await userEvent.click(await option("Cloud"));
		view.unmount();
		useRunsOnPick.setState({ refused: "SESSION_LIMIT_REACHED" });
		onGo.mockReset();
		show({}, cloud);
		expect(await screen.findByRole("heading", { name: "Your Cloud plan is full" })).toBeVisible();
		expect(onGo).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Wait" }));
		expect(screen.getByRole("button", { name: "Runs on: Cloud" })).toBeVisible();
	});
});
