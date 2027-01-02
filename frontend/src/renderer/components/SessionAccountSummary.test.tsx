import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { SessionAccountSummary, useSessionAccountSwitch } from "./SessionAccountSummary";
import { QuickAccountRow } from "./SessionQuickAccount";

const { getMock, putMock, hostsAsked } = vi.hoisted(() => ({ getMock: vi.fn(), putMock: vi.fn(), hostsAsked: [] as Array<string | undefined> }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...await importOriginal<typeof import("@tanstack/react-router")>(),
	useNavigate: () => vi.fn(),
}));

vi.mock("../lib/preview-mode", () => ({ usesPreviewWorkspaceData: false }));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, POST: vi.fn(), PUT: putMock },
	getApiBaseUrl: () => "http://127.0.0.1:3001",
	// Trusted, so a local session's move status is read; the cloud one must not be.
	hasTrustedApiBaseUrl: () => true,
	subscribeApiBaseUrl: () => () => {},
	apiErrorMessage: (error: unknown) => error instanceof Error ? error.message : "Request failed",
}));

vi.mock("../lib/host-clients", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/host-clients")>(),
	clientForSessionHost: (hostId?: string) => {
		hostsAsked.push(hostId);
		return { GET: getMock, PUT: putMock };
	},
}));

vi.mock("../hooks/useCloudCp", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useCloudCp")>(),
	useCloudCp: () => ({ client: {}, ready: false, baseUrl: "" }),
}));

const session = (id: string, overrides: Partial<WorkspaceSession> = {}) =>
	({ id, provider: "claude-code", isTerminated: false, ...overrides }) as WorkspaceSession;

const sessionIdOf = (options: unknown) => (options as { params?: { path?: { sessionId?: string } } } | undefined)?.params?.path?.sessionId;

