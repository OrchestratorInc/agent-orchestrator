import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";
import { UsageView } from "./UsageView";

vi.mock("../NotificationCenter", () => ({ NotificationCenter: () => null }));
vi.mock("../nudges/Nudges", () => ({ UsageNudge: () => <p>Usage nudge content</p> }));

const mocks = vi.hoisted(() => ({
	report: vi.fn(),
	reportRefetch: vi.fn(),
	workspaces: [] as Array<{ id: string; name: string; kind?: string }>,
	remoteWorkspaces: [] as Array<{ id: string; name: string; hostId: string }>,
	connectedHosts: [] as string[],
	accountReads: vi.fn(),
	cloudAvailable: false,
	cloudUsage: vi.fn(),
	cloudRefetch: vi.fn(),
	cloudEnabled: [] as boolean[],
	localRefresh: vi.fn(),
	cloudRefreshLimits: vi.fn(),
	cloudLimits: [] as unknown[] | null,
	planAvailable: false,
}));

vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: mocks.workspaces }), useRemoteWorkspaces: () => ({ data: mocks.remoteWorkspaces }) }));
vi.mock("../../hooks/useHostConnection", () => ({ useConnectedHosts: () => mocks.connectedHosts }));
vi.mock("../../lib/host-clients", () => ({ labelForHost: (id: string) => id === "h_mac" ? "Demo Mac" : undefined }));
vi.mock("../../hooks/useUsageReport", () => ({
	useUsageReport: (days: number, offset: number, projectId?: string, enabled?: boolean, hostId?: string) => {
		mocks.report(days, offset, projectId, enabled, ...(hostId ? [hostId] : []));
		return { data: undefined, isLoading: false, isFetching: false, error: null, isPlaceholderData: false, refetch: mocks.reportRefetch };
	},
}));
vi.mock("../../hooks/useAgentAccounts", () => ({
	useAgentAccounts: (enabled: boolean, hostId?: string) => {
		mocks.accountReads(enabled, hostId);
		return { data: [], isLoading: false, isFetching: false, error: null };
	},
	useAgentAccountActions: (hostId?: string) => ({ refresh: () => mocks.localRefresh(hostId) }),
}));
vi.mock("../../hooks/useCloudAgentAccounts", () => ({
	useCloudAgentAccounts: (enabled: boolean) => {
		mocks.cloudEnabled.push(enabled);
		return { data: enabled ? [] : undefined, isFetching: false, error: null };
	},
	useCloudAgentAccountLimits: () => ({ data: mocks.cloudLimits, isFetching: false, error: null }),
	useCloudAgentAccountActions: () => ({ refreshLimits: mocks.cloudRefreshLimits }),
}));
vi.mock("./UsageLimits", () => ({ UsageLimits: () => <p>Limits content</p> }));
vi.mock("../../hooks/useCloudTokenUsage", () => ({
	useCloudTokenUsageAvailable: () => mocks.cloudAvailable,
	useCloudTokenUsage: (days: number, offset: number, enabled: boolean) => {
		mocks.cloudUsage(days, offset, enabled);
		return {
			data: enabled ? { report: { since: "2026-11-24T10:00:00Z", until: "2026-12-01T10:00:00Z", rows: [] }, projectNames: new Map(), requestsWithoutUsage: 0 } : undefined,
			isFetching: false,
			error: null,
			isPlaceholderData: false,
			refetch: mocks.cloudRefetch,
		};
	},
}));
vi.mock("../../hooks/useCloudDailyUsage", () => ({
	cloudDailyUsageQueryKey: ["cloud-daily-usage"],
	useCloudPlanUsageAvailable: () => mocks.planAvailable,
}));
vi.mock("../../hooks/useCloudBilling", () => ({ cloudBillingQueryKey: ["cloud-billing"] }));
vi.mock("./CloudPlanUsage", () => ({ CloudPlanUsage: () => <p>Plan usage content</p> }));
vi.mock("./CloudTokenUsage", () => ({ CloudTokenUsage: () => <p>Cloud usage content</p> }));
vi.mock("./CloudUsageLimits", () => ({ CloudUsageLimits: () => <p>Cloud limits content</p> }));

