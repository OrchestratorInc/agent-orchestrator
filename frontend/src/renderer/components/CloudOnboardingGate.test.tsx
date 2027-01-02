import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionInterfaceTransitionQueryKey } from "../hooks/useSessionInterfaceTransition";
import { providerConnectionsKey } from "../hooks/useProviderConnections";
import { cloudAgentAccountLimitsQueryKey, cloudAgentAccountsListKey } from "../hooks/useCloudAgentAccounts";
import { cloudChatEventsKey, cloudChatHistoryKey } from "../lib/cloud-chat-history";
import { cloudProjectsQueryKey, sharedCloudWorkspacesQueryKey } from "../hooks/useWorkspaceQuery";
import { CloudOnboardingGate } from "./CloudOnboardingGate";

const state = vi.hoisted(() => ({ status: "authenticated" as "authenticated" | "unauthenticated" | "loading", userId: "user-1" }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: state.status, session: state.status === "authenticated" ? { user: { id: state.userId } } : null }) }));
vi.mock("../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: false }) }));

const stepsKey = ["cloud-script-steps", "org-1", "session-1"] as const;

function seeded() {
	const queryClient = new QueryClient();
	queryClient.setQueryData(cloudChatEventsKey("org-1", "session-1"), [{ sessionId: "session-1", sequence: 1, type: "workspace.script.step", payload: { output: "member only" }, createdAt: "2026-11-08T10:00:00Z" }]);
	queryClient.setQueryData(cloudChatHistoryKey("org-1", "session-1"), { hasOlder: true, nextBefore: 1, recentPending: false, loadingOlder: false, generation: 1 });
	queryClient.setQueryData(stepsKey, [{ sessionId: "session-1", sequence: 1, type: "workspace.script.step", payload: {}, createdAt: "2026-11-08T10:00:00Z" }]);
	return queryClient;
}

describe("CloudOnboardingGate", () => {
	beforeEach(() => {
		state.status = "authenticated";
		state.userId = "user-1";
	});

	it("drops one account's Cloud projects when another signs in, and the shared ones on sign-out", () => {
		const queryClient = new QueryClient();
		const projects = [...cloudProjectsQueryKey, "org-1"];
		const shared = [...sharedCloudWorkspacesQueryKey, "https://cloud.test", "user-1"];
		queryClient.setQueryData(projects, [{ id: "project-1" }]);
		queryClient.setQueryData(shared, [{ id: "project-2" }]);
		const gate = () => <QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>;
		const view = render(gate());
		expect(queryClient.getQueryData(projects)).toBeDefined();
		state.userId = "user-2";
		view.rerender(gate());
		expect(queryClient.getQueryData(projects)).toBeUndefined();
		state.status = "unauthenticated";
		view.rerender(gate());
		expect(queryClient.getQueryData(shared)).toBeUndefined();
	});

	it("drops every Cloud chat's events, history window and step log on sign-out", () => {
		const queryClient = seeded();
		const view = render(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		// Signed in, the chats stay cached.
		expect(queryClient.getQueryData(cloudChatEventsKey("org-1", "session-1"))).toBeDefined();
		state.status = "unauthenticated";
		view.rerender(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		expect(queryClient.getQueryData(cloudChatEventsKey("org-1", "session-1"))).toBeUndefined();
		expect(queryClient.getQueryData(cloudChatHistoryKey("org-1", "session-1"))).toBeUndefined();
		expect(queryClient.getQueryData(stepsKey)).toBeUndefined();
	});

	it("drops the person's Cloud coding-agent accounts and their plan-usage readings on sign-out", () => {
		const queryClient = new QueryClient();
		const identity = { baseUrl: "https://cloud.test", userId: "user-1" };
		const local = sessionInterfaceTransitionQueryKey("same");
		const cloud = sessionInterfaceTransitionQueryKey("same", { orgId: "org" }, identity);
		const accounts = cloudAgentAccountsListKey(identity.baseUrl, identity.userId);
		const connections = providerConnectionsKey(identity.baseUrl, identity.userId);
		queryClient.setQueryData(local, { transition: { targetAccountId: "local" } });
		queryClient.setQueryData(cloud, { transition: { targetAccountId: "account-1" } });
		queryClient.setQueryData(connections, [{ id: "connection-1" }]);
		queryClient.setQueryData(accounts, [{ id: "account-1" }]);
		queryClient.setQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user-1"), [{ accountId: "account-1" }]);
		const view = render(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		expect(queryClient.getQueryData(accounts)).toBeDefined();
		state.status = "unauthenticated";
		view.rerender(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		expect(queryClient.getQueryData(accounts)).toBeUndefined();
		expect(queryClient.getQueryData(connections)).toBeUndefined();
		expect(queryClient.getQueryData(cloud)).toBeUndefined();
		expect(queryClient.getQueryData(local)).toBeDefined();
		expect(queryClient.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user-1"))).toBeUndefined();
	});
});
