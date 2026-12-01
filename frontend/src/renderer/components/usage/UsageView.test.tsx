import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";
import { UsageView } from "./UsageView";

vi.mock("../NotificationCenter", () => ({ NotificationCenter: () => null }));

const mocks = vi.hoisted(() => ({
	report: vi.fn(),
	reportRefetch: vi.fn(),
	workspaces: [] as Array<{ id: string; name: string; kind?: string }>,
	cloudAvailable: false,
	cloudUsage: vi.fn(),
	cloudRefetch: vi.fn(),
}));

vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: mocks.workspaces }) }));
vi.mock("../../hooks/useUsageReport", () => ({
	useUsageReport: (days: number, offset: number, projectId?: string) => {
		mocks.report(days, offset, projectId);
		return { data: undefined, isLoading: false, isFetching: false, error: null, isPlaceholderData: false, refetch: mocks.reportRefetch };
	},
}));
vi.mock("../../hooks/useAgentAccounts", () => ({
	useAgentAccounts: () => ({ data: [], isLoading: false, isFetching: false, error: null }),
	useAgentAccountActions: () => ({ refresh: vi.fn() }),
}));
vi.mock("./UsageLimits", () => ({ UsageLimits: () => <p>Limits content</p> }));
vi.mock("../../hooks/useCloudTokenUsage", () => ({
	useCloudTokenUsageAvailable: () => mocks.cloudAvailable,
	useCloudTokenUsage: (days: number, offset: number, enabled: boolean) => {
		mocks.cloudUsage(days, offset, enabled);
		return {
			data: enabled ? { since: "2026-11-24T10:00:00Z", until: "2026-12-01T10:00:00Z", agentAccountTokenUsage: [] } : undefined,
			isFetching: false,
			error: null,
			isPlaceholderData: false,
			refetch: mocks.cloudRefetch,
		};
	},
}));
vi.mock("../../hooks/useCloudAgentAccounts", () => ({
	useCloudAgentAccounts: () => ({ data: [], refetch: vi.fn() }),
	cloudAgentAccountName: (account: { name?: string }) => account.name ?? "",
}));
vi.mock("./CloudTokenUsage", () => ({ CloudTokenUsage: () => <p>Cloud usage content</p> }));

function renderView() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}><TooltipProvider><UsageView /></TooltipProvider></QueryClientProvider>);
}

describe("UsageView", () => {
	beforeEach(() => {
		mocks.report.mockReset();
		mocks.reportRefetch.mockReset();
		mocks.workspaces = [{ id: "demo", name: "Demo" }, { id: "web", name: "Web app" }];
		mocks.cloudAvailable = false;
		mocks.cloudUsage.mockReset();
		mocks.cloudRefetch.mockReset();
		useUiStore.setState({ developerMode: false });
	});

	it("keeps only the title in the topbar and switches views from pills", async () => {
		const user = userEvent.setup();
		renderView();
		const title = screen.getByRole("heading", { name: "Usage", level: 1 });
		expect(title.closest("header")?.querySelectorAll("button")).toHaveLength(0);
		const views = screen.getByRole("group", { name: "Usage view" });
		expect(within(views).getAllByRole("button").map((button) => button.textContent)).toEqual(["Spend", "Limits"]);
		expect(within(views).getByRole("button", { name: "Spend" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByRole("button", { name: "Filter" })).toBeInTheDocument();
		await user.click(within(views).getByRole("button", { name: "Limits" }));
		expect(within(views).getByRole("button", { name: "Limits" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("Limits content")).toBeInTheDocument();
		// Project and period only apply to spend; refresh stays for every view.
		expect(screen.queryByRole("button", { name: "Filter" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Previous period" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
	});

	it("filters spend by project from the Filter menu and clears it from the chip", async () => {
		const user = userEvent.setup();
		renderView();
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined);
		await user.click(screen.getByRole("button", { name: "Filter" }));
		await user.click(await screen.findByRole("menuitemradio", { name: "Web app" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, "web");
		await user.click(screen.getByRole("button", { name: "Remove filter Project: Web app" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined);
		expect(screen.queryByRole("button", { name: /Remove filter/ })).not.toBeInTheDocument();
	});

	it("steps the period back and forward from the toolbar", async () => {
		const user = userEvent.setup();
		renderView();
		const next = screen.getByRole("button", { name: "Next period" });
		expect(next).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Previous period" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 1, undefined);
		await user.click(next);
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined);
	});

	it("hides the project filter when there is no project to choose", () => {
		mocks.workspaces = [];
		renderView();
		expect(screen.queryByRole("button", { name: "Filter" })).not.toBeInTheDocument();
	});

	it("offers no Cloud toggle when Cloud usage is unavailable", () => {
		renderView();
		expect(screen.queryByRole("group", { name: "Where sessions ran" })).not.toBeInTheDocument();
		expect(mocks.cloudUsage).toHaveBeenLastCalledWith(7, 0, false);
	});

	it("switches to Cloud token usage with the same period, and back", async () => {
		mocks.cloudAvailable = true;
		const user = userEvent.setup();
		renderView();
		const scope = screen.getByRole("group", { name: "Where sessions ran" });
		expect(within(scope).getAllByRole("button").map((button) => button.textContent)).toEqual(["Local", "Cloud"]);
		expect(within(scope).getByRole("button", { name: "Local" })).toHaveAttribute("aria-pressed", "true");
		expect(mocks.cloudUsage).toHaveBeenLastCalledWith(7, 0, false);

		await user.click(within(scope).getByRole("button", { name: "Cloud" }));
		expect(within(scope).getByRole("button", { name: "Cloud" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("Cloud usage content")).toBeInTheDocument();
		expect(mocks.cloudUsage).toHaveBeenLastCalledWith(7, 0, true);
		// The local views and project filter do not apply to Cloud; the period does.
		expect(screen.queryByRole("group", { name: "Usage view" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Filter" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Previous period" }));
		expect(mocks.cloudUsage).toHaveBeenLastCalledWith(7, 1, true);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(mocks.cloudRefetch).toHaveBeenCalled();

		await user.click(within(scope).getByRole("button", { name: "Local" }));
		expect(screen.queryByText("Cloud usage content")).not.toBeInTheDocument();
		expect(screen.getByRole("group", { name: "Usage view" })).toBeInTheDocument();
	});
});
