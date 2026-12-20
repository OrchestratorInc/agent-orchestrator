import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_UNVERIFIED_CATALOG_REFRESH_MS, REFRESHED_CATALOG_READS_AFTER_OPEN_MS, UNVERIFIED_CATALOG_REFRESH_MS, useCloudModelCatalog } from "./useCloudModelCatalog";

const listUserAgentModels = vi.hoisted(() => vi.fn());
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, baseUrl: "https://cp.test", userId: "user-1", client: { listUserAgentModels } }),
}));
vi.mock("./useProviderConnections", () => ({
	useProviderConnections: () => ({ data: [{ id: "c1", provider: "codex", label: "default", validationState: "valid", updatedAt: "t" }], isError: false }),
}));

function ReadAgainProbe() {
	useCloudModelCatalog({ orgId: "org-1", agent: "codex", enabled: true, readAgainAfterMs: REFRESHED_CATALOG_READS_AFTER_OPEN_MS });
	return null;
}

function Probe({ onState }: { onState: (source: string | undefined) => void }) {
	const { catalog } = useCloudModelCatalog({ orgId: "org-1", agent: "codex", enabled: true });
	onState(catalog?.source);
	return null;
}

describe("useCloudModelCatalog", () => {
	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		listUserAgentModels.mockReset();
	});
	afterEach(() => vi.useRealTimers());

	it("reads the release list again until the account's own arrives, then stops", async () => {
		listUserAgentModels
			.mockResolvedValueOnce({ source: "release", cliVersion: "0.165.0", models: [{ id: "gpt-6-luna", displayName: "Luna", default: true }] })
			.mockResolvedValue({ source: "worker", cliVersion: "0.165.0", models: [{ id: "gpt-6.1-sol", displayName: "Sol", default: true }] });
		const seen: Array<string | undefined> = [];
		render(<QueryClientProvider client={new QueryClient()}><Probe onState={(source) => seen.push(source)} /></QueryClientProvider>);
		await act(async () => { await vi.advanceTimersByTimeAsync(10); });
		expect(seen.at(-1)).toBe("release");
		expect(listUserAgentModels).toHaveBeenCalledTimes(1);
		// The wait is the interval +20% at most (lib/cloud-poll).
		await act(async () => { await vi.advanceTimersByTimeAsync(UNVERIFIED_CATALOG_REFRESH_MS * 1.2 + 10); });
		expect(seen.at(-1)).toBe("worker");
		expect(listUserAgentModels).toHaveBeenCalledTimes(2);
		// The account's own list is not polled.
		await act(async () => { await vi.advanceTimersByTimeAsync(3 * UNVERIFIED_CATALOG_REFRESH_MS); });
		expect(listUserAgentModels).toHaveBeenCalledTimes(2);
	});

	const release = { source: "release", cliVersion: "0.165.0", models: [{ id: "gpt-6-luna", displayName: "Luna", default: true }] };
	const after = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

	it("reads the release list less often the longer it stays the release list: 30s, 60s, 120s, 240s, up to 5 minutes", async () => {
		const readAt: number[] = [];
		listUserAgentModels.mockImplementation(async () => {
			readAt.push(Date.now());
			return release;
		});
		render(<QueryClientProvider client={new QueryClient()}><Probe onState={() => undefined} /></QueryClientProvider>);
		await after(10);
		expect(listUserAgentModels).toHaveBeenCalledTimes(1);
		// Each gap doubles from 30s, and stops growing at 5 minutes; each wait is
		// its gap +-20%, never under 30s (lib/cloud-poll).
		const gaps = [30_000, 60_000, 120_000, 240_000, MAX_UNVERIFIED_CATALOG_REFRESH_MS, MAX_UNVERIFIED_CATALOG_REFRESH_MS, MAX_UNVERIFIED_CATALOG_REFRESH_MS];
		await after(gaps.reduce((sum, gap) => sum + gap * 1.2, 0) + 1_000);
		const waits = readAt.slice(1).map((at, index) => at - readAt[index]!).slice(0, gaps.length);
		expect(waits).toHaveLength(gaps.length);
		for (const [index, gap] of gaps.entries()) {
			expect(waits[index]).toBeGreaterThanOrEqual(Math.max(gap * 0.8, 30_000) - 100);
			expect(waits[index]).toBeLessThanOrEqual(gap * 1.2 + 100);
		}
		expect(MAX_UNVERIFIED_CATALOG_REFRESH_MS).toBe(5 * 60_000);
	});

	it("starts again at 30s when the window regains focus", async () => {
		listUserAgentModels.mockResolvedValue(release);
		render(<QueryClientProvider client={new QueryClient()}><Probe onState={() => undefined} /></QueryClientProvider>);
		await after(10);
		// Three more reads (30s, 60s and 120s, each +20% at most): the next is 240s -20% away.
		await after((30_000 + 60_000 + 120_000) * 1.2 + 50);
		expect(listUserAgentModels).toHaveBeenCalledTimes(4);
		await act(async () => { focusManager.setFocused(false); });
		await act(async () => { focusManager.setFocused(true); });
		await after(10);
		// Focus reads it at once, and the next read is 30s later (+20% at most), not 240s.
		expect(listUserAgentModels).toHaveBeenCalledTimes(5);
		await after(UNVERIFIED_CATALOG_REFRESH_MS * 1.2 + 50);
		expect(listUserAgentModels).toHaveBeenCalledTimes(6);
		await act(async () => { focusManager.setFocused(undefined); });
	});

	it("reads once per interval for every picker of one agent, however many are open", async () => {
		listUserAgentModels.mockResolvedValue(release);
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><Probe onState={() => undefined} /></QueryClientProvider>);
		await after(5_000);
		view.rerender(<QueryClientProvider client={client}><Probe onState={() => undefined} /><Probe onState={() => undefined} /></QueryClientProvider>);
		await after(5_000);
		view.rerender(<QueryClientProvider client={client}><Probe onState={() => undefined} /><Probe onState={() => undefined} /><Probe onState={() => undefined} /></QueryClientProvider>);
		// Reads at 0, about 30s, 90s and 210s (252s at the latest, the next not
		// before 366s): one per interval, not one per picker.
		await after(252_000 - 10_000 + 50);
		expect(listUserAgentModels).toHaveBeenCalledTimes(4);
	});

	it("reads the account's own list again at each delay after opening, and not after closing", async () => {
		listUserAgentModels.mockResolvedValue({ source: "worker", cliVersion: "0.165.0", models: [{ id: "gpt-6.1-sol", displayName: "Sol", default: true }] });
		const view = render(<QueryClientProvider client={new QueryClient()}><ReadAgainProbe /></QueryClientProvider>);
		await after(10);
		expect(listUserAgentModels).toHaveBeenCalledTimes(1);
		await after(10_000);
		expect(listUserAgentModels).toHaveBeenCalledTimes(2);
		await after(20_000);
		expect(listUserAgentModels).toHaveBeenCalledTimes(3);
		await after(60_000);
		expect(listUserAgentModels).toHaveBeenCalledTimes(3);
		view.unmount();

		listUserAgentModels.mockClear();
		const closed = render(<QueryClientProvider client={new QueryClient()}><ReadAgainProbe /></QueryClientProvider>);
		await after(10);
		closed.unmount();
		await after(40_000);
		expect(listUserAgentModels).toHaveBeenCalledTimes(1);
	});
});