// A cloud session has no row in the local daemon: its summary is hidden and
// asks the local daemon for neither its account nor a move.
it("asks the local daemon about a local session's account, never a cloud session's", async () => {
	getMock.mockImplementation((path: string) => Promise.resolve({ data: path === "/api/v1/agents/accounts" ? { accounts: [] } : {} }));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { unmount } = render(<QueryClientProvider client={queryClient}>
		<SessionAccountSummary session={session("s-cloud", { cloud: { orgId: "org-1" } })} />
		<SessionAccountSummary session={session("s-local")} />
	</QueryClientProvider>);

	await waitFor(() => {
		const paths = getMock.mock.calls.filter(([, options]) => sessionIdOf(options) === "s-local").map(([path]) => path);
		expect(paths).toEqual(expect.arrayContaining(["/api/v1/agents/accounts/sessions/{sessionId}", "/api/v1/sessions/{sessionId}/interface-transition"]));
	});
	expect(getMock.mock.calls.filter(([, options]) => sessionIdOf(options) === "s-cloud")).toEqual([]);
	// Let every query settle and React Query deliver its batched updates (on a
	// timer) while the DOM still exists: one landing after the environment is
	// torn down throws "window is not defined".
	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("asks a remote session's own host about its account", async () => {
	hostsAsked.length = 0;
	getMock.mockImplementation((path: string) => Promise.resolve({ data: path === "/api/v1/agents/accounts" ? { accounts: [] } : {} }));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(<QueryClientProvider client={queryClient}>
		<SessionAccountSummary session={session("s-remote", { hostId: "box-a" })} />
	</QueryClientProvider>);

	await waitFor(() => expect(hostsAsked.filter((host) => host === "box-a").length).toBeGreaterThanOrEqual(3));
	expect(hostsAsked.every((host) => host === "box-a")).toBe(true);
});

it("lists a session on the CLI login once, not beside the saved account holding the same login", async () => {
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "device-claude", provider: "claude", device: true, email: "a@example.com", orgId: "org-a", signedIn: true, sameLoginAs: "acct-a" },
			{ id: "acct-a", provider: "claude", email: "a@example.com", orgId: "org-a", signedIn: true, default: true },
			{ id: "acct-b", provider: "claude", email: "b@example.com", orgId: "org-b", signedIn: true },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "device-claude" }
		: {} }));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result, unmount } = renderHook(() => useSessionAccountSwitch(session("s-cli")), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});

	await waitFor(() => expect(result.current.choice?.value).toBe("device-claude"));
	expect(result.current.choice?.options.map(({ id, label }) => [id, label])).toEqual([["device-claude", "a@example.com"], ["acct-b", "b@example.com"]]);

	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it.each([
	["leaves an unlisted computer login out of the choices", "acct-a", ["acct-a", "acct-b"]],
	["keeps an unlisted computer login while the session is on it", "device-claude", ["device-claude", "acct-a", "acct-b"]],
])("%s", async (_name, current, listed) => {
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "device-claude", provider: "claude", device: true, signedIn: false, loggedIn: false, unlisted: true },
			{ id: "acct-a", provider: "claude", email: "a@example.com", signedIn: true, default: true },
			{ id: "acct-b", provider: "claude", email: "b@example.com", signedIn: false },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: current }
		: {} }));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result, unmount } = renderHook(() => useSessionAccountSwitch(session("s-unlisted")), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});

	await waitFor(() => expect(result.current.choice?.value).toBe(current));
	expect(result.current.choice?.options.map(({ id }) => id)).toEqual(listed);

	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("keeps a rejected move's reason so the composer can show it", async () => {
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "acct-a", provider: "claude", email: "a@example.com", signedIn: true },
			{ id: "acct-b", provider: "claude", email: "b@example.com", signedIn: true },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "acct-a" }
		: {} }));
	putMock.mockResolvedValue({ error: new Error("The account is signed out; sign it in again first") });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result, unmount } = renderHook(() => useSessionAccountSwitch(session("s-move")), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});

	await waitFor(() => expect(result.current.choice?.value).toBe("acct-a"));
	await act(async () => result.current.choice?.onPick("acct-b"));
	await waitFor(() => expect(result.current.error).toBe("The account is signed out; sign it in again first"));
	expect(putMock).toHaveBeenCalledWith("/api/v1/agents/accounts/sessions/{sessionId}", expect.objectContaining({ body: { accountId: "acct-b" } }));
	act(() => result.current.clearError());
	expect(result.current.error).toBe("");

	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("shows the chosen account's badge in the session account picker", async () => {
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "acct-a", provider: "claude", name: "Cristian Account", email: "a@example.com", color: "blue", signedIn: true, default: true },
			{ id: "acct-b", provider: "claude", name: "Company Account", email: "b@example.com", signedIn: true },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "acct-a" }
		: {} }));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { findByRole, unmount } = render(<QueryClientProvider client={queryClient}>
		<SessionAccountSummary session={session("s-badge")} />
	</QueryClientProvider>);

	const badge = await findByRole("img", { name: "Cristian Account" });
	expect(badge).toHaveTextContent("CA");
	expect(badge.querySelector(".bg-\\(--account-color-blue\\)")).not.toBeNull();

	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("finds an account by its name when typing on the picker, past the badge letters", async () => {
	putMock.mockReset();
	putMock.mockResolvedValue({ data: {} });
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "acct-a", provider: "claude", name: "Cristian Account", email: "a@example.com", color: "blue", signedIn: true, default: true },
			{ id: "acct-b", provider: "claude", name: "Company Account", email: "b@example.com", signedIn: true },
			{ id: "acct-c", provider: "claude", name: "Cab Team", email: "c@example.com", signedIn: true },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "acct-a" }
		: {} }));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { findByRole, unmount } = render(<QueryClientProvider client={queryClient}>
		<SessionAccountSummary session={session("s-type")} />
	</QueryClientProvider>);

	const trigger = await findByRole("combobox");
	await findByRole("img", { name: "Cristian Account" });
	trigger.focus();
	// Matched on "CA" + name, "ca" would hit the current "CA·Cristian" row and
	// "cab" nothing, so the move would stop at "Company Account".
	for (const key of "cab") fireEvent.keyDown(trigger, { key });

	await waitFor(() => expect(putMock).toHaveBeenLastCalledWith("/api/v1/agents/accounts/sessions/{sessionId}", expect.objectContaining({ body: expect.objectContaining({ accountId: "acct-c" }) })));

	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("follows the binding once it is read again after a move, whatever the host's clock says", async () => {
	// The move's time is the daemon's clock; a remote host's can run ahead of this machine's.
	const ahead = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "acct-a", provider: "claude", email: "a@example.com", signedIn: true },
			{ id: "acct-b", provider: "claude", email: "b@example.com", signedIn: true },
		] }
		// The session was moved to acct-b, then back to acct-a some other way.
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "acct-a" }
		: path === "/api/v1/sessions/{sessionId}/interface-transition" ? { supported: true, targetMode: "chat", transition: {
			id: "move-1", sessionId: "s-clock", phase: "completed", sourceAccountId: "acct-a", targetAccountId: "acct-b", updatedAt: ahead,
		} }
		: {} }));
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result, unmount } = renderHook(() => useSessionAccountSwitch(session("s-clock")), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});

	await waitFor(() => expect(getMock.mock.calls.filter(([path, options]) =>
		path === "/api/v1/agents/accounts/sessions/{sessionId}" && sessionIdOf(options) === "s-clock").length).toBeGreaterThanOrEqual(2));
	await waitFor(() => expect(result.current.choice?.value).toBe("acct-a"));

	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("keeps the card's account row for a bound account that is no longer listed, and moves the session off it", async () => {
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "acct-b", provider: "claude", email: "b@example.com", signedIn: true },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "acct-removed" }
		: {} }));
	putMock.mockReset();
	putMock.mockResolvedValue({ data: { ok: true, sessionId: "s-gone" } });
	const user = userEvent.setup();
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { unmount } = render(<QueryClientProvider client={queryClient}>
		<QuickAccountRow session={session("s-gone")} />
	</QueryClientProvider>);

	const row = await screen.findByTestId("quick-details-account-row");
	expect(row.textContent).toContain("Account unavailable");
	expect(row.getAttribute("aria-label")).toBe("Account: Account unavailable");
	await user.click(row);
	const [option] = await screen.findAllByTestId("quick-details-account-option");
	expect(option?.getAttribute("aria-checked")).toBe("false");
	expect(option?.hasAttribute("data-disabled")).toBe(false);
	await user.click(option!);
	await waitFor(() => expect(putMock).toHaveBeenCalledWith("/api/v1/agents/accounts/sessions/{sessionId}", expect.objectContaining({ body: { accountId: "acct-b" } })));

	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	unmount();
	queryClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("disambiguates same-email org moves and hides moved status when source and target labels match", async () => {
	const updatedAt = new Date().toISOString();
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "device-claude", provider: "claude", device: true, email: "a@example.com", orgId: "org-1", orgName: "Acme", signedIn: true, sameLoginAs: "acct-a" },
			{ id: "acct-a", provider: "claude", email: "a@example.com", orgId: "org-1", orgName: "Acme", signedIn: true },
			{ id: "acct-b", provider: "claude", email: "a@example.com", orgId: "org-2", orgName: "Personal", signedIn: true },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "acct-b" }
		: path === "/api/v1/sessions/{sessionId}/interface-transition" ? { supported: true, targetMode: "chat", transition: {
			id: "move-org", sessionId: "s-orgs", phase: "completed", sourceAccountId: "acct-a", targetAccountId: "acct-b", updatedAt,
		} }
		: {} }));
	const orgClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const first = renderHook(() => useSessionAccountSwitch(session("s-orgs")), {
		wrapper: ({ children }) => <QueryClientProvider client={orgClient}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(first.result.current.status).toBe("Moved from a@example.com · Acme to a@example.com · Personal"));
	await waitFor(() => expect(orgClient.isFetching()).toBe(0));
	first.unmount();
	orgClient.clear();

	getMock.mockClear();
	getMock.mockImplementation((path: string) => Promise.resolve({ data:
		path === "/api/v1/agents/accounts" ? { accounts: [
			{ id: "device-claude", provider: "claude", device: true, email: "a@example.com", orgId: "org-1", signedIn: true, sameLoginAs: "acct-a" },
			{ id: "acct-a", provider: "claude", email: "a@example.com", orgId: "org-1", signedIn: true },
		] }
		: path === "/api/v1/agents/accounts/sessions/{sessionId}" ? { claude: "acct-a" }
		: path === "/api/v1/sessions/{sessionId}/interface-transition" ? { supported: true, targetMode: "chat", transition: {
			id: "move-same", sessionId: "s-same", phase: "completed", sourceAccountId: "device-claude", targetAccountId: "acct-a", updatedAt,
		} }
		: {} }));
	const sameClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const second = renderHook(() => useSessionAccountSwitch(session("s-same")), {
		wrapper: ({ children }) => <QueryClientProvider client={sameClient}>{children}</QueryClientProvider>,
	});
	await waitFor(() => {
		expect(getMock.mock.calls.some(([path, options]) =>
			path === "/api/v1/sessions/{sessionId}/interface-transition" && sessionIdOf(options) === "s-same")).toBe(true);
		expect(sameClient.isFetching()).toBe(0);
	});
	expect(second.result.current.choice?.value).toBe("acct-a");
	expect(second.result.current.status).toBe("");
	second.unmount();
	sameClient.clear();
	await new Promise((resolve) => setTimeout(resolve, 0));
});

