// A profile picture's upload is bytes, so it goes through the main process's
// binary channel, which attaches the AO Cloud token like every other
// control-plane call.

import { binaryRequest } from "./cloud-attachments";
import { CloudCpError, type CloudCpProfile } from "./cloud-cp";

function errorFrom(body: Uint8Array, status: number): CloudCpError {
	let envelope: { code?: unknown; message?: unknown; details?: unknown } = {};
	try {
		envelope = JSON.parse(new TextDecoder().decode(body)) as typeof envelope;
	} catch {
		// Not an error envelope; the status says enough.
	}
	return new CloudCpError(typeof envelope.message === "string" && envelope.message !== "" ? envelope.message : `The picture upload failed (${status}).`, {
		status,
		code: typeof envelope.code === "string" ? envelope.code : undefined,
		details: typeof envelope.details === "object" && envelope.details !== null ? envelope.details as Record<string, unknown> : undefined,
	});
}

/**
 * Upload `file` as `account`'s picture (PUT /me/profile/avatar). Main sends it
 * only while `account` is still the one signed in, else answers 409.
 */
export async function uploadProfileAvatar(baseUrl: string, file: Blob, options: { account: string; signal?: AbortSignal }): Promise<CloudCpProfile> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	const response = await binaryRequest({
		baseUrl,
		path: "/api/cloud/v1/me/profile/avatar",
		method: "PUT",
		headers: { "Content-Type": file.type || "application/octet-stream" },
		body: bytes,
		account: options.account,
	}, { signal: options.signal });
	if (response.status !== 200) throw errorFrom(response.body, response.status);
	return JSON.parse(new TextDecoder().decode(response.body)) as CloudCpProfile;
}
