// The active organization's AO Cloud offering, resolved once so every surface
// gates on the same facts. The control plane is the source of truth (`/me`
// offering); a control plane that predates it is read through a fallback that
// derives the same shape from `/me` sandboxProviders and the `/billing` summary.
//
// Gating rules the renderer applies:
// - Coder-only UI (Coder settings page, template picker, workspace prefix)
//   appears only when the org's providers include coder.
// - Billing UI (Upgrade page, plan badge, plan prompts) appears only when the
//   billing mode is "self_serve".

import type { QueryClient } from "@tanstack/react-query";
import type {
	CloudCpBillingMode,
	CloudCpBillingSummary,
	CloudCpMeResponse,
	CloudCpOfferingKind,
	CloudCpOrganization,
} from "./cloud-cp/types";

export const CODER_PROVIDER = "coder";
export const FREESTYLE_PROVIDER = "freestyle";
export const BOAT_PROVIDER = "boat";

/**
 * Offering feature the control plane sends when only a paid plan is missing for
 * the org to connect its own Coder: the Coder settings page then says so.
 */
export const OWN_CODER_NEEDS_PLAN_FEATURE = "own-coder-needs-plan";

export function startsInPlace(provider: string | undefined): boolean {
	return provider === FREESTYLE_PROVIDER || provider === BOAT_PROVIDER;
}
/** Offering feature that lets an organization share sessions (WorkOS metadata feature=share). */
export const SHARE_FEATURE = "share";
/** Offering feature of a control plane that starts Cloud standalone agents (POST /orgs/{orgId}/standalone-agents). */
export const STANDALONE_AGENTS_FEATURE = "standalone_agents";
/** Offering feature of a control plane that offers Orchestrator V2's cloud orchestrators (POST /orgs/{orgId}/orchestrators). */
export const ORCHESTRATORS_FEATURE = "orchestrators";
/** Offering feature the control plane sends while its session attachment routes are on. */
export const ATTACHMENTS_FEATURE = "attachments";
/** Offering feature the control plane sends when a queued chat message can be edited (editQueuedMessage). */
export const QUEUED_EDIT_FEATURE = "queued-edit";
/** Offering feature the control plane sends when a queued message can be deleted without stopping a started turn (deleteQueuedMessage). */
export const QUEUED_DELETE_FEATURE = "queued-delete";
/**
 * Offering feature the control plane sends when a queued message can be steered into the
 * running turn (steerQueuedMessage), with the outcome recorded on the queued turn's events.
 */
export const QUEUED_STEER_FEATURE = "queued-steer";
/** Offering feature the control plane sends when a queued message steered into the running turn brings its files. */
export const QUEUED_STEER_ATTACHMENTS_FEATURE = "queued-steer-attachments";
/** Offering feature the control plane sends when a message can continue the turn a Stop interrupted (continuation). */
export const TURN_CONTINUE_FEATURE = "turn-continue";
export const TURN_RETRY_FEATURE = "turn-retry";
export const MESSAGE_RERUN_FEATURE = "message-rerun";
export const CHAT_COMPACT_FEATURE = "chat-compact";
/** Offering feature of a control plane that schedules cloud automations (/orgs/{orgId}/automations). */
export const AUTOMATIONS_FEATURE = "automations";
export const AUTOMATION_CALLS_FEATURE = "automations.call";
/** Offering feature of a control plane where members make API keys (/orgs/{orgId}/service-keys). */
export const SERVICE_KEYS_FEATURE = "service-keys";
/** The control plane keeps write-only secrets for Cloud sessions (AO_CLOUD_SECRETS). */
export const SECRETS_FEATURE = "secrets";
export const COMMAND_RUNS_FEATURE = "session.commandRuns";
/**
 * Offering feature of a control plane that takes createSession's nameFromPrompt
 * and titles such a session from its prompt once it starts. Only then may a
 * create send the field: an older control plane rejects it.
 */
export const NAME_FROM_PROMPT_FEATURE = "session.nameFromPrompt";
/**
 * Offering feature the control plane sends when a project whose sessions run on
 * Coder may run its orchestrator on Coder too (config.orchestratorSandboxProvider
 * "coder") instead of the instant VM it gets by default: the deployment offers
 * Coder and the Cloud VM (boat), and the org may run Coder as its own.
 */
