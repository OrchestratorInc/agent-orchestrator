import { hashKey, type InvalidateQueryFilters, type QueryClient } from "@tanstack/react-query";
import { eventStreamBaseUrl, getApiBaseUrl, hasTrustedApiBaseUrl, subscribeApiBaseUrl } from "./api-client";
import { baseUrlForHost, subscribeConnectedHosts } from "./host-clients";
import { cloudHostOrg, sessionUiKey } from "./hosts";
import { probeRemoteSse } from "./remote-sse-probe";
import { computeSseRetryDelayMs } from "./sse-backoff";

const INVALIDATE_DEBOUNCE_MS = 150;
const EVENTSOURCE_CLOSED = 2;
const MANIFEST_GAP_MS = 10_000;
// The commit selection is not here: its key (the SHAs, a view's fenced tip and base, or
// the manifest version) names content that never changes.
const CONTENT_QUERY_NAMES = ["session-workspace-history", "session-workspace-branches", "session-workspace-file", "session-workspace-file-revision", "session-workspace-diffs", "files-review-end-of-file", "files-preview-end-of-file"] as const;
const INVENTORY_QUERY_NAMES = ["workspace-file-paths", "session-workspace-files", "session-workspace-search", "session-workspace-tree"] as const;
const ALL_QUERY_NAMES = [...CONTENT_QUERY_NAMES, ...INVENTORY_QUERY_NAMES] as const;

export type WorkspaceFileConnectionState = "connecting" | "connected" | "degraded";
type ConnectionPhase = "idle" | "connecting" | "open" | "waiting";

type WorkspaceStream = {
	refs: number;
	disposed: boolean;
	phase: ConnectionPhase;
	generation: number;
	failures: number;
	/**
	 * Scheduled rebuilds since the last successful open. Distinct from
	 * `failures`, which also counts the browser's own non-terminal retries and
	 * so would inflate the backoff exponent past what we actually retried.
	 */
	retries: number;
	lastVersion?: string;
	source?: EventSource;
	poll?: ReturnType<typeof setInterval>;
	stopRemote?: () => void;
	sourceBaseUrl?: string;
	debounce?: ReturnType<typeof setTimeout>;
	pendingInvalidations: Set<string>;
	retry?: ReturnType<typeof setTimeout>;
	disconnectBaseUrl: () => void;
	ensureConnected: () => void;
	dispose: () => void;
};

const streams = new Map<string, WorkspaceStream>();
const connectionStates = new Map<string, WorkspaceFileConnectionState>();
const connectionStateListeners = new Map<string, Set<() => void>>();

export function getWorkspaceFileConnectionState(sessionId: string, hostId?: string): WorkspaceFileConnectionState {
	return connectionStates.get(sessionUiKey(sessionId, hostId)) ?? "connecting";
}

export function subscribeWorkspaceFileConnectionState(sessionId: string, listener: () => void, hostId?: string): () => void {
	const key = sessionUiKey(sessionId, hostId);
	let listeners = connectionStateListeners.get(key);
	if (!listeners) {
		listeners = new Set();
		connectionStateListeners.set(key, listeners);
	}
	listeners.add(listener);
	return () => {
		listeners?.delete(listener);
		if (listeners?.size === 0) connectionStateListeners.delete(key);
		if (!streams.has(key) && !connectionStateListeners.has(key)) connectionStates.delete(key);
	};
}

function setWorkspaceFileConnectionState(key: string, next: WorkspaceFileConnectionState): void {
	if (connectionStates.get(key) === next) return;
	connectionStates.set(key, next);
	connectionStateListeners.get(key)?.forEach((listener) => listener());
}

// Shares one daemon watcher between the rail and maximized copies of a Files
// view. The daemon sends only invalidation edges; Git status and visible diffs
// are then refetched through the existing typed queries.
export function subscribeWorkspaceFileChanges(sessionId: string, queryClient: QueryClient, hostId?: string): () => void {
	const key = sessionUiKey(sessionId, hostId);
	let stream = streams.get(key);
	if (!stream) {
		stream = createWorkspaceStream(sessionId, queryClient, hostId);
		streams.set(key, stream);
	}
	stream.refs += 1;

	return () => {
		const current = streams.get(key);
		if (!current) return;
		current.refs -= 1;
		if (current.refs > 0) return;
		current.dispose();
		streams.delete(key);
		if (!connectionStateListeners.has(key)) connectionStates.delete(key);
	};
}

