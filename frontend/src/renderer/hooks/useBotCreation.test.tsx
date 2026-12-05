import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

import { useBotOnboardingStore } from "../stores/bot-onboarding-store";
import { useBotPendingStore } from "../stores/bot-pending-store";
import { useOpenBot, useStartBotCreation } from "./useBotCreation";

describe("bot creation entry", () => {
	beforeEach(() => {
		navigate.mockReset();
		useBotOnboardingStore.setState({ open: false });
		useBotPendingStore.setState({ creating: [], deleting: {} });
	});

	it("opens the guided onboarding for the first bot", async () => {
		const { result } = renderHook(() => useStartBotCreation());
		await act(() => result.current.start());
		expect(useBotOnboardingStore.getState().open).toBe(true);
	});

	it("opens the pop-up every time, with bots already there or still being created", async () => {
		useBotPendingStore.setState({ creating: [{ key: "k1", name: "Bot 2", color: "blue" }] });
		const { result } = renderHook(() => useStartBotCreation());
		await act(() => result.current.start());
		expect(useBotOnboardingStore.getState().open).toBe(true);
	});

	it("opens a bot's chat, with its panel only when asked", async () => {
		const { result } = renderHook(() => useOpenBot());
		await act(() => result.current("b1"));
		expect(navigate).toHaveBeenLastCalledWith({ to: "/bots/$botId", params: { botId: "b1" }, search: {} });
		await act(() => result.current("b1", true));
		expect(navigate).toHaveBeenLastCalledWith({ to: "/bots/$botId", params: { botId: "b1" }, search: { panel: true } });
	});
});
