import { artifactContentUrl } from "./artifact-content-url";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { ArtifactRow } from "./artifacts";
import type { CloudCpArtifactShareView } from "./cloud-cp";
import type { CloudCpArtifactAccessResponse } from "./cloud-cp/types";

/** What reading an artifact's bytes needs, injected so it is testable without the bridge or a control plane. */
export type ArtifactReadDeps = {
	/** Reads a URL this renderer may read itself: a local or remote-host daemon's artifact route. */
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	/** Reads a cloud session's artifact file through the main process (aoBridge.cloudArtifact.fetch). */
	fetchCloudFile: (url: string) => Promise<Uint8Array>;
	/** Reads a shared link's file through the main process (aoBridge.cloudArtifact.fetchShared). */
	fetchSharedFile: (contentUrl: string) => Promise<Uint8Array>;
	/** The control plane's base URL, for a cloud session's file root. */
	cloudBaseUrl: string;
	createSessionArtifactAccess?: (orgId: string, sessionId: string, options?: { signal?: AbortSignal }) => Promise<CloudCpArtifactAccessResponse>;
	viewArtifactShare?: (linkId: string, options?: { signal?: AbortSignal }) => Promise<CloudCpArtifactShareView>;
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
 * through a fresh view of the link, so one no longer shared with them is
 * refused here rather than sent.
 */
export async function readArtifactAsFile(row: ArtifactRow, deps: ArtifactReadDeps): Promise<File> {
	const name = attachmentName(row);
	if (row.shared) {
		if (!deps.viewArtifactShare) throw new AoError("ARTIFACT_ATTACH_CLOUD_SIGNED_OUT", "Sign in to Cloud to add a shared artifact.");
		const view = await deps.viewArtifactShare(row.shared.linkId, { signal: deps.signal });
		const bytes = await deps.fetchSharedFile(view.contentUrl);
		return new File([bytes as BlobPart], view.name.trim() || name, { type: artifactMimeType(view.name || name, view.contentType) });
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
	const response = await deps.fetch(url, { signal: deps.signal, cache: "no-store" });
	if (!response.ok) throw new AoError("ARTIFACT_ATTACH_READ_FAILED", `Couldn't read ${name} (${response.status}).`);
	const bytes = await response.arrayBuffer();
	return new File([bytes], name, { type: artifactMimeType(name, response.headers.get("content-type")) });
}
