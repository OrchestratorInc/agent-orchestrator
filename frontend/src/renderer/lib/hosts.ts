// Host identity. Local is a host like any other — the one whose requests skip
// the proxy — so no code path has to special-case "is this remote?".
export type HostId = string;

export const LOCAL_HOST: HostId = "local";

/** A host that did not answer, as opposed to one that answered with an error. */
export const HOST_UNREACHABLE_CODES: ReadonlySet<string | undefined> = new Set(["UPSTREAM_UNAVAILABLE", "HOST_IDENTITY_UNVERIFIED"]);

/** Anything addressable across hosts. A bare id is never enough to act on. */
export type Ref = {
	host: HostId;
	id: string;
};

export function isLocal(host: HostId): boolean {
	return host === LOCAL_HOST;
}

// A host id is a URL and an id may contain anything, so the key encodes both
// halves rather than relying on a separator being absent from either.
export function refKey(ref: Ref): string {
	return `${encodeURIComponent(ref.host)}:${encodeURIComponent(ref.id)}`;
}

const CLOUD_HOST_PREFIX = "cloud:";

/** A Cloud organization, addressed as the host of its sessions. */
export function cloudHostId(orgId: string): HostId {
	return `${CLOUD_HOST_PREFIX}${orgId}`;
}

export function cloudHostOrg(host?: HostId): string | undefined {
	return host?.startsWith(CLOUD_HOST_PREFIX) ? host.slice(CLOUD_HOST_PREFIX.length) : undefined;
}

export function sessionHostId(session: { cloud?: { orgId: string } } | undefined, host?: HostId): HostId | undefined {
	return session?.cloud ? cloudHostId(session.cloud.orgId) : host;
}

/** Keep existing local and Cloud UI state while isolating equal IDs on different hosts. */
export function sessionUiKey(id: string, host?: HostId): string {
	return host && !isLocal(host) && !cloudHostOrg(host) ? `remote:${refKey({ host, id })}` : id;
}

export function parseRefKey(key: string): Ref {
	const separator = key.indexOf(":");
	if (separator === -1) throw new Error(`malformed ref key: ${key}`);
	return {
		host: decodeURIComponent(key.slice(0, separator)),
		id: decodeURIComponent(key.slice(separator + 1)),
	};
}