function renderView(props: Parameters<typeof UsageView>[0] = {}) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}><TooltipProvider><UsageView {...props} /></TooltipProvider></QueryClientProvider>);
}

describe("UsageView", () => {
	beforeEach(() => {
		mocks.report.mockReset();
		mocks.reportRefetch.mockReset();
		mocks.workspaces = [{ id: "demo", name: "Demo" }, { id: "web", name: "Web app" }];
		mocks.remoteWorkspaces = [];
		mocks.connectedHosts = [];
		mocks.accountReads.mockReset();
		mocks.cloudAvailable = false;
		mocks.cloudUsage.mockReset();
		mocks.cloudRefetch.mockReset().mockResolvedValue(undefined);
		mocks.cloudEnabled = [];
		mocks.cloudLimits = [];
		mocks.planAvailable = false;
		mocks.localRefresh.mockReset().mockResolvedValue(undefined);
		mocks.cloudRefreshLimits.mockReset().mockResolvedValue(undefined);
		useUiStore.setState({ developerMode: false });
	});

	it("keeps only the title in the topbar and switches views from pills", async () => {
		const user = userEvent.setup();
		renderView();
		expect(screen.getByText("Usage nudge content")).toBeInTheDocument();
		const title = screen.getByRole("heading", { name: "Usage", level: 1 });
		expect(title.closest("header")?.querySelectorAll("button")).toHaveLength(0);
		const views = screen.getByRole("group", { name: "Usage view" });
		expect(within(views).getAllByRole("button").map((button) => button.textContent)).toEqual(["Limits", "Spend"]);
		expect(within(views).getByRole("button", { name: "Limits" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("Limits content")).toBeInTheDocument();
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined, false);
		// Project and period only apply to spend; refresh stays for every view.
		expect(screen.queryByRole("button", { name: "Filter" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Previous period" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
		await user.click(within(views).getByRole("button", { name: "Spend" }));
		expect(within(views).getByRole("button", { name: "Spend" })).toHaveAttribute("aria-pressed", "true");
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined, true);
		expect(screen.getByRole("button", { name: "Filter" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Previous period" })).toBeInTheDocument();
	});

	it("filters spend by project from the Filter menu and clears it from the chip", async () => {
		const user = userEvent.setup();
		renderView();
		await user.click(within(screen.getByRole("group", { name: "Usage view" })).getByRole("button", { name: "Spend" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined, true);
		await user.click(screen.getByRole("button", { name: "Filter" }));
		await user.click(await screen.findByRole("menuitemradio", { name: "Web app" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, "web", true);
		await user.click(screen.getByRole("button", { name: "Remove filter Project: Web app" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined, true);
		expect(screen.queryByRole("button", { name: /Remove filter/ })).not.toBeInTheDocument();
	});

	it("steps the period back and forward from the toolbar", async () => {
		const user = userEvent.setup();
		renderView();
		await user.click(within(screen.getByRole("group", { name: "Usage view" })).getByRole("button", { name: "Spend" }));
		const next = screen.getByRole("button", { name: "Next period" });
		expect(next).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Previous period" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 1, undefined, true);
		await user.click(next);
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined, true);
	});

	it("hides the project filter when there is no project to choose", async () => {
		mocks.workspaces = [];
		const user = userEvent.setup();
		renderView();
		await user.click(within(screen.getByRole("group", { name: "Usage view" })).getByRole("button", { name: "Spend" }));
		expect(screen.queryByRole("button", { name: "Filter" })).not.toBeInTheDocument();
	});

	it("reads limits, spend and projects from the connected computer picked, and says when it is offline", async () => {
		mocks.connectedHosts = ["h_mac"];
		mocks.remoteWorkspaces = [{ id: "mac-app", name: "Mac app", hostId: "h_mac" }, { id: "other", name: "Other host", hostId: "h_other" }];
		const user = userEvent.setup();
		const view = renderView({ initialView: "spend" });
		await user.click(screen.getByRole("button", { name: "Filter" }));
		await user.click(await screen.findByRole("menuitemradio", { name: "Web app" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, "web", true);

		await user.click(screen.getByRole("button", { name: "Computer" }));
		await user.click(await screen.findByRole("menuitem", { name: "Demo Mac" }));
		expect(mocks.report).toHaveBeenLastCalledWith(7, 0, undefined, true, "h_mac");
		await user.click(screen.getByRole("button", { name: "Filter" }));
		expect((await screen.findAllByRole("menuitemradio")).map((item) => item.textContent)).toEqual(["All projects", "Mac app"]);
		await user.keyboard("{Escape}");

		await user.click(screen.getByRole("button", { name: "Limits" }));
		expect(mocks.accountReads).toHaveBeenLastCalledWith(true, "h_mac");
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(mocks.localRefresh).toHaveBeenLastCalledWith("h_mac");

		view.unmount();
		mocks.connectedHosts = [];
		renderView({ initialHostId: "h_mac" });
		expect(screen.getByRole("alert")).toHaveTextContent("Can't reach this host");
		expect(screen.getByRole("button", { name: "Computer" })).toHaveTextContent("Demo Mac");
		expect(screen.queryByText("Limits content")).not.toBeInTheDocument();
		expect(mocks.accountReads).toHaveBeenLastCalledWith(false, "h_mac");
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
		// Cloud has Local's views; the project filter is Local's alone.
		const cloudViews = screen.getByRole("group", { name: "Usage view" });
		expect(within(cloudViews).getAllByRole("button").map((button) => button.textContent)).toEqual(["Limits", "Spend"]);
		expect(within(cloudViews).getByRole("button", { name: "Limits" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("Cloud limits content")).toBeInTheDocument();
		await user.click(within(cloudViews).getByRole("button", { name: "Spend" }));
		expect(screen.getByText("Cloud usage content")).toBeInTheDocument();
		expect(screen.getByText("Usage nudge content")).toBeInTheDocument();
		expect(mocks.cloudUsage).toHaveBeenLastCalledWith(7, 0, true);
		expect(screen.queryByRole("button", { name: "Filter" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Previous period" }));
		expect(mocks.cloudUsage).toHaveBeenLastCalledWith(7, 1, true);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(mocks.cloudRefetch).toHaveBeenCalled();

		await user.click(within(scope).getByRole("button", { name: "Local" }));
		expect(screen.queryByText("Cloud usage content")).not.toBeInTheDocument();
		expect(screen.getByRole("group", { name: "Usage view" })).toBeInTheDocument();
	});

	it("keeps Local Limits to this computer's logins", async () => {
		mocks.cloudAvailable = true;
		const user = userEvent.setup();
		renderView();
		expect(screen.getByText("Limits content")).toBeInTheDocument();
		expect(screen.queryByText("Cloud limits content")).not.toBeInTheDocument();
		expect(mocks.cloudEnabled.every((enabled) => !enabled)).toBe(true);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(mocks.localRefresh).toHaveBeenCalledTimes(1);
		expect(mocks.cloudRefreshLimits).not.toHaveBeenCalled();
	});

	it("puts the Local / Cloud toggle last in the toolbar", () => {
		mocks.cloudAvailable = true;
		renderView();
		const toolbar = screen.getByRole("group", { name: "Where sessions ran" }).parentElement!;
		const groups = within(toolbar).getAllByRole("group");
		expect(groups[groups.length - 1]).toHaveAccessibleName("Where sessions ran");
		expect(within(toolbar).getByRole("button", { name: "Refresh" }).compareDocumentPosition(screen.getByRole("group", { name: "Where sessions ran" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("shows AO Cloud's plan limits in Cloud's Limits view and refreshes only them", async () => {
		mocks.cloudAvailable = true;
		const user = userEvent.setup();
		renderView();
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByText("Cloud limits content")).toBeInTheDocument();
		expect(screen.queryByText("Cloud usage content")).not.toBeInTheDocument();
		expect(screen.queryByText("Limits content")).not.toBeInTheDocument();
		// Limits have no period.
		expect(screen.queryByRole("button", { name: "Previous period" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(mocks.cloudRefreshLimits).toHaveBeenCalledTimes(1);
		expect(mocks.cloudRefetch).not.toHaveBeenCalled();
		expect(mocks.localRefresh).not.toHaveBeenCalled();
	});

	it("says when the control plane does not report plan limits", async () => {
		mocks.cloudAvailable = true;
		mocks.cloudLimits = null;
		const user = userEvent.setup();
		renderView();
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByText("Limits aren't available")).toBeInTheDocument();
		expect(screen.queryByText("Cloud limits content")).not.toBeInTheDocument();
	});

	it("offers only the AO Cloud view in Cloud when the control plane keeps no agent accounts", async () => {
		mocks.planAvailable = true;
		const user = userEvent.setup();
		renderView();
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(within(screen.getByRole("group", { name: "Usage view" })).getAllByRole("button").map((button) => button.textContent)).toEqual(["Cloud"]);
		expect(screen.getByText("Plan usage content")).toBeInTheDocument();
		expect(screen.queryByText("Cloud usage content")).not.toBeInTheDocument();
		expect(mocks.cloudUsage).toHaveBeenLastCalledWith(7, 0, false);
		expect(screen.queryByRole("button", { name: "Previous period" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(mocks.cloudRefetch).not.toHaveBeenCalled();
	});

	it("opens on Cloud > AO Cloud when asked (a nudge's See usage)", () => {
		mocks.planAvailable = true;
		mocks.cloudAvailable = true;
		renderView({ initialScope: "cloud", initialView: "aoCloud" });
		expect(within(screen.getByRole("group", { name: "Where sessions ran" })).getByRole("button", { name: "Cloud" })).toHaveAttribute("aria-pressed", "true");
		expect(within(screen.getByRole("group", { name: "Usage view" })).getByRole("button", { name: "Cloud" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("Plan usage content")).toBeInTheDocument();
	});

	it("opens on Cloud for AO Cloud when no scope is given, and keeps an explicit scope", () => {
		mocks.planAvailable = true;
		mocks.cloudAvailable = true;
		const view = renderView({ initialView: "aoCloud" });
		expect(within(screen.getByRole("group", { name: "Where sessions ran" })).getByRole("button", { name: "Cloud" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByText("Plan usage content")).toBeInTheDocument();
		view.unmount();
		renderView({ initialScope: "local", initialView: "aoCloud" });
		expect(screen.getByRole("button", { name: "Local" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.queryByText("Plan usage content")).not.toBeInTheDocument();
	});

	it("gives AO Cloud plan usage its own view next to Limits and Spend, and falls back to Limits in Local", async () => {
		mocks.planAvailable = true;
		mocks.cloudAvailable = true;
		const user = userEvent.setup();
		renderView();
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		const views = screen.getByRole("group", { name: "Usage view" });
		expect(within(views).getAllByRole("button").map((button) => button.textContent)).toEqual(["Limits", "Spend", "Cloud"]);
		await user.click(within(views).getByRole("button", { name: "Cloud" }));
		expect(screen.getByText("Plan usage content")).toBeInTheDocument();
		expect(screen.queryByText("Cloud limits content")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Local" }));
		expect(within(screen.getByRole("group", { name: "Usage view" })).getByRole("button", { name: "Limits" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.queryByText("Plan usage content")).not.toBeInTheDocument();
	});

	it("keeps Refresh busy until a Cloud limits refresh answers", async () => {
		mocks.cloudAvailable = true;
		let answer: () => void = () => {};
		mocks.cloudRefreshLimits.mockReturnValueOnce(new Promise<void>((resolve) => { answer = resolve; }));
		const user = userEvent.setup();
		renderView();
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
		answer();
		await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
		expect(mocks.cloudRefreshLimits).toHaveBeenCalledTimes(1);
	});
});
