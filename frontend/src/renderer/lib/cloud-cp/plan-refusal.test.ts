// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createCloudCpClient } from "./client";

describe("billing is unavailable", () => {
	it.each([402, 409])("never requests a credential or starts a billing check (%i)", async status => {
		const getToken = vi.fn(async () => "fixture");
		const fetchImpl = vi.fn(async () => new Response(null, { status }));
		const onPlanRefused = vi.fn();
		const client = createCloudCpClient({ baseUrl: "https://cp.invalid", getToken, fetchImpl, onPlanRefused });
		await expect(client.resumeSession("org-1", "session-1")).rejects.toThrow("Online services are unavailable");
		expect(getToken).not.toHaveBeenCalled();
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(onPlanRefused).not.toHaveBeenCalled();
	});
});
