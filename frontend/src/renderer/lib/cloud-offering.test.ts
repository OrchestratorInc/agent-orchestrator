import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { CloudCpBillingSummary, CloudCpMeResponse, CloudCpOffering, CloudCpOrganization } from "./cloud-cp/types";
import { paidPlanBadge } from "../hooks/useCloudBilling";
import {
	ATTACHMENTS_FEATURE,
	BYO_COMPUTE_FEATURE,
	CLOUD_MAX_ATTACHMENT_BYTES,
	billingModeFromSummary,
	cachedCloudBillingMode,
	canManageBilling,
	cloudBillingSummaryKey,
	cloudMeQueryKey,
	offeringKindFor,
	startsInPlace,
	offersProviderChoice,
	projectSandboxProvider,
	resolveCloudOffering,
	selectActiveOrganization,
} from "./cloud-offering";

const user = { id: "u-1", email: "a@example.com", displayName: "A", authProvider: "workos" };

function offering(overrides: Partial<CloudCpOffering>): CloudCpOffering {
	return { providers: [], defaultProvider: "", billingMode: "self_serve", kind: "none", features: [], ...overrides };
}

function org(id: string, overrides: Partial<CloudCpOrganization> = {}): CloudCpOrganization {
	return { id, slug: id, displayName: id, role: "owner", ...overrides };
}

const billing = (overrides: Partial<CloudCpBillingSummary>): CloudCpBillingSummary =>
	({ enabled: true, exempt: false, plan: "free", entitled: false, ...overrides });

describe("offeringKindFor", () => {
	it("derives the kind from the providers", () => {
		expect(offeringKindFor(["coder"])).toBe("b2b");
		expect(offeringKindFor(["freestyle"])).toBe("b2c");
		expect(offeringKindFor(["docker"])).toBe("b2c");
		expect(offeringKindFor(["freestyle", "coder"])).toBe("both");
		expect(offeringKindFor(["boat"])).toBe("b2c");
		expect(offeringKindFor(["boat", "coder"])).toBe("both");
		expect(offeringKindFor([])).toBe("none");
	});
});

describe("startsInPlace", () => {
	it("is true for the snapshot-booted providers only", () => {
		expect(startsInPlace("freestyle")).toBe(true);
		expect(startsInPlace("boat")).toBe(true);
		expect(startsInPlace("coder")).toBe(false);
		expect(startsInPlace(undefined)).toBe(false);
	});
});

describe("billingModeFromSummary", () => {
	it("prefers the server's billingMode, else reads enabled/exempt", () => {
		expect(billingModeFromSummary(undefined)).toBeUndefined();
		expect(billingModeFromSummary(billing({ billingMode: "contract" }))).toBe("contract");
		expect(billingModeFromSummary(billing({ enabled: false }))).toBe("off");
		expect(billingModeFromSummary(billing({ exempt: true }))).toBe("contract");
		expect(billingModeFromSummary(billing({}))).toBe("self_serve");
	});
});