it("discards local confirmations and late refusals across a host round trip with the same session ID", async () => {
	getMock.mockImplementation(async (path: string) => ({ data: path === "/api/v1/agents/accounts"
		? { accounts: ["a", "b"].map((id) => ({ id, provider: "claude", signedIn: true })) }
		: { claude: "a" } }));
	const pending = Promise.withResolvers<never>();
	putMock.mockReset().mockReturnValueOnce(pending.promise);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	const { result, rerender } = renderHook(({ hostId, working }) =>
		useSessionAccountSwitch(session("same", working ? { activity: { state: "active", lastActivityAt: "" } } : {}), hostId), {
		initialProps: { hostId: "box-a", working: true },
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.choice?.value).toBe("a"));
	await act(async () => result.current.choice!.onPick("b"));
	const dialog = result.current.dialog!;
	expect(dialog).not.toBeNull();
	rerender({ hostId: "box-b", working: true });
	expect(result.current.dialog).toBeNull();
	rerender({ hostId: "box-a", working: false });
	act(() => dialog.props.onConfirm());
	expect(putMock).not.toHaveBeenCalled();
	await act(async () => {
		result.current.choice!.onPick("b");
		result.current.choice!.onPick("b");
	});
	expect(putMock).toHaveBeenCalledTimes(1);
	expect(result.current.choice?.disabled).toBe(true);
	rerender({ hostId: "box-b", working: false });
	rerender({ hostId: "box-a", working: false });
	await act(async () => pending.reject(new Error("Previous visit failed")));
	expect(result.current.error).toBe("");
	expect(result.current.choice?.disabled).toBe(false);
});

