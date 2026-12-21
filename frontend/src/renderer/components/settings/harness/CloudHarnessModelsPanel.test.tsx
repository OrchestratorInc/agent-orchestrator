import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudModelCatalogState } from "../../../hooks/useCloudModelCatalog";
import { CloudHarnessModelsPanel } from "./CloudHarnessModelsPanel";

const state = vi.hoisted(() => ({
	refetch: vi.fn(),
	current: undefined as unknown as CloudModelCatalogState,
}));

vi.mock("../../../hooks/useCloudModelCatalog", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../hooks/useCloudModelCatalog")>()),
	useCloudModelCatalog: () => state.current,
}));

function catalogState(dataUpdatedAt: number, isFetching = false, isRefetchError = false): CloudModelCatalogState {
	return {
		catalog: { source: "worker", models: [{ id: "opus", displayName: "Opus", default: true }] },
		gap: undefined,
		loading: false,
		isFetching,
		query: { refetch: state.refetch, dataUpdatedAt, isRefetchError } as unknown as CloudModelCatalogState["query"],
	} as CloudModelCatalogState;
}

function renderPanel() {
	return render(<CloudHarnessModelsPanel agentId="claude-code" orgId="org-1" connected onOpenAccount={vi.fn()} />);
}

describe("CloudHarnessModelsPanel", () => {
	beforeEach(() => {
		state.refetch.mockReset();
	});

	it("reads a list held from earlier again when the tab opens", () => {
		state.current = catalogState(Date.now() - 60_000);
		renderPanel();
		expect(state.refetch).toHaveBeenCalledOnce();
	});

	it("does not read a list that has just arrived again", () => {
		state.current = catalogState(Date.now());
		renderPanel();
		expect(state.refetch).not.toHaveBeenCalled();
	});

	it("reads the list again from its refresh button", async () => {
		state.current = catalogState(Date.now());
		renderPanel();
		await userEvent.click(screen.getByRole("button", { name: "Refresh models" }));
		expect(state.refetch).toHaveBeenCalledOnce();
	});

	it("disables refresh while the list is being read", () => {
		state.current = catalogState(Date.now(), true);
		renderPanel();
		expect(screen.getByRole("button", { name: /Refreshing/ })).toBeDisabled();
	});

	it("says a refresh failed while keeping the list it had", () => {
		state.current = catalogState(Date.now(), false, true);
		renderPanel();
		expect(screen.getByRole("alert")).toBeInTheDocument();
		expect(screen.getByText("Opus")).toBeInTheDocument();
	});

	it("shows no failure after a refresh that worked", () => {
		state.current = catalogState(Date.now());
		renderPanel();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
});
