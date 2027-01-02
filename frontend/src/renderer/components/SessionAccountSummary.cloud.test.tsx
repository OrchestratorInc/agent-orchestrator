import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { Suspense, startTransition, useState, type ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../lib/api-client";
import { QuickAccountRow } from "./SessionQuickAccount";
import { appI18n } from "../i18n";
import type { WorkspaceSession } from "../types/workspace";
import { SessionAccountSummary, useCloudSessionAccountSwitch } from "./SessionAccountSummary";

const cloud = vi.hoisted(() => ({
	listAgentAccounts: vi.fn(),
	getSessionAgentAccount: vi.fn(),
	switchSessionAgentAccount: vi.fn(),
	getSession: vi.fn(),
	getInterfaceTransition: vi.fn(),
	listAgentAccountLimits: vi.fn(),
}));
const setup = vi.hoisted(() => ({ agentAccounts: true, meUserId: "user-1", offeringError: false }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...await importOriginal<typeof import("@tanstack/react-router")>(),
	useNavigate: () => vi.fn(),
}));
vi.mock("../lib/preview-mode", () => ({ usesPreviewWorkspaceData: false }));
vi.mock("../hooks/useCloudCp", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useCloudCp")>(),
	useCloudCp: () => ({ client: cloud, ready: true, baseUrl: "https://cloud.example.test", userId: setup.meUserId }),
}));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ agentAccounts: setup.agentAccounts, isError: setup.offeringError }) }));
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => setup.meUserId }));

const account = (id: string, email: string, validationState = "valid") => ({
	id, agent: "codex", name: "", email, credentialType: "auth_json", isDefault: id === "a-1", validationState,
	createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z",
});

const session = (overrides: Partial<WorkspaceSession> = {}) => ({
	id: "s-1", provider: "codex", isTerminated: false, mode: "chat",
	cloud: { orgId: "org-1", createdByUserId: "user-1" }, ...overrides,
}) as WorkspaceSession;

function renderSummary(value: WorkspaceSession) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={queryClient}><SessionAccountSummary session={value} /></QueryClientProvider>);
}

