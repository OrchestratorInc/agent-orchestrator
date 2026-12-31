import { artifactContentCategory, type ArtifactVideoBands } from "../../shared/artifact-video";
import type { CloudShareFile, CloudSharePublishResult } from "../../shared/cloud-share";

// Closed vocabularies for the artifact publish funnel. Only these enums leave
// the machine: never a file name, path, URL, title, session name, content or
// the people a link is shared with.

/** Where an artifact session was started: the Scratchpad, a project, or AO Cloud. */
export const ARTIFACT_SESSION_SCOPES = ["standalone", "project", "cloud"] as const;

/** Why Publish asked to sign in: signed out when clicked, or a publish came back signed out. */
export const ARTIFACT_SIGN_IN_PROMPT_REASONS = ["signed_out", "session_expired"] as const;

/** Why a publish attempt failed. `refused` is the server refusing the upload: the plan's link limit, a file type not shared yet, or not the session's owner. */
export const ARTIFACT_PUBLISH_FAILURES = ["signed_out", "too_large", "upload_failed", "refused", "other"] as const;
export type ArtifactPublishFailure = (typeof ARTIFACT_PUBLISH_FAILURES)[number];

/** Why the Publish popover opened on a refusal, before any attempt: the plan's link limit, or a file type not shared yet. */
export const ARTIFACT_PUBLISH_BLOCKS = ["limit", "unsupported"] as const;

/** Where a public link was copied: the publish popover or the artifact's ⋯ menu. */
export const ARTIFACT_LINK_COPY_SURFACES = ["panel", "menu"] as const;

/** Where someone else's link was opened in the app before it was listed under Recently opened. */
export const ARTIFACT_RECENT_SOURCES = ["link", "shared_with_me"] as const;
export type ArtifactRecentSource = (typeof ARTIFACT_RECENT_SOURCES)[number];

/** Who a link is open to: only the people it is shared with, or anyone with it. */
export const ARTIFACT_LINK_ACCESSES = ["restricted", "anyone"] as const;

/** Whose artifact a Recently opened card is. */
export const ARTIFACT_RECENT_OWNERS = ["mine", "shared"] as const;

/** Why a link opened from Recently opened did not open: gone (404), or anything else. */
export const ARTIFACT_RECENT_OPEN_FAILURES = ["not_found", "error"] as const;

/** How opened links left Recently opened: one removed, or the list cleared. */
export const ARTIFACT_RECENT_REMOVE_ACTIONS = ["remove", "clear"] as const;

/** Where a published file's session runs. */
export const ARTIFACT_SESSION_LOCATIONS = ["this_computer", "another_computer", "cloud"] as const;
const SESSION_LOCATIONS = { local: "this_computer", host: "another_computer", cloud: "cloud" } as const;

type PublishResultProperties = {
	is_republish: boolean;
	reason?: ArtifactPublishFailure;
	content_category?: string;
	session_location?: (typeof ARTIFACT_SESSION_LOCATIONS)[number];
} & Partial<ArtifactVideoBands>;

/**
 * The event for a publish attempt's result: published, cancelled by the
 * person (not a failure), or failed with its category.
 */
export function publishResultEvent(
	result: CloudSharePublishResult,
	isRepublish: boolean,
	file: Pick<CloudShareFile, "path" | "source">,
): [event: string, properties: PublishResultProperties] {
	switch (result.status) {
		case "published":
			return ["ao.artifacts.published", {
				is_republish: isRepublish,
				content_category: artifactContentCategory(file.path.slice(file.path.lastIndexOf("/") + 1)),
				session_location: SESSION_LOCATIONS[file.source ?? "local"],
				...result.video,
			}];
		case "cancelled":
			return ["ao.artifacts.publish_cancelled", { is_republish: isRepublish }];
		case "signed_out":
			return ["ao.artifacts.publish_failed", { is_republish: isRepublish, reason: "signed_out" }];
		case "limit":
		case "unsupported":
		case "not_owner":
			return ["ao.artifacts.publish_failed", { is_republish: isRepublish, reason: "refused" }];
		case "error":
			return ["ao.artifacts.publish_failed", { is_republish: isRepublish, reason: result.failure ?? "other" }];
		case "changed":
			return ["ao.artifacts.publish_failed", { is_republish: isRepublish, reason: "other" }];
	}
}
