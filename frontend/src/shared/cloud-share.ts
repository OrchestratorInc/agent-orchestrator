// Types the cloudShare IPC carries between the renderer and the main process.
// Publishing an artifact as a share link runs only in the main
// process, which holds the sign-in token. A local file is read inside the
// session's artifacts folder only and uploaded straight to storage; a remote
// host's file is downloaded from its daemon, through that host's proxy, and
// uploaded the same way; a cloud session's file is copied by the control
// plane inside its bucket. The
// renderer names a file and shows progress; it never sees the file's bytes or
// the token.
//
// There is no second, native confirmation: Publish in the app's share popover
// is the person's decision. Only the app's own window can ask. The bridge
// exists in its main frame alone, never in the frames artifacts render in,
// and agents, the ao CLI, MCP and the daemon have no route to it. Code
// running in the app's own renderer could publish without a click; that is
// the trade-off of dropping the native dialog. What is published is what the
// popover showed: publish carries the inspection's fingerprint and refuses a
// file that changed since.

/**
 * A file to share: one in a local session's artifacts folder, with source
 * "host" one in a remote host's session, or, with source "cloud", one
 * committed file of a cloud session.
 */
export interface CloudShareFile {
	/** The cloud control plane's base URL (settings.cloudControlPlaneUrl). */
	baseUrl: string;
	source?: "local" | "host" | "cloud";
	/** A cloud session's organization. */
	orgId?: string;
	/** The remote host a "host" file's session runs on. */
	hostId?: string;
	sessionId: string;
	/** The file's path in the session's artifacts, slash-separated. */
	path: string;
	/**
	 * A local or remote-host session's project; with the session and folder,
	 * it names the document a link serves. A cloud session's file is named by its
	 * organization, session and path instead.
	 */
	projectId: string;
	/**
	 * The artifact's identity, which a rename keeps: the link record follows
	 * it, so a renamed file is offered Republish on its own link.
	 */
	artifactId?: string;
	/** Update this active link instead of publishing a new document. */
	shareId?: string;
	/**
	 * The file's version as the panel showed it: a local or remote-host file's
	 * size and modification time, a cloud file's SHA-256 from its session's artifact
	 * list. Publishing refuses a file that changed since.
	 */
	fingerprint?: string;
	/**
	 * Who a new link opens for. Sent only where the control plane offers
	 * private links (CloudShareLinks.privateLinks); an active link keeps its own.
	 */
	access?: CloudShareAccess;
	/** Emails a new link is shared with as it is published. */
	emails?: string[];
}

/**
 * Who a link opens for: restricted, only its owner and the emails it is shared
 * with, signed in; anyone, everyone with the link. A control plane that
 * predates private links names none, and every link there is anyone.
 */
export type CloudShareAccess = "restricted" | "anyone";

/** One email a private link is shared with. */
export interface CloudShareGrant {
	id: string;
	email: string;
	createdAt: string;
}

/**
 * One team, or a whole workspace, a link is shared with. Only a team
 * workspace on a paid Cloud plan takes them. teamId is unset for a workspace;
 * name is empty, and memberCount 0, when the owner has left the workspace.
 */
export interface CloudShareSubjectGrant {
	id: string;
	orgId: string;
	teamId?: string;
	name: string;
	memberCount: number;
	createdAt: string;
}

/** Everyone a link is shared with: people by email, teams, and workspaces. */
export interface CloudShareGrants {
	people: CloudShareGrant[];
	teams: CloudShareSubjectGrant[];
	workspaces: CloudShareSubjectGrant[];
}

/**
 * Who to share a link with at once. teamIds and workspace name teams of, or
 * everyone in, the team workspace orgId, which either needs.
 */
export interface CloudShareInvite {
	emails?: string[];
	orgId?: string;
	teamIds?: string[];
	workspace?: boolean;
}

/** One committed file of a cloud session. */
export interface CloudSessionShareFile extends CloudShareFile {
	source: "cloud";
	orgId: string;
}

