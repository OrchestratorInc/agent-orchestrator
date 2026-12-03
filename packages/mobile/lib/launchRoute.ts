import { configForEndpoint } from "./connect";
import type { ServerConfig } from "./config";
import { isPairingSecret } from "./deviceToken";
import type { Host } from "./hosts";

/**
 * The route a machine was last reached on, for a launch to ask first.
 *
 * A launch has no route in use, so it used to wait for the whole endpoint race
 * before its first request: every address asked, the best kept for a grace
 * window (a LAN address that no longer answers, away from home, costs all of
 * it), then the advertised endpoints refreshed. A return from the background
 * skips that by asking the route it had on its own (see the store's
 * reloadConfig); this gives a launch the same start from what the last one
 * stored.
 *
 * Rebuilt from the machine as it is paired now, never used as stored: the
 * address must still be one of the machine's, and the credential is its
 * current one. The caller still asks the address who it is before sending
 * that credential, exactly as the race does.
 *
 * Null when the stored connection is another machine's, has no identity to
 * check an answer against, or names an address the machine no longer has; and
 * while the machine still holds a pairing password, which the race swaps for a
 * device token before anything else is sent.
 */
export function lastVerifiedRoute(host: Host, stored: Pick<ServerConfig, "host" | "httpPort" | "secure" | "hostId"> | null): ServerConfig | null {
	if (!stored || !host.id || stored.hostId !== host.id || !host.token || isPairingSecret(host.token)) return null;
	const endpoint = host.endpoints.find((candidate) =>
		candidate.host === stored.host && String(candidate.port) === stored.httpPort && candidate.secure === !!stored.secure);
	return endpoint ? configForEndpoint(endpoint, host.token, host.id) : null;
}
