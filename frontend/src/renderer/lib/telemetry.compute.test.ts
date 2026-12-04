import { describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => [] as Array<{ event: string; properties?: Record<string, unknown> }>);

describe("bring-your-own compute telemetry", () => {
	it("keeps only the provider type, closed results and stages, and codes", async () => {
		const { sanitizeRendererProperties } = await import("./telemetry");
		expect(await sanitizeRendererProperties("ao.compute_connections.added", {
			provider: "daytona", label: "Acme prod", apiKey: "dtn-secret", config: { region: "us" },
		})).toEqual({ provider: "daytona" });
		expect(await sanitizeRendererProperties("ao.compute_connections.validated", { provider: "e2b", result: "valid", code: "ignored" }))
			.toEqual({ provider: "e2b", result: "valid" });
		expect(await sanitizeRendererProperties("ao.compute_connections.validated", { provider: "freestyle", result: "invalid", code: "quota_exceeded", message: "Billing hold for acme" }))
			.toEqual({ provider: "freestyle", result: "invalid", code: "quota_exceeded" });
		expect(await sanitizeRendererProperties("ao.compute_connections.prepared", { provider: "boat" }))
			.toEqual({ provider: "boat" });
		expect(await sanitizeRendererProperties("ao.compute_connections.failed", { provider: "e2b", stage: "rotate", code: "Invalid token for team acme" }))
			.toEqual({ provider: "e2b", stage: "rotate", code: "other" });
		expect(await sanitizeRendererProperties("ao.sessions.compute_picked", { kind: "byo", provider: "daytona", source: "chosen", connection_id: "c-1" }))
			.toEqual({ kind: "byo", provider: "daytona", source: "chosen" });
		// A provider type added later, or free text, is never passed through.
		expect(await sanitizeRendererProperties("ao.compute_connections.added", { provider: "modal" }))
			.toEqual({ provider: "other" });
		expect(await sanitizeRendererProperties("ao.compute_connections.failed", { provider: "boat", stage: "explode", code: "COMPUTE_NOT_PREPARED" }))
			.toEqual({ provider: "boat", stage: "other", code: "COMPUTE_NOT_PREPARED" });
	});

	it("sends each event through the shared telemetry module", async () => {
		vi.resetModules();
		vi.doMock("./telemetry", () => ({
			captureRendererEvent: vi.fn(async (event: string, properties?: Record<string, unknown>) => {
				captured.push({ event, properties });
			}),
			setCloudTelemetryContext: vi.fn(),
			hashedTelemetryID: vi.fn(),
		}));
		const telemetry = await import("./cloud-telemetry");
		telemetry.reportComputeConnectionAdded("daytona");
		telemetry.reportComputeConnectionValidated("daytona", false, "unauthorized");
		telemetry.reportComputeConnectionValidated("daytona", true, "unauthorized");
		telemetry.reportComputeConnectionPrepared("daytona");
		telemetry.reportComputeConnectionFailed("daytona", "prepare", undefined);
		telemetry.reportComputePicked({ kind: "ao_cloud", provider: "ao_cloud", source: "default" });
		expect(captured).toEqual([
			{ event: "ao.compute_connections.added", properties: { provider: "daytona" } },
			{ event: "ao.compute_connections.validated", properties: { provider: "daytona", result: "invalid", code: "unauthorized" } },
			{ event: "ao.compute_connections.validated", properties: { provider: "daytona", result: "valid" } },
			{ event: "ao.compute_connections.prepared", properties: { provider: "daytona" } },
			{ event: "ao.compute_connections.failed", properties: { provider: "daytona", stage: "prepare", code: "unknown" } },
			{ event: "ao.sessions.compute_picked", properties: { kind: "ao_cloud", provider: "ao_cloud", source: "default" } },
		]);
		vi.doUnmock("./telemetry");
	});
});