function createWorkspaceStream(sessionId: string, queryClient: QueryClient, hostId?: string): WorkspaceStream {
	const stream = {} as WorkspaceStream;
	const key = sessionUiKey(sessionId, hostId);
	const queryPrefix = (name: string) => hostId ? [name, hostId, sessionId] : [name, sessionId];
	let annotationTimer: ReturnType<typeof setTimeout> | undefined;
	let annotationRunning = false;
	let annotationDirty = false;
	const scheduleAnnotations = () => {
		annotationDirty = true;
		if (stream.disposed || annotationTimer || annotationRunning) return;
		// Event throttle, not a quiet-period debounce: continuous writes still refresh.
		annotationTimer = setTimeout(() => {
			annotationTimer = undefined;
			annotationDirty = false;
			annotationRunning = true;
			const alreadyFetching = queryClient.isFetching({ queryKey: queryPrefix("file-annotation-source") }) > 0;
			void Promise.resolve(queryClient.invalidateQueries({ queryKey: queryPrefix("file-annotation-source") }, { cancelRefetch: false }))
				.finally(() => {
					annotationRunning = false;
					// A pre-existing request may have read the source before this event.
					annotationDirty ||= alreadyFetching;
					if (annotationDirty && !stream.disposed) scheduleAnnotations();
				});
		}, 2000);
	};
	const awaitingRead = new Set<string>();
	const refreshRemote = (queryKey: string[]) => {
		const refresh = (filters: InvalidateQueryFilters) => {
			void queryClient.invalidateQueries(filters, { cancelRefetch: false });
		};
		const inFlight = queryClient.getQueryCache().findAll({ queryKey, fetchStatus: "fetching" });
		refresh({ queryKey, predicate: (query) => query.state.fetchStatus !== "fetching" });
		for (const query of inFlight) {
			if (awaitingRead.has(query.queryHash)) continue;
			awaitingRead.add(query.queryHash);
			void Promise.allSettled([query.promise]).then(() => {
				awaitingRead.delete(query.queryHash);
				if (!stream.disposed) refresh({ queryKey: query.queryKey, exact: true });
			});
		}
	};
	const scheduleInvalidation = (names: readonly string[]) => {
		if (names.includes("session-workspace-file")) scheduleAnnotations();
		for (const name of names) stream.pendingInvalidations.add(name);
		// Bound the wait from the first event: continuous agent writes must not
		// postpone visible content refresh until the workspace becomes quiet.
		if (stream.debounce) return;
		stream.debounce = setTimeout(() => {
			stream.debounce = undefined;
			const pending = [...stream.pendingInvalidations];
			stream.pendingInvalidations.clear();
			for (const name of pending) {
				const queryKey = queryPrefix(hostId && name === "workspace-file-paths" ? "remote-workspace-file-paths" : name);
				if (hostId) refreshRemote(queryKey);
				else void queryClient.invalidateQueries({ queryKey });
			}
		}, INVALIDATE_DEBOUNCE_MS);
	};
	const invalidate = () => scheduleInvalidation(ALL_QUERY_NAMES);
	// The control plane has no change stream: the polled manifest's version is the signal.
	// An answer after a gap means the worker is back, so reads that failed meanwhile are asked again.
	const followManifest = () => {
		const manifestKey = hashKey(queryPrefix("session-workspace-files"));
		let answeredAt = 0;
		stream.lastVersion = queryClient.getQueryData<{ workspaceVersion?: string }>(queryPrefix("session-workspace-files"))?.workspaceVersion;
		return queryClient.getQueryCache().subscribe((event) => {
			if (event.type !== "updated" || event.action.type !== "success" || event.query.queryHash !== manifestKey) return;
			const version = (event.query.state.data as { workspaceVersion?: string } | undefined)?.workspaceVersion;
			const changed = stream.lastVersion !== undefined && stream.lastVersion !== version;
			stream.lastVersion = version;
			const resumed = Date.now() - answeredAt > MANIFEST_GAP_MS;
			answeredAt = Date.now();
			if (changed) scheduleInvalidation(ALL_QUERY_NAMES.filter((name) => name !== "session-workspace-files"));
			else if (resumed) for (const name of ALL_QUERY_NAMES) void queryClient.invalidateQueries({ queryKey: queryPrefix(name), predicate: (query) => query.state.status === "error" });
		});
	};
	const scheduleRetry = (generation: number) => {
		if (stream.disposed || stream.retry) return;
		stream.phase = "waiting";
		stream.retries += 1;
		const delay = computeSseRetryDelayMs(stream.retries);
		stream.retry = setTimeout(() => {
			stream.retry = undefined;
			if (stream.disposed || generation !== stream.generation) return;
			stream.phase = "idle";
			stream.ensureConnected();
		}, delay);
	};
	const resetConnection = () => {
		stream.generation += 1;
		if (stream.retry) clearTimeout(stream.retry);
		stream.retry = undefined;
		if (stream.poll !== undefined) clearInterval(stream.poll);
		stream.poll = undefined;
		stream.stopRemote?.();
		stream.stopRemote = undefined;
		stream.source?.close();
		stream.source = undefined;
		stream.sourceBaseUrl = undefined;
		stream.phase = "idle";
	};
	const handleTerminalFailure = (generation: number) => {
		if (stream.disposed || generation !== stream.generation) return;
		stream.source?.close();
		stream.source = undefined;
		stream.failures += 1;
		setWorkspaceFileConnectionState(key, stream.failures >= 3 ? "degraded" : "connecting");
		scheduleRetry(generation);
	};
	stream.refs = 0;
	stream.disposed = false;
	stream.phase = "idle";
	stream.generation = 0;
	stream.failures = 0;
	stream.retries = 0;
	stream.pendingInvalidations = new Set();
	setWorkspaceFileConnectionState(key, "connecting");
	stream.ensureConnected = () => {
		if (stream.disposed) return;
		if (hostId && !baseUrlForHost(hostId)) {
			resetConnection();
			setWorkspaceFileConnectionState(key, "degraded");
			return;
		}
		if (!hostId && !hasTrustedApiBaseUrl()) {
			resetConnection();
			setWorkspaceFileConnectionState(key, "connecting");
			return;
		}
		const baseUrl = hostId ? baseUrlForHost(hostId)! : getApiBaseUrl();
		if (stream.sourceBaseUrl && stream.sourceBaseUrl !== baseUrl) {
			resetConnection();
			stream.failures = 0;
			stream.retries = 0;
			setWorkspaceFileConnectionState(key, "connecting");
		}
		if (cloudHostOrg(hostId)) {
			if (stream.phase !== "idle") return;
			stream.sourceBaseUrl = baseUrl;
			stream.phase = "open";
			stream.stopRemote = followManifest();
			setWorkspaceFileConnectionState(key, "connected");
			return;
		}
		if (hostId) {
			if (stream.phase !== "idle") return;
			stream.sourceBaseUrl = baseUrl;
			stream.phase = "connecting";
			const generation = ++stream.generation;
			invalidate();
			stream.poll = setInterval(invalidate, 2_000);
			if (stream.failures === 0) setWorkspaceFileConnectionState(key, "connected");
			const stopPolling = () => {
				if (stream.poll !== undefined) clearInterval(stream.poll);
				stream.poll = undefined;
			};
			stream.stopRemote = probeRemoteSse(
				`${baseUrl.replace(/\/+$/, "")}/api/v1/sessions/${encodeURIComponent(sessionId)}/workspace/events`,
				["workspace_changed"],
				invalidate,
				() => {
					stopPolling();
					stream.phase = "open";
					stream.failures = 0;
					stream.retries = 0;
					setWorkspaceFileConnectionState(key, "connected");
					invalidate();
				},
				() => {
					stopPolling();
					stream.stopRemote = undefined;
					stream.failures += 1;
					setWorkspaceFileConnectionState(key, stream.failures >= 3 ? "degraded" : "connecting");
					invalidate();
					scheduleRetry(generation);
				},
			);
			return;
		}
		if (typeof EventSource === "undefined") {
			setWorkspaceFileConnectionState(key, "degraded");
			return;
		}
		if (stream.phase !== "idle") return;

		stream.sourceBaseUrl = baseUrl;
		stream.phase = "connecting";
		const generation = ++stream.generation;
		try {
			const source = new EventSource(
				`${eventStreamBaseUrl(baseUrl)}/api/v1/sessions/${encodeURIComponent(sessionId)}/workspace/events`,
			);
			stream.source = source;
			source.onopen = () => {
				if (stream.disposed || generation !== stream.generation || stream.source !== source) return;
				stream.phase = "open";
				stream.failures = 0;
				stream.retries = 0;
				setWorkspaceFileConnectionState(key, "connected");
				invalidate();
			};
			source.onerror = () => {
				if (stream.disposed || generation !== stream.generation || stream.source !== source) return;
				if (source.readyState === EVENTSOURCE_CLOSED) {
					handleTerminalFailure(generation);
					return;
				}
				stream.failures += 1;
				setWorkspaceFileConnectionState(key, stream.failures >= 3 ? "degraded" : "connecting");
			};
			source.addEventListener("workspace_changed", (event) => {
				if (stream.disposed || generation !== stream.generation || stream.source !== source) return;
				let payload: { kind?: string; workspaceVersion?: string } = {};
				try {
					payload = JSON.parse((event as MessageEvent<string>).data || "{}") as typeof payload;
				} catch {
					// Older daemons emitted an untyped invalidation edge. Preserve that
					// compatibility path instead of dropping the refresh.
				}
				// File contents and parsed diffs can change without changing the
				// metadata-derived manifest version. Never deduplicate these queries.
				scheduleInvalidation(CONTENT_QUERY_NAMES);
				if (payload.kind === "dirty") return;
				if (payload.kind === "version" && payload.workspaceVersion) {
					if (stream.lastVersion === payload.workspaceVersion) return;
					stream.lastVersion = payload.workspaceVersion;
					const cached = queryClient.getQueryData<{ workspaceVersion?: string }>(queryPrefix("session-workspace-files"));
					if (cached?.workspaceVersion === payload.workspaceVersion) return;
				}
				scheduleInvalidation(INVENTORY_QUERY_NAMES);
			});
		} catch {
			stream.source = undefined;
			handleTerminalFailure(generation);
		}
	};
	stream.disconnectBaseUrl = hostId ? subscribeConnectedHosts(stream.ensureConnected) : subscribeApiBaseUrl(stream.ensureConnected);
	stream.dispose = () => {
		stream.disposed = true;
		if (annotationTimer) clearTimeout(annotationTimer);
		if (stream.debounce) clearTimeout(stream.debounce);
		stream.pendingInvalidations.clear();
		stream.disconnectBaseUrl();
		resetConnection();
	};
	stream.ensureConnected();
	return stream;
}