it("rereads a settled local binding once across observers while the old read is pending", async () => {
	const old = Promise.withResolvers<unknown>();
	const binding = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({ data: { claude: "b" } });
	getMock.mockImplementation(async (path: string) => {
		if (path.includes("accounts/sessions")) return binding();
		if (path.endsWith("interface-transition")) return { data: { transition: { id: "move", phase: "completed", targetAccountId: "b" } } };
		return { data: { accounts: [] } };
	});
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => [useSessionAccountSwitch(session("s")), useSessionAccountSwitch(session("s"))], {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(binding).toHaveBeenCalledTimes(2));
	await act(async () => old.resolve({ data: { claude: "a" } }));
	await waitFor(() => expect(result.current.map((item) => item.choice?.value)).toEqual(["b", "b"]));
	expect(queryClient.getQueryData(["agent-accounts", "session", "s"])).toEqual({ claude: "b" });
});

it("recovers a completed Codex move after consecutive failed binding reads without another switch", async () => {
	const first = Promise.withResolvers<unknown>();
	const binding = vi.fn().mockResolvedValueOnce({ data: { codex: "a" } }).mockReturnValueOnce(first.promise)
		.mockRejectedValueOnce(new Error("still unavailable")).mockResolvedValue({ data: { codex: "b" } });
	const transition = { id: "move", phase: "completed", sourceAccountId: "a", targetAccountId: "b" };
	putMock.mockReset().mockResolvedValue({ data: { transition } });
	getMock.mockImplementation(async (path: string) => {
		if (path.includes("accounts/sessions")) return binding();
		if (path.endsWith("interface-transition")) return { data: putMock.mock.calls.length ? { transition } : {} };
		return { data: { accounts: ["a", "b"].map((id) => ({ id, provider: "codex", name: id, signedIn: true })) } };
	});
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useSessionAccountSwitch(session("s", { provider: "codex" })), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.choice?.value).toBe("a"));
	await act(async () => result.current.choice!.onPick("b"));
	await waitFor(() => expect(binding).toHaveBeenCalledTimes(2));
	vi.useFakeTimers();
	try {
		await act(async () => {
			first.reject(new Error("unavailable"));
			await vi.advanceTimersByTimeAsync(1);
		});
		await act(() => vi.advanceTimersByTimeAsync(1100));
		expect(binding).toHaveBeenCalledTimes(3);
		expect(result.current.status).toBe("Account unavailable");
		expect(result.current.choice?.disabled).toBe(true);
		await act(async () => result.current.choice!.onPick("a"));
		await act(() => vi.advanceTimersByTimeAsync(2100));
		expect(result.current.choice).toMatchObject({ value: "b", disabled: false });
		expect(result.current.choice?.progress).toBeUndefined();
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(binding).toHaveBeenCalledTimes(4);

		binding.mockRejectedValueOnce(new Error("background refresh failed"));
		await act(async () => {
			await client.invalidateQueries({ queryKey: ["agent-accounts", "session", "s"] });
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(result.current.status).toBe("Account unavailable");
		expect(result.current.choice?.disabled).toBe(true);
		await act(() => vi.advanceTimersByTimeAsync(1100));
		expect(result.current.choice).toMatchObject({ value: "b", disabled: false });
		expect(result.current.choice?.progress).toBeUndefined();
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(binding).toHaveBeenCalledTimes(6);
		expect(putMock).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

it("reconciles an accepted move when the first local status read returned an older completion during submission", async () => {
	const first = Promise.withResolvers<unknown>();
	const reply = Promise.withResolvers<unknown>();
	const transition = { id: "move", phase: "requested", sourceAccountId: "a", targetAccountId: "b" };
	putMock.mockReset().mockReturnValueOnce(reply.promise);
	const status = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ data: { transition } });
	getMock.mockImplementation(async (path: string) => {
		if (path.endsWith("interface-transition")) return status();
		return { data: path.includes("accounts/sessions") ? { claude: "a" } : { accounts: ["a", "b"].map((id) => ({ id, provider: "claude", signedIn: true })) } };
	});
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useSessionAccountSwitch(session("s")), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.choice?.value).toBe("a"));
	await act(async () => result.current.choice!.onPick("b"));
	expect(putMock).toHaveBeenCalledOnce();
	await act(async () => first.resolve({ data: { transition: { id: "prior", phase: "completed", targetAccountId: "a" } } }));
	await waitFor(() => expect(queryClient.isFetching()).toBe(0));
	await act(async () => reply.resolve({ data: { transition } }));
	await waitFor(() => expect(result.current.choice?.value).toBe("b"));
	expect(status).toHaveBeenCalledTimes(2);
	expect(result.current.choice?.disabled).toBe(true);
});

