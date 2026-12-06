import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	userId: "user-a",
	baseUrl: "https://cp.test",
	getMyBrowserProfile: vi.fn(),
}));

vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, baseUrl: state.baseUrl, userId: state.userId, client: { getMyBrowserProfile: state.getMyBrowserProfile } }),
}));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ org: { id: "org-1" }, browserProfiles: true }) }));

import { useCloudBrowserProfile } from "./useCloudBrowserProfile";

describe("useCloudBrowserProfile", () => {
	it("reads the profile again when another person signs in to the same org", async () => {
		state.getMyBrowserProfile.mockImplementation(async () =>
			state.userId === "user-a" ? { saved: false } : { saved: true, updatedAt: "2026-12-01T10:00:00Z" },
		);
		const client = new QueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
		const { result, rerender } = renderHook(() => useCloudBrowserProfile(), { wrapper });
		await waitFor(() => expect(result.current.profile.data).toEqual({ saved: false }));

		// Signed out of A and into B in the same organization, within the stale time.
		state.userId = "user-b";
		rerender();
		await waitFor(() => expect(result.current.profile.data).toEqual({ saved: true, updatedAt: "2026-12-01T10:00:00Z" }));
		expect(state.getMyBrowserProfile).toHaveBeenCalledTimes(2);
		client.clear();
	});
});
