import { getApiBaseUrl } from "./api-client";
import { baseUrlForHost } from "./host-clients";
import { createTerminalMux, muxUrlFromApiBase, type TerminalMux } from "./terminal-mux";

/** A terminal connection of its own to a host's daemon, or to this computer's without a host. */
export function createHostTerminalMux(hostId?: string): TerminalMux {
	const base = hostId ? baseUrlForHost(hostId) : getApiBaseUrl();
	if (hostId && !base) throw new Error("Remote host disconnected");
	return createTerminalMux(muxUrlFromApiBase(base ?? ""));
}
