import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { Duplex } from "node:stream";
import type { ActiveProxy } from "./remote-proxy";
import type { RemoteEntry } from "./remotes-store";

export type ConnectedHostView = {
	hostId: string;
	label: string;
	url: string;
	base: string;
	/** The last check went unanswered, though the live connection still carried traffic. */
	missedCheck?: true;
};

type StartProxy = (entry: RemoteEntry, onHeard: () => void) => Promise<ActiveProxy>;

/** One loopback proxy per connected host. */
export class RemoteRegistry {
	private readonly live = new Map<string, { view: ConnectedHostView; proxy: ActiveProxy; password: string; heard: { at: number } }>();
	// ponytail: one queue serializes five-host startup; split by host if connect latency becomes measurable.
	private tail: Promise<void> = Promise.resolve();
	private closing = false;
	/** Origins of the hosts' pages: one still open after its host disconnects is recognised by these. */
	private readonly renderOrigins = new Set<string>();
	private readonly artifactOrigins = new Set<string>();

	constructor(private readonly start: StartProxy) {}

	connected(entry: RemoteEntry): ConnectedHostView | undefined {
		const existing = this.live.get(entry.url);
		return existing && existing.view.hostId === entry.hostId && existing.password === entry.password ? existing.view : undefined;
	}

	heardWithin(entry: RemoteEntry, ms: number): ConnectedHostView | undefined {
		const view = this.connected(entry);
		return view && Date.now() - this.live.get(entry.url)!.heard.at < ms ? view : undefined;
	}

	private enqueue<T>(action: () => Promise<T>): Promise<T> {
		const result = this.tail.then(action, action);
		this.tail = result.then(() => undefined, () => undefined);
		return result;
	}

	connect(entry: RemoteEntry): Promise<ConnectedHostView> {
		if (this.closing) return Promise.reject(new Error("remote connections are closing"));
		return this.enqueue(async () => {
			if (!entry.hostId) throw new Error("remote host must be paired again to record its identity");
			const existing = this.connected(entry);
			if (existing) {
				this.live.get(entry.url)!.heard.at = Date.now();
				return Object.assign(existing, { label: entry.label });
			}
			for (const [url, connected] of this.live) {
				if (url !== entry.url && connected.view.hostId !== entry.hostId) continue;
				this.live.delete(url);
				await connected.proxy.close();
			}
			const heard = { at: Date.now() };
			const proxy = await this.start(entry, () => { heard.at = Date.now(); });
			const view = { hostId: entry.hostId, label: entry.label, url: entry.url, base: proxy.base };
			this.live.set(entry.url, { view, proxy, password: entry.password, heard });
			return view;
		});
	}

	/** The connected host's API base on its loopback proxy, or undefined while it is not connected. */
	apiBase(hostId: string): string | undefined {
		return [...this.live.values()].find(({ view }) => view.hostId === hostId)?.view.base;
	}

	/** Every connected host's API base on its loopback proxy. */
	apiBases(): string[] {
		return [...this.live.values()].map(({ view }) => view.base);
	}

	previewUrl(hostId: string, sessionId: string, sourceUrl: string): string {
		const connected = [...this.live.values()].find(({ view }) => view.hostId === hostId);
		if (!connected) throw new Error(`Host ${hostId} is not connected`);
		return connected.proxy.previewUrl(sessionId, sourceUrl);
	}

	isAgentBrowserUrl(url: string): boolean {
		return [...this.live.values()].some(({ proxy }) => proxy.isAgentBrowserUrl(url));
	}

	isRenderUrl(url: string): boolean {
		return this.isPageUrl(this.renderOrigins, url, (proxy) => proxy.isRenderUrl(url));
	}

	isArtifactUrl(url: string): boolean {
		return this.isPageUrl(this.artifactOrigins, url, (proxy) => proxy.isArtifactUrl(url));
	}

	private isPageUrl(known: Set<string>, url: string, served: (proxy: ActiveProxy) => boolean): boolean {
		if (!URL.canParse(url)) return false;
		const { origin } = new URL(url);
		if (![...this.live.values()].some(({ proxy }) => served(proxy))) return known.has(origin);
		known.add(origin);
		return true;
	}

	agentBrowserUrl(hostId: string, sessionId: string): Promise<string> {
		const connected = [...this.live.values()].find(({ view }) => view.hostId === hostId);
		if (!connected) throw new Error(`Host ${hostId} is not connected`);
		return connected.proxy.agentBrowserUrl(sessionId);
	}

	resolvePreviewUrl(hostId: string, sessionId: string, viewedUrl: string): string {
		const connected = [...this.live.values()].find(({ view }) => view.hostId === hostId);
		if (!connected) throw new Error(`Host ${hostId} is not connected`);
		return connected.proxy.resolvePreviewUrl(sessionId, viewedUrl);
	}

	externalUrl(hostId: string, url: string): string {
		const connected = [...this.live.values()].find(({ view }) => view.hostId === hostId);
		if (!connected) throw new Error(`Host ${hostId} is not connected`);
		return connected.proxy.externalUrl(url);
	}

	openLoopbackTunnel(hostId: string, port: number, host?: string): Promise<Duplex> {
		const connected = [...this.live.values()].find(({ view }) => view.hostId === hostId);
		if (!connected) return Promise.reject(new AoError("LOOPBACK_TUNNEL_CLOSED", `Host ${hostId} is not connected`));
		return connected.proxy.openLoopbackTunnel(port, host);
	}

	loopbackReach(hostId: string): Promise<boolean> {
		const connected = [...this.live.values()].find(({ view }) => view.hostId === hostId);
		return connected ? connected.proxy.loopbackReach() : Promise.resolve(false);
	}

	disconnect(url: string): Promise<void> {
		return this.enqueue(async () => {
			const entry = this.live.get(url);
			if (!entry) return;
			this.live.delete(url);
			await entry.proxy.close();
		});
	}

	/** Retire all proxies on account sign-out without disabling later sign-in. */
	disconnectAll(): Promise<void> {
		return this.enqueue(async () => {
			const entries = [...this.live.values()];
			this.live.clear();
			await Promise.all(entries.map(({ proxy }) => proxy.close()));
		});
	}

	closeAll(): Promise<void> {
		this.closing = true;
		return this.disconnectAll();
	}
}
