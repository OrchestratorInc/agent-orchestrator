import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { patch, state } = vi.hoisted(() => ({
	patch: vi.fn(),
	state: { revamp: false, saved: undefined as boolean | undefined },
}));
vi.mock("../lib/api-client", () => ({ apiClient: { PATCH: patch } }));
vi.mock("../lib/notifications-revamp", () => ({ useNotificationsRevampEnabled: () => state.revamp }));
vi.mock("./useSettings", () => ({
	settingsQueryKey: ["settings"],
	useSettings: () => ({ settings: { notificationsRevamp: state.saved } }),
}));
import { useSyncNotificationsRevamp } from "./useSyncNotificationsRevamp";

function setup() {
	const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(() => useSyncNotificationsRevamp(), { wrapper });
}

beforeEach(() => {
	patch.mockReset();
	patch.mockResolvedValue({ data: {} });
	state.revamp = false;
	state.saved = undefined;
});

describe("useSyncNotificationsRevamp", () => {
	it("waits for the daemon's value, and writes nothing to a daemon that predates it", () => {
		state.revamp = true;
		setup();
		expect(patch).not.toHaveBeenCalled();
	});

	it("writes the switch once at startup when the daemon disagrees", async () => {
		state.revamp = true;
		state.saved = false;
		setup();
		await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
		expect(patch).toHaveBeenCalledWith("/api/v1/settings/notifications-revamp", { body: { enabled: true } });
	});

	it("writes nothing when the daemon already agrees", () => {
		state.saved = false;
		setup();
		expect(patch).not.toHaveBeenCalled();
	});

	it("writes when this window's switch changes", async () => {
		state.saved = false;
		const { rerender } = setup();
		state.revamp = true;
		rerender();
		await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/notifications-revamp", { body: { enabled: true } }));
	});

	it("never undoes a change another window made", () => {
		state.saved = false;
		const { rerender } = setup();
		state.saved = true;
		rerender();
		expect(patch).not.toHaveBeenCalled();
	});
	it("writes a quick on-then-off as off, even before the daemon's value catches up", async () => {
		state.saved = false;
		const { rerender } = setup();
		state.revamp = true;
		rerender();
		state.revamp = false;
		rerender();
		await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
		expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/notifications-revamp", { body: { enabled: false } });
	});
});
