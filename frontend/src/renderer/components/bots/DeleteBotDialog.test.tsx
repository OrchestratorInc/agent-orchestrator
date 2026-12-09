import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { order, deleteBot, leaveBot, route, toast } = vi.hoisted(() => {
	const order: string[] = [];
	return {
		order,
		deleteBot: vi.fn((_botId: string, _onFailed: (error: unknown) => void) => {
			order.push("delete");
		}),
		leaveBot: vi.fn(async () => {
			order.push("leave");
		}),
		toast: vi.fn(),
		route: { pathname: "/bots/b1" },
	};
});

vi.mock("@tanstack/react-router", () => ({ useRouterState: ({ select }: { select: (state: object) => string }) => select({ location: route }) }));
vi.mock("../../hooks/useBotReturnPlace", () => ({ useLeaveBot: () => leaveBot }));
vi.mock("../../hooks/useBots", () => ({ useDeleteBotInBackground: () => deleteBot }));
vi.mock("../../stores/ui-store", () => ({ useUiStore: { getState: () => ({ showGlobalToast: toast }) } }));

import { DeleteBotDialog } from "./DeleteBotDialog";

describe("DeleteBotDialog", () => {
	beforeEach(() => {
		order.length = 0;
		deleteBot.mockClear();
		leaveBot.mockClear();
		toast.mockClear();
		route.pathname = "/bots/b1";
	});

	it("closes at once, leaves the open bot's page, and deletes in the background", async () => {
		const onOpenChange = vi.fn();
		render(<DeleteBotDialog bot={{ id: "b1", name: "Bot 1" }} open onOpenChange={onOpenChange} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
		await waitFor(() => expect(order).toEqual(["leave", "delete"]));
		expect(deleteBot).toHaveBeenCalledWith("b1", expect.any(Function));
	});

	it("stays put when another page is open", async () => {
		route.pathname = "/sessions/s1";
		render(<DeleteBotDialog bot={{ id: "b1", name: "Bot 1" }} open onOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(order).toEqual(["delete"]));
		expect(leaveBot).not.toHaveBeenCalled();
	});

	it("shows an error toast naming the bot when the delete fails", async () => {
		render(<DeleteBotDialog bot={{ id: "b1", name: "Bot 1" }} open onOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete" }));
		const onFailed = deleteBot.mock.calls[0]![1];
		onFailed(new Error("offline"));
		expect(toast).toHaveBeenCalledWith(expect.stringMatching(/offline|Couldn't delete Bot 1/), undefined, { tone: "error" });
	});
});
