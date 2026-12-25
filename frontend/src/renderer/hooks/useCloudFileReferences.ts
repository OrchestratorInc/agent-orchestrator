import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { FILE_REFERENCE_RESOLVE_UNSUPPORTED, type ChatFileReference, type FileAnnotationResolution } from "../../shared/chat-file-reference";
import { cloudWorkspaceImageQueryKey } from "../components/chat/chat-image-source";
import type { CloudCpClient, CloudCpClientEvent, CloudCpFileReferenceResolveRequest } from "../lib/cloud-cp";
import { CloudCpError, joinWorkspaceRepositoryPath, splitWorkspaceRepositoryPath } from "../lib/cloud-cp";
import { useCloudSessionEventListener } from "./useCloudSessionEvents";

/** A worker that predates views (501), or a control plane without the route (404). */
function isWorkspaceViewUnsupported(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 501 || error.status === 404);
}

/** The cache key prefix of a Cloud session's chat file reference resolutions. */
export const cloudFileReferenceQueryKey = (baseUrl: string, orgId: string, sessionId: string) =>
	["file-annotation-source", "cloud", baseUrl, orgId, sessionId] as const;

/**
 * At most this many of one chat's chips resolve at once. Each resolution is a
 * worker request, and the control plane admits only a few outstanding ones
 * per session, shared with the Files review, so a chat with many chips must
 * not take them all: the others wait their turn, as a browser queues requests
 * past its per-host connection limit.
 */
export const MAX_CONCURRENT_FILE_REFERENCE_RESOLVES = 2;

/** Runs at most `max` tasks at once; the rest wait in order, and one aborted while waiting never runs. */
export function concurrencyLimit(max: number) {
	let active = 0;
	const waiting: Array<() => void> = [];
	// A finished task hands its slot to the next waiting one.
	const release = () => {
		const next = waiting.shift();
		if (next) next();
		else active -= 1;
	};
	return async <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		if (active < max) active += 1;
		else {
			await new Promise<void>((resolve, reject) => {
				const start = () => {
					signal?.removeEventListener("abort", abort);
					resolve();
				};
				const abort = () => {
					const index = waiting.indexOf(start);
					if (index >= 0) waiting.splice(index, 1);
					reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
				};
				if (signal?.aborted) return abort();
				signal?.addEventListener("abort", abort, { once: true });
				waiting.push(start);
			});
		}
		try {
			return await task();
		} finally {
			release();
		}
	};
}

/**
 * Resolves a sent chat file reference through the control plane. A sibling
 * repository's `../<repository>/<path>` names that repository. The first 501
 * (or 404) marks the route unsupported for `unsupported`, so later chips do
 * not ask again.
 */
