import createClient from "openapi-fetch";
import type { paths } from "../../../api/schema";
import { apiErrorCode } from "../../lib/api-client";
import { baseUrlForHost, clientForHost, subscribeConnectedHosts } from "../../lib/host-clients";
import { HOST_UNREACHABLE_CODES, type HostId } from "../../lib/hosts";
import { createWebSideCloseBridge } from "../../lib/web-side-close";
import { daemonSideChatRequests, type SideChatBackend, type SideChatResult, type SideChatWatch } from "./sideChatBackend";
import { createRemoteSideChatDrafts } from "./sideChatDraftWriter";

const REOPEN_STREAM_MS = 3000;
const backends = new Map<HostId, SideChatBackend>();

/** Side chats of sessions on another machine, kept and run by that machine's daemon. */
export function remoteSideChatBackend(hostId: HostId): SideChatBackend {
	const known = backends.get(hostId);
	if (known) return known;
	const backend = createRemoteSideChatBackend(hostId);
	backends.set(hostId, backend);
	return backend;
}

async function orUnreachable<T>(request: () => Promise<SideChatResult<T>>): Promise<SideChatResult<T>> {
	try {
		const result = await request();
		return result.error && HOST_UNREACHABLE_CODES.has(apiErrorCode(result.error)) ? { unreachable: true } : result;
	} catch {
		return { unreachable: true };
	}
}

/** A change feed that opens again after the machine was away. */
function watchChanges(url: string, onChange: () => void): SideChatWatch {
	let stream: EventSource | undefined;
	let timer = 0;
	const open = () => {
		stream = new EventSource(url);
		stream.addEventListener("changed", onChange);
		stream.addEventListener("snapshot", onChange);
		stream.addEventListener("error", () => {
			if (stream?.readyState !== EventSource.CLOSED) return;
			window.clearTimeout(timer);
			timer = window.setTimeout(open, REOPEN_STREAM_MS);
		});
	};
	open();
	return {
		get live() { return stream?.readyState === EventSource.OPEN; },
		close: () => {
			window.clearTimeout(timer);
			stream?.close();
		},
	};
}

function createRemoteSideChatBackend(hostId: HostId): SideChatBackend {
	const client = () => {
		try {
			return clientForHost(hostId);
		} catch (error) {
			return createClient<paths>({ baseUrl: "http://127.0.0.1", fetch: () => Promise.reject(error) });
		}
	};
	const requests = daemonSideChatRequests(client);
	const drafts = createRemoteSideChatDrafts(hostId, client);
	// The host ID names one installation, so a new connection to it is the same daemon.
	const closes = createWebSideCloseBridge(async () => ({ apiClient: client(), getIdentity: () => hostId }), true);
	return {
		...requests,
		list: async (sessionId) => {
			const result = await orUnreachable(() => requests.list(sessionId));
			if (result.data?.sides) {
				closes.settleMissing(sessionId, result.data.sides.map((side) => side.id));
				drafts.sync(sessionId);
			}
			return result;
		},
		snapshot: (sessionId, sideId, page) => page
			? requests.snapshot(sessionId, sideId, page)
			: orUnreachable(() => requests.snapshot(sessionId, sideId, page)),
		files: { baseUrl: () => baseUrlForHost(hostId), subscribe: subscribeConnectedHosts },
		watch: (sessionId, sideId, baseUrl, onChange) => !baseUrl || typeof EventSource === "undefined" ? undefined : watchChanges(
			`${baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/side-chats/${encodeURIComponent(sideId)}/events`, onChange,
		),
		pollMs: (live) => live ? 3000 : 1000,
		quietListPollMs: 15_000,
		readDraft: async (sessionId, sideId) => {
			const { data, error, response } = await drafts.read(sessionId, sideId);
			return { data, error, response };
		},
		saveDraft: drafts.save,
		capture: async () => undefined,
		closeState: closes.getCloseState,
		onCloseStateChanged: closes.onCloseStateChanged,
		requestClose: closes.requestClose,
		onConnectionChanged: () => () => undefined,
		supports: { compact: true, retry: true, recover: true, editQueued: true },
	};
}
