import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { COMPUTER_REQUESTS_PATH, computerRequestsAbsent, type ComputerRequest, type ComputerSignInLink } from "../../../../packages/shared/cloud/computer-requests";
import { cloudCpFetch } from "./cloud-cp/renderer-client";

async function call<T>(baseUrl: string, account: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
	const response = await cloudCpFetch(`${baseUrl.replace(/\/+$/, "")}${COMPUTER_REQUESTS_PATH}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { Authorization: "Bearer delegated-to-main-process", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
		body: body === undefined ? undefined : JSON.stringify(body),
		cache: "no-store",
		signal: AbortSignal.timeout(45_000),
	}, account);
	const answer = await response.json().catch(() => ({})) as T & { code?: string; message?: string; error?: { code?: string; message?: string } };
	if (!response.ok && !(path === "" && computerRequestsAbsent(response.status))) {
		const error = answer.error ?? answer;
		throw new AoError(error.code ?? "COMPUTER_REQUEST_FAILED", error.message ?? `Orchestrator Cloud answered ${response.status}.`);
	}
	return { status: response.status, body: answer };
}

/** The tasks waiting for this account, or null where AO Cloud has none to offer. */
export async function listComputerRequests(baseUrl: string, account: string): Promise<ComputerRequest[] | null> {
	const { status, body } = await call<{ requests?: ComputerRequest[] }>(baseUrl, account, "");
	return computerRequestsAbsent(status) ? null : body.requests ?? [];
}

export async function getComputerRequest(baseUrl: string, account: string, id: string): Promise<ComputerRequest> {
	return (await call<ComputerRequest>(baseUrl, account, `/${encodeURIComponent(id)}`)).body;
}

export async function answerComputerRequest(baseUrl: string, account: string, request: ComputerRequest, allow: boolean): Promise<{ told: boolean }> {
	return (await call<{ told: boolean }>(baseUrl, account, `/${encodeURIComponent(request.id)}`, { allow, digest: request.digest })).body;
}

export async function computerSignInLink(baseUrl: string, account: string, id: string): Promise<ComputerSignInLink> {
	return (await call<ComputerSignInLink>(baseUrl, account, `/${encodeURIComponent(id)}/sign-in`, {})).body;
}
