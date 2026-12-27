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
	cachedCloudOffersFeature,
	canManageBilling,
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
	it("reads the /me offering, then a cached billing summary", () => {
		const client = new QueryClient();
		expect(cachedCloudBillingMode(client)).toBeUndefined();
		client.setQueryData(["cloud-billing", "o1"], billing({ exempt: true }));
		expect(cachedCloudBillingMode(client)).toBe("contract");
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], { user, organizations: [], offering: offering({ billingMode: "self_serve" }) });
		expect(cachedCloudBillingMode(client)).toBe("self_serve");
	});
});

describe("cachedCloudOffersFeature", () => {
	it("reads only the /me of the control plane asked about", () => {
		const client = new QueryClient();
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "target")).toBe(false);
		client.setQueryData([...cloudMeQueryKey, "https://other", "u-1"], { user, organizations: [], offering: offering({ features: ["session.browserPreferences"] }) });
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "target")).toBe(false);
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], { user, organizations: [], offering: offering({ features: ["session.browserPreferences"] }) });
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "target")).toBe(true);
	});
	it("uses the create's organization instead of the token's active organization", () => {
		const client = new QueryClient();
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], {
			user,
			activeOrganizationId: "active",
			organizations: [
				org("active", { offering: offering({}) }),
				org("target", { offering: offering({ features: ["session.browserPreferences"] }) }),
			],
		});
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "target")).toBe(true);
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "active")).toBe(false);
	});
	it("answers from the account asked for, or the latest /me without one", () => {
		const client = new QueryClient();
		const features = ["session.browserPreferences"];
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], { user, organizations: [], offering: offering({ features }) }, { updatedAt: 1 });
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-2"], { user, organizations: [], offering: offering({}) }, { updatedAt: 2 });
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "target")).toBe(false);
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "target", "u-1")).toBe(true);
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "target", "u-2")).toBe(false);
	});
	it("does not answer for an organization /me does not list", () => {
		const client = new QueryClient();
		client.setQueryData([...cloudMeQueryKey, "https://cp", "u-1"], {
			user,
			activeOrganizationId: "active",
			organizations: [org("active", { offering: offering({ features: ["session.browserPreferences"] }) })],
		});
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "active")).toBe(true);
		expect(cachedCloudOffersFeature(client, "https://cp", "session.browserPreferences", "unlisted")).toBe(false);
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
