import type { CloudShareFile } from "../../shared/cloud-share";
import type { LocalArtifactThread } from "../stores/artifact-comments-store";
import { aoBridge } from "./bridge";

/** A file as the Publish button names it, without the control plane it is published to. */
export type PublishedFile = Omit<CloudShareFile, "baseUrl" | "shareId">;

/** When the version a local or remote file's fingerprint names was last changed, in ms. */
function changedAt(fingerprint: string): number {
	return Number(fingerprint.split(":").at(-1));
}

/** Whether `stamp` is the version `fingerprint` names; `revision` is the version `file` was listed at. */
function isVersion(stamp: string | undefined, fingerprint: string, file: PublishedFile, revision: string | undefined): boolean {
	if (!stamp) return false;
	if (file.source === "cloud") return stamp === revision && file.fingerprint === fingerprint;
	const at = changedAt(fingerprint);
	const written = Date.parse(stamp);
	// A host that sends no tag tells its files' changes to the second.
	return Math.abs(written - at) <= 1 || (file.source === "host" && at % 1000 === 0 && Math.floor(written / 1000) * 1000 === at);
}

/**
 * Whether the file shown, at `stamp`, holds what its link serves: its bytes are compared with the link's, now.
 * "unknown" when that cannot be told: a read failed, or the view may show another version than the one read.
 */
export async function shownRevision(baseUrl: string, slug: string, file: PublishedFile, stamp: string | undefined): Promise<"published" | "changed" | "unknown"> {
	try {
		const { shares } = await aoBridge.cloudShare.list(baseUrl);
		const share = shares.find((item) => item.slug === slug && !item.revokedAt);
		if (!share?.sha256) return "unknown";
		const found = await aoBridge.cloudShare.inspect({ ...file, baseUrl }, { published: { size: share.size, sha256: share.sha256 } });
		if (found.contentMatches === undefined) return "unknown";
		if (!found.contentMatches || found.pageFilesChanged) return "changed";
		if (found.pageFilesUnknown) return "unknown";
		return isVersion(stamp, found.fingerprint, file, stamp) ? "published" : "unknown";
	} catch {
		return "unknown";
	}
}

/** Which threads kept here are on the page the link serves now: those written on the version shown, when that is what it serves. */
export async function onPublishedPage(baseUrl: string, slug: string, file: PublishedFile | undefined, stamp: string | undefined): Promise<(thread: LocalArtifactThread) => boolean> {
	const published = Boolean(file && stamp) && (await shownRevision(baseUrl, slug, file!, stamp)) === "published";
	return (thread) => published && thread.stamp === stamp;
}

/**
 * Which open threads kept here go with a publish of the version `fingerprint` names: those written on it.
 * Others may quote text the published page does not have, so they wait for Move to page.
 * To send every thread along, return true.
 */
export function goesAtPublish(thread: LocalArtifactThread, fingerprint: string, file: PublishedFile, revision: string | undefined): boolean {
	return isVersion(thread.stamp, fingerprint, file, revision);
}