/** One file of a remote host's session. */
export interface CloudHostShareFile extends CloudShareFile {
	source: "host";
	hostId: string;
}

/**
 * One of this computer's publish records for a remote host's file, which the
 * renderer matches to the host's artifact list: a remote daemon has no copy
 * of the records, so it lists no link.
 */
export interface HostShareLink {
	hostId: string;
	sessionId: string;
	/** Set on a record kept by the artifact's ID, which follows the file through a rename. */
	artifactId?: string;
	/** Set on a record kept by the file's path. */
	path?: string;
	url: string;
	access?: CloudShareAccess;
}

/** A share link, as the control plane lists it. */
export interface CloudShareLink {
	id: string;
	/** The link's ID, the first label of its contentUrl host. */
	slug: string;
	name: string;
	contentUrl: string;
	viewerUrl?: string;
	contentType: string;
	size: number;
	sha256: string;
	createdAt: string;
	updatedAt: string;
	revokedAt?: string;
	access?: CloudShareAccess;
	/** How many emails the link is shared with. */
	grantCount?: number;
}

/** Whether a link opens only for the people it is shared with. */
export function isPrivateShare(share: Pick<CloudShareLink, "access">): boolean {
	return share.access === "restricted";
}

/**
 * The URL to give people: the viewer page. A private link's contentUrl opens
 * only with a view token the viewer gets after sign-in, so it is never shared.
 */
export function artifactShareUrl(share: Pick<CloudShareLink, "viewerUrl" | "contentUrl">): string {
	return share.viewerUrl ?? share.contentUrl;
}

/** The signed-in user's links and what their plan allows. */
export interface CloudShareLinks {
	shares: CloudShareLink[];
	/** The free plan's limit of active links. */
	limit: number;
	used: number;
	/** The user's plan has no link limit. Files have no size limit on any plan. */
	unlimited: boolean;
	/**
	 * Links may be private here: the viewer has sign-in. False on a control
	 * plane that predates private links, or whose viewer has none; links
	 * are public only there.
	 */
	privateLinks: boolean;
	/**
	 * A link can serve its page at the page's own path (entryPath), so a page
	 * can include files from outside its folder. False on a control plane
	 * that predates it.
	 */
	pageEntries?: boolean;
	/**
	 * A link serves any number of files beside its page: they are attached
	 * to a publish in batches, and a republish keeps the unchanged ones.
	 * False on a control plane that predates it, which takes 200 in one list.
	 */
	pageFileBatches?: boolean;
	/**
	 * A link serves copies of the libraries, fonts and images a page loads
	 * from known CDNs (under ~lib/), which publishing downloads and the page
	 * is rewritten to use. False on a control plane that predates it.
	 */
	pageLibraries?: boolean;
}

const UNPLAYABLE_VIDEO = /\.(avi|mkv|ogv)$/i;

/**
 * Whether a file is a video in a format browsers do not play. A share link
 * has no download, so its viewer could show nothing of one: it is never
 * published. The control plane refuses it too. .ogv is Theora, which Chrome
 * and Firefox no longer play.
 */
export function isUnplayableShareVideo(name: string): boolean {
	return UNPLAYABLE_VIDEO.test(name);
}

const STREAMING_PLAYLIST = /\.(?:m3u8|mpd)$/i;

/**
 * Whether a file is a streaming playlist (HLS or DASH), which a player such
 * as hls.js reads to fetch the video's segments. A shared page's playlist is
 * left out: its segments are video, which only the control plane's video CDN
 * serves, and only as whole files.
 */
export function isStreamingPlaylist(name: string): boolean {
	return STREAMING_PLAYLIST.test(name);
}

/**
 * What the share popover and the Publish button know about a file, read
 * without opening it: from this computer's publish record and the file's
 * metadata (a cloud file's listed SHA-256).
 */
