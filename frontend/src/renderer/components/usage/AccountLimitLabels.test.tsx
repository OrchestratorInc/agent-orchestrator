import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import type { CloudCpAgentAccountLimitWindow } from "../../lib/cloud-cp";
import { cloudAccount, cloudReading, localAccount } from "../../test/usage-fixtures";
import type { WorkspaceSession } from "../../types/workspace";
import { SessionAccountSummary } from "../SessionAccountSummary";
import { QuickAccountRow } from "../SessionQuickAccount";
import { LimitMeters } from "../settings/AgentAccountsSection";

const readings: { local: AgentAccountLimitWindow[]; cloud: CloudCpAgentAccountLimitWindow[] } = { local: [], cloud: [] };
const loaded = { isSuccess: true, isPending: false, fetchStatus: "idle" } as const;

vi.mock("@tanstack/react-router", async (original) => ({ ...await original<typeof import("@tanstack/react-router")>(), useNavigate: () => vi.fn() }));
vi.mock("../../hooks/useSessionInterfaceTransition", async (original) => ({
	...await original<typeof import("../../hooks/useSessionInterfaceTransition")>(),
	useSessionInterfaceTransitionStatus: () => ({}),
}));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ baseUrl: "https://cloud.example.org", userId: "owner", ready: true, client: {} }),
}));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ agentAccounts: true }) }));
vi.mock("../../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => "owner" }));
vi.mock("../../hooks/useAgentAccounts", async (original) => ({
	...await original<typeof import("../../hooks/useAgentAccounts")>(),
	useAgentAccounts: () => ({ ...loaded, data: [localAccount("a", { email: "local@example.org", limits: { fetchedAt: new Date().toISOString(), windows: readings.local } })] }),
	useSessionAgentAccounts: () => ({ ...loaded, data: { codex: "a" } }),
	useAgentAccountLabel: () => vi.fn(),
}));
vi.mock("../../hooks/useCloudAgentAccounts", async (original) => ({
	...await original<typeof import("../../hooks/useCloudAgentAccounts")>(),
	useCloudAgentAccounts: () => ({ ...loaded, data: [cloudAccount("a", { email: "cloud@example.org" })] }),
	useCloudSessionAgentAccount: () => ({ ...loaded, data: { agent: "codex", accountId: "a" } }),
	useCloudAgentAccountLimits: () => ({ ...loaded, data: [cloudReading("a", new Date().toISOString(), readings.cloud)] }),
}));

function card(scope: "local" | "cloud") {
	const session = {
		id: scope, provider: "codex", mode: "chat", isTerminated: false,
		cloud: scope === "cloud" ? { orgId: "org", createdByUserId: "owner" } : undefined,
	} as WorkspaceSession;
	return <><QuickAccountRow session={session} /><SessionAccountSummary session={session} /></>;
}

function renderCard(scope: "local" | "cloud") {
	const client = new QueryClient();
	return render(card(scope), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
}

afterEach(() => { vi.useRealTimers(); });

it("keeps the active reading on the trigger, in its menu and in the summary across scope changes", async () => {
	const user = userEvent.setup();
	const expired = { id: "session", label: "Session", durationMinutes: 300, usedPercent: 100, resetsAt: "2000-01-01T00:00:00Z" };
	const weekly = { id: "weekly", label: "Weekly", usedPercent: 99.9, resetsAt: "2099-01-01T00:00:00Z" };
	readings.local = [expired, weekly];
	readings.cloud = [expired, { ...weekly, usedPercent: 0 }];
	const { rerender } = renderCard("local");
	for (const scope of ["local", "cloud", "local"] as const) {
		rerender(card(scope));
		const used = scope === "cloud" ? "0" : "99.9";
		const trigger = screen.getByTestId("quick-details-account-row");
		expect(trigger).toHaveTextContent(`Weekly ${used}%`);
		expect(trigger.title).toContain(`${scope === "cloud" ? "5-hour" : "Session"}: Reset since this reading`);
		expect(trigger.title).toContain(`Weekly: ${used}% used`);
		const check = (container: HTMLElement) => {
			const ui = within(container);
			const track = ui.getByText("Reset since this reading").nextElementSibling;
			expect(track).toHaveClass("bg-muted");
			expect(track).toHaveAttribute("aria-hidden", "true");
			expect(track).toBeEmptyDOMElement();
			expect(ui.getByRole("progressbar")).toHaveAttribute("aria-valuenow", used);
			expect(ui.getByRole("progressbar")).toHaveAccessibleName(`Weekly, ${used}% used`);
		};
		check(screen.getByTestId("session-account-summary"));
		await user.click(trigger);
		check(screen.getByRole("menu"));
		await user.keyboard("{Escape}");
	}
});

it.each(["local", "cloud"] as const)("expires %s labels while open, then accepts a measured zero with no known reset", (scope) => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-01T13:00:00Z"));
	const window = { id: "weekly", label: "Weekly", usedPercent: 99.99, resetsAt: "2026-12-01T13:00:01Z" };
	readings[scope] = [window];
	const { rerender } = renderCard(scope);
	const trigger = screen.getByTestId("quick-details-account-row");
	expect(trigger).toHaveTextContent("Weekly >99.9%");
	expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "99.99");
	expect(screen.getByRole("progressbar").firstElementChild).toHaveClass("bg-error");
	act(() => { vi.advanceTimersByTime(1000); });
	expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
	expect(trigger).toHaveTextContent("Reset since this reading");
	expect(trigger.title).not.toContain("%");
	for (const usedPercent of [0, 64]) {
		readings[scope] = [{ ...window, usedPercent, resetsAt: "invalid" }];
		rerender(card(scope));
		expect(trigger).toHaveAccessibleDescription("Weekly: Usage unavailable");
		expect(trigger.title).not.toContain("%");
		expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
	}
	readings[scope] = [{ id: "weekly", label: "Weekly", usedPercent: 0 }];
	rerender(card(scope));
	expect(trigger).toHaveTextContent("Weekly 0%");
	expect(trigger.title).toContain("Reset time unknown");
	expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
	readings[scope] = [{ id: "codex:Limit", label: "Limit", usedPercent: 0 }];
	rerender(card(scope));
	expect(trigger).toHaveTextContent("Limit 0%");
	expect(screen.getByRole("progressbar")).toHaveAccessibleDescription("Reset time unknown");
	readings[scope] = [{ id: "weekly", label: "Weekly", usedPercent: NaN }];
	rerender(card(scope));
	expect(trigger).toHaveTextContent("Usage unavailable");
	expect(trigger.title).not.toContain("%");
	expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});

