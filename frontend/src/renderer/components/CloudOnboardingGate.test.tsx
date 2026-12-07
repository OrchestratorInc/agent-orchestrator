import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudAgentAccountLimitsQueryKey, cloudAgentAccountsQueryKey } from "../hooks/useCloudAgentAccounts";
import { cloudChatEventsKey, cloudChatHistoryKey } from "../lib/cloud-chat-history";
import { cloudBrowserProfileQueryKey } from "../hooks/useCloudBrowserProfile";
import { CloudOnboardingGate } from "./CloudOnboardingGate";

const state = vi.hoisted(() => ({ status: "authenticated" as "authenticated" | "unauthenticated" | "loading" }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: state.status }) }));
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

	it("drops the signed-in person's saved browser sign-ins status on sign-out", () => {
		const queryClient = new QueryClient();
		const key = [...cloudBrowserProfileQueryKey, "https://cp.test", "user-a", "org-1"];
		queryClient.setQueryData(key, { saved: true, updatedAt: "2026-12-01T10:00:00Z" });
		const view = render(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		expect(queryClient.getQueryData(key)).toBeDefined();
		state.status = "unauthenticated";
		view.rerender(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		expect(queryClient.getQueryData(key)).toBeUndefined();
	});

	it("drops the person's Cloud coding-agent accounts and their plan-usage readings on sign-out", () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(cloudAgentAccountsQueryKey, [{ id: "account-1" }]);
		queryClient.setQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user-1"), [{ accountId: "account-1" }]);
		const view = render(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		expect(queryClient.getQueryData(cloudAgentAccountsQueryKey)).toBeDefined();
		state.status = "unauthenticated";
		view.rerender(<QueryClientProvider client={queryClient}><CloudOnboardingGate /></QueryClientProvider>);
		expect(queryClient.getQueryData(cloudAgentAccountsQueryKey)).toBeUndefined();
		expect(queryClient.getQueryData(cloudAgentAccountLimitsQueryKey("https://cloud.test", "user-1"))).toBeUndefined();
	});
});
