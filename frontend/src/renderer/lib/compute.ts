// Bring-your-own compute in the renderer: which of the org's own compute
// connections a session can run on, how a connection's state reads, and how
// a refusal or a failure on the customer's own account is worded. The control
// plane decides all of it (contracts/cloud/openapi.yaml, Compute); these
// helpers only read its answers, so every surface words them the same way.

import type { TFunction } from "i18next";
import type { CloudCpComputeConnection, CloudCpComputeProvider, CloudCpSessionCompute } from "./cloud-cp";

/** Display names for the provider types AO knows, for a surface that has no provider list loaded. */
const PROVIDER_LABELS: Readonly<Record<string, string>> = {
	freestyle: "Freestyle",
	daytona: "Daytona",
	e2b: "E2B",
	boat: "boat.dev",
	agent37: "Agent37",
	nodeops: "NodeOps",
	coder: "Coder",
};

/** A provider's display name: the control plane's label, else AO's own, else its type. */
export function computeProviderLabel(type: string, providers?: readonly Pick<CloudCpComputeProvider, "type" | "label">[]): string {
	return providers?.find((provider) => provider.type === type)?.label || PROVIDER_LABELS[type] || type;
}

/**
 * Where a connection stands on the way to running sessions:
 * - ready: validated, and prepared when its provider needs it;
 * - unvalidated / invalid: the key has not been checked, or the provider refused it;
 * - needs_prepare / preparing / prepare_failed: validated, the account not prepared yet.
 */
export type ComputeReadiness = "ready" | "unvalidated" | "invalid" | "needs_prepare" | "preparing" | "prepare_failed";

/**
 * Whether sessions on the connection need its account prepared: the
 * connection's own answer (prepare.required), else its provider's
 * (requiresPrepare); absent either way means they do.
 */
export function computePrepareRequired(
	provider: Pick<CloudCpComputeProvider, "capabilities"> | undefined,
	connection?: Pick<CloudCpComputeConnection, "prepare">,
): boolean {
	if (typeof connection?.prepare.required === "boolean") return connection.prepare.required;
	return provider?.capabilities.requiresPrepare !== false;
}

export function computeReadiness(
	connection: Pick<CloudCpComputeConnection, "validation" | "prepare" | "usable">,
	provider?: Pick<CloudCpComputeProvider, "capabilities">,
): ComputeReadiness {
	// The control plane's own verdict, when it gives one, settles it.
	if (connection.usable === true) return "ready";
	if (connection.validation.state === "invalid") return "invalid";
	if (connection.validation.state !== "valid") return "unvalidated";
	if (connection.prepare.state === "ready") return "ready";
	if (connection.prepare.state === "running") return "preparing";
	if (connection.prepare.state === "failed") return "prepare_failed";
	return computePrepareRequired(provider, connection) ? "needs_prepare" : "ready";
}

/** Whether sessions can start on the connection now; the read-only Coder entry never counts. */
export function computeConnectionReady(
	connection: Pick<CloudCpComputeConnection, "provider" | "validation" | "prepare" | "usable" | "readOnly">,
	providers?: readonly CloudCpComputeProvider[],
): boolean {
	if (connection.readOnly) return false;
	return computeReadiness(connection, providers?.find((provider) => provider.type === connection.provider)) === "ready";
}

/** Provider error codes AO words itself; any other code shows the provider's message. */
const PROVIDER_REASONS = new Set([
	"unauthorized",
	"forbidden",
	"invalid_config",
	"not_found",
	"quota_exceeded",
	"rate_limited",
	"region_unavailable",
	"unreachable",
	"lifetime_exceeded",
	"build_failed",
	"interrupted",
]);
/** Codes the control plane sends that read the same as one AO already words. */
const REASON_ALIASES: Readonly<Record<string, string>> = {
	invalid_credentials: "unauthorized",
	permission_denied: "forbidden",
};

