import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, create, state, toast, router } = vi.hoisted(() => ({
	navigate: vi.fn(),
	router: { state: { location: { href: "/" } } },
	create: vi.fn(),
	toast: vi.fn(),
	state: {
		agent: "codex",
		resolved: undefined as string | undefined,
		bots: [] as unknown[],
		onResolve: undefined as (() => void) | undefined,
		onList: undefined as (() => void) | undefined,
	},
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate, useRouter: () => router }));
vi.mock("./useDefaultBotAgent", async (importOriginal) => ({
	...(await importOriginal<typeof import("./useDefaultBotAgent")>()),
	useDefaultBotAgent: () => ({ agent: state.agent, loading: false, resolve: async () => {
		state.onResolve?.();
		return state.agent || (state.resolved ?? "");
	} }),
}));
vi.mock("./useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("./useBots")>()),
	botsQueryOptions: { queryKey: ["bots"], queryFn: async () => {
		state.onList?.();
		return state.bots;
	} },
	useCreateBot: () => ({ mutateAsync: create, isPending: false }),
}));
vi.mock("../stores/ui-store", () => ({ useUiStore: { getState: () => ({ showGlobalToast: toast }) } }));

import { useBotOnboardingStore } from "../stores/bot-onboarding-store";
import { useBotPendingStore } from "../stores/bot-pending-store";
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
		state.resolved = undefined;
		state.bots = [];
		state.onResolve = undefined;
		state.onList = undefined;
		useBotOnboardingStore.setState({ open: false });
		useBotPendingStore.setState({ creating: [], deleting: {} });
		router.state.location.href = "/";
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

	it("waits for agent readiness when + is pressed before it loaded, instead of saying there is no agent", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		state.agent = "";
		state.resolved = "codex";
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(toast).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ settings: { version: 1, orchestrator: { agent: "codex" }, worker: { agent: "codex" } } }));
	});

	it("says so, with a toast, when no agent can run the bot", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		state.agent = "";
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(create).not.toHaveBeenCalled();
		expect(toast).toHaveBeenCalledWith(expect.stringContaining("No ready agent"), undefined, { tone: "error" });
	});

	it("shows a Creating… row at once and lets another bot start meanwhile, each with its own name and colour", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		const finish: Array<(bot: { id: string }) => void> = [];
		create.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		let first!: Promise<void>;
		let second!: Promise<void>;
		await act(async () => {
			first = result.current.start();
			await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
			second = result.current.start();
			await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
		});
		expect(useBotPendingStore.getState().creating.map(({ name, color }) => ({ name, color }))).toEqual([
			{ name: "Bot 2", color: "orange" },
			{ name: "Bot 3", color: "amber" },
		]);
		expect(create.mock.calls.map(([input]) => input.name)).toEqual(["Bot 2", "Bot 3"]);
		await act(async () => {
			finish[0]!({ id: "bot-2" });
			finish[1]!({ id: "bot-3" });
			await first;
			await second;
		});
		expect(useBotPendingStore.getState().creating).toEqual([]);
	});

	it("starts a quick create, not the first-bot pop-up, while the first bot is still being created", async () => {
		useBotPendingStore.setState({ creating: [{ key: "k1", name: "Bot 1", color: "blue" }] });
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(useBotOnboardingStore.getState().open).toBe(false);
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: "Bot 2" }));
	});

	it("leaves the user where they went if they moved on before the bot was ready", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		create.mockImplementation(async () => {
			router.state.location.href = "/sessions/s1";
			return { id: "new-bot" };
		});
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(navigate).not.toHaveBeenCalled();
		expect(useBotPendingStore.getState().creating).toEqual([]);
	});

	it("stays where the user moved to while + was still loading the bots list", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		state.onList = () => {
			router.state.location.href = "/sessions/s1";
		};
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(create).toHaveBeenCalled();
		expect(navigate).not.toHaveBeenCalled();
	});

	it("stays where the user moved to while the bot's agent was still being resolved", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		state.onResolve = () => {
			router.state.location.href = "/sessions/s1";
		};
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(create).toHaveBeenCalled();
		expect(navigate).not.toHaveBeenCalled();
	});

	it("drops the Creating… row and shows a toast when the create fails", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		create.mockRejectedValue(new Error("boom"));
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(useBotPendingStore.getState().creating).toEqual([]);
		expect(toast).toHaveBeenCalledWith(expect.any(String), undefined, { tone: "error" });
		expect(navigate).not.toHaveBeenCalled();
	});

	it("tries the next name when the API says one is taken by a bot the list no longer shows", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		create.mockRejectedValueOnce({ code: "BOT_NAME_EXISTS", message: "A bot named Bot 2 already exists." }).mockResolvedValueOnce({ id: "new-bot" });
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(create.mock.calls.map(([input]) => [input.name, input.color])).toEqual([["Bot 2", "orange"], ["Bot 3", "orange"]]);
		expect(toast).not.toHaveBeenCalled();
		expect(navigate).toHaveBeenCalledWith({ to: "/bots/$botId", params: { botId: "new-bot" }, search: {} });
		expect(useBotPendingStore.getState().creating).toEqual([]);
	});

	it("gives up after a few taken names and says why", async () => {
		state.bots = [{ id: "b1", name: "Bot 1", color: "red", repos: [] }];
		create.mockRejectedValue({ code: "BOT_NAME_EXISTS", message: "A bot with that name already exists." });
		const { result } = renderHook(() => useStartBotCreation(), { wrapper });
		await act(() => result.current.start());
		expect(create).toHaveBeenCalledTimes(5);
		expect(toast).toHaveBeenCalledWith("A bot with that name already exists.", undefined, { tone: "error" });
		expect(useBotPendingStore.getState().creating).toEqual([]);
	});
});

