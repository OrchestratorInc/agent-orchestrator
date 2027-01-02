import { AoError } from "../../../../packages/shared/telemetry/ao-error";
// Files attached to a cloud session. The control plane keeps their bytes in
// its storage and lists them on the message they ride; the worker places them
// in the sandbox before the agent reads the message. Uploads and downloads are
// bytes, so they go through the main process's binary channel, which attaches
// the AO Cloud token like every other control-plane call.

import { formatCapturedFileReferences, type ChatFileReference } from "../../shared/chat-file-reference";
import { DEFAULT_CLOUD_CP_BINARY_TIMEOUT_MS, MAX_CLOUD_CP_BINARY_TIMEOUT_MS, MAX_CLOUD_FILE_UPLOAD_TIMEOUT_MS } from "../../shared/cloud-binary";
import type { CloudCpProxyBinaryRequestInit, CloudCpProxyBinaryResponse } from "../../main/cloud-cp-proxy";
import { cloudSizeError, diskFile } from "./cloud-attachment-size";
import { aoBridge } from "./bridge";
import { CLOUD_ATTACHMENT_REFERENCE_PREFIX } from "./cloud-attachment-reference";
import { raceAbort } from "./cloud-cp/transport";
import type { ConversationContentSummary } from "../types/conversation";

/** An attachment as the control plane describes it. */
export interface CloudAttachment {
	id: string;
	fileName: string;
	contentType: string;
	size: number;
}

const SHA256_HEADER = "X-AO-Artifact-SHA256";

function sessionPath(orgId: string, sessionId: string): string {
	return `/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/attachments`;
}

function errorMessage(body: Uint8Array, status: number): string {
	try {
		const parsed = JSON.parse(new TextDecoder().decode(body)) as { message?: unknown };
		if (typeof parsed.message === "string" && parsed.message !== "") return parsed.message;
	} catch {
		// Not an error envelope; fall back to the status.
	}
	return `The attachment request failed (${status}).`;
}

/** Options for one attachment request. */
export interface CloudAttachmentRequestOptions {
	/** Cancels the request: the caller stops waiting at once and main aborts it. */
	signal?: AbortSignal;
	/** How long the request may take; main ends it after that. */
	timeoutMs?: number;
}

// Main ends a request at its timeout; this side stops waiting a little after,
// so a main process that never answers cannot hold the caller either.
const RENDERER_TIMEOUT_GRACE_MS = 15_000;
// An upload's time grows with its size, from a minute at 128 KiB/s.
const UPLOAD_BYTES_PER_SECOND = 128 * 1024;

/** How long an upload of this many bytes may take. */
export function uploadTimeoutMs(bytes: number, ceiling = MAX_CLOUD_CP_BINARY_TIMEOUT_MS): number {
	return Math.min(ceiling, 60_000 + Math.ceil(bytes / UPLOAD_BYTES_PER_SECOND) * 1000);
}

function isAbort(error: unknown): boolean {
	return error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError");
}

/**
 * One binary request through main, which the caller can cancel and which
 * cannot outlive its time. Errors read as a person would: the IPC wrapper's
 * prefix is dropped, and an unreachable control plane says so.
 */
