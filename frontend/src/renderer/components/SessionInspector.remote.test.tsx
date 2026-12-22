import { expect, it, vi } from "vitest";
import { apiClient } from "../lib/api-client";
import { clientForSessionHost, connectHost } from "../lib/host-clients";

it("never redirects a stale inspector mutation to a local session with the same id", async () => {
	const patch = vi.spyOn(apiClient, "PATCH");
	try {
		for (const host of ["box-a", "box-b"]) {
			await expect(connectHost("http://" + host + ".invalid", host)).rejects.toThrow("Remote hosts are unavailable");
			expect(() => clientForSessionHost(host)).toThrow("not connected");
		}
		expect(clientForSessionHost()).toBe(apiClient);
		expect(patch).not.toHaveBeenCalled();
	} finally {
		patch.mockRestore();
	}
});
