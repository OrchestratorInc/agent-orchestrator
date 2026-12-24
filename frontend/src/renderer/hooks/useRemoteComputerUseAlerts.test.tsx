import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn() }));
const bridgeMocks = vi.hoisted(() => ({ show: vi.fn(), onClick: vi.fn(), keepAlertingInBackground: vi.fn() }));
const remotesMocks = vi.hoisted(() => ({ list: vi.fn(), onLendChanged: vi.fn() }));
const uiMocks = vi.hoisted(() => ({ openGlobalSettings: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get },
	apiErrorMessage: () => "Request failed",
}));
vi.mock("../lib/bridge", () => ({ aoBridge: { notifications: bridgeMocks, remotes: remotesMocks } }));
vi.mock("../stores/ui-store", () => ({
	useUiStore: (select: (state: typeof uiMocks) => unknown) => select(uiMocks),
}));

import { useRemoteComputerUseAlerts } from "./useRemoteComputerUseAlerts";

let remote: Record<string, unknown>;
let hosts: Array<Record<string, unknown>>;
const lendingHost = { hostId: "h1", label: "MacBook Air", url: "https://air.example", lend: { screen: true } };

function renderAlerts() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return { client, ...renderHook(() => useRemoteComputerUseAlerts(), { wrapper }) };
}

beforeEach(() => {
	apiMocks.get.mockReset().mockImplementation(async () => ({ data: remote, error: undefined }));
	bridgeMocks.show.mockReset().mockResolvedValue(undefined);
	bridgeMocks.onClick.mockReset().mockReturnValue(() => undefined);
	bridgeMocks.keepAlertingInBackground.mockReset().mockResolvedValue(undefined);
	uiMocks.openGlobalSettings.mockReset();
	hosts = [lendingHost];
	remotesMocks.list.mockReset().mockImplementation(async () => hosts);
	remotesMocks.onLendChanged.mockReset().mockReturnValue(() => undefined);
});

afterEach(() => vi.useRealTimers());

describe("useRemoteComputerUseAlerts", () => {
	it("raises one OS notification per run of another computer's calls", async () => {
		remote = { devices: [], activity: [{ caller: "abc", name: "Build box", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:00:30Z" }] };
		const { client } = renderAlerts();
		await waitFor(() => expect(bridgeMocks.show).toHaveBeenCalledTimes(1));
		expect(bridgeMocks.show).toHaveBeenCalledWith(expect.objectContaining({
			id: "computer-use-remote:abc:2026-11-21T09:00:00Z",
			title: "Build box's agent is using this computer",
			body: "Orchestrator on Build box is operating apps here. Open Settings to stop it.",
			type: "computer_use_remote",
		}));

		// Later calls in the same run raise nothing new.
		remote = { devices: [], activity: [{ caller: "abc", name: "Build box", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:01:30Z" }] };
		await client.refetchQueries();
		expect(bridgeMocks.show).toHaveBeenCalledTimes(1);

		// A new run after a pause does.
		remote = { devices: [], activity: [{ caller: "abc", started: "2026-11-21T09:10:00Z", lastAt: "2026-11-21T09:10:00Z" }] };
		await client.refetchQueries();
		await waitFor(() => expect(bridgeMocks.show).toHaveBeenCalledTimes(2));
		expect(bridgeMocks.show).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Another computer's agent is using this computer" }));
	});

	it("tries a run's notification again when showing it failed", async () => {
		remote = { devices: [], activity: [{ caller: "abc", name: "Build box", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:00:30Z" }] };
		bridgeMocks.show.mockRejectedValueOnce(new Error("no window"));
		const { client } = renderAlerts();
		await waitFor(() => expect(bridgeMocks.show).toHaveBeenCalledTimes(1));

		// The run goes on, so the next poll reads it again.
		remote = { devices: [], activity: [{ caller: "abc", name: "Build box", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:00:35Z" }] };
		await client.refetchQueries();
		await waitFor(() => expect(bridgeMocks.show).toHaveBeenCalledTimes(2));
		remote = { devices: [], activity: [{ caller: "abc", name: "Build box", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:00:40Z" }] };
		await client.refetchQueries();
		expect(bridgeMocks.show).toHaveBeenCalledTimes(2);
	});

	it("does not show a run twice while its notification is still being shown", async () => {
		remote = { devices: [], activity: [{ caller: "abc", name: "Build box", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:00:30Z" }] };
		let finish: () => void = () => undefined;
		bridgeMocks.show.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
		const { client } = renderAlerts();
		await waitFor(() => expect(bridgeMocks.show).toHaveBeenCalledTimes(1));
		remote = { devices: [], activity: [{ caller: "abc", name: "Build box", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:00:40Z" }] };
		await client.refetchQueries();
		expect(bridgeMocks.show).toHaveBeenCalledTimes(1);
		finish();
	});

	it("names a lent call after its saved host", async () => {
		remote = { devices: [], activity: [] };
		const { client } = renderAlerts();
		await waitFor(() => expect(bridgeMocks.keepAlertingInBackground).toHaveBeenCalledWith(true));
		remote = { devices: [], activity: [{ caller: "lend:h1", started: "2026-11-21T09:00:00Z", lastAt: "2026-11-21T09:00:00Z" }] };
		await client.refetchQueries();
		await waitFor(() => expect(bridgeMocks.show).toHaveBeenCalledWith(expect.objectContaining({ title: "MacBook Air's agent is using this computer" })));
	});

	it("keeps alerting at pace with the window hidden only while the screen is lent", async () => {
		remote = { devices: [], activity: [] };
		const { unmount } = renderAlerts();
		await waitFor(() => expect(bridgeMocks.keepAlertingInBackground).toHaveBeenCalledWith(true));
		hosts = [{ ...lendingHost, lend: { browser: true } }];
		act(() => (remotesMocks.onLendChanged.mock.calls[0][0] as () => void)());
		await waitFor(() => expect(bridgeMocks.keepAlertingInBackground).toHaveBeenLastCalledWith(false));
		unmount();
		expect(bridgeMocks.keepAlertingInBackground).toHaveBeenCalledTimes(2);
	});

	it.each([
		["the screen is lent", [lendingHost], [], true],
		["an older paired computer's row is on", [], [{ deviceId: "d1", name: "Old box", on: true }], true],
		["only the browser is lent", [{ ...lendingHost, lend: { browser: true } }], [{ deviceId: "d1", name: "Old box", on: false }], false],
	])("polls fast only when %s", async (_case, saved, devices, fast) => {
		vi.useFakeTimers();
		hosts = saved;
		remote = { devices, activity: [] };
		renderAlerts();
		await act(() => vi.advanceTimersByTimeAsync(6_000));
		expect(apiMocks.get).toHaveBeenCalledTimes(fast ? 2 : 1);
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(apiMocks.get.mock.calls.length).toBeGreaterThan(1);
	});

	it("opens Computer use settings from its notification and ignores others", () => {
		remote = { devices: [], activity: [] };
		renderAlerts();
		const onClick = bridgeMocks.onClick.mock.calls[0][0] as (id: string) => void;
		onClick("ntf_123");
		expect(uiMocks.openGlobalSettings).not.toHaveBeenCalled();
		onClick("computer-use-remote:abc:2026-11-21T09:00:00Z");
		expect(uiMocks.openGlobalSettings).toHaveBeenCalledWith("computerUse");
	});
});
