import { CancelledError, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isExpectedSentryError } from "../../../../../packages/shared/telemetry/ao-error";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";
import { UsageView } from "./UsageView";

vi.mock("../NotificationCenter", () => ({ NotificationCenter: () => null }));
vi.mock("../nudges/Nudges", () => ({ UsageNudge: () => <p>Usage nudge content</p> }));

const mocks = vi.hoisted(() => ({
	report: vi.fn(),
	reportRefetch: vi.fn(),
	workspaces: [] as Array<{ id: string; name: string; kind?: string }>,
	cloudAvailable: false,
	cloudUsage: vi.fn(),
	cloudRefetch: vi.fn(),
	cloudEnabled: [] as boolean[],
	cloudAccounts: [] as unknown[] | undefined,
	baseUrl: "https://cloud.example.org",
	userId: "first",
	orgId: "team",
	localRefresh: vi.fn(),
	cloudRefreshLimits: vi.fn(),
	cloudLimits: [] as unknown[] | null | undefined,
	cloudError: null as Error | null,
	cloudAccountsError: null as Error | null,
	dataUpdatedAt: 0,
	localAccounts: [] as unknown[] | undefined,
	localError: null as Error | null,
	planAvailable: false,
}));

vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: mocks.workspaces }) }));
vi.mock("../../hooks/useUsageReport", () => ({
	useUsageReport: (days: number, offset: number, projectId?: string, enabled?: boolean) => {
		mocks.report(days, offset, projectId, enabled);
		return { data: undefined, isLoading: false, isFetching: false, error: null, isPlaceholderData: false, refetch: mocks.reportRefetch };
	},
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: mocks.orgId ? { id: mocks.orgId } : undefined }) }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ baseUrl: mocks.baseUrl, userId: mocks.userId }) }));
vi.mock("../../hooks/useAgentAccounts", async (original) => ({
	...await original<typeof import("../../hooks/useAgentAccounts")>(),
	useAgentAccounts: () => ({ data: mocks.localAccounts, dataUpdatedAt: mocks.dataUpdatedAt, isFetching: !mocks.localAccounts && !mocks.localError, error: mocks.localError }),
	useAgentAccountActions: () => ({ refresh: mocks.localRefresh }),
}));
vi.mock("../../hooks/useCloudAgentAccounts", async (original) => ({
	...await original<typeof import("../../hooks/useCloudAgentAccounts")>(),
	useCloudAgentAccounts: (enabled: boolean) => {
		mocks.cloudEnabled.push(enabled);
		return { data: enabled ? mocks.cloudAccounts : undefined, isFetching: enabled && mocks.cloudAccounts === undefined && !mocks.cloudAccountsError, error: mocks.cloudAccountsError };
	},
	useCloudAgentAccountLimits: () => ({ data: mocks.cloudLimits, dataUpdatedAt: mocks.dataUpdatedAt, isFetching: mocks.cloudLimits === undefined && !mocks.cloudError, error: mocks.cloudError }),
	useCloudAgentAccountActions: () => ({ refreshLimits: mocks.cloudRefreshLimits }),
}));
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

function renderView(props: Parameters<typeof UsageView>[0] = {}, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	return render(<QueryClientProvider client={client}><TooltipProvider><UsageView {...props} /></TooltipProvider></QueryClientProvider>);
}

