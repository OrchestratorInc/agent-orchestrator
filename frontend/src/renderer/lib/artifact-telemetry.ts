import type { CloudSharePublishResult } from "../../shared/cloud-share";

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

/** A published video's size. The daemon's ao.artifacts.registered uses the same bands (backend/internal/domain/artifact_video_telemetry.go). */
export const ARTIFACT_VIDEO_SIZES = ["lt_10mb", "10_50mb", "50_100mb", "100_250mb", "250_500mb", "500mb_1gb", "1_2gb", "gte_2gb"] as const;
const VIDEO_SIZE_STARTS_MB = [0, 10, 50, 100, 250, 500, 1024, 2048];

function videoSize({ name, size }: { name: string; size: number }): { video_size?: (typeof ARTIFACT_VIDEO_SIZES)[number] } {
	if (!/\.(?:mp4|mov|webm|mkv|avi|m4v)$/i.test(name)) return {};
	return { video_size: ARTIFACT_VIDEO_SIZES[VIDEO_SIZE_STARTS_MB.filter((start) => size >= start * 1024 * 1024).length - 1] };
}

/**
 * The event for a publish attempt's result: published, cancelled by the
 * person (not a failure), or failed with its category.
 */
export function publishResultEvent(
	result: CloudSharePublishResult,
	isRepublish: boolean,
): [event: string, properties: { is_republish: boolean; reason?: ArtifactPublishFailure; video_size?: string }] {
	switch (result.status) {
		case "published":
			return ["ao.artifacts.published", { is_republish: isRepublish, ...videoSize(result.share) }];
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
