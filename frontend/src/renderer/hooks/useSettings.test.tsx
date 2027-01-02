import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { address, getMock, patchMock } = vi.hoisted(() => ({ address: { known: true, changed: () => {} }, getMock: vi.fn(), patchMock: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, PATCH: patchMock },
	apiErrorMessage: () => "request failed",
	hasTrustedApiBaseUrl: () => address.known,
	subscribeApiBaseUrl: (listener: () => void) => { address.changed = listener; return () => undefined; },
}));

import { settingsQueryKey, useSettings, useSettingsPolling, useUpdateArchiveOnMerge, useUpdateSkillSharing } from "./useSettings";

function wrapper(queryClient: QueryClient) {
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}

beforeEach(() => {
	getMock.mockReset();
});

describe("useSettings tracker intake gate", () => {
	it.each([
		[true, true],
		[false, false],
		[undefined, false],
	])("maps trackerIntakeEnabled=%s to %s", async (trackerIntakeEnabled, expected) => {
		getMock.mockResolvedValue({
			data: { trackerIntakeEnabled },
			error: undefined,
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { result } = renderHook(() => useSettings(), { wrapper: wrapper(queryClient) });

		await waitFor(() => expect(result.current.settings?.trackerIntakeEnabled).toBe(expected));
		expect(getMock).toHaveBeenCalledWith("/api/v1/settings", { signal: expect.any(AbortSignal) });
	});
});

describe("useSettings polling", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps one poll and one stale timer for the local settings however many components read them", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		getMock.mockResolvedValue({ data: {}, error: undefined });
		// The app's default stale time, which gives every fresh observer a stale timer.
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
		const { result } = renderHook(() => {
			useSettingsPolling();
			return [...Array.from({ length: 10 }, () => useSettings()), ...Array.from({ length: 10 }, () => useSettings(undefined, false))];
		}, { wrapper: wrapper(queryClient) });

		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(result.current[0]?.settings).toBeDefined();
		const observers = queryClient.getQueryCache().find({ queryKey: settingsQueryKey, exact: true })?.observers ?? [];
		expect(observers).toHaveLength(21);
		expect(observers.filter((observer) => observer.options.refetchInterval)).toHaveLength(1);
		// The poll, its stale timer and TanStack's own; 5 or 40 readers give the same
		// count, enabled or not. Each reader used to add an interval and a stale timer.
		expect(vi.getTimerCount()).toBeLessThanOrEqual(3);
		expect(getMock).toHaveBeenCalledTimes(1);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
		});
		expect(getMock).toHaveBeenCalledTimes(2);
	});

	it("reads again as soon as the daemon's address is known, also when the first read has not failed yet", async () => {
		address.known = false;
		getMock.mockReturnValueOnce(new Promise(() => undefined));
		getMock.mockResolvedValue({ data: { trackerIntakeEnabled: true }, error: undefined });
		const { result } = renderHook(() => { useSettingsPolling(); return useSettings(); }, { wrapper: wrapper(new QueryClient()) });
		address.known = true;
		act(() => address.changed());
		await waitFor(() => expect(result.current.settings?.trackerIntakeEnabled).toBe(true));
	});

	it("refetches on mount only once the settings are older than the client's stale time", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		getMock.mockResolvedValue({ data: {}, error: undefined });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
		queryClient.setQueryData(settingsQueryKey, { defaultSessionMode: "tui" });

		const first = renderHook(() => useSettings(), { wrapper: wrapper(queryClient) });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(getMock).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_001);
		});
		renderHook(() => useSettings(), { wrapper: wrapper(queryClient) });
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(getMock).toHaveBeenCalledTimes(1);
		first.unmount();
	});
});

it("shows the latest switch choice while saving and rolls a refusal back to the last saved value", async () => {
	const client = new QueryClient();
	let saved = false;
	getMock.mockImplementation(async () => ({ data: { skillSharing: saved } }));
	let accept!: () => void;
	let refuse!: () => void;
	patchMock.mockImplementationOnce(() => new Promise(resolve => {
		accept = () => { saved = true; resolve({ data: {} }); };
	})).mockImplementationOnce(() => new Promise(resolve => {
		refuse = () => resolve({ error: new Error("offline") });
	}));
	const { result } = renderHook(() => {
		const { settings } = useSettings();
		const change = useUpdateSkillSharing();
		return { ...change, checked: change.pending ?? settings?.skillSharing };
	}, { wrapper: wrapper(client) });
	await waitFor(() => expect(result.current.checked).toBe(false));
	act(() => result.current.update(true));
	await waitFor(() => expect(result.current.checked).toBe(true));
	act(() => result.current.update(false));
	await waitFor(() => expect(result.current.checked).toBe(false));
	expect(patchMock).toHaveBeenCalledTimes(1);
	accept();
	await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(2));
	expect(result.current.checked).toBe(false);
	refuse();
	await waitFor(() => expect(result.current.error).toBe("request failed"));
	expect(result.current.checked).toBe(true);
});

it("keeps the archive switch on while a successful save refreshes settings", async () => {
	const client = new QueryClient();
	getMock.mockResolvedValueOnce({ data: { archiveOnMerge: false } }).mockReturnValueOnce(new Promise(() => {}));
	patchMock.mockResolvedValueOnce({ data: {} });
	const { result } = renderHook(() => {
		const { settings } = useSettings();
		const change = useUpdateArchiveOnMerge("settings");
		return { ...change, checked: change.pending ?? settings?.archiveOnMerge };
	}, { wrapper: wrapper(client) });
	await waitFor(() => expect(result.current.checked).toBe(false));
	act(() => result.current.update(true));
	await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
	expect(result.current.checked).toBe(true);
});