export interface CloudShareInspection {
	name: string;
	/** Known for a local file, and for a cloud file whose list was read. */
	size?: number;
	/** A video in a format browsers do not play (see isUnplayableShareVideo). */
	unsupported: boolean;
	/** The link this file was last published to from this computer, if any. */
	shareId?: string;
	/** The file's version now: a local file's size and modification time, a cloud file's SHA-256. */
	fingerprint: string;
	/**
	 * The fingerprint the file had when it was published to shareId, when this
	 * computer recorded it. Unlike fingerprint, the link's live content is
	 * not checked: a different value means the file changed since publishing.
	 */
	publishedFingerprint?: string;
	/**
	 * An HTML page published with the files it uses: whether any of them
	 * changed, appeared or went since, though the page did not.
	 */
	pageFilesChanged?: boolean;
	/** Those files could not be read, so whether any changed is not known. */
	pageFilesUnknown?: boolean;
	/** Asked with a link's content: whether the file's bytes are the same. Unset when that cannot be told: they could not be read whole, or the link may serve a page rewritten for its libraries. */
	contentMatches?: boolean;
}

/** What a link serves, to compare a file with. */
export type PublishedContent = Pick<CloudShareLink, "size" | "sha256">;

/** linkOnly reads the link alone, without looking up whether the page's files changed. */
export type CloudShareInspectOptions = { linkOnly?: boolean; published?: PublishedContent };

/**
 * Whether two fingerprints name the same version. A local file's fingerprint
 * recorded by an older version began with a hash of its content
 * ("<hash>:<size>:<mtime>"); its size and modification time still compare.
 */
export function sameShareFingerprint(recorded: string, current: string): boolean {
	return recorded === current || (current !== "" && recorded.endsWith(`:${current}`));
}

/**
 * What publishing an HTML page did with the files it uses (images and the
 * like, by relative path), which its link serves beside it.
 */
export interface CloudSharePageFiles {
	/** How many the link serves beside the page now. */
	included: number;
	/**
	 * How many the page uses that were left out: a video the control plane
	 * does not publish or browsers cannot play, a file outside the page's
	 * folder or missing, or past the link's limit.
	 */
	skipped: number;
	/** How many of skipped are video the control plane does not publish yet. */
	videos: number;
	/**
	 * How many of skipped are on a remote host too old to include them:
	 * updating Orchestrator there includes them.
	 */
	hostOutdated?: number;
	/** The control plane predates included files: the page was published alone. */
	unsupported: boolean;
	/**
	 * The files included from outside the page's folder, by their paths in
	 * the session's artifacts: at most MAX_LISTED_PAGE_FILE_SKIPS of them, and
	 * how many in all. Absent when there are none.
	 */
	outside?: { count: number; files: string[] };
	/**
	 * The files left out, as the page names them, with why: at most
	 * MAX_LISTED_PAGE_FILE_SKIPS of them, in the page's order, so skipped may
	 * count more. Absent from a main process that predates it.
	 */
	left?: CloudSharePageFileSkip[];
	/**
	 * The page was over the size whose files are looked for, so it was
	 * published alone and none of its files were looked for.
	 */
	unscanned?: true;
	/**
	 * The libraries, fonts and images copied from CDNs into the link, which
	 * the page now loads from there: their source URLs, at most
	 * MAX_LISTED_PAGE_FILE_SKIPS of them, how many in all, and from which
	 * hosts. Absent when none were copied.
	 */
	libraries?: { count: number; hosts: string[]; files: string[] };
	/**
	 * The included videos in a codec some browsers can't play (HEVC or
	 * ProRes; see share-video-codec.ts): their paths in the session's
	 * artifacts, at most MAX_LISTED_PAGE_FILE_SKIPS of them, and how many in
	 * all. They are published, and play where the browser can. Absent when
	 * there are none, or their codec could not be read (a cloud session's).
	 */
	limitedVideos?: { count: number; files: string[] };
}

