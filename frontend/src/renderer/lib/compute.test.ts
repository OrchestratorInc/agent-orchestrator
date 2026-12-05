import { beforeEach, describe, expect, it } from "vitest";
import { appI18n } from "../i18n";
import type { CloudCpComputeConnection, CloudCpComputeProvider } from "./cloud-cp";
import {
	computeConnectionReady,
	computeFailureText,
	computeProviderLabel,
	computeReadiness,
	computeReasonText,
	computeRefusalFixedInSettings,
	computeRefusalText,
	defaultComputeChoice,
	projectDefaultComputeConnectionId,
} from "./compute";

const t = appI18n.t.bind(appI18n);

const daytona: CloudCpComputeProvider = {
	type: "daytona",
	label: "Daytona",
	capabilities: { pause: true, snapshot: true, maxLifetimeMinutes: null, regions: [], sizes: [], gpu: false },
	fields: [],
};
const boat: CloudCpComputeProvider = { ...daytona, type: "boat", label: "boat.dev", capabilities: { ...daytona.capabilities, requiresPrepare: false } };

function connection(overrides: Partial<CloudCpComputeConnection> = {}): CloudCpComputeConnection {
	return {
		id: "c-1",
		provider: "daytona",
		label: "Team Daytona",
		config: {},
		createdAt: "2026-12-04T00:00:00Z",
		validation: { state: "valid", checkedAt: "2026-12-04T00:00:00Z" },
		prepare: { state: "ready", updatedAt: "2026-12-04T00:00:00Z" },
		sessionsActive: 0,
		...overrides,
	};
}

describe("compute readiness", () => {
	it("needs a valid key, then a prepared account where the provider needs one", () => {
		expect(computeReadiness(connection({ validation: { state: "unvalidated", checkedAt: null } }), daytona)).toBe("unvalidated");
		expect(computeReadiness(connection({ validation: { state: "invalid", checkedAt: null } }), daytona)).toBe("invalid");
		expect(computeReadiness(connection({ prepare: { state: "none", updatedAt: null } }), daytona)).toBe("needs_prepare");
		expect(computeReadiness(connection({ prepare: { state: "running", updatedAt: null } }), daytona)).toBe("preparing");
		expect(computeReadiness(connection({ prepare: { state: "failed", updatedAt: null } }), daytona)).toBe("prepare_failed");
		expect(computeReadiness(connection(), daytona)).toBe("ready");
		// A provider that needs no preparation is ready once its key checks out.
		expect(computeReadiness(connection({ provider: "boat", prepare: { state: "none", updatedAt: null } }), boat)).toBe("ready");
		// Without the provider list, preparation is assumed needed.
		expect(computeReadiness(connection({ prepare: { state: "none", updatedAt: null } }))).toBe("needs_prepare");
		// The connection's own answers win: prepare.required, then usable.
		expect(computeReadiness(connection({ prepare: { state: "none", updatedAt: null, required: false } }), daytona)).toBe("ready");
		expect(computeReadiness(connection({ prepare: { state: "none", updatedAt: null }, usable: true }), daytona)).toBe("ready");
		// The org's Coder connection, listed read-only, is never a choice.
		expect(computeConnectionReady(connection({ provider: "coder", readOnly: true, usable: true }), [daytona])).toBe(false);
	});

	it("names providers by the control plane's label, AO's own, or the type", () => {
		expect(computeProviderLabel("boat", [{ ...boat, label: "boat.dev (EU)" }])).toBe("boat.dev (EU)");
		expect(computeProviderLabel("e2b")).toBe("E2B");
		expect(computeProviderLabel("newcloud")).toBe("newcloud");
	});
});