it("keeps a durable local failure ahead of a late switch acceptance", async () => {
	const reply = Promise.withResolvers<unknown>();
	putMock.mockReset().mockReturnValueOnce(reply.promise);
	const status = vi.fn().mockResolvedValue({ data: {} });
	getMock.mockImplementation(async (path: string) => {
		if (path.endsWith("interface-transition")) return status();
		return { data: path.includes("accounts/sessions") ? { claude: "a" } : { accounts: ["a", "b"].map((id) => ({ id, provider: "claude", signedIn: true })) } };
	});
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useSessionAccountSwitch(session("s")), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.choice?.value).toBe("a"));
	await act(async () => result.current.choice!.onPick("b"));
	const transition = { id: "move", phase: "requested", sourceAccountId: "a", targetAccountId: "b" };
	status.mockResolvedValueOnce({ data: { transition: { ...transition, phase: "failed", errorDetail: "Could not move" } } });
	await act(async () => { await queryClient.invalidateQueries({ queryKey: ["session-interface-transition"] }); });
	await waitFor(() => expect(result.current.status).toBe("Could not move"));
	await act(async () => reply.resolve({ data: { transition } }));
	await waitFor(() => expect(result.current.moving).toBe(false));
	expect(status).toHaveBeenCalledTimes(2);
	expect(result.current.status).toBe("Could not move");
	expect(result.current.choice?.value).toBe("a");
});