describe("UsageView", () => {
	beforeEach(() => {
		mocks.report.mockReset();
		mocks.reportRefetch.mockReset();
		mocks.workspaces = [{ id: "demo", name: "Demo" }, { id: "web", name: "Web app" }];
		mocks.cloudAvailable = false;
		mocks.cloudUsage.mockReset();
		mocks.cloudRefetch.mockReset().mockResolvedValue(undefined);
		mocks.cloudEnabled = [];
		mocks.cloudAccounts = [];
		mocks.cloudAccountsError = null;
		mocks.userId = "first";
		mocks.orgId = "team";
		mocks.baseUrl = "https://cloud.example.org";
		mocks.cloudLimits = [];
		mocks.cloudError = null;
		mocks.dataUpdatedAt = 0;
		mocks.localAccounts = [];
		mocks.localError = null;
		mocks.planAvailable = false;
		mocks.localRefresh.mockReset().mockResolvedValue(undefined);
		mocks.cloudRefreshLimits.mockReset().mockResolvedValue(undefined);
		useUiStore.setState({ developerMode: false });
		useUiStore.getState().clearGlobalToast();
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
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();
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
		expect(screen.getByText("No Cloud subscription logins")).toBeInTheDocument();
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
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();
		expect(screen.queryByText("No Cloud subscription logins")).not.toBeInTheDocument();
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
		expect(screen.getByText("No Cloud subscription logins")).toBeInTheDocument();
		expect(screen.queryByText("Cloud usage content")).not.toBeInTheDocument();
		expect(screen.queryByText("No accounts report limits yet")).not.toBeInTheDocument();
		// Limits have no period.
		expect(screen.queryByRole("button", { name: "Previous period" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(mocks.cloudRefreshLimits).toHaveBeenCalledTimes(1);
		expect(mocks.cloudRefetch).not.toHaveBeenCalled();
		expect(mocks.localRefresh).not.toHaveBeenCalled();
	});

	it("isolates account errors when Cloud has no limits endpoint and Local recovers", async () => {
		const user = userEvent.setup();
		mocks.localAccounts = undefined;
		mocks.localError = new Error("Local accounts unavailable");
		mocks.cloudAvailable = true;
		mocks.cloudAccounts = undefined;
		mocks.cloudAccountsError = new Error("Cloud accounts unavailable");
		mocks.cloudLimits = null;
		renderView();
		expect(screen.getByRole("alert")).toHaveTextContent("Local accounts unavailable");
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByRole("alert")).toHaveTextContent("Cloud accounts unavailable");
		expect(screen.getByText("Limits aren't available")).toBeInTheDocument();
		mocks.localAccounts = [];
		mocks.localError = null;
		await user.click(screen.getByRole("button", { name: "Local" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();
	});

	it("says when the control plane does not report plan limits", async () => {
		mocks.cloudAvailable = true;
		mocks.cloudLimits = null;
		const user = userEvent.setup();
		renderView();
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByText("Limits aren't available")).toBeInTheDocument();
		expect(screen.queryByText("No Cloud subscription logins")).not.toBeInTheDocument();
	});

	it("offers only the AO Cloud view in Cloud when the control plane keeps no agent accounts", async () => {
		mocks.planAvailable = true;
		const user = userEvent.setup();
		renderView();
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(within(screen.getByRole("group", { name: "Usage view" })).getAllByRole("button").map((button) => button.textContent)).toEqual(["Cloud plan"]);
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
		expect(within(screen.getByRole("group", { name: "Usage view" })).getByRole("button", { name: "Cloud plan" })).toHaveAttribute("aria-pressed", "true");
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
		expect(within(views).getAllByRole("button").map((button) => button.textContent)).toEqual(["Limits", "Spend", "Cloud plan"]);
		await user.click(within(views).getByRole("button", { name: "Cloud plan" }));
		expect(screen.getByText("Plan usage content")).toBeInTheDocument();
		expect(screen.queryByText("No Cloud subscription logins")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Local" }));
		expect(within(screen.getByRole("group", { name: "Usage view" })).getByRole("button", { name: "Limits" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.queryByText("Plan usage content")).not.toBeInTheDocument();
	});

	it("distinguishes pending, failed, empty and cached readings as each scope resolves", async () => {
		mocks.cloudAvailable = true;
		mocks.cloudLimits = undefined;
		mocks.cloudAccounts = undefined;
		mocks.localAccounts = undefined;
		const user = userEvent.setup();
		renderView();
		const switchTo = (name: string) => user.click(screen.getByRole("button", { name }));
		expect(screen.getByRole("status")).toHaveTextContent("Loading usage");
		expect(screen.queryByText("No accounts report limits yet")).not.toBeInTheDocument();
		await switchTo("Cloud");
		expect(screen.getByRole("status")).toHaveTextContent("Loading usage");
		expect(screen.queryByText("No Cloud subscription logins")).not.toBeInTheDocument();

		mocks.localError = new Error("Local unavailable");
		mocks.cloudError = new Error("Cloud unavailable");
		await switchTo("Local");
		expect(screen.getByRole("alert")).toHaveTextContent("Local unavailable");
		expect(screen.queryByText("No accounts report limits yet")).not.toBeInTheDocument();
		await switchTo("Cloud");
		expect(screen.getByRole("alert")).toHaveTextContent("Cloud unavailable");
		expect(screen.queryByText("No Cloud subscription logins")).not.toBeInTheDocument();

		mocks.localAccounts = [];
		mocks.cloudAccounts = [];
		mocks.cloudLimits = [];
		await switchTo("Local");
		expect(screen.getByRole("alert")).toHaveTextContent("Local unavailable");
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();
		await switchTo("Cloud");
		expect(screen.getByRole("alert")).toHaveTextContent("Cloud unavailable");
		expect(screen.getByText("No Cloud subscription logins")).toBeInTheDocument();

		mocks.cloudError = null;
		mocks.localError = null;
		await switchTo("Local");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await switchTo("Cloud");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.getByText("No Cloud subscription logins")).toBeInTheDocument();
	});

	it("shows setup for an empty Cloud account list while limits load and alongside a quota error", async () => {
		const user = userEvent.setup();
		mocks.cloudAvailable = true;
		mocks.cloudLimits = undefined;
		renderView({ initialScope: "cloud" });
		expect(screen.getByText("No Cloud subscription logins")).toBeInTheDocument();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Local" }));
		expect(screen.getByText("No accounts report limits yet")).toBeInTheDocument();

		mocks.cloudError = new Error("Limits unavailable");
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByText("No Cloud subscription logins")).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Limits unavailable");
	});

	it("keeps loaded Cloud subscriptions visible while the first limits request is pending and after it fails", async () => {
		const user = userEvent.setup();
		mocks.cloudAvailable = true;
		mocks.cloudAccounts = [{ id: "work", agent: "codex", credentialType: "auth_json", email: "work@example.org" }];
		mocks.cloudLimits = undefined;
		renderView({ initialScope: "cloud" });
		const account = within(screen.getByRole("group", { name: "work@example.org" }));
		expect(account.getByRole("status")).toHaveTextContent("Checking usage limits");
		expect(account.queryByText(/No reading yet/)).not.toBeInTheDocument();
		expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Local" }));
		expect(screen.queryByText("work@example.org")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();

		mocks.cloudError = new Error("Limits unavailable");
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Limits unavailable");
		expect(screen.getByText("work@example.org")).toBeInTheDocument();
		expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Local" }));
		expect(screen.queryByText("work@example.org")).not.toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		mocks.cloudError = null;
		mocks.cloudLimits = [{ accountId: "work", windows: [{ label: "Weekly", usedPercent: 0 }] }];
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
	});

	it.each([
		["Local", "Cloud", "Local"],
		["Cloud", "Local", "Cloud"],
		["Local", "Cloud", "Cloud"],
		["Cloud", "Local", "Local"],
	] as const)("isolates refreshes from %s to %s when %s fails while inactive", async (first, second, failed) => {
		mocks.cloudAvailable = true;
		const pending = failed === first ? second : first;
		const reads = { Local: Promise.withResolvers<void>(), Cloud: Promise.withResolvers<void>() };
		const actions = { Local: mocks.localRefresh, Cloud: mocks.cloudRefreshLimits };
		actions.Local.mockReturnValueOnce(reads.Local.promise);
		actions.Cloud.mockReturnValueOnce(reads.Cloud.promise);
		const user = userEvent.setup();
		const client = new QueryClient();
		renderView({ initialScope: first === "Cloud" ? "cloud" : "local" }, client);
		const refresh = screen.getByRole("button", { name: "Refresh" });
		const select = (name: string) => user.click(screen.getByRole("button", { name }));
		await user.click(refresh);
		expect(refresh).toBeDisabled();
		await select(second);
		expect(refresh).toBeEnabled();
		await user.click(refresh);
		expect(refresh).toBeDisabled();
		await select(first);
		expect(refresh).toBeDisabled();
		await user.click(refresh);
		expect(actions[first]).toHaveBeenCalledTimes(1);

		await select(pending);
		await act(async () => reads[failed].reject(new Error(`${failed} read failed`)));
		await user.click(refresh);
		expect(actions[pending]).toHaveBeenCalledTimes(1);
		expect(refresh).toBeDisabled();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(useUiStore.getState().globalToasts).toEqual([]);

		const failure = client.getMutationCache().find({ status: "error" });
		expect(isExpectedSentryError(failure?.state.error)).toBe(true);
		await select(failed);
		expect(await screen.findByRole("alert")).toHaveTextContent(`${failed} read failed`);
		expect(refresh).toBeEnabled();
		await select(pending);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(refresh).toBeDisabled();
		await select("Spend");
		expect(refresh).toBeEnabled();
		await select("Limits");
		expect(refresh).toBeDisabled();
		await select(failed);
		reads[pending].resolve();
		await select(pending);
		await waitFor(() => expect(refresh).toBeEnabled());
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();

		await select(failed);
		expect(screen.getByRole("alert")).toHaveTextContent(`${failed} read failed`);
		await user.click(refresh);
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(actions[failed]).toHaveBeenCalledTimes(2);
	});

	it.each(["local", "cloud"] as const)("keeps a failed %s refresh visible across unchanged and partial polls", async (initialScope) => {
		const user = userEvent.setup();
		mocks.cloudAvailable = true;
		const delayed = Promise.withResolvers<void>();
		const action = initialScope === "local" ? mocks.localRefresh : mocks.cloudRefreshLimits;
		action.mockReturnValueOnce(delayed.promise);
		mocks.cloudAccounts = [
			...["0", "1", "2"].map((id) => ({ id, agent: "codex", credentialType: "auth_json", validationState: "valid" })),
			{ id: "invalid", agent: "codex", credentialType: "auth_json", validationState: "invalid", email: "signed-out@example.org" },
			{ id: "key", agent: "codex", credentialType: "api_key" },
		];
		const poll = (first: string, second: string, third?: string) => {
			mocks.localAccounts = [first, second, third].map((fetchedAt, id) => ({ id: String(id), provider: "codex", signedIn: true, limits: fetchedAt ? { fetchedAt } : undefined }));
			mocks.localAccounts.push({ id: "cli", provider: "claude", device: true, signedIn: false, loggedIn: false, refreshing: false });
			mocks.cloudLimits = [
				...(third ? [first, second, third] : [first, second]).map((observedAt, id) => ({ accountId: String(id), observedAt })),
				{ accountId: "invalid", observedAt: old, windows: [{ id: "week", label: "Weekly", usedPercent: 45 }] },
			];
		};
		const old = "2026-12-01T10:00:00Z";
		const fresh = "2026-12-01T10:01:00Z";
		poll(old, old);
		renderView({ initialScope });
		const refresh = screen.getByRole("button", { name: "Refresh" });
		const switchTo = (name: string) => user.click(screen.getByRole("button", { name }));
		await user.click(refresh);
		await switchTo("Spend");
		// A successful poll updates the query timestamp even for identical readings.
		mocks.dataUpdatedAt = Date.now() + 1;
		await switchTo("Limits");
		delayed.reject(new Error("Refresh timed out"));
		expect(await screen.findByRole("alert")).toHaveTextContent("Refresh timed out");
		await switchTo("Spend");
		poll(fresh, old);
		await switchTo("Limits");
		expect(screen.getByRole("alert")).toHaveTextContent("Refresh timed out");
		await switchTo("Spend");
		poll(fresh, fresh);
		await switchTo("Limits");
		expect(screen.getByRole("alert")).toHaveTextContent("Refresh timed out");
		await switchTo("Spend");
		poll(fresh, fresh, fresh);
		await switchTo("Limits");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(refresh).toBeEnabled();
		if (initialScope === "cloud") {
			const invalid = within(screen.getByRole("group", { name: "signed-out@example.org" }));
			expect(invalid.getByText("Signed out")).toBeInTheDocument();
			expect(invalid.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "45");
		}
		await switchTo("Spend");
		mocks.localAccounts?.push({ id: "new", provider: "codex", signedIn: true });
		mocks.cloudAccounts.push({ id: "new", agent: "codex", credentialType: "auth_json" });
		await switchTo("Limits");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it.each(["local", "cloud"] as const)("clears a failed %s refresh after the last subscription is removed", async (initialScope) => {
		const user = userEvent.setup();
		mocks.cloudAvailable = true;
		mocks.localAccounts = [{ id: "work", provider: "codex", signedIn: true }];
		mocks.cloudAccounts = [{ id: "work", agent: "codex", credentialType: "auth_json" }];
		const action = initialScope === "local" ? mocks.localRefresh : mocks.cloudRefreshLimits;
		action.mockRejectedValueOnce(new Error("No response"));
		renderView({ initialScope });
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("No response");
		await user.click(screen.getByRole("button", { name: "Spend" }));
		mocks.localAccounts = [];
		mocks.cloudAccounts = [];
		await user.click(screen.getByRole("button", { name: "Limits" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Spend" }));
		mocks.localAccounts = [{ id: "home", provider: "codex", signedIn: true }];
		mocks.cloudAccounts = [{ id: "home", agent: "codex", credentialType: "auth_json" }];
		await user.click(screen.getByRole("button", { name: "Limits" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("recovers a Cloud failure on reopen only for the sign-in that requested it", async () => {
		const user = userEvent.setup();
		const client = new QueryClient();
		mocks.cloudAvailable = true;
		mocks.cloudAccounts = [{ id: "work", agent: "codex", credentialType: "auth_json" }];
		mocks.cloudLimits = [{ accountId: "work", observedAt: "2026-12-01T10:00:00Z" }];
		const read = Promise.withResolvers<void>();
		mocks.cloudRefreshLimits.mockReturnValueOnce(read.promise);
		const first = renderView({ initialScope: "cloud" }, client);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		await user.click(screen.getByRole("button", { name: "Local" }));
		await act(async () => read.reject(new Error("Cloud unavailable")));
		await waitFor(() => expect(client.isMutating()).toBe(0));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		first.unmount();
		expect(useUiStore.getState().globalToasts).toEqual([]);
		for (const field of ["userId", "orgId", "baseUrl"] as const) {
			const original = mocks[field];
			mocks[field] = field === "baseUrl" ? "https://other.example.org" : "second";
			const other = renderView({ initialScope: "cloud" }, client);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			other.unmount();
			mocks[field] = original;
		}
		renderView({ initialScope: "cloud" }, client);
		expect(screen.getByRole("alert")).toHaveTextContent("Cloud unavailable");
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(mocks.cloudRefreshLimits).toHaveBeenCalledTimes(2);
	});

	it("shows a late Local failure only in Local after reopening Usage and clears it on retry", async () => {
		const user = userEvent.setup();
		const client = new QueryClient();
		mocks.cloudAvailable = true;
		const read = Promise.withResolvers<void>();
		mocks.localRefresh.mockReturnValueOnce(read.promise);
		const first = renderView({}, client);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		first.unmount();
		renderView({ initialScope: "cloud" }, client);
		await act(async () => read.reject(new Error("Local unavailable")));
		await waitFor(() => expect(client.isMutating()).toBe(0));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(useUiStore.getState().globalToasts).toEqual([]);
		await user.click(screen.getByRole("button", { name: "Local" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Local unavailable");
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(mocks.localRefresh).toHaveBeenCalledTimes(2);
	});

	it.each(["local", "cloud"] as const)("ignores an older %s failure after a successful refresh on a reopened page", async (initialScope) => {
		const user = userEvent.setup();
		const client = new QueryClient();
		mocks.cloudAvailable = true;
		const read = Promise.withResolvers<void>();
		const action = initialScope === "local" ? mocks.localRefresh : mocks.cloudRefreshLimits;
		action.mockReturnValueOnce(read.promise);
		const first = renderView({ initialScope }, client);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		first.unmount();
		renderView({ initialScope }, client);
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(action).toHaveBeenCalledTimes(2);
		await waitFor(() => expect(client.isMutating()).toBe(1));
		await act(async () => read.reject(new Error("Earlier refresh")));
		await waitFor(() => expect(client.isMutating()).toBe(0));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
		expect(useUiStore.getState().globalToasts).toEqual([]);
	});

	it.each([
		["local", "completed"],
		["local", "abandoned"],
		["cloud", "abandoned"],
	] as const)("handles a %s retry that was %s after unmount", async (initialScope, outcome) => {
		const user = userEvent.setup();
		const client = new QueryClient();
		mocks.cloudAvailable = true;
		mocks.planAvailable = true;
		const at = "2026-12-01T10:00:00Z";
		mocks.localAccounts = [{ id: "work", provider: "codex", signedIn: true, limits: { fetchedAt: at } }];
		mocks.cloudAccounts = [{ id: "work", agent: "codex", credentialType: "auth_json" }];
		mocks.cloudLimits = [{ accountId: "work", observedAt: at }];
		const retry = Promise.withResolvers<unknown[] | undefined>();
		const action = initialScope === "local" ? mocks.localRefresh : mocks.cloudRefreshLimits;
		action.mockRejectedValueOnce(new Error("Vendor unavailable")).mockReturnValueOnce(retry.promise);
		const first = renderView({ initialScope }, client);
		const click = (name: string) => user.click(screen.getByRole("button", { name }));
		await click("Refresh");
		expect(await screen.findByRole("alert")).toHaveTextContent("Vendor unavailable");
		await click("Refresh");
		expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
		first.unmount();
		// A completed Local write returns the accounts. A discarded response
		// resolves without a result.
		retry.resolve(outcome === "completed" ? mocks.localAccounts : undefined);
		await waitFor(() => expect(client.isMutating()).toBe(0));
		if (initialScope === "cloud") {
			mocks.orgId = "other";
			const other = renderView({ initialScope }, client);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			other.unmount();
			mocks.orgId = "team";
		}
		renderView({ initialScope: "cloud", initialView: "aoCloud" }, client);
		expect(screen.getByText("Plan usage content")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await click("Limits");
		if (initialScope === "local") {
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			await click("Local");
		}
		if (outcome === "completed") {
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(action).toHaveBeenCalledTimes(2);
			return;
		}
		expect(screen.getByRole("alert")).toHaveTextContent("Vendor unavailable");
		await click("Refresh");
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(action).toHaveBeenCalledTimes(3);
	});

	it.each(["successful retry", "newer reading", "first reading for another subscription"])("keeps a failed Cloud refresh after account list recovery until a %s", async (recovery) => {
		const user = userEvent.setup();
		const client = new QueryClient();
		mocks.cloudAvailable = true;
		mocks.cloudAccounts = undefined;
		mocks.cloudAccountsError = new Error("Accounts unavailable");
		const reading = { accountId: "work", observedAt: "2026-12-01T10:00:00Z", windows: [{ id: "week", label: "Weekly", usedPercent: 45 }] };
		mocks.cloudLimits = [reading];
		mocks.cloudRefreshLimits.mockRejectedValueOnce(new Error("Quota refresh failed"));
		renderView({ initialScope: "cloud" }, client);
		expect(screen.getByRole("alert")).toHaveTextContent("Accounts unavailable");
		const click = (name: string) => user.click(screen.getByRole("button", { name }));
		await click("Refresh");
		await waitFor(() => expect(client.isMutating()).toBe(0));
		await click("Local");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();

		// The failed vendor refresh reloads accounts without replacing quotas.
		mocks.cloudAccountsError = null;
		mocks.cloudAccounts = [{ id: "work", agent: "codex", credentialType: "auth_json", validationState: "valid" }];
		if (recovery === "first reading for another subscription") {
			mocks.cloudAccounts.push({ id: "home", agent: "codex", credentialType: "auth_json" });
		}
		await click("Cloud");
		expect(screen.getByRole("alert")).toHaveTextContent("Quota refresh failed");
		expect(screen.getByText(/^Showing numbers from/)).toBeInTheDocument();
		expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "45");

		if (recovery === "successful retry") {
			await click("Refresh");
			await waitFor(() => expect(client.isMutating()).toBe(0));
		} else {
			await click("Local");
			const fresh = { ...reading, observedAt: "2026-12-01T10:01:00Z" };
			mocks.cloudLimits = [fresh];
			await click("Cloud");
			if (recovery === "first reading for another subscription") {
				expect(screen.getByRole("alert")).toHaveTextContent("Quota refresh failed");
				await click("Local");
				mocks.cloudLimits.push({ ...fresh, accountId: "home" });
				await click("Cloud");
			}
		}
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText(/^Showing numbers from/)).not.toBeInTheDocument();
		await click("Local");
		mocks.cloudAccounts.push({ id: "new", agent: "codex", credentialType: "auth_json" });
		await click("Cloud");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(mocks.cloudRefreshLimits).toHaveBeenCalledTimes(recovery === "successful retry" ? 2 : 1);
	});

	it("distinguishes a missing Cloud reading from an account removed since the failed refresh", async () => {
		const user = userEvent.setup();
		mocks.cloudAvailable = true;
		mocks.cloudAccounts = ["work", "home"].map((id) => ({ id, agent: "codex", credentialType: "auth_json" }));
		mocks.cloudRefreshLimits.mockRejectedValueOnce(new Error("No response"));
		renderView({ initialScope: "cloud" });
		await user.click(screen.getByRole("button", { name: "Refresh" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("No response");
		await user.click(screen.getByRole("button", { name: "Local" }));
		mocks.cloudLimits = [{ accountId: "work", observedAt: "2026-12-01T10:00:00Z" }];
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByRole("alert")).toHaveTextContent("No response");
		await user.click(screen.getByRole("button", { name: "Local" }));
		mocks.cloudAccounts = mocks.cloudAccounts.slice(0, 1);
		await user.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("waits for the Cloud organization without blocking Local or Spend", async () => {
		const user = userEvent.setup();
		mocks.cloudAvailable = true;
		mocks.orgId = "";
		renderView({ initialScope: "cloud" });
		const refresh = screen.getByRole("button", { name: "Refresh" });
		const click = (name: string) => user.click(screen.getByRole("button", { name }));
		expect(refresh).toBeDisabled();
		await user.click(refresh);
		expect(mocks.cloudRefreshLimits).not.toHaveBeenCalled();
		await click("Spend");
		expect(refresh).toBeEnabled();
		await click("Local");
		await click("Limits");
		expect(refresh).toBeEnabled();
		mocks.orgId = "team";
		await click("Cloud");
		expect(refresh).toBeEnabled();
		await user.click(refresh);
		expect(mocks.cloudRefreshLimits).toHaveBeenCalledTimes(1);
	});

	it("prevents overlapping Cloud reads across organizations while keeping failures separate", async () => {
		const user = userEvent.setup();
		mocks.cloudAvailable = true;
		const read = Promise.withResolvers<void>();
		mocks.cloudRefreshLimits.mockReturnValueOnce(read.promise);
		renderView({ initialScope: "cloud" });
		const refresh = screen.getByRole("button", { name: "Refresh" });
		const changeOrg = async (orgId: string) => {
			await user.click(screen.getByRole("button", { name: "Spend" }));
			mocks.orgId = orgId;
			await user.click(screen.getByRole("button", { name: "Limits" }));
		};
		await user.click(refresh);
		await changeOrg("other");
		expect(refresh).toBeDisabled();
		await user.click(refresh);
		expect(mocks.cloudRefreshLimits).toHaveBeenCalledTimes(1);
		await act(async () => read.reject(new Error("Team refresh failed")));
		await waitFor(() => expect(refresh).toBeEnabled());
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await changeOrg("team");
		expect(screen.getByRole("alert")).toHaveTextContent("Team refresh failed");
		await user.click(refresh);
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
	});

	it.each(["userId", "baseUrl"] as const)("discards Cloud errors and pending state when %s changes without unmounting", async (field) => {
		mocks.cloudAvailable = true;
		const user = userEvent.setup();
		const previous = Promise.withResolvers<void>();
		mocks.cloudRefreshLimits.mockRejectedValueOnce(new Error("First identity failed")).mockReturnValueOnce(previous.promise);
		renderView({ initialScope: "cloud" });
		const refresh = screen.getByRole("button", { name: "Refresh" });
		const changeIdentity = async (value: string) => {
			await user.click(screen.getByRole("button", { name: "Spend" }));
			mocks[field] = value;
			await user.click(screen.getByRole("button", { name: "Limits" }));
		};
		const first = mocks[field];
		const second = field === "baseUrl" ? "https://other.example.org" : "second";
		await user.click(refresh);
		expect(await screen.findByRole("alert")).toHaveTextContent("First identity failed");
		await changeIdentity(second);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await user.click(refresh);
		expect(refresh).toBeDisabled();
		await changeIdentity(first);
		expect(refresh).toBeEnabled();
		await act(async () => previous.reject(new Error("Second identity failed")));
		await changeIdentity(second);
		expect(refresh).toBeEnabled();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it.each(["local", "cloud"] as const)("releases a cancelled %s refresh without reporting an error", async (initialScope) => {
		mocks.cloudAvailable = true;
		const user = userEvent.setup();
		const read = Promise.withResolvers<void>();
		const action = initialScope === "local" ? mocks.localRefresh : mocks.cloudRefreshLimits;
		action.mockReturnValueOnce(read.promise);
		renderView({ initialScope });
		const refresh = screen.getByRole("button", { name: "Refresh" });
		await user.click(refresh);
		expect(refresh).toBeDisabled();
		read.reject(new CancelledError());
		await waitFor(() => expect(refresh).toBeEnabled());
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(useUiStore.getState().globalToasts).toEqual([]);
		expect(screen.getByText(initialScope === "local" ? "No accounts report limits yet" : "No Cloud subscription logins")).toBeInTheDocument();
	});
});
