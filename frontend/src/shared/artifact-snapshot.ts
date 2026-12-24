/**
 * Cached artifact previews.
 *
 * A card's preview is rendered once in a hidden window, encoded as a small
 * WebP and kept on disk; every later card shows that image, so nothing is
 * rendered again until the file changes. The job names the artifact and the
 * theme it was rendered in, and its key is the cache's file name. Cards load
 * the image as a plain <img> from the snapshot scheme, which main serves
 * straight from the cache.
 */

/** The snapshot's size in pixels: medium resolution, 16:9 like a gallery card, sharp at 2x. */
export const ARTIFACT_SNAPSHOT_WIDTH = 640;
export const ARTIFACT_SNAPSHOT_HEIGHT = 360;
/**
 * The shapes a snapshot is rendered in, each the shape of the cards that show it, so none is
 * cropped: 16:9 for the Artifacts page's cards, 5:4 for the chat's and the Summary's tiles, whose
 * HTML page is laid out 1000 by 800, and 16:10 for Quick Details, the live preview's own 1000 by
 * 625. A page's height is its layout height when the shape needs one other than the live preview's own.
 */
export const ARTIFACT_SNAPSHOT_SIZES = {
	"16:9": { width: ARTIFACT_SNAPSHOT_WIDTH, height: ARTIFACT_SNAPSHOT_HEIGHT, pageHeight: undefined },
	"5:4": { width: 640, height: 512, pageHeight: 800 },
	"16:10": { width: 640, height: 400, pageHeight: undefined },
} as const satisfies Record<string, { width: number; height: number; pageHeight: number | undefined }>;
export type ArtifactSnapshotSize = keyof typeof ARTIFACT_SNAPSHOT_SIZES;
/** The shape of a job that names none: the Artifacts page's, whose cache files predate the others. */
export const DEFAULT_ARTIFACT_SNAPSHOT_SIZE: ArtifactSnapshotSize = "16:9";

/** The pixel size, and page height, a snapshot is rendered at. */
export function artifactSnapshotDimensions(snapshot: { size?: ArtifactSnapshotSize }) {
	return ARTIFACT_SNAPSHOT_SIZES[snapshot.size ?? DEFAULT_ARTIFACT_SNAPSHOT_SIZE];
}

function isArtifactSnapshotSize(value: unknown): value is ArtifactSnapshotSize {
	return typeof value === "string" && Object.hasOwn(ARTIFACT_SNAPSHOT_SIZES, value);
}
/** WebP quality: text stays crisp and a card's image is about 15-40 KB. */
export const ARTIFACT_SNAPSHOT_QUALITY = 0.8;
/** A snapshot that failed is not tried again for this long; a card asks again once it has passed. */
export const ARTIFACT_SNAPSHOT_RETRY_MS = 60_000;
/** Bump when the rendering or encoding changes, so older snapshots are not reused. */
export const ARTIFACT_SNAPSHOT_VERSION = 2;
/** The host id of this computer's own sessions. */
export const LOCAL_SNAPSHOT_HOST = "local";
/** The scheme main serves cached snapshots on: `ao-artifact-preview://cache/?…`. */
export const ARTIFACT_SNAPSHOT_SCHEME = "ao-artifact-preview";
const SNAPSHOT_URL_HOST = "cache";

export type ArtifactSnapshotJob = {
	sessionId: string;
	path: string;
	name: string;
	kind: string;
	updatedAt: string;
	inlineUrl?: string;
	rawUrl?: string;
	previewUrl?: string;
	sessionTitle: string;
	cloud?: { orgId: string };
	/**
	 * The host the session runs on; absent or "local" for this computer. Another host's page is read
	 * through its loopback proxy's artifact origin, the same URL a live card frames.
	 */
	hostId?: string;
	/** The resolved light or dark theme the card is shown in. */
	theme: "light" | "dark";
	/** The named color theme, empty for the default. */
	styleTheme: string;
	/** The shape the snapshot is rendered in; absent for 16:9. */
	size?: ArtifactSnapshotSize;
};

/** What names a snapshot: the file, its version, the theme and the shape. Its URLs are not part of it. */
export type ArtifactSnapshotIdentity = Pick<ArtifactSnapshotJob, "hostId" | "cloud" | "sessionId" | "path" | "updatedAt" | "theme" | "styleTheme" | "size">;

const MAX_FIELD = 4_096;

/**
 * Whether the snapshot belongs to the signed-in account rather than to this computer: a Cloud
 * session's, or one on another host, which is reached only while signed in. These are kept apart
 * and cleared on sign-out.
 */
export function isAccountBoundSnapshot(snapshot: Pick<ArtifactSnapshotIdentity, "cloud" | "hostId">): boolean {
	return Boolean(snapshot.cloud) || Boolean(snapshot.hostId && snapshot.hostId !== LOCAL_SNAPSHOT_HOST);
}
const FIELDS = ["sessionId", "path", "name", "kind", "updatedAt", "sessionTitle", "styleTheme"] as const;
const URL_FIELDS = ["inlineUrl", "rawUrl", "previewUrl"] as const;