it("keeps the original local binding on cancellation and accepts another switch", async () => {
	const binding = vi.fn().mockResolvedValue({ data: { claude: "a" } });
	const transition = { id: "cancelled", targetAccountId: "b", sourceAccountId: "a", phase: "requested" };
	let phase = "";
	putMock.mockReset().mockImplementation(async () => {
		phase = "cancelled";
		return { data: { transition } };
	});
	getMock.mockImplementation(async (path: string) => {
		if (path.includes("accounts/sessions")) return binding();
		if (path.endsWith("interface-transition")) return { data: phase ? { transition: { ...transition, phase } } : {} };
		return { data: { accounts: ["a", "b"].map((id) => ({ id, name: id, provider: "claude", signedIn: true })) } };
	});
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useSessionAccountSwitch(session("s")), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.choice?.value).toBe("a"));
	await act(async () => result.current.choice!.onPick("b"));
	await waitFor(() => expect(binding).toHaveBeenCalledTimes(2));
	expect(result.current.status).toBe("");
	expect(result.current.choice?.value).toBe("a");
	await waitFor(() => expect(result.current.choice?.disabled).toBe(false));
	putMock.mockRejectedValueOnce(new Error("Retry refused"));
	await act(async () => result.current.choice!.onPick("b"));
	await waitFor(() => expect(result.current.error).toBe("Retry refused"));
	expect(putMock).toHaveBeenCalledTimes(2);
});

it("shares one submission across Codex pickers and reuses only the binding verified for this move", async () => {
	const submitted = Promise.withResolvers<unknown>();
	const verified = Promise.withResolvers<unknown>();
	const refresh = Promise.withResolvers<unknown>();
	const transition = { id: "move", phase: "completed", sourceAccountId: "a", targetAccountId: "b" };
	const binding = vi.fn().mockResolvedValueOnce({ data: { codex: "a" } }).mockReturnValueOnce(verified.promise)
		.mockReturnValueOnce(refresh.promise).mockResolvedValue({ data: { codex: "a" } });
	putMock.mockReset().mockReturnValueOnce(submitted.promise);
	getMock.mockImplementation(async (path: string) => {
		if (path.includes("accounts/sessions")) return binding();
		if (path.endsWith("interface-transition")) return { data: putMock.mock.calls.length ? { transition } : {} };
		return { data: { accounts: ["a", "b", "c"].map((id) => ({ id, provider: "codex", name: id, signedIn: id !== "c" })) } };
	});
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
	const value = session("codex", { provider: "codex" });
	const mount = () => renderHook(() => useSessionAccountSwitch(value), {
		wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	const first = mount();
	const second = mount();
	await waitFor(() => expect(second.result.current.choice?.value).toBe("a"));
	await act(async () => first.result.current.choice!.onPick("c"));
	expect(putMock).not.toHaveBeenCalled();
	await act(async () => {
		first.result.current.choice!.onPick("b");
		second.result.current.choice!.onPick("b");
	});
	await waitFor(() => expect(second.result.current.choice?.disabled).toBe(true));
	expect(second.result.current.status).toBe("Switching account");
	expect(putMock).toHaveBeenCalledOnce();
	await act(async () => submitted.resolve({ data: { transition } }));
	await waitFor(() => expect(binding).toHaveBeenCalledTimes(2));
	expect(second.result.current.choice?.disabled).toBe(true);
	await act(async () => verified.resolve({ data: { codex: "b" } }));
	await waitFor(() => expect(first.result.current.choice).toMatchObject({ value: "b", disabled: false }));
	first.unmount();
	second.unmount();

	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(Date.now() + 25_000);
		const reopened = mount();
		await waitFor(() => expect(reopened.result.current.choice).toMatchObject({ value: "b", disabled: false }));
		expect(binding).toHaveBeenCalledTimes(3);
		await act(async () => refresh.resolve({ data: { codex: "a" } }));
		await waitFor(() => expect(reopened.result.current.choice?.value).toBe("a"));
		reopened.unmount();
		const changed = mount();
		expect(changed.result.current.choice?.disabled).toBe(true);
		await waitFor(() => expect(changed.result.current.choice).toMatchObject({ value: "a", disabled: false }));
		expect(binding).toHaveBeenCalledTimes(4);
		expect(putMock).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});
