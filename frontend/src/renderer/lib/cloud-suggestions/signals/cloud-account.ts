import type { CloudAccountSignal } from "../types";
import { defineSignal } from "./environment";

function offeringAvailable(offering: unknown): boolean | undefined {
	if (offering === null || typeof offering !== "object") return undefined;
	const providers = (offering as { providers?: unknown }).providers;
	return Array.isArray(providers) ? providers.length > 0 : undefined;
}

/** Cloud on in this app, signed in, the active org and whether its offering runs sessions. */
export const cloudAccountSignal = defineSignal({
	id: "cloudAccount",
	source: "cloud",
	freshnessMs: 0,
	read(env) {
		const account: CloudAccountSignal = { cloudEnabled: env.cloud.cloudEnabled, signedIn: env.cloud.signedIn };
		if (env.cloud.orgId) account.orgId = env.cloud.orgId;
		const available = env.cloud.signedIn ? offeringAvailable(env.cloud.offering) : undefined;
		if (available !== undefined) account.offeringAvailable = available;
		return account;
	},
});
