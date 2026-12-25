import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CombinePair } from "../hooks/useCombineOrchestrators";

const pair = vi.hoisted(() => ({ value: undefined as unknown }));
const combine = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../hooks/useCombineOrchestrators", async (importOriginal) => ({ ...(await importOriginal<object>()), useCombinePair: () => pair.value, useCombineOrchestrators: () => combine }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", async (importOriginal) => ({ ...(await importOriginal<object>()), useNavigate: () => navigate }));

import { useCombineOffered } from "../hooks/useCombineOrchestrators";
import { useUiStore } from "../stores/ui-store";
import { renderWithApp } from "./cloud-suggestions/__tests__/helpers";
import { CombineDialog, CombineOffer } from "./CombineOrchestrators";

const side = (id: string, at: string, over: object = {}) => ({ id, name: "payments", identity: { name: "Payments" }, sessions: [{ id: `${id}-o`, kind: "orchestrator", status: "idle", updatedAt: at, createdAt: at }], ...over });
const both = { key: "a\0b", computer: side("a", "2026-12-20T00:00:00Z"), cloud: side("b", "2026-12-24T00:00:00Z", { kind: "cloud" }) } as unknown as CombinePair;

beforeEach(() => {
	pair.value = undefined;
	combine.mockReset().mockResolvedValue(undefined);
	navigate.mockReset();
	useCombineOffered.setState({ offered: [], open: undefined });
	useUiStore.setState({ globalToasts: [] });
});

describe("combining two orchestrators", () => {
	it("offers a pair once, and never does it by itself", async () => {
		pair.value = both;
		const view = renderWithApp(<CombineOffer project={both.computer} />);
		expect(useUiStore.getState().globalToasts).toHaveLength(1);
		expect(combine).not.toHaveBeenCalled();
		view.unmount();
		renderWithApp(<CombineOffer project={both.computer} />);
		expect(useUiStore.getState().globalToasts).toHaveLength(1);
		// The notice outlives the page that showed it, and leads back to it.
		act(() => useUiStore.getState().globalToasts[0].action?.run());
		expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { orchestratorId: "a" } }));
		expect(await screen.findByRole("heading", { name: "Combine into one orchestrator" })).toBeVisible();
	});

	it("takes the notice down when the dialog opens from elsewhere", async () => {
		pair.value = both;
		renderWithApp(<CombineOffer project={both.computer} />);
		expect(useUiStore.getState().globalToasts).toHaveLength(1);
		act(() => useCombineOffered.getState().show(both.key));
		expect(await screen.findByRole("heading", { name: "Combine into one orchestrator" })).toBeVisible();
		expect(useUiStore.getState().globalToasts).toHaveLength(0);
	});

	it("says nothing without a pair", () => {
		renderWithApp(<CombineOffer project={both.computer} />);
		expect(useUiStore.getState().globalToasts).toHaveLength(0);
	});

	it("starts on the one used last and keeps the one picked", async () => {
		const onClose = vi.fn();
		renderWithApp(<CombineDialog pair={both} onClose={onClose} />);
		expect(screen.getAllByRole("radio")[1]).toBeChecked();
		await userEvent.click(screen.getAllByRole("radio")[0]);
		await userEvent.click(screen.getByRole("button", { name: "Combine" }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(combine).toHaveBeenCalledWith(both, "computer");
		expect(navigate).toHaveBeenCalled();
	});

	it("keeps the dialog with the reason when it fails", async () => {
		combine.mockRejectedValue(new Error("offline"));
		const onClose = vi.fn();
		renderWithApp(<CombineDialog pair={both} onClose={onClose} />);
		await userEvent.click(screen.getByRole("button", { name: "Combine" }));
		expect(await screen.findByText(/offline/)).toBeVisible();
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Combine" })).toBeEnabled();
	});
});