export const ORCHESTRATOR_ON_CODER_FEATURE = "orchestrator-on-coder";
/** Offering feature of a control plane whose Coder connection takes request headers. An older one refuses a save that sends them. */
export const CODER_REQUEST_HEADERS_FEATURE = "coder-request-headers";
/**
 * Offering feature of a control plane that takes createOrchestrator's objectiveTemplate and the identity's objective
 * rules and PR watch settings. Only then may a client send them: an older control plane rejects them.
 */
export const ORCHESTRATOR_OBJECTIVES_FEATURE = "orchestrator.objectives";
/**
 * Offering feature of a control plane that lists and removes the reminders and watches a project's orchestrator set
 * up (listProjectFollowUps, cancelProjectFollowUp). Without it a client shows none of them.
 */
export const ORCHESTRATOR_FOLLOW_UPS_FEATURE = "orchestrator.follow-ups";
/** Offering feature of a control plane that passes a message on to the other Cloud orchestrators it mentions. */
export const ORCHESTRATOR_MENTIONS_FEATURE = "mentions.orchestrators";
/** Offering feature of a control plane that lists what waits for the user in an orchestrator's project (listNeedsYou). */
export const ORCHESTRATOR_NEEDS_YOU_FEATURE = "orchestrator.needs-you";
/**
 * Offering feature the control plane sends while @mentions and comment threads
 * are on for its deployment: the @ menu's people and teams, comments
 * on messages and passages, "Also send to agent", the Threads view, and the
 * mention and thread notifications. Without it none of them show.
 */
export const MENTIONS_FEATURE = "mentions";
/**
 * Offering feature the control plane sends while Cloud Desktop is on for its
 * deployment (AO_CLOUD_DESKTOP): each Cloud session's virtual Linux desktop.
 * Without it the Desktop tab doesn't show and nothing polls the desktop.
 */
export const CLOUD_DESKTOP_FEATURE = "cloud-desktop";
export const REPOSITORY_REQUESTS_FEATURE = "repository-requests";
/**
 * Offering feature the control plane sends when the org may run sessions on
 * its own compute accounts (bring-your-own compute): Settings > Compute, the
 * compute picker on a new task, a project's default compute and the session's
 * compute badge. Without it none of them show.
 */
export const BYO_COMPUTE_FEATURE = "byo_compute";
/**
 * Offering feature of a control plane that reads a session's pull request
 * details and writes comments, thread resolves, state changes and a chosen
 * merge method as the person. Without it the Cloud PR tab shows the PR's
 * status only, reads no details and offers none of those writes.
 */
export const PULL_REQUEST_ACTIONS_FEATURE = "pull-request-actions";
/**
 * Offering feature the control plane sends when its sessions can be forked:
 * Fork on a Cloud chat's turns, the session menu and the inspector's Forks.
 */
export const SESSION_FORK_FEATURE = "session-fork";
/** The largest Cloud attachment when the control plane takes files but names no limit. */
export const CLOUD_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export interface ResolvedCloudOffering {
	providers: string[];
	/** The provider a project uses when it does not pick one; "" for no cloud. */
	defaultProvider: string;
	kind: CloudCpOfferingKind;
	/** Undefined while a fallback still waits on the billing summary. */
	billingMode: CloudCpBillingMode | undefined;
	features: string[];
	/**
	 * The largest file a Cloud session takes as an attachment; undefined when
	 * the control plane takes none (no attachments feature), so no surface
	 * offers to attach.
	 */
	maxAttachmentBytes: number | undefined;
	/**
	 * The org may connect its own Coder deployment (a paid plan or the coder
	 * capability) or still has one connected, which shows the Coder settings
	 * page. An older control plane that does not send it offered Coder only to
	 * orgs with the capability, so the provider list stands in.
	 */
	customCoder: boolean;
	/** Cloud sessions keep artifact files; false for a control plane that does not say. */
	artifacts: boolean;
	/**
	 * An ao-worker Coder session checks out in the project's working folder.
	 * Off when the control plane does not say so (an older one never does):
	 * a working folder then applies only with the workspace user.
	 */
	coderWorkerWorkingFolder: boolean;
	/**
	 * The compute provider types the org may connect its own account of; sent
	 * with the byo_compute feature, empty or absent without it.
	 */
	computeProviders?: string[];
	/**
	 * The compute connection that is the org's default cloud sandbox, null for
	 * a built-in provider, undefined when the control plane cannot make a
	 * connection the default.
	 */
	defaultComputeConnectionId?: string | null;
	/** "server" when `/me` carried an offering, "fallback" when it was derived. */
	source: "server" | "fallback";
}