/** Why a file a shared page uses was not included. */
export type CloudSharePageFileSkipReason =
	/** A video the control plane refused: it serves none while its video CDN is off. */
	| "video"
	/** A video in a format browsers do not play (isUnplayableShareVideo). */
	| "video_format"
	/** A streaming playlist (isStreamingPlaylist), whose segments a link can't serve. */
	| "video_stream"
	/** A video over the control plane's size limit. */
	| "too_large"
	/**
	 * Outside the session's artifacts, by "..", or an absolute path; or,
	 * for a remote host's file, one the host refuses to serve.
	 */
	| "outside"
	/** Not a file in the session's artifacts. */
	| "missing"
	/** A path the share host keeps for itself, or that it cannot serve. */
	| "unservable"
	/** Past the most files a link serves, or the most a page looks up. */
	| "limit"
	/**
	 * An SVG <use> of another file's symbol: a shared page is sandboxed, so
	 * its origin is opaque and the browser never loads another file's symbol
	 * into it.
	 */
	| "svg_use"
	/**
	 * On a remote host too old to say which file a path resolves to, so it
	 * cannot be kept to the page's folder. Updating the host includes it.
	 */
	| "host_outdated"
	/**
	 * Outside the page's folder, which a control plane too old to serve a
	 * page at its own path (entryPath) cannot include. Updating it includes it.
	 */
	| "cloud_outdated"
	/** On the web, at a host that is not a known CDN: the page still loads it from there, which a shared page cannot. */
	| "library_host"
	/** From a known CDN, which could not be reached or did not serve it. */
	| "library_unreachable"
	/** From a known CDN, over the size a copied file or a page's copies may take. */
	| "library_too_large"
	/** From a known CDN, but not a script, stylesheet, font, JSON, wasm or image. */
	| "library_type"
	/** From a known CDN, but its bytes did not match the page's integrity attribute. */
	| "library_integrity"
	/** From a known CDN, past the most files a page copies. */
	| "library_limit"
	/** From a known CDN, on a page in a cloud session: not copied there yet. */
	| "cloud_session"
	/** A path a script builds, shown as "icons/…", that no file was found for. */
	| "script_path"
	/** A path a script builds whose files could not be looked up, such as on a host that stopped answering. */
	| "unchecked";

/** One file a shared page uses that was left out: the reference as the page writes it, and why. */
export interface CloudSharePageFileSkip {
	reference: string;
	reason: CloudSharePageFileSkipReason;
}

/** The largest page whose files are looked for; a larger one is shared alone, and says so. */
export const MAX_SCANNED_PAGE = 32 << 20;

/** The most left-out files a publish result names; the count says how many there were. */
export const MAX_LISTED_PAGE_FILE_SKIPS = 100;

export type CloudSharePublishResult =
	| { status: "published"; share: CloudShareLink; replaced: boolean; pageFiles?: CloudSharePageFiles }
	/** The person cancelled before the upload finished; nothing was published. */
	| { status: "cancelled" }
	/** The file changed since it was inspected; nothing was uploaded. Show this inspection instead. */
	| { status: "changed"; inspection: CloudShareInspection }
	/** Over the free plan's link limit: offer Upgrade. */
	| { status: "limit"; message: string }
	| { status: "unsupported"; message: string }
	/** A cloud session's files are shared only by the person who started the session. */
	| { status: "not_owner" }
	/**
	 * Refused for another reason, such as no free disk space or another file
	 * being shared. failure is its category for telemetry, never its message.
	 */
	| { status: "error"; message: string; failure?: "too_large" | "upload_failed" }
	| { status: "signed_out" };

/**
 * Publishing progress, sent to the window that asked to publish: preparing
 * the snapshot is the first half of totalBytes, uploading it the second.
 */
export interface CloudShareProgress {
	sessionId: string;
	path: string;
	sentBytes: number;
	totalBytes: number;
}

export const CLOUD_SHARE_PROGRESS_CHANNEL = "cloudShare:progress";

export interface PRScreenshotSelection {
	path: string;
	sha256: string;
	preview: string;
	expires: number;
	position: "Before" | "After" | "Screenshot";
}

export interface PRScreenshotApproval {
	orgId: string;
	sessionId: string;
	number: number;
	prUrl: string;
	public: true;
	images: PRScreenshotSelection[];
}
