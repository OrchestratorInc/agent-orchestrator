import { remoteHostOfBrowserSession } from "./browser-host/utils";
import { remoteUrl } from "./remote-request";

// Reads whether a session was started with a Temporary browser, or its project
// is always Temporary, from the session's own daemon. A failed lookup is
// retried once; if it still fails it answers false, with a warning, so the
// browser falls back to the default profile instead of blocking.

const LOOKUP_TIMEOUT_MS = 3_000;
// Right after launch the daemon may not be ready yet. Wait for it briefly
// rather than opening an always-Temporary project's session in the
// persistent profile: opening first and switching later would load the page
// with the user's saved cookies, which is what the setting rules out.
const DAEMON_READY_TIMEOUT_MS = 2_000;
const DAEMON_READY_POLL_MS = 100;
const RETRY_DELAY_MS = 250;

class LookupFailed extends Error {}

type DaemonApi = { url: string; headers?: Record<string, string> };

export type ProjectBrowserTemporaryLookupOptions = {
	daemonPort: () => number | undefined;
	hostApi?: (hostId: string) => DaemonApi | undefined;
	fetch?: typeof fetch;
	readyTimeoutMs?: number;
	readyPollMs?: number;
	retryDelayMs?: number;
	log?: (message: string) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createProjectBrowserTemporaryLookup(
	options: ProjectBrowserTemporaryLookupOptions,
): (sessionId: string) => Promise<boolean> {
	const fetchImpl = options.fetch ?? fetch;
	// A 404 is a definite answer (the daemon does not know this session or
	// project); any other failure is worth one retry.
	const getJSON = async (api: DaemonApi, path: string): Promise<unknown> => {
		let response: Response;
		try {
			response = await fetchImpl(remoteUrl(api, path).href, {
				headers: api.headers,
				redirect: "error",
				signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
			});
		} catch (error) {
			throw new LookupFailed((error as Error).message);
		}
		if (response.status === 404) return undefined;
		if (!response.ok) throw new LookupFailed(`HTTP ${response.status}`);
		try {
			return await response.json();
		} catch (error) {
			throw new LookupFailed((error as Error).message);
		}
	};
	const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
	const log = options.log ?? ((message: string) => console.warn(message));
	const readyTimeoutMs = options.readyTimeoutMs ?? DAEMON_READY_TIMEOUT_MS;
	const readyPollMs = options.readyPollMs ?? DAEMON_READY_POLL_MS;
	const daemonApi = (hostId?: string): DaemonApi | undefined => {
		if (hostId) return options.hostApi?.(hostId);
		const port = options.daemonPort();
		return port ? { url: `http://127.0.0.1:${port}` } : undefined;
	};
	const waitForApi = async (hostId?: string): Promise<DaemonApi | undefined> => {
		const deadline = Date.now() + readyTimeoutMs;
		for (;;) {
			const api = daemonApi(hostId);
			if (api || Date.now() >= deadline) return api;
			await new Promise((resolve) => setTimeout(resolve, readyPollMs));
		}
	};
	const read = async (api: DaemonApi, sessionId: string, hostId?: string): Promise<boolean> => {
		const sessionPath = hostId ? sessionId.split(":")[2] : encodeURIComponent(sessionId);
		const sessionBody = await getJSON(api, `/api/v1/sessions/${sessionPath}`);
		const session = isRecord(sessionBody) ? sessionBody.session : undefined;
		if (isRecord(session) && session.browserTemporary === true) return true;
		if (hostId) return false;
		const projectId = isRecord(session) ? session.projectId : undefined;
		if (typeof projectId !== "string" || !projectId) return false;
		const projectBody = await getJSON(api, `/api/v1/projects/${encodeURIComponent(projectId)}`);
		const project = isRecord(projectBody) ? projectBody.project : undefined;
		const config = isRecord(project) ? project.config : undefined;
		return isRecord(config) && config.browserTemporary === true;
	};
	return async (sessionId) => {
		const hostId = remoteHostOfBrowserSession(sessionId);
		const api = await waitForApi(hostId);
		if (!api) {
			log(`AO: daemon not ready; opening session ${sessionId}'s browser without its project browser setting`);
			return false;
		}
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await read(api, sessionId, hostId);
			} catch (error) {
				if (attempt >= 2) {
					log(`AO: could not read session ${sessionId}'s project browser setting (${(error as Error).message}); using the default profile`);
					return false;
				}
				await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
			}
		}
	};
}
