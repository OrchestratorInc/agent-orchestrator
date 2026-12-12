import { useQuery } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";

export type AgentMcpServer = components["schemas"]["AgentMCPServer"];
export type AgentMcpSignIn = components["schemas"]["AgentMCPSignIn"];

export const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";

export const MCP_SERVER_SOURCES = [
	{ source: "user", title: "settings.harness.mcp.yours" },
	{ source: "plugin", title: "settings.harness.mcp.plugins" },
	{ source: "claude.ai", title: "settings.harness.mcp.claudeAi" },
] as const;

export function serverSource(name: string): string {
	if (name.startsWith("plugin:")) return "plugin";
	return name.startsWith("claude.ai ") ? "claude.ai" : "user";
}

export function serverLabel(server: Pick<AgentMcpServer, "name" | "source">): string {
	if (server.source === "plugin") return server.name.split(":").slice(2).join(":") || server.name;
	if (server.source === "claude.ai") return server.name.replace(/^claude\.ai /, "");
	return server.name;
}

export const agentMcpServersQueryKey = (agentId: string, hostId?: string) => ["agent-mcp-servers", hostId ?? "local", agentId] as const;

function ok<T>({ data, error }: { data?: T; error?: unknown }): T {
	if (error) throw apiErrorException(error);
	return data as T;
}

const agent = (agentId: string) => ({ params: { path: { agent: agentId } } });

export const agentMcpApi = {
	list: async (agentId: string, hostId?: string) =>
		ok(await clientForSessionHost(hostId).GET("/api/v1/agents/{agent}/mcp-servers", agent(agentId))).servers,
	add: async (agentId: string, name: string, target: string, hostId?: string) =>
		ok(await clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/mcp-servers", { ...agent(agentId), body: { name, target } })),
	remove: async (agentId: string, name: string, hostId?: string) =>
		ok(await clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/mcp-servers/remove", { ...agent(agentId), body: { name } })),
	signOut: async (agentId: string, name: string, hostId?: string) =>
		ok(await clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/mcp-servers/sign-out", { ...agent(agentId), body: { name } })),
	setEnabled: async (agentId: string, name: string, enabled: boolean, hostId?: string) =>
		ok(await clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/mcp-servers/enabled", { ...agent(agentId), body: { name, enabled } })),
	startSignIn: async (agentId: string, name: string, hostId?: string): Promise<AgentMcpSignIn> =>
		ok(await clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/mcp-servers/sign-in", { ...agent(agentId), body: { name } })),
	finishSignIn: async (agentId: string, signInId: string, address: string, hostId?: string): Promise<AgentMcpSignIn> =>
		ok(await clientForSessionHost(hostId).POST("/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}/finish", { params: { path: { agent: agentId, signInId } }, body: { address } })),
	signInState: async (agentId: string, signInId: string, hostId?: string): Promise<AgentMcpSignIn> =>
		ok(await clientForSessionHost(hostId).GET("/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}", { params: { path: { agent: agentId, signInId } } })),
	cancelSignIn: async (agentId: string, signInId: string, hostId?: string) =>
		ok(await clientForSessionHost(hostId).DELETE("/api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}", { params: { path: { agent: agentId, signInId } } })),
};

export function useAgentMcpServers(agentId: string, hostId?: string, options: { enabled?: boolean; retry?: boolean } = {}) {
	return useQuery({
		...options,
		queryKey: agentMcpServersQueryKey(agentId, hostId),
		queryFn: () => agentMcpApi.list(agentId, hostId),
		staleTime: 60_000,
		refetchOnWindowFocus: false,
	});
}