/** Kind from the provider list, for a control plane that does not send one. */
export function offeringKindFor(providers: readonly string[]): CloudCpOfferingKind {
	const coder = providers.includes(CODER_PROVIDER);
	const hosted = providers.includes(FREESTYLE_PROVIDER) || providers.includes(BOAT_PROVIDER);
	if (coder && hosted) return "both";
	if (coder) return "b2b";
	if (hosted) return "b2c";
	// Any other provider (docker, a local control plane) carries nothing
	// B2B-specific, so it presents like the consumer offering.
	return providers.length > 0 ? "b2c" : "none";
}

/** Billing mode from a `/billing` summary, preferring the server's own field. */
export function billingModeFromSummary(summary: CloudCpBillingSummary | undefined): CloudCpBillingMode | undefined {
	if (!summary) return undefined;
	if (summary.billingMode) return summary.billingMode;
	if (!summary.enabled) return "off";
	return summary.exempt ? "contract" : "self_serve";
}

/**
 * The organization every control-plane call is scoped to. /me lists the
 * token's WorkOS org plus any org without a WorkOS link (a personal org),
 * oldest first, and each carries its own offering. A user in both a team org
 * and a personal org gets the team org: the one whose offering includes coder
 * (kind b2b or both). Otherwise, and on a control plane without per-org
 * offerings, the first org. A control plane that reports
 * activeOrganizationId (the token's WorkOS org) decides instead.
 */
export function selectActiveOrganization<T extends Pick<CloudCpOrganization, "id" | "offering">>(
	organizations: readonly T[],
	activeOrganizationId?: string,
): T | undefined {
	const reported = activeOrganizationId ? organizations.find((org) => org.id === activeOrganizationId) : undefined;
	if (reported) return reported;
	return organizations.find((org) => org.offering?.kind === "b2b" || org.offering?.kind === "both") ?? organizations[0];
}

/**
 * Resolves the offering of the active org (`activeOrgId`, else
 * selectActiveOrganization) from `/me`: the org's own offering, else the
 * top-level one when the org is organizations[0] (which it describes). A
 * control plane that predates offerings falls back to `/me` sandboxProviders
 * plus the `/billing` summary. Returns undefined until `/me` loads.
 * `billingFailed` reads a failed `/billing` fetch as "off" so an older control
 * plane without billing still settles.
 */
export function resolveCloudOffering(
	me: CloudCpMeResponse | undefined,
	billing?: CloudCpBillingSummary,
	billingFailed = false,
	activeOrgId?: string,
): ResolvedCloudOffering | undefined {
	if (!me) return undefined;
	const organizations = me.organizations ?? [];
	const org = organizations.find((candidate) => candidate.id === activeOrgId) ?? selectActiveOrganization(organizations, me.activeOrganizationId);
	const describedByTopLevel = me.activeOrganizationId ? org?.id === me.activeOrganizationId : org === organizations[0];
	const offering = org?.offering ?? (org === undefined || describedByTopLevel ? me.offering : undefined);
	if (offering) {
		const providers = offering.providers ?? [];
		return {
			providers,
			defaultProvider: offering.defaultProvider || providers[0] || "",
			kind: offering.kind ?? offeringKindFor(providers),
			billingMode: offering.billingMode ?? billingModeFromSummary(billing) ?? (billingFailed ? "off" : undefined),
			features: offering.features ?? [],
			maxAttachmentBytes: offering.features?.includes(ATTACHMENTS_FEATURE)
				? (offering.maxAttachmentBytes && offering.maxAttachmentBytes > 0 ? offering.maxAttachmentBytes : CLOUD_MAX_ATTACHMENT_BYTES)
				: undefined,
			customCoder: offering.customCoder ?? providers.includes(CODER_PROVIDER),
			artifacts: offering.artifacts ?? false,
			coderWorkerWorkingFolder: offering.coderWorkerWorkingFolder === true,
			computeProviders: offering.features?.includes(BYO_COMPUTE_FEATURE) ? offering.computeProviders ?? [] : [],
			...(offering.defaultComputeConnectionId !== undefined ? { defaultComputeConnectionId: offering.defaultComputeConnectionId } : {}),
			source: "server",
		};
	}
	const providers = me.sandboxProviders?.available ?? [];
	const configuredDefault = me.sandboxProviders?.default ?? "";
	return {
		providers,
		// An older control plane reports the deployment default even when the org
		// is not entitled to it; only an allowed provider can be the default.
		defaultProvider: providers.includes(configuredDefault) ? configuredDefault : providers[0] ?? "",
		kind: offeringKindFor(providers),
		billingMode: billingModeFromSummary(billing) ?? (billingFailed ? "off" : undefined),
		features: [],
		maxAttachmentBytes: undefined,
		customCoder: providers.includes(CODER_PROVIDER),
		artifacts: false,
		coderWorkerWorkingFolder: false,
		source: "fallback",
	};
}

