import type { CloudAccount } from "../shared/cloud-account";
import { AoError } from "../../../packages/shared/telemetry/ao-error";

export type GatewaySession = { account: CloudAccount | null; controlPlaneUrl: string };

export async function readGatewaySession(): Promise<GatewaySession> {
	const response = await fetch("/auth/session", { cache: "no-store" });
	if (!response.ok) throw new AoError("WEB_SESSION_UNAVAILABLE", `session request failed (${response.status})`);
	return await response.json() as GatewaySession;
}

export function startSignIn(): void {
	const returnTo = `${location.pathname}${location.search}${location.hash}`;
	location.assign(`/auth/login?return_to=${encodeURIComponent(returnTo)}`);
}

/** Every control request: JSON both ways, and an answer's own message when it is refused. */
export async function gatewayRequest<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
	const response = await fetch(path, {
		method: init.method ?? "GET",
		cache: "no-store",
		...(init.body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) }),
	});
	const body = await response.json().catch(() => null) as (T & { message?: unknown }) | null;
	if (response.ok && body) return body;
	throw new AoError("WEB_GATEWAY_REFUSED", typeof body?.message === "string" ? body.message : `Request failed (${response.status})`);
}