describe("compute copy", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
	});

	it("words known provider codes and falls back to the provider's own message", () => {
		expect(computeReasonText(t, "quota_exceeded")).toBe("quota exceeded");
		// The control plane's codes for a refused key read as AO's own.
		expect(computeReasonText(t, "invalid_credentials")).toBe("invalid key");
		expect(computeReasonText(t, "permission_denied")).toBe("the key has no access");
		expect(computeReasonText(t, "invalid_config")).toBe("invalid settings");
		expect(computeReasonText(t, "weird_code", "Billing hold on account.")).toBe("Billing hold on account");
		expect(computeReasonText(t, "weird_code")).toBe("weird code");
		expect(computeReasonText(t, undefined)).toBe("unknown error");
	});

	it("says whose fault a failed start was", () => {
		const byo = { kind: "byo" };
		expect(computeFailureText(t, { failureOwner: "provider", providerErrorCode: "quota_exceeded", message: "x" }, byo, "Daytona"))
			.toEqual({ owner: "account", text: "Your Daytona account refused the start: quota exceeded" });
		expect(computeFailureText(t, { failureOwner: "worker", message: "Checkout failed." }, byo, "Daytona"))
			.toEqual({ owner: "ao", text: "Orchestrator failed here, not your Daytona account." });
		expect(computeFailureText(t, { failureOwner: "control_plane", message: "x" }, byo, "E2B"))
			.toEqual({ owner: "ao", text: "Orchestrator failed here, not your E2B account." });
		expect(computeFailureText(t, { failureOwner: "provider", providerErrorCode: "rate_limited" }, { kind: "ao_cloud" }, "Freestyle"))
			.toEqual({ owner: "provider", text: "The compute provider refused the start: rate limited" });
		// AO's own failure on Orchestrator Cloud is not reworded, and nothing is said without an owner.
		expect(computeFailureText(t, { failureOwner: "worker" }, { kind: "ao_cloud" }, "Freestyle")).toBeUndefined();
		expect(computeFailureText(t, { message: "x" }, byo, "Daytona")).toBeUndefined();
	});

	it("words each compute refusal, with the way out", () => {
		expect(computeRefusalText(t, "COMPUTE_CONNECTION_INVALID", "Team Daytona")).toBe("Team Daytona isn't validated yet. Validate it in Settings > Compute, or run on the Orchestrator VM.");
		expect(computeRefusalText(t, "COMPUTE_NOT_PREPARED", "Team Daytona")).toBe("Team Daytona isn't prepared yet. Prepare the account in Settings > Compute, or run on the Orchestrator VM.");
		expect(computeRefusalText(t, "CREDITS_REQUIRED")).toBe("Not enough usage credits. Top up to run this, or run it on the Orchestrator VM.");
		expect(computeRefusalText(t, "CREDITS_REQUIRED", undefined, "byoc")).toBe("Not enough usage credits. Top up to run this, or run it on the Orchestrator VM.");
		// Past the plan's limit it already is on the Orchestrator VM: no other compute to offer.
		expect(computeRefusalText(t, "CREDITS_REQUIRED", undefined, "overflow")).toBe("Your plan's usage limit is reached, and your credits don't cover running past it. Top up to continue.");
		expect(computeRefusalText(t, "BYO_COMPUTE_DISABLED")).toBe("Your own compute isn't available to this organization. Run it on the Orchestrator VM.");
		expect(computeRefusalText(t, "COMPUTE_NOT_PREPARED")).toContain("This connection isn't prepared yet.");
		expect(computeRefusalText(t, "PLAN_REQUIRED")).toBeUndefined();
		expect(computeRefusalFixedInSettings("COMPUTE_CONNECTION_INVALID")).toBe(true);
		expect(computeRefusalFixedInSettings("COMPUTE_NOT_PREPARED")).toBe(true);
		expect(computeRefusalFixedInSettings("CREDITS_REQUIRED")).toBe(false);
	});
});

describe("default compute", () => {
	it("offers the project's default only while it can run sessions", () => {
		const ready = connection();
		const unprepared = connection({ id: "c-2", prepare: { state: "none", updatedAt: null } });
		expect(defaultComputeChoice("c-1", [ready, unprepared], [daytona])).toBe("c-1");
		expect(defaultComputeChoice("c-2", [ready, unprepared], [daytona])).toBe("");
		expect(defaultComputeChoice("gone", [ready], [daytona])).toBe("");
		expect(defaultComputeChoice(null, [ready], [daytona])).toBe("");
		expect(computeConnectionReady(ready, [daytona])).toBe(true);
	});

	it("reads the project's stored default", () => {
		expect(projectDefaultComputeConnectionId({ defaultComputeConnectionId: "c-1" })).toBe("c-1");
		expect(projectDefaultComputeConnectionId({ defaultComputeConnectionId: null })).toBeUndefined();
		expect(projectDefaultComputeConnectionId(undefined)).toBeUndefined();
	});
});
