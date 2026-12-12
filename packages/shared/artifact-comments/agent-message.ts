// The message the desktop app sends to the artifact's session when its owner
// uses "Send to agent" on one comment thread or several (design §10). Each
// message is capped at the file-annotation limit with the same truncation
// rules: each field is whitespace-collapsed and cut with " [truncated]", and
// the whole message with "\n[truncated]". The frame (file, closing request)
// always fits; when a thread does not, its first comment and as many of the
// latest as fit are kept and the middle ones are counted instead.

import { compactText, limitMessage, MAX_FILE_ANNOTATION_MESSAGE_LENGTH } from "../files/file-annotations";
import {
	artifactCommentAnchorKind,
	artifactCommentRegionPlace,
	formatArtifactCommentTime,
	isPointRegion,
} from "./anchors";
import {
	artifactCommentAuthorLabel,
	type ArtifactComment,
	type ArtifactCommentAnchor,
	type ArtifactCommentRegion,
	type ArtifactCommentThread,
} from "./types";

export const MAX_ARTIFACT_COMMENT_MESSAGE_LENGTH = MAX_FILE_ANNOTATION_MESSAGE_LENGTH;

const MAX_PATH_LENGTH = 500;
const MAX_EXCERPT_LENGTH = 120;
const MAX_COMMENT_LENGTH = 1200;

export type ArtifactCommentMessageArtifact = {
	/** The file's path in the session, as the owner sees it. */
	path: string;
	/** The shared link version the thread is on. */
	version: number;
};

function commentLine(comment: ArtifactComment): string {
	const author = compactText(artifactCommentAuthorLabel(comment.author), 80);
	if (comment.deleted) return `- ${author}: (comment deleted)`;
	return `- ${author}: ${compactText(comment.body, MAX_COMMENT_LENGTH) || "(empty)"}`;
}

function omitted(count: number): string {
	return `- … ${count} more comment${count === 1 ? "" : "s"} omitted …`;
}

// How much of the first comment a long thread always keeps, so the latest
// comments can take the rest of the room before the first is shortened.
const MIN_FIRST_COMMENT_LENGTH = 200;
const MIN_LINE_LENGTH = 40;

const lineCost = (line: string) => line.length + 1;

/**
 * Keeps the first comment and the latest ones that fit in `budget`
 * characters. Room for the latest is reserved before the first comment is
 * shortened, and the latest is itself shortened when nothing else fits.
 */