describe("resolveCloudOffering", () => {
	it("uses the server offering when /me carries one", () => {
		const me: CloudCpMeResponse = {
			user, organizations: [org("o1")],
			offering: offering({ providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b" }),
		};
		expect(resolveCloudOffering(me)).toMatchObject({ providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b", source: "server" });
	});

	it("uses the active org's own offering over the top-level one", () => {
		const personal = org("personal", { offering: offering({ providers: ["freestyle"], defaultProvider: "freestyle", kind: "b2c" }) });
		const team = org("team", { offering: offering({ providers: ["coder"], defaultProvider: "coder", billingMode: "contract", kind: "b2b" }) });
		const me: CloudCpMeResponse = { user, organizations: [personal, team], offering: personal.offering };
		expect(resolveCloudOffering(me)?.kind).toBe("b2b");
		expect(resolveCloudOffering(me, undefined, false, "personal")?.kind).toBe("b2c");
	});

	it("falls back to sandboxProviders and the billing summary on an older control plane", () => {
		const me: CloudCpMeResponse = { user, organizations: [org("o1")], sandboxProviders: { available: ["freestyle"], default: "coder" } };
		const pending = resolveCloudOffering(me);
		expect(pending).toMatchObject({ providers: ["freestyle"], defaultProvider: "freestyle", kind: "b2c", source: "fallback" });
		expect(pending?.billingMode).toBeUndefined();
		expect(resolveCloudOffering(me, billing({}))?.billingMode).toBe("self_serve");
		expect(resolveCloudOffering(me, billing({ exempt: true }))?.billingMode).toBe("contract");
		expect(resolveCloudOffering(me, undefined, true)?.billingMode).toBe("off");
	});

	it("reads customCoder from the server, and from the providers on an older control plane", () => {
		const generic = (customCoder?: boolean): CloudCpMeResponse => ({
			user, organizations: [org("o1")],
			offering: offering({ providers: ["coder", "freestyle"], defaultProvider: "freestyle", kind: "both", customCoder }),
		});
		expect(resolveCloudOffering(generic(false))?.customCoder).toBe(false);
		expect(resolveCloudOffering(generic(true))?.customCoder).toBe(true);
		// A control plane without the field offered Coder only to orgs with the
		// coder capability.
		expect(resolveCloudOffering(generic(undefined))?.customCoder).toBe(true);
		const legacy: CloudCpMeResponse = { user, organizations: [org("o1")], sandboxProviders: { available: ["freestyle"], default: "freestyle" } };
		expect(resolveCloudOffering(legacy)?.customCoder).toBe(false);
	});

	it("reads artifacts from the server, off for a control plane that does not say", () => {
		const me = (artifacts?: boolean): CloudCpMeResponse => ({
			user, organizations: [org("o1")],
			offering: offering({ providers: ["freestyle"], defaultProvider: "freestyle", kind: "b2c", artifacts }),
		});
		expect(resolveCloudOffering(me(true))?.artifacts).toBe(true);
		expect(resolveCloudOffering(me(false))?.artifacts).toBe(false);
		expect(resolveCloudOffering(me(undefined))?.artifacts).toBe(false);
		const legacy: CloudCpMeResponse = { user, organizations: [org("o1")], sandboxProviders: { available: ["freestyle"], default: "freestyle" } };
		expect(resolveCloudOffering(legacy)?.artifacts).toBe(false);
	});

	it("takes Cloud attachments only while the control plane sends the attachments feature, up to its limit", () => {
		const me = (features: string[], maxAttachmentBytes?: number): CloudCpMeResponse => ({
			user, organizations: [org("o1")],
			offering: offering({ providers: ["freestyle"], defaultProvider: "freestyle", kind: "b2c", features, maxAttachmentBytes }),
		});
		expect(resolveCloudOffering(me(["share", "attachments"], 26_214_400))?.maxAttachmentBytes).toBe(26_214_400);
		expect(resolveCloudOffering(me(["attachments"], 10 << 20))?.maxAttachmentBytes).toBe(10 << 20);
		// The feature without a limit is Cloud's 25 MiB, not the daemon's 50 MB.
		expect(resolveCloudOffering(me(["attachments"]))?.maxAttachmentBytes).toBe(CLOUD_MAX_ATTACHMENT_BYTES);
		expect(CLOUD_MAX_ATTACHMENT_BYTES).toBe(25 * 1024 * 1024);
		// A limit without the feature, no feature, or an older control plane: no attachments.
		expect(resolveCloudOffering(me(["share"], 26_214_400))?.maxAttachmentBytes).toBeUndefined();
		expect(resolveCloudOffering(me([]))?.maxAttachmentBytes).toBeUndefined();
		const legacy: CloudCpMeResponse = { user, organizations: [org("o1")], sandboxProviders: { available: ["freestyle"], default: "freestyle" } };
		expect(resolveCloudOffering(legacy)?.maxAttachmentBytes).toBeUndefined();
		expect(ATTACHMENTS_FEATURE).toBe("attachments");
	});

	it("reads coderWorkerWorkingFolder from the server, and as off from an older control plane", () => {
		const generic = (coderWorkerWorkingFolder?: boolean): CloudCpMeResponse => ({
			user, organizations: [org("o1")],
			offering: offering({ providers: ["coder"], defaultProvider: "coder", kind: "b2b", coderWorkerWorkingFolder }),
		});
		expect(resolveCloudOffering(generic(true))?.coderWorkerWorkingFolder).toBe(true);
		expect(resolveCloudOffering(generic(false))?.coderWorkerWorkingFolder).toBe(false);
		expect(resolveCloudOffering(generic(undefined))?.coderWorkerWorkingFolder).toBe(false);
		const legacy: CloudCpMeResponse = { user, organizations: [org("o1")], sandboxProviders: { available: ["coder"], default: "coder" } };
		expect(resolveCloudOffering(legacy)?.coderWorkerWorkingFolder).toBe(false);
	});

	it("resolves nothing before /me loads, and no cloud without providers", () => {
		expect(resolveCloudOffering(undefined)).toBeUndefined();
		expect(resolveCloudOffering({ user, organizations: [] })).toMatchObject({ providers: [], defaultProvider: "", kind: "none" });
	});
});

describe("offersProviderChoice", () => {
	it("offers a choice only for several providers the server sent", () => {
		const both = offering({ providers: ["coder", "freestyle"], defaultProvider: "coder", kind: "both" });
		expect(offersProviderChoice(resolveCloudOffering({ user, organizations: [org("o1")], offering: both }))).toBe(true);
		const single = offering({ providers: ["coder"], defaultProvider: "coder", kind: "b2b" });
		expect(offersProviderChoice(resolveCloudOffering({ user, organizations: [org("o1")], offering: single }))).toBe(false);
		// An older control plane lists several providers but ignores a project's pick.
		const legacy: CloudCpMeResponse = {
			user,
			organizations: [org("o1")],
			sandboxProviders: { available: ["nodeops", "coder"], default: "coder" },
		};
		expect(offersProviderChoice(resolveCloudOffering(legacy))).toBe(false);
		expect(offersProviderChoice(undefined)).toBe(false);
	});
});

describe("selectActiveOrganization", () => {
	it("prefers the org whose offering includes coder over an older personal org", () => {
		const personal = org("personal", { offering: offering({ kind: "b2c" }) });
		const team = org("team", { offering: offering({ kind: "both" }) });
		expect(selectActiveOrganization([personal, team])?.id).toBe("team");
	});

	it("keeps the first org otherwise", () => {
		expect(selectActiveOrganization([org("a"), org("b")])?.id).toBe("a");
		expect(selectActiveOrganization([])).toBeUndefined();
	});
});

describe("projectSandboxProvider", () => {
	it("reads the stored provider, else the org default", () => {
		expect(projectSandboxProvider({ sandboxProvider: "Coder" }, { defaultProvider: "freestyle" })).toBe("coder");
		expect(projectSandboxProvider({}, { defaultProvider: "freestyle" })).toBe("freestyle");
		expect(projectSandboxProvider(undefined, undefined)).toBe("");
	});

	it("keeps a project with Coder config on Coder whatever the org default", () => {
		expect(projectSandboxProvider({ coder: { templateId: "tpl-1" } }, { defaultProvider: "freestyle" })).toBe("coder");
		expect(projectSandboxProvider({ coder: null }, { defaultProvider: "freestyle" })).toBe("freestyle");
		expect(projectSandboxProvider({ sandboxProvider: "freestyle", coder: {} }, { defaultProvider: "coder" })).toBe("freestyle");
	});
});

describe("canManageBilling", () => {
	it("allows owners and admins only", () => {
		expect(canManageBilling({ role: "owner" })).toBe(true);
		expect(canManageBilling({ role: "admin" })).toBe(true);
		expect(canManageBilling({ role: "member" })).toBe(false);
		expect(canManageBilling(undefined)).toBe(false);
	});
});

describe("cachedCloudBillingMode", () => {
	describe.each([
		["server", "https://old", "u-1"],
		["user", "https://cp", "u-2"],
	])("same-org %s switch", (_, previousUrl, previousUser) => {
		it("ignores the previous /me offering even while the org is loading", () => {
			const client = new QueryClient();
			client.setQueryData([...cloudMeQueryKey, previousUrl, previousUser], { offering: offering({ billingMode: "contract" }) });
			client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], { offering: offering({}) });
			expect(cachedCloudBillingMode(client, "https://cp", "u-1", undefined)).toBe("self_serve");
			expect(cachedCloudBillingMode(client, "https://cp", "u-1", "o1")).toBe("self_serve");
		});

		it("waits for the new identity's billing summary on a legacy server", () => {
			const client = new QueryClient();
			client.setQueryData(cloudBillingSummaryKey(previousUrl, previousUser, "o1"), billing({ exempt: true }));
			expect(cachedCloudBillingMode(client, "https://cp", "u-1", "o1")).toBeUndefined();
			client.setQueryData(cloudBillingSummaryKey("https://cp", "u-1", "o1"), billing({}));
			expect(cachedCloudBillingMode(client, "https://cp", "u-1", "o1")).toBe("self_serve");
		});
	});

	it("prefers the active org's offering and only falls back to that identity's summary", () => {
		const client = new QueryClient();
		const mode = () => cachedCloudBillingMode(client, "https://cp", "u-1", "o1");
		client.setQueryData(cloudBillingSummaryKey("https://cp", "u-1", "o2"), billing({}));
		expect(mode()).toBeUndefined();
		expect(cachedCloudBillingMode(client, "https://cp", "u-1", undefined)).toBeUndefined();
		client.setQueryData(cloudBillingSummaryKey("https://cp", "u-1", "o1"), billing({ exempt: true }));
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], { user, organizations: [org("o2")], offering: offering({}) });
		expect(mode()).toBe("contract");
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], {
			user, organizations: [org("o2", { offering: offering({ billingMode: "off" }) }), org("o1", { offering: offering({}) })],
		});
		expect(mode()).toBe("self_serve");
	});
});

