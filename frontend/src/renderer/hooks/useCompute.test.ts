// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: {}, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" } }) }));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ byoCompute: true }) }));

import { COMPUTE_PREPARE_POLL_MS, computeConnectionsPollInterval } from "./useCompute";

describe("computeConnectionsPollInterval", () => {
	it("reads the list again while an account that cannot run sessions yet is prepared", () => {
		expect(computeConnectionsPollInterval([{ prepare: { state: "running", updatedAt: null }, usable: false }])).toBe(COMPUTE_PREPARE_POLL_MS);
		// An older control plane sends no usable: it is waited on.
		expect(computeConnectionsPollInterval([{ prepare: { state: "running", updatedAt: null } }])).toBe(COMPUTE_PREPARE_POLL_MS);
	});

	// Review 2026-12-05: the control plane prepares usable accounts again on its
	// own after each worker image release, for up to 45 minutes; every window with
	// the list mounted polled every 3 s, in the background too, all that time.
	it("does not poll while an account that can run sessions is prepared again", () => {
		expect(computeConnectionsPollInterval([{ prepare: { state: "running", updatedAt: null }, usable: true }])).toBe(false);
	});

	it("does not poll with nothing being prepared", () => {
		expect(computeConnectionsPollInterval([{ prepare: { state: "ready", updatedAt: null }, usable: true }])).toBe(false);
		expect(computeConnectionsPollInterval(undefined)).toBe(false);
	});
});