/** The job `value` describes, or undefined when it is not a well-formed one. */
export function parseArtifactSnapshotJob(value: unknown): ArtifactSnapshotJob | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const input = value as Record<string, unknown>;
	for (const field of FIELDS) {
		if (typeof input[field] !== "string" || (input[field] as string).length > MAX_FIELD) return undefined;
	}
	for (const field of URL_FIELDS) {
		const url = input[field];
		if (url !== undefined && (typeof url !== "string" || url.length > MAX_FIELD)) return undefined;
	}
	const hostId = input.hostId;
	if (hostId !== undefined && (typeof hostId !== "string" || hostId.length > MAX_FIELD)) return undefined;
	if (!input.sessionId || !input.path || (input.theme !== "light" && input.theme !== "dark")) return undefined;
	const cloud = input.cloud;
	if (cloud !== undefined && (typeof cloud !== "object" || cloud === null || typeof (cloud as { orgId?: unknown }).orgId !== "string")) return undefined;
	const size = isArtifactSnapshotSize(input.size) ? input.size : undefined;
	if (input.size !== undefined && !size) return undefined;
	return {
		sessionId: input.sessionId as string,
		path: input.path as string,
		name: input.name as string,
		kind: input.kind as string,
		updatedAt: input.updatedAt as string,
		sessionTitle: input.sessionTitle as string,
		inlineUrl: input.inlineUrl as string | undefined,
		rawUrl: input.rawUrl as string | undefined,
		previewUrl: input.previewUrl as string | undefined,
		cloud: cloud ? { orgId: (cloud as { orgId: string }).orgId } : undefined,
		hostId: hostId || undefined,
		theme: input.theme,
		styleTheme: input.styleTheme as string,
		size: size === DEFAULT_ARTIFACT_SNAPSHOT_SIZE ? undefined : size,
	};
}

/** The file `value` names, whatever its version, or undefined when it names none. */
export function parseArtifactSnapshotFile(value: unknown): Pick<ArtifactSnapshotJob, "sessionId" | "path" | "hostId" | "cloud"> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { sessionId, path, hostId, cloud } = value as Record<string, unknown>;
	const text = (field: unknown): field is string => typeof field === "string" && field !== "" && field.length <= MAX_FIELD;
	if (!text(sessionId) || !text(path) || (hostId !== undefined && !text(hostId))) return undefined;
	const orgId = (cloud as { orgId?: unknown } | undefined)?.orgId;
	if (cloud !== undefined && !text(orgId)) return undefined;
	return { sessionId, path, hostId, cloud: text(orgId) ? { orgId } : undefined };
}

/** The URL a card loads the job's cached image from. Main answers 404 when it is not cached yet. */
export function artifactSnapshotUrl(identity: ArtifactSnapshotIdentity): string {
	const params = new URLSearchParams({ s: identity.sessionId, p: identity.path, u: identity.updatedAt, t: identity.theme, y: identity.styleTheme });
	if (identity.hostId) params.set("h", identity.hostId);
	if (identity.cloud) params.set("o", identity.cloud.orgId);
	// A 16:9 snapshot's URL names no shape, as it did before there were others.
	if (identity.size && identity.size !== DEFAULT_ARTIFACT_SNAPSHOT_SIZE) params.set("z", identity.size);
	return `${ARTIFACT_SNAPSHOT_SCHEME}://${SNAPSHOT_URL_HOST}/?${params}`;
}

/** The snapshot a URL from `artifactSnapshotUrl` names, or undefined for any other URL. */
export function parseArtifactSnapshotUrl(value: string): ArtifactSnapshotIdentity | undefined {
	if (!URL.canParse(value)) return undefined;
	const url = new URL(value);
	if (url.protocol !== `${ARTIFACT_SNAPSHOT_SCHEME}:` || url.host !== SNAPSHOT_URL_HOST) return undefined;
	const field = (name: string) => {
		const text = url.searchParams.get(name);
		return text !== null && text.length <= MAX_FIELD ? text : undefined;
	};
	const [sessionId, path, updatedAt, theme, styleTheme] = [field("s"), field("p"), field("u"), field("t"), field("y")];
	const hostId = field("h");
	const orgId = field("o");
	const sizeField = field("z");
	const size = isArtifactSnapshotSize(sizeField) ? sizeField : undefined;
	if (!sessionId || !path || updatedAt === undefined || styleTheme === undefined || (theme !== "light" && theme !== "dark")) return undefined;
	if (sizeField !== undefined && !size) return undefined;
	return {
		sessionId,
		path,
		updatedAt,
		theme,
		styleTheme,
		hostId: hostId || undefined,
		cloud: orgId !== undefined ? { orgId } : undefined,
		size: size === DEFAULT_ARTIFACT_SNAPSHOT_SIZE ? undefined : size,
	};
}