export async function binaryRequest(
	init: Omit<CloudCpProxyBinaryRequestInit, "requestId" | "timeoutMs">,
	options: CloudAttachmentRequestOptions = {},
	file?: File,
): Promise<CloudCpProxyBinaryResponse> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_CLOUD_CP_BINARY_TIMEOUT_MS;
	const requestId = crypto.randomUUID();
	const guard = AbortSignal.timeout(timeoutMs + RENDERER_TIMEOUT_GRACE_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, guard]) : guard;
	signal.throwIfAborted();
	const cancel = () => aoBridge.cloudCp.cancelBinary(requestId);
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const request = { ...init, requestId, timeoutMs };
		return await raceAbort(file ? aoBridge.cloudCp.requestBinary(request, file) : aoBridge.cloudCp.requestBinary(request), signal);
	} catch (error) {
		if (options.signal?.aborted) throw options.signal.reason ?? error;
		if (guard.aborted || isAbort(error)) throw new AoError("CLOUD_ATTACHMENT_TIMEOUT", "Orchestrator Cloud did not answer in time. Try again.");
		const message = (error instanceof Error ? error.message : String(error))
			.replace(/^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/, "").trim();
		if (/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|network/i.test(message)) {
			throw new Error("Couldn’t reach Orchestrator Cloud. Check the connection and try again.");
		}
		throw new Error(message || "The attachment request failed.");
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

function base64Bytes(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Upload a picked file or inline bytes to a cloud session.
 * A refusal throws the control plane's own message (the file too large, the
 * session's quota, a worker that cannot take files yet, a deleted session, a
 * name it will not take).
 */
export async function uploadCloudAttachment(
	baseUrl: string,
	orgId: string,
	sessionId: string,
	file: { name: string; data: string; file?: Blob } | { name: string; bytes: Uint8Array },
	options: { signal?: AbortSignal; account?: string } = {},
): Promise<CloudAttachment> {
	const source = "file" in file ? file.file : undefined;
	const request = {
		baseUrl,
		path: `${sessionPath(orgId, sessionId)}?name=${encodeURIComponent(file.name)}`,
		method: "POST",
		account: options.account,
	};
	let response: CloudCpProxyBinaryResponse;
	if (diskFile(source)) {
		response = await binaryRequest(request, { signal: options.signal, timeoutMs: uploadTimeoutMs(source.size, MAX_CLOUD_FILE_UPLOAD_TIMEOUT_MS) }, source);
	} else {
		if (source) {
			const error = cloudSizeError(file.name, source.size, Infinity, source);
			if (error) throw new AoError("CLOUD_ATTACHMENT_TOO_LARGE", error);
		}
		const bytes = source ? new Uint8Array(await source.arrayBuffer()) : "bytes" in file ? file.bytes : base64Bytes(file.data);
		response = await binaryRequest({
			...request,
			headers: { "Content-Type": "application/octet-stream", [SHA256_HEADER]: await sha256Hex(bytes) },
			body: bytes,
		}, { signal: options.signal, timeoutMs: uploadTimeoutMs(bytes.byteLength) });
	}
	if (response.status !== 201) throw new AoError("CLOUD_ATTACHMENT_UPLOAD_FAILED", errorMessage(response.body, response.status));
	const parsed = JSON.parse(new TextDecoder().decode(response.body)) as { attachment: CloudAttachment };
	return parsed.attachment;
}

/**
 * Upload a moving session's conversation, gzipped, for the Cloud session
 * createSession then starts from it (transcriptImportId = importId).
 */
export async function uploadCloudTranscript(
	baseUrl: string,
	orgId: string,
	importId: string,
	harness: string,
	agentSessionId: string,
	gzip: Uint8Array,
): Promise<void> {
	const query = new URLSearchParams({ harness, agentSessionId });
	const response = await binaryRequest({
		baseUrl,
		path: `/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/transcript-imports/${encodeURIComponent(importId)}?${query}`,
		method: "PUT",
		headers: { "Content-Type": "application/gzip" },
		body: gzip,
	}, { timeoutMs: uploadTimeoutMs(gzip.byteLength) });
	if (response.status !== 204) throw new AoError("CLOUD_TRANSCRIPT_UPLOAD_FAILED", errorMessage(response.body, response.status));
}

/** Upload a moving conversation's sidecar folder, a gzipped tar, to its import. */
export async function uploadCloudTranscriptSidecar(baseUrl: string, orgId: string, importId: string, gzip: Uint8Array): Promise<void> {
	const response = await binaryRequest({
		baseUrl,
		path: `/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/transcript-imports/${encodeURIComponent(importId)}/sidecar`,
		method: "PUT",
		headers: { "Content-Type": "application/gzip" },
		body: gzip,
	}, { timeoutMs: uploadTimeoutMs(gzip.byteLength) });
	if (response.status !== 204) throw new AoError("CLOUD_TRANSCRIPT_SIDECAR_UPLOAD_FAILED", errorMessage(response.body, response.status));
}

/** Read an attachment's bytes as a Blob of its content type. */
export async function fetchCloudAttachment(
	baseUrl: string,
	orgId: string,
	sessionId: string,
	attachment: Pick<CloudAttachment, "id" | "contentType">,
	options: CloudAttachmentRequestOptions = {},
): Promise<Blob> {
	const response = await binaryRequest({
		baseUrl,
		path: `${sessionPath(orgId, sessionId)}/${encodeURIComponent(attachment.id)}`,
		method: "GET",
	}, options);
	if (response.status !== 200) throw new AoError("CLOUD_ATTACHMENT_READ_FAILED", errorMessage(response.body, response.status));
	return new Blob([response.body as BlobPart], { type: attachment.contentType });
}

/**
 * Have the session's worker place an attachment in its workspace, for a file
 * dropped on the terminal, and answer with its path in the sandbox.
 */
export async function placeCloudAttachment(
	baseUrl: string,
	orgId: string,
	sessionId: string,
	attachmentId: string,
	options: CloudAttachmentRequestOptions = {},
): Promise<string> {
	const response = await binaryRequest({
		baseUrl,
		path: `${sessionPath(orgId, sessionId)}/${encodeURIComponent(attachmentId)}/place`,
		method: "POST",
	}, options);
	if (response.status !== 200) throw new AoError("CLOUD_ATTACHMENT_PLACE_FAILED", errorMessage(response.body, response.status));
	const parsed = JSON.parse(new TextDecoder().decode(response.body)) as { path?: unknown };
	if (typeof parsed.path !== "string" || parsed.path === "") throw new Error("The worker did not place the attachment.");
	return parsed.path;
}

const REFERENCE_PREFIX = CLOUD_ATTACHMENT_REFERENCE_PREFIX;
const ATTACHED_FILES_HEADING = "Attached files (read these files in the workspace):";

/** The staged "path" of an uploaded cloud attachment. */
export function cloudAttachmentReference(attachment: Pick<CloudAttachment, "id" | "fileName">): string {
	return `${REFERENCE_PREFIX}${attachment.id}/${encodeURIComponent(attachment.fileName)}`;
}

/**
 * Split the composer's message into the text the person wrote and the cloud
 * attachments it lists. A message without cloud references comes back as is.
 */
export function splitCloudAttachmentReferences(message: string): { text: string; attachmentIds: string[] } {
	const headingIndex = message.lastIndexOf(ATTACHED_FILES_HEADING);
	if (headingIndex === -1) return { text: message, attachmentIds: [] };
	const lines = message.slice(headingIndex + ATTACHED_FILES_HEADING.length).split("\n").filter((line) => line.trim() !== "");
	const attachmentIds: string[] = [];
	for (const line of lines) {
		const match = /^- ao-cloud-attachment:([^/\s]+)\//.exec(line.trim());
		if (!match) return { text: message, attachmentIds: [] };
		attachmentIds.push(match[1]);
	}
	return { text: message.slice(0, headingIndex).replace(/\s+$/, ""), attachmentIds };
}

/**
 * A cloud message with its staged files taken out as attachment ids. The
 * composer lists them under "Attached files" at the end of the message it
 * was asked to send, and with text delivery appends the code captures after
 * that and hands the message over as `displayText`. So the references come
 * off the message before its captures: `text` keeps the captures for the
 * agent, `displayText` is the message as the transcript shows it, and
 * neither holds a reference. A caller that hands the captures over
 * separately gets them inlined here.
 */
export function cloudMessageAttachments(
	text: string,
	displayText: string | undefined,
	fileReferences?: readonly ChatFileReference[],
): { text: string; displayText: string; attachmentIds: string[] } {
	const { text: body, attachmentIds } = splitCloudAttachmentReferences(displayText ?? text);
	const captures = displayText !== undefined && text.startsWith(displayText)
		? text.slice(displayText.length)
		: formatCapturedFileReferences("", fileReferences);
	return { text: body + captures, displayText: body, attachmentIds };
}

/** A queued message's quotes as a steer row reads them, under excerpt.reference. */
export function steerContent(content: readonly ConversationContentSummary[] | undefined): ConversationContentSummary[] | undefined {
	if (!content?.length) return undefined;
	return content.map((block) => block.type !== "excerpt" ? block : {
		type: "excerpt", text: block.text,
		excerpt: { selectedText: block.text, reference: {
			id: block.annotationId, order: block.annotationOrder, conversationId: block.sourceConversationId,
			messageId: block.sourceMessageId, revision: block.sourceRevision, text: block.text, comment: block.comment, snapshot: block.snapshot,
		} },
	});
}
