import type { DaemonStatus } from "../shared/daemon-status";

/** The web app runs on no computer of its own. Requests for "this computer's daemon" are answered in the page. */
export const LOCAL_DAEMON_ORIGIN = "https://this-computer.invalid";
const HEARTBEAT_MS = 15_000;

export const localDaemonStatus: DaemonStatus = { state: "ready", port: 1, pid: 1, baseUrl: LOCAL_DAEMON_ORIGIN };

const EMPTY_READS: Record<string, unknown> = {
	"/api/v1/projects": { projects: [] },
	"/api/v1/sessions": { sessions: [] },
	"/api/v1/notifications": { notifications: [] },
	"/api/v1/standalone-terminals": { terminals: [] },
	"/api/v1/conversations/search": { results: [] },
	"/api/v1/search/sessions": {
		coverage: { state: "ready", indexedDocs: 0, indexedSources: 0, pendingSources: 0, unavailableSources: 0, unsupportedSources: 0 },
		group: "message", limit: 0, offset: 0, query: "", results: [], sort: "relevance", total: 0,
	},
};

function answer(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function answerLocalDaemon(method: string, url: URL, controlPlaneUrl: string): Response {
	const { pathname } = url;
	if (method === "GET" && pathname === "/api/v1/settings") {
		return answer(200, {
			defaultSessionMode: "chat",
			chatHarnesses: [],
			client: "web",
			localEnabled: false,
			cloudEnabled: true,
			cloudControlPlaneUrl: controlPlaneUrl,
			trackerIntakeEnabled: false,
			orchestratorMode: "v2",
			notificationsRevamp: true,
		});
	}
	if (method === "GET" && Object.hasOwn(EMPTY_READS, pathname)) return answer(200, EMPTY_READS[pathname]);
	return answer(501, {
		error: "not_implemented",
		code: "WEB_APP_HAS_NO_COMPUTER",
		message: "This needs the desktop app. On the web, pick a Cloud project or one of your machines.",
	});
}

export function installLocalDaemon(controlPlaneUrl: string): void {
	const networkFetch = window.fetch.bind(window);
	window.fetch = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.startsWith(`${LOCAL_DAEMON_ORIGIN}/`)) return networkFetch(input, init);
		return answerLocalDaemon((init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(), new URL(url), controlPlaneUrl);
	};

	const NetworkEventSource = window.EventSource;
	class QuietEventSource extends EventTarget {
		readyState: number = NetworkEventSource.CONNECTING;
		readonly withCredentials = false;
		onopen: ((event: Event) => void) | null = null;
		onmessage: ((event: MessageEvent) => void) | null = null;
		onerror: ((event: Event) => void) | null = null;
		private readonly timer: ReturnType<typeof setInterval>;

		constructor(readonly url: string) {
			super();
			this.timer = setInterval(() => this.dispatchEvent(new MessageEvent("heartbeat", { data: "{}" })), HEARTBEAT_MS);
			setTimeout(() => {
				if (this.readyState === NetworkEventSource.CLOSED) return;
				this.readyState = NetworkEventSource.OPEN;
				const event = new Event("open");
				this.dispatchEvent(event);
				this.onopen?.(event);
			}, 0);
		}

		close(): void {
			clearInterval(this.timer);
			this.readyState = NetworkEventSource.CLOSED;
		}
	}

	window.EventSource = new Proxy(NetworkEventSource, {
		construct: (target, args: [string | URL, EventSourceInit?]) =>
			String(args[0]).startsWith(`${LOCAL_DAEMON_ORIGIN}/`) ? new QuietEventSource(String(args[0])) : new target(...args),
	});
}