function threadLines(comments: readonly ArtifactComment[], budget: number): string[] {
	const lines = comments.map(commentLine);
	if (lines.reduce((sum, line) => sum + lineCost(line), 0) <= budget) return lines;

	const [first, ...rest] = lines;
	if (rest.length === 0) return [compactText(first, Math.max(MIN_LINE_LENGTH, budget - 1))];

	// The latest comments that fit in `room`, newest last, and the room left.
	const latest = (room: number): { tail: string[]; left: number } => {
		const tail: string[] = [];
		for (let index = rest.length - 1; index >= 0; index -= 1) {
			if (lineCost(rest[index]) > room) break;
			room -= lineCost(rest[index]);
			tail.unshift(rest[index]);
		}
		return { tail, left: room };
	};
	// The first comment's floor is held back; the omission marker only when
	// something is actually omitted (its longest form, so the count fits).
	const roomAfterFloor = budget - Math.min(lineCost(first), MIN_FIRST_COMMENT_LENGTH + 1);
	let { tail, left } = latest(roomAfterFloor);
	if (tail.length < rest.length) ({ tail, left } = latest(roomAfterFloor - lineCost(omitted(rest.length))));
	if (tail.length === 0) {
		// Nothing fits whole: shorten the latest rather than drop it.
		const room = rest.length > 1 ? left : roomAfterFloor;
		tail = [compactText(rest[rest.length - 1], Math.max(MIN_LINE_LENGTH, room - 1))];
	}

	const skipped = rest.length - tail.length;
	const used = tail.reduce((sum, line) => sum + lineCost(line), 0) + (skipped > 0 ? lineCost(omitted(skipped)) : 0);
	const headRoom = budget - used - 1;
	const head = first.length <= headRoom ? first : compactText(first, Math.max(MIN_LINE_LENGTH, headRoom));
	return skipped > 0 ? [head, omitted(skipped), ...tail] : [head, ...tail];
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** "point near top-left of the image (x 12%, y 30%)", "region near center of the frame (x 10–40%, y 20–35%)". */
function regionWhere(region: ArtifactCommentRegion, of: string): string {
	const place = artifactCommentRegionPlace(region);
	if (isPointRegion(region)) return `point near ${place} of the ${of} (x ${percent(region.x)}, y ${percent(region.y)})`;
	return `region near ${place} of the ${of} (x ${percent(region.x)}–${percent(region.x + region.w)}, y ${percent(region.y)}–${percent(region.y + region.h)})`;
}

/**
 * The "Where:" line in plain words. An element keeps its original form, tag,
 * excerpt and selector; lines, images and videos say where in words: "lines
 * 12-14", "at 01:23", "region near top-left".
 */
export function artifactCommentWhere(anchor: ArtifactCommentAnchor): string {
	const excerpt = compactText(anchor.excerpt, MAX_EXCERPT_LENGTH);
	const quoted = excerpt ? ` "${excerpt}"` : "";
	switch (artifactCommentAnchorKind(anchor)) {
		case "lines":
			if (anchor.lines) {
				const { start, end } = anchor.lines;
				const noun = anchor.tag === "tr" ? "row" : "line";
				const which = start === end ? `${noun} ${start}` : `${noun}s ${start}-${end}`;
				return `Where: ${which}${quoted}`;
			}
			break;
		case "image":
			if (anchor.region) return `Where: ${regionWhere(anchor.region, "image")}`;
			return "Where: the image";
		case "video": {
			const at = `at ${formatArtifactCommentTime(anchor.time ?? 0)} in the video`;
			return anchor.region ? `Where: ${at}, ${regionWhere(anchor.region, "frame")}` : `Where: ${at}`;
		}
	}
	const selector = compactText(anchor.path, MAX_PATH_LENGTH);
	return `Where: <${anchor.tag}>${quoted}  [selector: ${selector}]`;
}

/** One message of a multi-thread send, with the threads it carries. */
export type ArtifactCommentThreadsMessage = { message: string; threadIds: string[] };

const BATCH_INTRO = "The owner forwarded review comments on a shared artifact they published from this session.";
const BATCH_CLOSE = "Update the file to address each thread, then tell the owner what changed. They will republish it.";

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

/** Past maxBytes in UTF-8, cut with a "\n[truncated]" suffix on a character boundary. */
function limitMessageBytes(message: string, maxBytes: number): string {
	if (byteLength(message) <= maxBytes) return message;
	const suffix = "\n[truncated]";
	let kept = "";
	let used = byteLength(suffix);
	for (const char of message) {
		used += byteLength(char);
		if (used > maxBytes) break;
		kept += char;
	}
	return `${kept.trimEnd()}${suffix}`;
}

/**
 * Several threads on one artifact, as few messages as fit the send limit
 * (usually one). Each thread keeps its own "Where:" and comments, numbered
 * across the whole send; a thread too long to share a message gets one alone.
 * With `maxBytes` (a terminal session's limit), every message also fits it in
 * UTF-8, a long thread's comments shortened by the same rules.
 */
export function formatArtifactCommentThreadsMessages(
	threads: readonly ArtifactCommentThread[],
	artifact: ArtifactCommentMessageArtifact,
	{ maxBytes }: { maxBytes?: number } = {},
): ArtifactCommentThreadsMessage[] {
	if (threads.length === 0) return [];
	const path = compactText(artifact.path, MAX_PATH_LENGTH);
	const head = [BATCH_INTRO, "", `File: ${path}  (shared link version ${artifact.version})`];
	const tail = ["", BATCH_CLOSE];
	const frameLength = [...head, ...tail].reduce((sum, line) => sum + lineCost(line), 0);
	const frameBytes = [...head, ...tail].reduce((sum, line) => sum + byteLength(line) + 1, 0);
	const bytesOf = (lines: readonly string[]) => lines.reduce((sum, line) => sum + byteLength(line) + 1, 0);
	const blocks = threads.map((thread, index) => {
		const top = ["", `${index + 1}. ${artifactCommentWhere(thread.anchor)}`];
		let budget = MAX_ARTIFACT_COMMENT_MESSAGE_LENGTH - frameLength - top.reduce((sum, line) => sum + lineCost(line), 0);
		let lines = [...top, ...threadLines(thread.comments, budget)];
		// Wide characters take up to 4 bytes each: shorten the comments until the block fits alone.
		for (let tries = 0; maxBytes !== undefined && tries < 12 && frameBytes + bytesOf(lines) > maxBytes && budget > MIN_LINE_LENGTH; tries += 1) {
			budget = Math.max(MIN_LINE_LENGTH, Math.floor(budget * (maxBytes - frameBytes) / (frameBytes + bytesOf(lines)) * 0.95));
			lines = [...top, ...threadLines(thread.comments, budget)];
		}
		return { id: thread.id, lines, length: lines.reduce((sum, line) => sum + lineCost(line), 0), bytes: bytesOf(lines) };
	});
	const messages: ArtifactCommentThreadsMessage[] = [];
	let lines: string[] = [];
	let ids: string[] = [];
	let length = frameLength;
	let bytes = frameBytes;
	const flush = () => {
		if (ids.length === 0) return;
		const message = limitMessage([...head, ...lines, ...tail].join("\n"), MAX_ARTIFACT_COMMENT_MESSAGE_LENGTH);
		messages.push({ message: maxBytes === undefined ? message : limitMessageBytes(message, maxBytes), threadIds: ids });
		lines = [];
		ids = [];
		length = frameLength;
		bytes = frameBytes;
	};
	for (const block of blocks) {
		const over = length + block.length > MAX_ARTIFACT_COMMENT_MESSAGE_LENGTH || (maxBytes !== undefined && bytes + block.bytes > maxBytes);
		if (ids.length > 0 && over) flush();
		lines.push(...block.lines);
		ids.push(block.id);
		length += block.length;
		bytes += block.bytes;
	}
	flush();
	return messages;
}