it("keeps unavailable usage distinct from a measured near-zero or exhausted limit in settings", () => {
	render(<LimitMeters windows={[
		{ id: "unknown", label: "Monthly", usedPercent: NaN },
		{ id: "small", label: "Weekly", usedPercent: 0.01 },
		{ id: "full", label: "Session", usedPercent: 100 },
	]} />);
	expect(screen.getByText("Usage unavailable")).toBeInTheDocument();
	expect(screen.getAllByRole("progressbar")).toHaveLength(2);
	expect(screen.getByRole("progressbar", { name: "Weekly, <0.1% used" })).toHaveAttribute("aria-valuenow", "0.01");
	expect(screen.getByRole("progressbar", { name: "Session, 100% used" })).toHaveAttribute("aria-valuenow", "100");
});

it.each(["local", "cloud"] as const)("rechecks a late reading on return to %s before displaying it", (scope) => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-01T13:00:00Z"));
	const delayed = { id: "session", label: "Session", usedPercent: 87, resetsAt: "2026-12-01T13:00:01Z" };
	const other = scope === "local" ? "cloud" : "local";
	readings[scope] = [];
	readings[other] = [{ id: "weekly", label: "Weekly", usedPercent: 0 }];
	const { rerender } = renderCard(scope);
	const trigger = screen.getByTestId("quick-details-account-row");
	expect(trigger.title).not.toContain("%");
	rerender(card(other));
	act(() => { vi.advanceTimersByTime(2000); });
	readings[scope] = [delayed];
	expect(trigger).toHaveTextContent("Weekly 0%");
	rerender(card(scope));
	expect(trigger).toHaveTextContent("Reset since this reading");
	expect(trigger.title).not.toContain("%");
	expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});
