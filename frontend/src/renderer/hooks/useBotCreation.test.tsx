import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, create, state, toast } = vi.hoisted(() => ({
	navigate: vi.fn(),
	create: vi.fn(),
	toast: vi.fn(),
	state: { agent: "codex", bots: [] as unknown[] },
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("./useDefaultBotAgent", async (importOriginal) => ({
	...(await importOriginal<typeof import("./useDefaultBotAgent")>()),
	useDefaultBotAgent: () => ({ agent: state.agent, loading: false }),
}));
vi.mock("./useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("./useBots")>()),
	botsQueryOptions: { queryKey: ["bots"], queryFn: async () => state.bots },
	useCreateBot: () => ({ mutateAsync: create, isPending: false }),
}));
vi.mock("../stores/ui-store", () => ({ useUiStore: { getState: () => ({ showGlobalToast: toast }) } }));

import { useBotOnboardingStore } from "../stores/bot-onboarding-store";
import { useStartBotCreation } from "./useBotCreation";

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

const repo = { id: "r", name: "web", path: "/src/web", addedAt: "2026-11-02T00:00:00Z", setup: {} };

describe("bot creation entry", () => {
	beforeEach(() => {
		navigate.mockReset();
		create.mockReset().mockResolvedValue({ id: "new-bot" });
		toast.mockReset();
		state.agent = "codex";
		state.bots = [];
		useBotOnboardingStore.setState({ open: false });
	});

	it("opens the guided onboarding for the first bot", async () => {
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(useBotOnboardingStore.getState().open).toBe(true);
		expect(create).not.toHaveBeenCalled();
	});

	it("quick creates with defaults after that, with no repo (its page asks), and opens its page with the panel closed", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [repo] }];
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(create).toHaveBeenCalledWith({
			name: "Bot 2",
			color: "orange",
			repos: [],
			settings: { version: 1, orchestrator: { agent: "codex" }, worker: { agent: "codex" } },
		});
		expect(navigate).toHaveBeenCalledWith({ to: "/bots/$botId", params: { botId: "new-bot" }, search: {} });
		expect(useBotOnboardingStore.getState().open).toBe(false);
	});

	it("says so, with a toast, when no agent can run the bot", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		state.agent = "";
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(create).not.toHaveBeenCalled();
		expect(toast).toHaveBeenCalledWith(expect.stringContaining("No ready agent"), undefined, { tone: "error" });
	});
});
