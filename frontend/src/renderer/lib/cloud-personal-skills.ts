// A person's own skills, uploaded from this computer to their Cloud library.
// The bundle is bytes, so it goes through the main process's binary channel,
// as attachments do.

import { binaryRequest, uploadTimeoutMs } from "./cloud-attachments";

/** A refused upload: the HTTP status and the control plane's error code. */
export class CloudSkillUploadError extends Error {
	constructor(readonly status: number, readonly code: string, message: string) {
		super(message);
		this.name = "CloudSkillUploadError";
	}
}

function refusal(body: Uint8Array, status: number): CloudSkillUploadError {
	try {
		const parsed = JSON.parse(new TextDecoder().decode(body)) as { code?: unknown; message?: unknown; details?: { reason?: unknown } };
		const code = typeof parsed.code === "string" ? parsed.code : "";
		const message = typeof parsed.message === "string" && parsed.message !== "" ? parsed.message : `The skill upload failed (${status}).`;
		const reason = typeof parsed.details?.reason === "string" && parsed.details.reason !== "" ? parsed.details.reason : "";
		return new CloudSkillUploadError(status, code, reason ? `${message} ${reason}` : message);
	} catch {
		return new CloudSkillUploadError(status, "", `The skill upload failed (${status}).`);
	}
}

/** Where an uploaded skill comes from: this computer's sync, or added in the app. */
export type CloudSkillOrigin = { source: "laptop"; device: string } | { source: "cloud" };

/** PUT /me/skills/{folder}?source=…[&device=…], the bundle as its body. */
export async function uploadCloudPersonalSkill(
	baseUrl: string,
	folder: string,
	origin: CloudSkillOrigin,
	bundle: Uint8Array,
	sha256: string,
	signal?: AbortSignal,
	account?: string,
): Promise<void> {
	const query = new URLSearchParams(origin.source === "laptop" ? { source: "laptop", device: origin.device } : { source: "cloud" });
	const response = await binaryRequest({
		baseUrl,
		path: `/api/cloud/v1/me/skills/${encodeURIComponent(folder)}?${query}`,
		method: "PUT",
		headers: { "Content-Type": "application/gzip", "X-AO-Skill-SHA256": sha256 },
		body: bundle,
		// Main sends it only with this account's token.
		...(account ? { account } : {}),
	}, { signal, timeoutMs: uploadTimeoutMs(bundle.byteLength) });
	if (response.status !== 200) throw refusal(response.body, response.status);
}
