import { describe, expect, it } from "vitest";
import { invalidateTeamsAndShares } from "./useTeams";
import { QueryClient } from "@tanstack/react-query";
import { cloudSessionConnectorsQueryKey, cloudSessionConnectorsQueryPrefix, cloudUnavailableReason, localAddress } from "./useCloudConnectors";

describe("cloud connector availability", () => {
	it("treats the same addresses as local as the control plane does", () => {
		for (const url of [
			"https://intranet/mcp", "https://100.64.0.1/mcp", "https://198.19.255.255/mcp", "https://[::ffff:100.64.0.1]/mcp",
			"http://localhost:3000/mcp", "https://api.localhost/mcp", "https://printer.local/mcp", "https://db.corp.internal/mcp",
			"http://127.0.0.1/mcp", "http://10.1.2.3/mcp", "http://172.20.0.1/mcp", "http://192.168.1.4/mcp", "http://169.254.169.254/mcp",
			"http://0.0.0.0/mcp", "http://[::1]/mcp", "http://[::]/mcp", "http://[fd12:3456::1]/mcp", "http://[fe80::1]/mcp", "http://[::ffff:10.0.0.1]/mcp",
		]) {
			expect(localAddress(url), url).toBe(true);
		}
		for (const url of ["https://mcp.linear.app/mcp", "https://8.8.8.8/mcp", "http://[2001:db8::1]/mcp", "http://[::ffff:8.8.8.8]/mcp", "http://172.32.0.1/mcp"]) {
			expect(localAddress(url), url).toBe(false);
		}
	});

	it("warns before sending about a sign-in the connector does not have", () => {
		const base = { key: "linear", transport: "http" as const, url: "https://mcp.linear.app/mcp", command: undefined, projectId: undefined };
		expect(cloudUnavailableReason({ ...base, auth: "oauth", signedIn: false, status: "connected" })).toBeUndefined();
		expect(cloudUnavailableReason({ ...base, auth: "oauth", signedIn: false, status: "needs_signin" })).toBe("signin_missing");
		expect(cloudUnavailableReason({ ...base, auth: "oauth", signedIn: false })).toBe("signin_missing");
		expect(cloudUnavailableReason({ ...base, auth: "oauth", signedIn: true })).toBeUndefined();
		expect(cloudUnavailableReason({ ...base, auth: "none", signedIn: false, projectIds: ["a", "b"] })).toBe("project_scoped");
		expect(cloudUnavailableReason({ ...base, auth: "none", signedIn: false, excludedProjectIds: ["a"] })).toBe("project_scoped");
		expect(cloudUnavailableReason({ ...base, auth: "oauth", signedIn: false }, [{ key: "linear", name: "Linear", transport: "http", available: true }])).toBeUndefined();
	});

	it("does not offer a command with environment values, which the sandbox could read", () => {
		const base = { key: "files", transport: "stdio" as const, url: undefined, command: "/usr/local/bin/npx", projectId: undefined, auth: "none" as const, signedIn: false };
		expect(cloudUnavailableReason({ ...base, envKeys: ["TOKEN"] })).toBe("local_command");
		expect(cloudUnavailableReason({ ...base, envKeys: [] })).toBe("local_command");
		expect(cloudUnavailableReason({ ...base, command: "uvx", envKeys: ["TOKEN"] })).toBe("local_command");
	});

	it("invalidates the owner's connector summary when outgoing access changes", () => {
		const client = new QueryClient();
		const key = cloudSessionConnectorsQueryKey("https://cp.example.test", "owner", "org-1", "session-1");
		client.setQueryData(key, { connectors: [{ key: "docs" }] });
		invalidateTeamsAndShares(client);
		expect(client.getQueryState(key)?.isInvalidated).toBe(true);
	});

	it("refreshes every chat's session connectors when sending changes", async () => {
		const client = new QueryClient();
		const key = cloudSessionConnectorsQueryKey("https://cp.example.test", "user-a", "org-1", "session-1");
		client.setQueryData(key, { connectors: [] });
		client.setQueryData(["cloud-connectors", "https://cp.example.test", "user-a", "org-1"], { saved: true, connectors: [] });
		await client.invalidateQueries({ queryKey: cloudSessionConnectorsQueryPrefix });
		expect(client.getQueryState(key)?.isInvalidated).toBe(true);
		expect(client.getQueryState(["cloud-connectors", "https://cp.example.test", "user-a", "org-1"])?.isInvalidated).toBe(false);
	});
});