export function resolveCloudFileReference(client: CloudCpClient, orgId: string, unsupported: { current: boolean }) {
	const limit = concurrencyLimit(MAX_CONCURRENT_FILE_REFERENCE_RESOLVES);
	return async (reference: ChatFileReference, signal?: AbortSignal): Promise<FileAnnotationResolution> => {
		if (unsupported.current) throw new AoError(FILE_REFERENCE_RESOLVE_UNSUPPORTED, FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		const target = splitWorkspaceRepositoryPath(reference.path);
		const previous = reference.previousPath ? splitWorkspaceRepositoryPath(reference.previousPath) : undefined;
		const { hostId: _hostId, ...portable } = reference;
		const body: CloudCpFileReferenceResolveRequest = {
			...portable,
			path: target.path,
			...(previous ? { previousPath: previous.path } : {}),
			...(target.repository ? { repository: target.repository } : {}),
		};
		try {
			const resolution = await limit(async () => {
				// A chip that waited its turn behind the first 501 does not ask again.
				if (unsupported.current) throw new AoError(FILE_REFERENCE_RESOLVE_UNSUPPORTED, FILE_REFERENCE_RESOLVE_UNSUPPORTED);
				try {
					return await client.resolveFileReference(orgId, reference.sessionId, body, { signal });
				} catch (error) {
					// Marked before this read hands its turn to the next chip.
					if (!signal?.aborted && isWorkspaceViewUnsupported(error)) unsupported.current = true;
					throw error;
				}
			}, signal);
			// The answer names the path inside the repository; the views address it as the reference did.
			return target.repository && resolution.path ? { ...resolution, path: joinWorkspaceRepositoryPath(target.repository, resolution.path) } : resolution;
		} catch (error) {
			// A chip that went away (or a newer read) cancelled this one.
			if (signal?.aborted) throw error;
			if (error instanceof AoError && error.code === FILE_REFERENCE_RESOLVE_UNSUPPORTED) throw error;
			if (isWorkspaceViewUnsupported(error)) {
				unsupported.current = true;
				throw new AoError(FILE_REFERENCE_RESOLVE_UNSUPPORTED, FILE_REFERENCE_RESOLVE_UNSUPPORTED);
			}
			if (error instanceof CloudCpError && error.status === 400) throw new AoError("CHAT_FILE_REFERENCE_INVALID", "CHAT_FILE_REFERENCE_INVALID");
			const code = error instanceof CloudCpError && error.code ? error.code : "FILE_REFERENCE_CHECK_FAILED";
			throw new AoError(code, code, { cause: error });
		}
	};
}

/**
 * Reads a Cloud chat's chips again when what they resolve against may have
 * changed: the workspace changed (lines may have moved), or the session's
 * worker came back (a chip of a session that was not running resolved as
 * unavailable). A read still running started before the event, so it is
 * replaced by one that starts after it.
 */
export async function invalidateCloudFileReferences(queryClient: QueryClient, baseUrl: string, orgId: string, sessionId: string, event: Pick<CloudCpClientEvent, "type"> & Partial<CloudCpClientEvent>, unsupported?: { current: boolean }): Promise<void> {
	if (event.type !== "workspace.changed" && event.type !== "worker.connected" && event.type !== "worker.ready") return;
	// A replacement worker may resolve chips the one before it refused.
	if (unsupported && event.type !== "workspace.changed") unsupported.current = false;
	await queryClient.invalidateQueries({ queryKey: cloudFileReferenceQueryKey(baseUrl, orgId, sessionId) });
	// A rewritten image draws its new bytes; one that was missing may exist now.
	// A first read still running started before the change, and an invalidation
	// would keep its answer (it has no data to refetch over), so it is cancelled first.
	if (event.type === "workspace.changed") {
		const images = cloudWorkspaceImageQueryKey(baseUrl, orgId, sessionId);
		await queryClient.cancelQueries({ queryKey: images, predicate: (query) => query.state.data === undefined && query.state.fetchStatus === "fetching" });
		await queryClient.invalidateQueries({ queryKey: images });
	}
}

const FILE_REFERENCE_EVENT_TYPES: readonly string[] = ["workspace.changed", "worker.connected", "worker.ready"];

/** Keeps a Cloud chat's chips current (invalidateCloudFileReferences). */
export function useCloudFileReferenceEvents(args: { baseUrl: string; orgId?: string; sessionId: string; enabled: boolean; unsupported?: { current: boolean } }): void {
	const queryClient = useQueryClient();
	useCloudSessionEventListener({
		baseUrl: args.baseUrl,
		orgId: args.orgId,
		sessionId: args.sessionId,
		enabled: args.enabled,
		onEvent: (event) => {
			if (args.orgId) void invalidateCloudFileReferences(queryClient, args.baseUrl, args.orgId, args.sessionId, event, args.unsupported);
		},
		types: FILE_REFERENCE_EVENT_TYPES,
		onSkip: () => {
			// A replacement worker's connect may be among the events skipped.
			if (args.unsupported) args.unsupported.current = false;
			if (args.orgId) void invalidateCloudFileReferences(queryClient, args.baseUrl, args.orgId, args.sessionId, { type: "workspace.changed" });
		},
	});
}