/**
 * A short reason for a provider's error code, to follow a colon ("quota
 * exceeded"). An unknown code shows the provider's own message, else the code.
 */
export function computeReasonText(t: TFunction, code: string | undefined, message?: string): string {
	const known = code ? REASON_ALIASES[code] ?? code : undefined;
	if (known && PROVIDER_REASONS.has(known)) return t(`compute.reason.${known}` as never);
	const trimmed = message?.trim();
	if (trimmed) return trimmed.replace(/[.\s]+$/u, "");
	return code ? code.replace(/_/g, " ") : t("compute.reason.unknown");
}

/** The status line of a connection row, in the app's language. */
export function computeStatusText(t: TFunction, connection: CloudCpComputeConnection, readiness: ComputeReadiness): string {
	switch (readiness) {
		case "ready":
			return t("settings.compute.status.ready");
		case "unvalidated":
			return t("settings.compute.status.unvalidated");
		case "invalid":
			return t("settings.compute.status.invalid", { reason: computeReasonText(t, connection.validation.errorCode, connection.validation.message) });
		case "needs_prepare":
			return t("settings.compute.status.needsPrepare");
		case "preparing":
			return typeof connection.prepare.percent === "number"
				? t("settings.compute.status.preparingPercent", { percent: connection.prepare.percent })
				: t("settings.compute.status.preparing");
		case "prepare_failed":
			return t("settings.compute.status.prepareFailed", { reason: computeReasonText(t, connection.prepare.errorCode, connection.prepare.message) });
	}
}

/** The refusals a session create answers when the org's own compute cannot run it, or credits cannot pay for it. */
export const COMPUTE_REFUSAL_CODES = new Set(["BYO_COMPUTE_DISABLED", "COMPUTE_CONNECTION_INVALID", "COMPUTE_NOT_PREPARED", "CREDITS_REQUIRED"]);

/**
 * What a CREDITS_REQUIRED refusal says, or undefined for any other code (the
 * control plane's own message words those). It is answered with Top up
 * (Settings > Billing); its `usage` (the refusal's details.usage) says what
 * the credits were for: the org's own compute (byoc), or the Orchestrator VM
 * past the plan's usage limit (overflow).
 */
export function computeRefusalText(t: TFunction, code: string | undefined, usage?: string): string | undefined {
	if (code !== "CREDITS_REQUIRED") return undefined;
	return usage === "overflow" ? t("compute.refusal.creditsOverflow") : t("compute.refusal.credits");
}

/** Whether a refusal is fixed in Settings > Compute (validate or prepare the connection). */
export function computeRefusalFixedInSettings(code: string | undefined): boolean {
	return code === "COMPUTE_CONNECTION_INVALID" || code === "COMPUTE_NOT_PREPARED";
}

/**
 * Who failed a session's start, worded for the failure card: the customer's
 * own account (provider on byo compute), the compute provider AO runs on, AO's
 * worker, or AO Cloud. Undefined when the control plane did not say.
 */
export function computeFailureText(
	t: TFunction,
	error: { failureOwner?: string; providerErrorCode?: string; message?: string } | undefined,
	compute: Pick<CloudCpSessionCompute, "kind"> | { kind: string } | undefined,
	providerLabel: string,
): { text: string; owner: "account" | "provider" | "ao" } | undefined {
	if (!error?.failureOwner) return undefined;
	const reason = computeReasonText(t, error.providerErrorCode, error.message);
	if (error.failureOwner === "provider") {
		return compute?.kind === "byo"
			? { owner: "account", text: t("compute.failure.account", { provider: providerLabel, reason }) }
			: { owner: "provider", text: t("compute.failure.provider", { reason }) };
	}
	// AO's own failure on the customer's compute says so, so nobody goes looking in their account.
	if (compute?.kind === "byo") return { owner: "ao", text: t("compute.failure.ao", { provider: providerLabel }) };
	return undefined;
}