/**
 * A project picks its sandbox provider only when the org has more than one and
 * the control plane sent the offering itself. An older control plane's fallback
 * providers come from `/me` sandboxProviders, and it ignores the project's
 * stored provider, so a choice there would not take effect.
 */
export function offersProviderChoice(offering: Pick<ResolvedCloudOffering, "providers" | "source"> | undefined): boolean {
	return offering?.source === "server" && offering.providers.length > 1;
}

/** Org roles that may buy, change or reset a plan (the control plane's RequireOrgAdmin). */
export function canManageBilling(org: Pick<CloudCpOrganization, "role"> | undefined): boolean {
	return org?.role === "owner" || org?.role === "admin";
}

/**
 * The provider a project's sessions run on: the provider stored on the project
 * (config.sandboxProvider), else Coder for a project carrying Coder dev-kit
 * config (set up before projects recorded their provider), else the org's
 * default. The control plane applies the same rule when a session is created
 * without a provider.
 */
export function projectSandboxProvider(
	config: object | null | undefined,
	offering: Pick<ResolvedCloudOffering, "defaultProvider"> | undefined,
): string {
	const fields = config as { sandboxProvider?: unknown; coder?: unknown } | null | undefined;
	const stored = fields?.sandboxProvider;
	if (typeof stored === "string" && stored.trim() !== "") return stored.trim().toLowerCase();
	if (fields?.coder !== null && typeof fields?.coder === "object") return CODER_PROVIDER;
	return offering?.defaultProvider ?? "";
}

export const cloudMeQueryKey = ["cloud-me"] as const;
/** The billing summary's query key prefix; the org id follows it. */
export const cloudBillingQueryKey = ["cloud-billing"] as const;
const cloudBillingQueryPrefix = cloudBillingQueryKey;

/**
 * Whether the target organization's /me offering cached at baseUrl lists
 * feature, for code outside React (a create deciding which optional fields
 * that control plane takes). Only that control plane's /me counts: another's
 * may offer what this one rejects. With several accounts' /me cached, only
 * account's counts, or without one the latest read, so an answer left by a
 * signed-out account does not. False when nothing has loaded yet, or when
 * /me lists organizations without this one (resolveCloudOffering would answer
 * for the active one): an optional field is then left out.
 */
export function cachedCloudOffersFeature(queryClient: QueryClient, baseUrl: string, feature: string, orgId: string, account?: string): boolean {
	const queryKey = [...cloudMeQueryKey, baseUrl, ...(account === undefined ? [] : [account])];
	const [latest] = queryClient.getQueryCache().findAll({ queryKey })
		.filter((query) => query.state.data !== undefined)
		.sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
	const me = latest?.state.data as CloudCpMeResponse | undefined;
	const organizations = me?.organizations ?? [];
	if (organizations.length > 0 && !organizations.some((org) => org.id === orgId)) return false;
	return resolveCloudOffering(me, undefined, false, orgId)?.features.includes(feature) ?? false;
}

/**
 * The billing mode from the query cache, for code outside React (the plan
 * refusal handler, the settings deep link). Undefined when nothing has loaded
 * yet, which callers treat as "not self-serve" so a B2B user never lands on
 * plans.
 */
export function cachedCloudBillingMode(queryClient: QueryClient): CloudCpBillingMode | undefined {
	for (const [, me] of queryClient.getQueriesData<CloudCpMeResponse>({ queryKey: cloudMeQueryKey })) {
		const resolved = resolveCloudOffering(me);
		if (resolved?.source === "server" && resolved.billingMode) return resolved.billingMode;
	}
	for (const [, summary] of queryClient.getQueriesData<CloudCpBillingSummary>({ queryKey: cloudBillingQueryPrefix })) {
		const mode = billingModeFromSummary(summary);
		if (mode) return mode;
	}
	return undefined;
}
