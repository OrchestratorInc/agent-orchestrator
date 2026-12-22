
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const host = { hostId: "h_dead", label: "Orchestrator", url: "https://dead.example.test:443" };
	return {
		host,
		remotes: {
			list: vi.fn(async () => [host]),
			syncAccountHosts: vi.fn(async () => undefined),
			connect: vi.fn(async (_url: string, _hostId?: string): Promise<unknown> => { throw new Error("unset"); }),
			disconnect: vi.fn(async () => undefined),
		},
	};
});

vi.mock("../lib/bridge", () => ({ aoBridge: { remotes: mocks.remotes } }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated", session: { user: { id: "acct" } } }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "https://cloud.example.test" } }) }));

import { connectErrorMessage } from "./useRemoteHosts";
import { useUiStore } from "../stores/ui-store";

beforeEach(() => {
	vi.clearAllMocks();
	useUiStore.setState({ remoteHosts: true });
});
afterEach(() => { useUiStore.setState({ remoteHosts: false }); });

it.each([
	["Error invoking remote method 'remotes:connect': Error: host https://x is offline", "host https://x is offline"],
	["Error invoking remote method 'remotes:connect': ExpectedIpcError: Error: Sign in to Orchestrator Cloud", "Sign in to Orchestrator Cloud"],
	["plain reason", "plain reason"],
])("strips Electron's IPC wrapper from %s", (raw, shown) => {
	expect(connectErrorMessage(new Error(raw))).toBe(shown);
});
