import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ movable: true, freeCloudCard: undefined as "paused" | "refused" | undefined, mac: false }));
vi.mock("../../../hooks/useCanMoveSessionHere", () => ({ useCanMoveSessionHere: () => state.movable }));
vi.mock("../../FreeCloud", () => ({ useFreeCloudUsedSession: () => state.freeCloudCard }));
vi.mock("../../../lib/platform", async (importOriginal) => ({ ...(await importOriginal<object>()), isMacPlatform: () => state.mac }));

import { ContinueHereButton } from "../ContinueHereButton";
import { useUiStore } from "../../../stores/ui-store";
import { renderWithApp, workerSession } from "./helpers";

const cloudSession = (id: string) => workerSession(id, { cloud: { orgId: "org-1" } });

beforeEach(() => {
	state.movable = true;
	state.freeCloudCard = undefined;
	state.mac = false;
	useUiStore.setState({ moveSessionTarget: null });
});

describe("Continue on this computer", () => {
	it("opens the move to this computer for a Cloud worker that can move here", async () => {
		const session = cloudSession("c1");
		renderWithApp(<ContinueHereButton session={session} />, [session]);
		await userEvent.click(screen.getByRole("button", { name: "Continue on this computer" }));
		expect(useUiStore.getState().moveSessionTarget?.id).toBe("c1");
		expect(screen.getByRole("button", { name: "Continue on this computer" })).toBeDisabled();
	});

	it("names this Mac on a Mac", () => {
		state.mac = true;
		const session = cloudSession("c1");
		renderWithApp(<ContinueHereButton session={session} />, [session]);
		expect(screen.getByRole("button", { name: "Continue on this Mac" })).toBeInTheDocument();
	});

	it.each([
		["the session can't move here", () => { state.movable = false; }],
		["the free-hour card already offers the move", () => { state.freeCloudCard = "paused"; }],
	])("is hidden when %s", (_case, arrange) => {
		arrange();
		const session = cloudSession("c1");
		renderWithApp(<ContinueHereButton session={session} />, [session]);
		expect(screen.queryByTestId("continue-here")).not.toBeInTheDocument();
	});
});
