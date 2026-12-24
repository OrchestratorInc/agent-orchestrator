import { artifactContentUrl } from "./artifact-content-url";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { fetchWithIdleTimeout, MAX_READ_ARTIFACT_BYTES, readLimitedBody } from "../../shared/limited-body";
import type { ArtifactRow } from "./artifacts";
import type { CloudCpArtifactAccessResponse } from "./cloud-cp/types";

/** What reading an artifact's bytes needs, injected so it is testable without the bridge or a control plane. */
export type ArtifactReadDeps = {
	/** Reads a URL this renderer may read itself: a local or remote-host daemon's artifact route. */
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	/** Reads a cloud session's artifact file through the main process (aoBridge.cloudArtifact.fetch). */
	fetchCloudFile: (url: string) => Promise<Uint8Array>;
	/** Reads the file of a link shared with this person, by link, through the main process (aoBridge.cloudArtifact.fetchShared). */
	fetchSharedFile: (linkId: string) => Promise<{ bytes: Uint8Array; name: string; contentType: string }>;
	/** The control plane's base URL, for a cloud session's file root. */
	cloudBaseUrl: string;
	createSessionArtifactAccess?: (orgId: string, sessionId: string, options?: { signal?: AbortSignal }) => Promise<CloudCpArtifactAccessResponse>;
	signal?: AbortSignal;
};

const MIME_BY_EXTENSION: Record<string, string> = {
	html: "text/html",
	htm: "text/html",
	md: "text/markdown",
	markdown: "text/markdown",
	txt: "text/plain",
	csv: "text/csv",
	tsv: "text/tab-separated-values",
	json: "application/json",
	xml: "application/xml",
	yaml: "application/yaml",
	yml: "application/yaml",
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	zip: "application/zip",
};

/** A file type for an artifact's name, so an attached image previews as one; "" when unknown. */
export function artifactMimeType(name: string, declared?: string | null): string {
	const known = declared?.split(";")[0]?.trim().toLowerCase();
	if (known && known !== "application/octet-stream") return known;
	const extension = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
	return (extension && MIME_BY_EXTENSION[extension]) || "";
}

/** The file name an artifact attaches under: its name, never a path. */
function attachmentName(row: Pick<ArtifactRow, "name" | "path">): string {
	const name = row.name.trim() || row.path.split("/").pop() || "artifact";
	return name.split("/").pop() || name;
}

/**
 * Reads an artifact's current bytes as a File, to attach like a file picked
 * from disk. A local or remote-host session's file comes from its daemon; a
 * cloud session's through a fresh file root; a link shared with this person
 * through the main process, which views the link afresh, so one no longer
 * shared with them is refused rather than sent.
 */
export async function readArtifactAsFile(row: ArtifactRow, deps: ArtifactReadDeps): Promise<File> {
	const name = attachmentName(row);
	if (row.shared) {
		// The main process views the link afresh, so one no longer shared with this person is refused.
		const shared = await deps.fetchSharedFile(row.shared.linkId);
		const sharedName = shared.name.trim() || name;
		return new File([shared.bytes as BlobPart], sharedName, { type: artifactMimeType(sharedName, shared.contentType) });
	}
	if (row.cloud) {
		const orgId = row.cloud.orgId;
		if (!orgId || !deps.createSessionArtifactAccess || !deps.cloudBaseUrl) throw new AoError("ARTIFACT_ATTACH_CLOUD_SIGNED_OUT", "Sign in to Cloud to add this artifact.");
		const access = await deps.createSessionArtifactAccess(orgId, row.sessionId, { signal: deps.signal });
		const root = `${deps.cloudBaseUrl.replace(/\/+$/, "")}${access.filesPrefix}`;
		const url = root + row.path.split("/").map(encodeURIComponent).join("/");
		const bytes = await deps.fetchCloudFile(url);
		return new File([bytes as BlobPart], name, { type: artifactMimeType(name) });
	}
	const url = artifactContentUrl(row.sessionId, row.path, row.rawUrl, undefined, row.hostId);
	if (!url) throw new AoError("ARTIFACT_ATTACH_UNREADABLE", "This artifact can't be read.");
	const response = await fetchWithIdleTimeout(deps.fetch, url, { signal: deps.signal, cache: "no-store" });
	if (!response.ok) throw new AoError("ARTIFACT_ATTACH_READ_FAILED", `Couldn't read ${name} (${response.status}).`);
	// Read in parts and refused past the cap, so a huge file never fills the renderer's memory.
	const bytes = await readLimitedBody(response, MAX_READ_ARTIFACT_BYTES);
	return new File([bytes as BlobPart], name, { type: artifactMimeType(name, response.headers.get("content-type")) });
}