describe("SessionAccountSummary on a Cloud session", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(cloud)) mock.mockReset();
		setup.agentAccounts = true;
		setup.offeringError = false;
		setup.meUserId = "user-1";
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [
			account("a-1", "work@example.com"), account("a-2", "me@example.com"), account("a-3", "old@example.com", "invalid"),
		] });
		cloud.getSessionAgentAccount.mockResolvedValue({ agent: "codex", accountId: "a-1" });
		cloud.getSession.mockResolvedValue({ session: { interfaceMode: "chat" } });
		cloud.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "chat" });
		cloud.switchSessionAgentAccount.mockResolvedValue({ transition: { id: "t-1", phase: "requested" } });
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [] });
	});

	it("moves its creator's session to another of their accounts", async () => {
		const user = userEvent.setup();
		renderSummary(session());
		const picker = await screen.findByRole("combobox", { name: "Account" });
		await waitFor(() => expect(picker).toHaveTextContent("work@example.com"));

		await user.click(picker);
		expect(screen.getByRole("option", { name: /old@example.com.*Signed out/ })).toHaveAttribute("aria-disabled", "true");
		expect(screen.getByRole("option", { name: "me@example.com" }).querySelector("[role='img']")).toHaveAttribute("aria-label", "me@example.com");
		await user.click(screen.getByRole("option", { name: "me@example.com" }));
		expect(cloud.switchSessionAgentAccount).toHaveBeenCalledWith("org-1", "s-1", { accountId: "a-2" });
	});

	it("shows the current account's usage limits", async () => {
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [
			{ accountId: "a-1", agent: "codex", source: "response_headers", observedAt: "2026-12-01T00:00:00Z",
				windows: [
					{ id: "five-hour", label: "5h", usedPercent: 40, resetsAt: "2099-01-01T00:00:00Z", durationMinutes: 300 },
					{ id: "weekly", label: "7d", usedPercent: 15, resetsAt: "2099-01-02T00:00:00Z", durationMinutes: 10080 },
				] },
		] });
		renderSummary(session());
		const bar = await screen.findByRole("progressbar", { name: /5-hour/i });
		expect(bar).toHaveAttribute("aria-valuenow", "40");
		expect(bar).toHaveAccessibleName(/40%/);
		expect(screen.getByRole("progressbar", { name: /weekly/i })).toHaveAttribute("aria-valuenow", "15");
	});

	it.each(["claude-code", "codex"] as const)("checks the %s login before showing quota in the summary, quick label and menu", async (agent) => {
		const user = userEvent.setup();
		const claude = agent === "claude-code";
		const observedAt = new Date(Date.now() - 120_000).toISOString();
		const validatedAt = new Date(Date.now() - 60_000).toISOString();
		const current = { ...account("a-1", "current@example.test"), agent, credentialType: claude ? "oauth_token" : "auth_json", validatedAt };
		const other = { ...current, id: "a-2", email: "other@example.test", isDefault: false };
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [current, other] });
		cloud.getSessionAgentAccount.mockResolvedValue({ agent, accountId: current.id });
		const window = claude ? { id: "weekly", label: "Weekly", usedPercent: 89 } : { id: "codex:Limit", label: "Limit", usedPercent: 0 };
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [
			{ agent, accountId: current.id, observedAt, windows: [{ ...window, observedAt }] },
			{ agent, accountId: other.id, observedAt: validatedAt, windows: [{ ...window, usedPercent: 23 }] },
		] });
		const value = session({ provider: agent });
		render(<QueryClientProvider client={new QueryClient()}>
			<QuickAccountRow session={value} />
			<SessionAccountSummary session={value} />
		</QueryClientProvider>);
		const trigger = await screen.findByTestId("quick-details-account-row");
		const summary = await screen.findByTestId("session-account-summary");
		await waitFor(() => expect(trigger).toHaveTextContent(current.email));
		if (claude) {
			expect(trigger).not.toHaveTextContent("89%");
			expect(trigger.title).not.toContain("89%");
			expect(trigger).not.toHaveAttribute("aria-description");
			expect(within(summary).queryByRole("progressbar")).toBeNull();
		} else {
			expect(trigger).toHaveTextContent("Limit 0%");
			expect(trigger.title).toContain("Reset time unknown");
			expect(trigger).toHaveAccessibleDescription(/Limit: 0% used/);
			expect(within(summary).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
		}
		await user.click(trigger);
		const menu = within(screen.getByRole("menu"));
		expect(menu.getAllByRole("progressbar").map((bar) => bar.getAttribute("aria-valuenow"))).toEqual(claude ? ["23"] : ["0", "23"]);
	});

	it("ranks a fresh zero above a retained or undated model reading in both Cloud pickers", async () => {
		const user = userEvent.setup();
		const agent = "claude-code";
		const login = { ...account("a-1", "work@example.test"), agent, credentialType: "oauth_token" };
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [login] });
		cloud.getSessionAgentAccount.mockResolvedValue({ agent, accountId: login.id });
		const now = Date.now();
		const observedAt = new Date(now - 120000).toISOString();
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [{
			agent, accountId: login.id, source: "response_headers", observedAt, windows: [
				{ id: "model:test", label: "Weekly · Fable", usedPercent: 89, observedAt: new Date(now - 482 * 60000).toISOString() },
				{ id: "model:other", label: "Weekly · Other", usedPercent: 96 },
				{ id: "seven_day", label: "Weekly", usedPercent: 0, observedAt },
			],
		}] });
		const value = session({ provider: agent });
		render(<QueryClientProvider client={new QueryClient()}>
			<QuickAccountRow session={value} />
			<SessionAccountSummary session={value} />
		</QueryClientProvider>);
		const trigger = await screen.findByTestId("quick-details-account-row");
		await waitFor(() => expect(trigger).toHaveTextContent("Weekly 0%"));
		expect(trigger).not.toHaveTextContent(/89%|96%/);
		expect(trigger).toHaveAccessibleDescription(/89% used.*8 hours ago/);
		expect(trigger.title).toMatch(/96% used.*measurement time unknown/);
		const summary = screen.getByTestId("session-account-summary");
		await user.click(trigger);
		for (const container of [summary, screen.getByRole("menu")]) {
			expect(within(container).getByRole("progressbar", { name: /Fable/ })).toHaveAccessibleDescription(/8 hours ago/);
			expect(within(container).getByRole("progressbar", { name: /Other/ })).toHaveAccessibleDescription(/measurement time unknown/);
		}
	});

	it("omits expired and malformed windows from the quick percentage and exposes their status in the menu", async () => {
		const user = userEvent.setup();
		cloud.listAgentAccountLimits.mockResolvedValue({ agentAccountLimits: [{
			agent: "codex", accountId: "a-1", observedAt: new Date().toISOString(), windows: [
				{ id: "week", label: "Weekly", usedPercent: 89, resetsAt: "2000-01-01T00:00:00Z" },
				{ id: "session", label: "Session", usedPercent: 99, resetsAt: "invalid" },
			],
		}] });
		render(<QueryClientProvider client={new QueryClient()}><QuickAccountRow session={session()} /></QueryClientProvider>);
		const trigger = await screen.findByTestId("quick-details-account-row");
		expect(trigger).not.toHaveTextContent("%");
		expect(trigger.title).not.toContain("%");
		expect(trigger.title).toContain("Reset since this reading");
		await user.click(trigger);
		const menu = within(screen.getByRole("menu"));
		expect(menu.getByText("Reset since this reading")).toBeInTheDocument();
		expect(menu.getByText("Unknown")).toBeInTheDocument();
		expect(menu.queryByRole("progressbar")).toBeNull();
	});

	it("shows a single account as text, not a picker", async () => {
		cloud.listAgentAccounts.mockResolvedValue({ agentAccounts: [account("a-1", "work@example.com")] });
		renderSummary(session());
		expect(await screen.findByText("work@example.com")).toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: "Account" })).not.toBeInTheDocument();
	});

	it("asks before stopping a working agent's turn", async () => {
		const user = userEvent.setup();
		renderSummary(session({ activity: { state: "active" } } as Partial<WorkspaceSession>));
		const picker = await screen.findByRole("combobox", { name: "Account" });
		await waitFor(() => expect(picker).toHaveTextContent("work@example.com"));
		await user.click(picker);
		await user.click(screen.getByRole("option", { name: "me@example.com" }));
		expect(cloud.switchSessionAgentAccount).not.toHaveBeenCalled();

		await user.click(await screen.findByRole("button", { name: "Stop and move" }));
		expect(cloud.switchSessionAgentAccount).toHaveBeenCalledWith("org-1", "s-1", { accountId: "a-2", policy: "interrupt" });
	});

	it("stops an idle terminal directly instead of draining it, and drains a working one", async () => {
		const user = userEvent.setup();
		cloud.getSession.mockResolvedValueOnce({ session: { activityState: "idle", status: "idle" } });
		renderSummary(session({ mode: "tui" } as Partial<WorkspaceSession>));
		const picker = await screen.findByRole("combobox", { name: "Account" });
		await waitFor(() => expect(picker).toHaveTextContent("work@example.com"));
		await user.click(picker);
		await user.click(screen.getByRole("option", { name: "me@example.com" }));
		await waitFor(() => expect(cloud.switchSessionAgentAccount).toHaveBeenCalledWith("org-1", "s-1", { accountId: "a-2", policy: "interrupt" }));

		cloud.getSession.mockResolvedValueOnce({ session: { activityState: "active", status: "working" } });
		await user.click(picker);
		await user.click(screen.getByRole("option", { name: "me@example.com" }));
		await waitFor(() => expect(cloud.switchSessionAgentAccount).toHaveBeenLastCalledWith("org-1", "s-1", { accountId: "a-2" }));
	});

	it("shows a running move's target and holds the picker until it settles", async () => {
		cloud.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "chat", transition: {
			id: "t-1", phase: "draining", sourceMode: "chat", targetMode: "chat", sourceAccountId: "a-1", targetAccountId: "a-2",
			createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
		} });
		renderSummary(session());
		expect(await screen.findByRole("status")).toHaveTextContent("Switching to me@example.com…");
		const picker = screen.getByRole("combobox", { name: "Account" });
		expect(picker).toHaveTextContent("me@example.com");
		expect(picker).toBeDisabled();
	});

	it("says why a move failed", async () => {
		cloud.getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "chat", transition: {
			id: "t-1", phase: "failed", sourceMode: "chat", targetMode: "chat", sourceAccountId: "a-1", targetAccountId: "a-2",
			errorDetail: "The new account could not start the agent.",
			createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
		} });
		renderSummary(session());
		expect(await screen.findByRole("status")).toHaveTextContent("The new account could not start the agent.");
		await waitFor(() => expect(screen.getByRole("combobox", { name: "Account" })).toHaveTextContent("work@example.com"));
	});

	it("keeps its account choice by reference across a render with the same inputs", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const value = session();
		const { result, rerender } = renderHook(() => useCloudSessionAccountSwitch(value), { wrapper });
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		await waitFor(() => expect(result.current.choice?.options).toHaveLength(3));
		const choice = result.current.choice;
		rerender();
		// The chat's agent picker memoizes on it; a new one each render would re-render the composer.
		expect(result.current.choice).toBe(choice);
		expect(result.current.choice?.options).toBe(choice?.options);
	});

	it("keeps the committed session's move handler after abandoning a destination render", async () => {
		const user = userEvent.setup();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const first = session();
		const second = session({ id: "s-2" });
		const destinationRendered = vi.fn();
		const pending = new Promise<void>(() => {});
		let navigate!: (value: WorkspaceSession) => void;
		function AccountSurface({ value }: { value: WorkspaceSession }) {
			const account = useCloudSessionAccountSwitch(value);
			if (value.id === second.id) {
				destinationRendered();
				throw pending;
			}
			return <button disabled={!account.choice?.value} onClick={() => account.choice?.onPick("a-2")}>Move account</button>;
		}
		// Returning the same element lets React retain A without rendering its hook again.
		const firstElement = <AccountSurface value={first} />;
		function App() {
			const [value, setValue] = useState(first);
			navigate = setValue;
			return <Suspense fallback={<p>Loading destination</p>}>{value === first ? firstElement : <AccountSurface value={value} />}</Suspense>;
		}
		render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Move account" })).toBeEnabled());
		act(() => { startTransition(() => navigate(second)); });
		await waitFor(() => expect(destinationRendered).toHaveBeenCalled());
		act(() => navigate(first));
		await user.click(screen.getByRole("button", { name: "Move account" }));
		await waitFor(() => expect(cloud.switchSessionAgentAccount).toHaveBeenCalledWith("org-1", "s-1", { accountId: "a-2" }));
		expect(cloud.switchSessionAgentAccount).not.toHaveBeenCalledWith("org-1", "s-2", expect.anything());
	});

	it.each(["session", "organization"] as const)("discards a pending confirmation when the %s changes", async (scope) => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const first = session({ activity: { state: "active", lastActivityAt: "2026-12-01T00:00:00Z" } });
		const { result, rerender } = renderHook(({ value }) => useCloudSessionAccountSwitch(value), { initialProps: { value: first }, wrapper });
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		await act(async () => result.current.choice!.onPick("a-2"));
		const oldDialog = result.current.dialog!;
		expect(oldDialog).not.toBeNull();
		rerender({ value: { ...first } });
		expect(result.current.dialog).not.toBeNull();
		const second = scope === "session" ? { ...first, id: "s-2" } : { ...first, cloud: { ...first.cloud!, orgId: "org-2" } };
		rerender({ value: second });
		expect(result.current.dialog).toBeNull();
		// Even a callback retained by the old dialog cannot move the new session.
		await act(async () => { await oldDialog.props.onConfirm(); });
		expect(cloud.switchSessionAgentAccount).not.toHaveBeenCalled();
		rerender({ value: first });
		expect(result.current.dialog).toBeNull();
	});

	it("hides an earlier session's switch error after navigation", async () => {
		cloud.switchSessionAgentAccount.mockRejectedValue(new Error("Session A failed"));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const first = session();
		const { result, rerender } = renderHook(({ value }) => useCloudSessionAccountSwitch(value), { initialProps: { value: first }, wrapper });
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		await act(async () => result.current.choice!.onPick("a-2"));
		await waitFor(() => expect(result.current.error).toBe("Session A failed"));
		rerender({ value: { ...first, id: "s-2" } });
		expect(result.current.error).toBe("");
	});

	it("ignores a late switch failure from the session that was left", async () => {
		let rejectMove!: (reason: Error) => void;
		cloud.switchSessionAgentAccount.mockReturnValue(new Promise((_, reject) => { rejectMove = reject; }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const first = session();
		const { result, rerender } = renderHook(({ value }) => useCloudSessionAccountSwitch(value), { initialProps: { value: first }, wrapper });
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		await act(async () => result.current.choice!.onPick("a-2"));
		expect(cloud.switchSessionAgentAccount).toHaveBeenCalled();
		rerender({ value: { ...first, id: "s-2" } });
		await act(async () => { rejectMove(new Error("Session A failed late")); });
		expect(result.current.error).toBe("");
	});

	it("checks the Cloud binding after an older terminal status arrives during a switch that finishes before the next read", async () => {
		const first = Promise.withResolvers<unknown>();
		const reply = Promise.withResolvers<unknown>();
		cloud.getInterfaceTransition.mockReturnValueOnce(first.promise);
		cloud.switchSessionAgentAccount.mockReturnValueOnce(reply.promise);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudSessionAccountSwitch(session()), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		await act(async () => result.current.choice!.onPick("a-2"));
		expect(cloud.switchSessionAgentAccount).toHaveBeenCalledOnce();
		await act(async () => first.resolve({ supported: true, transition: { id: "prior", phase: "failed", targetAccountId: "a-2" } }));
		await waitFor(() => expect(result.current.status).not.toBe(""));
		await waitFor(() => expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(2));
		cloud.getSessionAgentAccount.mockResolvedValue({ agent: "codex", accountId: "a-2" });
		await act(async () => reply.resolve({ transition: {
			id: "fast", phase: "requested", targetMode: "chat", sourceAccountId: "a-1", targetAccountId: "a-2",
		} }));
		await waitFor(() => expect(result.current.choice?.value).toBe("a-2"));
		expect(cloud.getInterfaceTransition).toHaveBeenCalledTimes(2);
		expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(3);
	});

	it("reads the committed Cloud account when the switch has already finished at the first poll", async () => {
		cloud.switchSessionAgentAccount.mockResolvedValue({ transition: {
			id: "fast", phase: "requested", targetMode: "chat", sourceAccountId: "a-1", targetAccountId: "a-2",
		} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudSessionAccountSwitch(session()), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		cloud.getSessionAgentAccount.mockResolvedValue({ agent: "codex", accountId: "a-2" });
		await act(async () => result.current.choice!.onPick("a-2"));
		await waitFor(() => expect(result.current.choice?.value).toBe("a-2"));
		await waitFor(() => expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(2));
		expect(result.current.moving).toBe(false);
	});

	it("keeps the picker disabled through competing binding reads after an omitted account move", async () => {
		const next = Promise.withResolvers<unknown>();
		const replacement = Promise.withResolvers<unknown>();
		cloud.switchSessionAgentAccount.mockResolvedValue({ transition: {
			id: "ended", phase: "requested", targetMode: "chat", sourceAccountId: "a-1", targetAccountId: "a-2",
		} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		const mount = () => renderHook(() => useCloudSessionAccountSwitch(session()), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		const first = mount();
		await waitFor(() => expect(first.result.current.choice?.value).toBe("a-1"));
		cloud.getSessionAgentAccount.mockReturnValueOnce(next.promise).mockReturnValueOnce(replacement.promise);
		await act(async () => first.result.current.choice!.onPick("a-2"));
		await waitFor(() => expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(2));
		const second = mount();
		await act(async () => {});
		expect(first.result.current.choice?.disabled).toBe(true);
		expect(second.result.current.choice?.disabled).toBe(true);
		expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(2);
		const refresh = queryClient.invalidateQueries({ queryKey: ["cloud-agent-accounts", "session"] });
		await act(async () => next.resolve({ agent: "codex", accountId: "a-1" }));
		expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(3);
		expect(first.result.current.choice?.disabled).toBe(true);
		expect(second.result.current.choice?.disabled).toBe(true);
		await act(async () => {
			replacement.resolve({ agent: "codex", accountId: "a-2" });
			await refresh;
		});
		for (const { result } of [first, second]) {
			await waitFor(() => expect(result.current.choice?.value).toBe("a-2"));
			expect(result.current.choice?.disabled).toBe(false);
		}
	});

	it.each(["cancelled", "unavailable", "offline"])("does not claim the move succeeded when Cloud omits it and the binding is %s", async (outcome) => {
		const next = Promise.withResolvers<unknown>();
		cloud.switchSessionAgentAccount.mockResolvedValue({ transition: {
			id: "ended", phase: "requested", targetMode: "chat", sourceAccountId: "a-1", targetAccountId: "a-2",
		} });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudSessionAccountSwitch(session()), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		cloud.getSessionAgentAccount.mockReturnValueOnce(next.promise);
		await act(async () => result.current.choice!.onPick("a-2"));
		await waitFor(() => expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(2));
		expect(result.current.status).toBe("Checking your account…");
		expect(result.current.choice?.value).toBe("a-1");
		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["session-interface-transition"] }); });
		await waitFor(() => expect(cloud.getInterfaceTransition).toHaveBeenCalledTimes(3));
		expect(result.current.choice?.disabled).toBe(true);
		expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(2);
		const ended = () => queryClient.getQueriesData<{ endedAccountMove?: { id: string } }>({ queryKey: ["session-interface-transition"] })[0]?.[1]?.endedAccountMove;
		if (outcome === "cancelled") {
			await act(async () => next.resolve({ agent: "codex", accountId: "a-1" }));
			await waitFor(() => expect(result.current.choice?.disabled).toBe(false));
			expect(result.current.choice?.value).toBe("a-1");
			expect(result.current.status).toBe("");
		} else {
			vi.useFakeTimers();
			try {
				await act(async () => {
					next.reject(new Error("offline"));
					await vi.advanceTimersByTimeAsync(1);
				});
				expect(result.current.status).toBe("Account unavailable");
				expect(ended()?.id).toBe("ended");
				expect(result.current.choice?.value).toBeUndefined();
				expect(result.current.choice?.disabled).toBe(true);
				if (outcome === "offline") cloud.getSessionAgentAccount.mockRejectedValueOnce(new Error("still offline"));
				cloud.getSessionAgentAccount.mockResolvedValue({ agent: "codex", accountId: "a-2" });
				await act(() => vi.advanceTimersByTimeAsync(1500));
				expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(3);
				if (outcome === "offline") {
					await act(() => vi.advanceTimersByTimeAsync(10000));
					expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(3);
					expect(result.current.choice?.disabled).toBe(true);
					await act(async () => {
						onlineManager.setOnline(false);
						onlineManager.setOnline(true);
						await vi.advanceTimersByTimeAsync(10);
					});
					expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(4);
				}
				expect(result.current.choice?.value).toBe("a-2");
				expect(result.current.status).toContain("Moved");
			} finally {
				onlineManager.setOnline(true);
				vi.useRealTimers();
			}
		}
		expect(result.current.choice?.disabled).toBe(false);
		expect(ended()).toBeUndefined();
	});

	it("abandons a terminal preflight if its Cloud login changes and returns before the read completes", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result, rerender } = renderHook(() => useCloudSessionAccountSwitch(session({ mode: "tui" })), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		const pending = Promise.withResolvers<unknown>();
		cloud.getSession.mockReturnValueOnce(pending.promise);
		await act(async () => result.current.choice!.onPick("a-2"));
		setup.meUserId = "user-2";
		rerender();
		expect(result.current.shown).toBe(false);
		setup.meUserId = "user-1";
		rerender();
		await act(async () => pending.resolve({ session: { activityState: "idle", status: "idle" } }));
		expect(cloud.switchSessionAgentAccount).not.toHaveBeenCalled();
	});

	it.each(["codex", "agy"] as const)("distinguishes unresolved ownership, binding refresh and unavailable %s bindings", async (provider) => {
		const initial = Promise.withResolvers<unknown>();
		const refresh = Promise.withResolvers<unknown>();
		cloud.getSessionAgentAccount.mockReturnValueOnce(initial.promise).mockReturnValueOnce(refresh.promise);
		setup.meUserId = "";
		setup.agentAccounts = false;
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result, rerender } = renderHook((shared: boolean) => useCloudSessionAccountSwitch(session({
			provider, cloud: { orgId: "org-1", createdByUserId: "user-1", shared },
		}), { readLogin: true }), {
			initialProps: false,
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		expect(result.current.bindingPending).toBe(true);
		rerender(true);
		expect(result.current.bindingPending).toBe(false);
		setup.offeringError = true;
		rerender(false);
		expect(result.current.bindingPending).toBe(false);
		setup.offeringError = false;
		setup.meUserId = "user-1";
		rerender(false);
		expect(result.current.bindingPending).toBe(false);
		expect(cloud.getSessionAgentAccount).not.toHaveBeenCalled();
		setup.agentAccounts = true;
		rerender(false);
		expect(result.current.bindingPending).toBe(true);
		await act(async () => initial.resolve({ agent: provider, accountId: "first" }));
		await waitFor(() => expect(result.current.bindingId).toBe("first"));
		expect(result.current.bindingPending).toBe(false);
		if (provider === "agy") expect(result.current.choice).toBeUndefined();
		const read = queryClient.invalidateQueries({ queryKey: ["cloud-agent-accounts", "session"] });
		await waitFor(() => expect(result.current.bindingPending).toBe(true));
		expect(result.current.bindingId).toBeUndefined();
		await act(async () => {
			refresh.reject(new Error("not available"));
			await read;
		});
		await waitFor(() => expect(result.current.bindingPending).toBe(false));
		expect(result.current.bindingId).toBeUndefined();
		cloud.getSessionAgentAccount.mockResolvedValue({ agent: provider, accountId: "next" });
		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["cloud-agent-accounts", "session"] }); });
		await waitFor(() => expect(result.current.bindingId).toBe("next"));
		rerender(true);
		expect(result.current.bindingId).toBeUndefined();
		expect(result.current.bindingPending).toBe(false);
	});

	it("reads the new harness binding and ignores the old answer after switching agents", async () => {
		const old = Promise.withResolvers<unknown>();
		cloud.getSessionAgentAccount.mockReturnValueOnce(old.promise).mockResolvedValue({ agent: "claude-code", accountId: "claude" });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result, rerender } = renderHook((provider: WorkspaceSession["provider"]) => useCloudSessionAccountSwitch(session({ provider })), {
			initialProps: "codex",
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		rerender("claude-code");
		await act(async () => old.resolve({ agent: "codex", accountId: "a-1" }));
		await waitFor(() => expect(result.current.choice?.value).toBe("claude"));
		expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(2);
	});

	it("keeps the card and inspector on the same binding across local, Cloud and back with matching IDs", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		const local = session({ cloud: undefined });
		const get = vi.spyOn(apiClient, "GET").mockImplementation(async (path: string) => ({
			data: path === "/api/v1/agents/accounts" ? { accounts: ["a-1", "a-2"].map((id) => ({
				id, provider: "codex", name: "Local " + id, signedIn: true,
			})) } : { codex: "a-2" },
		}) as never);
		const view = (value: WorkspaceSession) => <QueryClientProvider client={queryClient}>
			<QuickAccountRow session={value} />
			<SessionAccountSummary session={value} />
		</QueryClientProvider>;
		const check = (name: string) => waitFor(() => {
			expect(screen.getByTestId("quick-details-account-row")).toHaveTextContent(name);
			expect(screen.getByRole("combobox")).toHaveTextContent(name);
		});
		try {
			const { rerender } = render(view(local));
			await check("Local a-2");
			expect(cloud.getSessionAgentAccount).not.toHaveBeenCalled();
			rerender(view(session()));
			expect(screen.queryByText("Local a-2")).toBeNull();
			await check("work@example.com");
			rerender(view(local));
			await check("Local a-2");
			expect(cloud.getSessionAgentAccount).toHaveBeenCalledTimes(1);
			expect(get.mock.calls.filter((call) => call[0] === "/api/v1/agents/accounts/sessions/{sessionId}")).toHaveLength(1);
		} finally {
			get.mockRestore();
		}
	});

	it.each(["local", "cloud"])("ignores a delayed %s account list after switching environments with identical IDs", async (from) => {
		const pending = Promise.withResolvers<void>();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const local = session({ cloud: undefined });
		const fromCloud = from === "cloud";
		const localList = vi.fn(async () => {
			if (!fromCloud) await pending.promise;
			return { accounts: [{ id: "a-1", provider: "codex", name: "Device", signedIn: true }] };
		});
		const get = vi.spyOn(apiClient, "GET").mockImplementation(async (path: string) => ({
			data: path === "/api/v1/agents/accounts" ? await localList() : { codex: "a-1" },
		}) as never);
		if (fromCloud) cloud.listAgentAccounts.mockImplementationOnce(async () => {
			await pending.promise;
			return { agentAccounts: [account("a-1", "work@example.com")] };
		});
		const view = (value: WorkspaceSession) => <QueryClientProvider client={client}>
			<QuickAccountRow session={value} />
			<SessionAccountSummary session={value} />
		</QueryClientProvider>;
		try {
			const { rerender } = render(view(fromCloud ? session() : local));
			await waitFor(() => expect(fromCloud ? cloud.listAgentAccounts : localList).toHaveBeenCalledOnce());
			rerender(view(fromCloud ? local : session()));
			const expected = fromCloud ? "Device" : "work@example.com";
			await waitFor(() => expect(screen.getByTestId("quick-details-account-row")).toHaveTextContent(expected));
			await act(async () => pending.resolve());
			await waitFor(() => expect(client.isFetching()).toBe(0));
			expect(screen.getByTestId("quick-details-account-row")).toHaveTextContent(expected);
			expect(screen.getByTestId("session-account-summary")).toHaveTextContent(expected);
			expect(screen.queryByText(fromCloud ? "work@example.com" : "Device")).toBeNull();
		} finally {
			get.mockRestore();
		}
	});

	it.each([false, true])("keeps a newer Cloud move ahead of an older switch acceptance (round trip %s)", async (roundTrip) => {
		const reply = Promise.withResolvers<unknown>();
		cloud.switchSessionAgentAccount.mockReturnValueOnce(reply.promise);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		const { result, rerender } = renderHook((id: string) => useCloudSessionAccountSwitch(session({ id })), {
			initialProps: "s-1",
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		await act(async () => result.current.choice!.onPick("a-2"));
		if (roundTrip) {
			rerender("s-2");
			await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
			rerender("s-1");
		}
		const transition = { id: "first", phase: "requested", sourceAccountId: "a-1", targetAccountId: "a-2" };
		cloud.getInterfaceTransition.mockResolvedValueOnce({ supported: true, transition: {
			...transition, id: "next", phase: "draining", sourceAccountId: "a-2", targetAccountId: "a-1",
		} });
		await act(async () => { await queryClient.invalidateQueries({ queryKey: ["session-interface-transition"] }); });
		await waitFor(() => expect(result.current.status).toContain("work@example.com"));
		await act(async () => reply.resolve({ transition }));
		expect(cloud.getInterfaceTransition).toHaveBeenCalledTimes(roundTrip ? 3 : 2);
		expect(result.current.status).toContain("work@example.com");
		expect(result.current.choice?.disabled).toBe(true);
	});

	it("does not recreate a cleared Cloud transition when a switch answers after sign-out", async () => {
		const request = Promise.withResolvers<unknown>();
		cloud.switchSessionAgentAccount.mockReturnValueOnce(request.promise);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result, unmount } = renderHook(() => useCloudSessionAccountSwitch(session()), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.choice?.value).toBe("a-1"));
		await act(async () => result.current.choice!.onPick("a-2"));
		expect(cloud.switchSessionAgentAccount).toHaveBeenCalledOnce();
		unmount();
		queryClient.clear();
		await act(async () => request.resolve({ transition: {
			id: "late", phase: "requested", targetMode: "chat", sourceAccountId: "a-1", targetAccountId: "a-2",
		} }));
		expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
	});

	it("ignores an old live creator after the identity lookup identifies another member", () => {
		setup.meUserId = "user-2";
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useCloudSessionAccountSwitch(session(), { readLogin: true, liveUserId: "user-1" }), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		expect(result.current.ownLogin).toBe(false);
		expect(result.current.choice).toBeUndefined();
		expect(cloud.listAgentAccounts).not.toHaveBeenCalled();
		expect(cloud.getSessionAgentAccount).not.toHaveBeenCalled();
	});

	it("stays hidden for anyone but the creator, and without accounts", () => {
		const { unmount } = renderSummary(session({ cloud: { orgId: "org-1", createdByUserId: "someone-else" } }));
		expect(screen.queryByTestId("session-account-summary")).toBeNull();
		unmount();
		setup.agentAccounts = false;
		renderSummary(session());
		expect(screen.queryByTestId("session-account-summary")).toBeNull();
		expect(cloud.listAgentAccounts).not.toHaveBeenCalled();
		expect(cloud.getSessionAgentAccount).not.toHaveBeenCalled();
	});
});