describe("paidPlanBadge", () => {
	it("shows no badge outside self-serve billing", () => {
		const paid = billing({ entitled: true, plan: "starter" });
		expect(paidPlanBadge(paid)).toBe("Starter");
		expect(paidPlanBadge({ ...paid, billingMode: "contract" })).toBeNull();
		expect(paidPlanBadge({ ...paid, exempt: true })).toBeNull();
	});
});

describe("bring-your-own compute in the offering", () => {
	it("lists the compute providers only with byo_compute in features", () => {
		const withFeature: CloudCpMeResponse = {
			user, organizations: [org("o1")],
			offering: offering({ providers: ["freestyle"], kind: "b2c", features: [BYO_COMPUTE_FEATURE], computeProviders: ["daytona", "e2b"] }),
		};
		expect(resolveCloudOffering(withFeature)?.computeProviders).toEqual(["daytona", "e2b"]);
		const withoutFeature: CloudCpMeResponse = {
			user, organizations: [org("o1")],
			offering: offering({ providers: ["freestyle"], kind: "b2c", computeProviders: ["daytona"] }),
		};
		expect(resolveCloudOffering(withoutFeature)?.computeProviders).toEqual([]);
		// An older control plane never says, so nothing is offered.
		const older: CloudCpMeResponse = { user, organizations: [org("o1")], sandboxProviders: { available: ["freestyle"], default: "freestyle" } };
		expect(resolveCloudOffering(older)?.computeProviders).toBeUndefined();
	});
});
