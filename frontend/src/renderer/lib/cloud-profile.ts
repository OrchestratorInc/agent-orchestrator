// Changes to the person's own account go through the main process's binary
// channel, which can pin a request to an account: main sends it only while
// that account is still the one signed in, else answers 409 account_changed.

import { binaryRequest } from "./cloud-attachments";
import { CloudCpError, type CloudCpAccountDeletion, type CloudCpAccountDeletionPreview, type CloudCpProfile } from "./cloud-cp";

function errorFrom(body: Uint8Array, status: number, fallback: string): CloudCpError {
	let envelope: { code?: unknown; message?: unknown; details?: unknown } = {};
	try {
		envelope = JSON.parse(new TextDecoder().decode(body)) as typeof envelope;
	} catch {
		// Not an error envelope; the status says enough.
	}
	return new CloudCpError(typeof envelope.message === "string" && envelope.message !== "" ? envelope.message : `${fallback} (${status}).`, {
		status,
		code: typeof envelope.code === "string" ? envelope.code : undefined,
		details: typeof envelope.details === "object" && envelope.details !== null ? envelope.details as Record<string, unknown> : undefined,
	});
}

interface AccountRequest {
	method: string;
	path: string;
	account: string;
	contentType?: string;
	body?: Uint8Array;
	signal?: AbortSignal;
	fallback: string;
}

async function accountRequest<T>(baseUrl: string, request: AccountRequest): Promise<T> {
	const response = await binaryRequest({
		baseUrl,
		path: `/api/cloud/v1${request.path}`,
		method: request.method,
		headers: request.contentType ? { "Content-Type": request.contentType } : undefined,
		body: request.body,
		account: request.account,
	}, { signal: request.signal });
	if (response.status < 200 || response.status >= 300) throw errorFrom(response.body, response.status, request.fallback);
	return JSON.parse(new TextDecoder().decode(response.body)) as T;
}

function json(value: unknown): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

/** Upload `file` as `account`'s picture (PUT /me/profile/avatar). */
export async function uploadProfileAvatar(baseUrl: string, file: Blob, options: { account: string; signal?: AbortSignal }): Promise<CloudCpProfile> {
	return accountRequest(baseUrl, {
		method: "PUT",
		path: "/me/profile/avatar",
		account: options.account,
		contentType: file.type || "application/octet-stream",
		body: new Uint8Array(await file.arrayBuffer()),
		signal: options.signal,
		fallback: "The picture upload failed",
	});
}

/** Save `account`'s name (PATCH /me/profile); null follows the sign-in provider's name. */
export function updateProfileName(baseUrl: string, displayName: string | null, options: { account: string }): Promise<CloudCpProfile> {
	return accountRequest(baseUrl, {
		method: "PATCH",
		path: "/me/profile",
		account: options.account,
		contentType: "application/json",
		body: json({ displayName }),
		fallback: "The name was not saved",
	});
}

/** Remove `account`'s picture (DELETE /me/profile/avatar). */
export function removeProfileAvatar(baseUrl: string, options: { account: string }): Promise<CloudCpProfile> {
	return accountRequest(baseUrl, {
		method: "DELETE",
		path: "/me/profile/avatar",
		account: options.account,
		fallback: "The picture was not removed",
	});
}

/** What deleting `account` would do (GET /me/deletion), read only while it is signed in. */
export function getAccountDeletionPreview(baseUrl: string, options: { account: string; signal?: AbortSignal }): Promise<CloudCpAccountDeletionPreview> {
	return accountRequest(baseUrl, {
		method: "GET",
		path: "/me/deletion",
		account: options.account,
		signal: options.signal,
		fallback: "What deleting the account removes could not be read",
	});
}

/** Delete `account` for good (POST /me/deletion). */
export function deleteCloudAccount(baseUrl: string, confirmation: string, options: { account: string }): Promise<CloudCpAccountDeletion> {
	return accountRequest(baseUrl, {
		method: "POST",
		path: "/me/deletion",
		account: options.account,
		contentType: "application/json",
		body: json({ confirmation }),
		fallback: "The account was not deleted",
	});
}
