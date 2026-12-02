import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { order, mutate, leaveBot, route } = vi.hoisted(() => {
	const order: string[] = [];
	return {
		order,
		mutate: vi.fn(() => order.push("delete")),
		leaveBot: vi.fn(async () => {
			order.push("leave");
		}),
		route: { pathname: "/bots/b1" },
	};
});

vi.mock("@tanstack/react-router", () => ({ useRouterState: ({ select }: { select: (state: object) => string }) => select({ location: route }) }));
vi.mock("../../hooks/useBotReturnPlace", () => ({ useLeaveBot: () => leaveBot }));
vi.mock("../../hooks/useBots", () => ({ useDeleteBot: () => ({ mutate, reset: vi.fn(), isPending: false, error: null }) }));

import { DeleteBotDialog } from "./DeleteBotDialog";

describe("DeleteBotDialog", () => {
	beforeEach(() => {
		order.length = 0;
		mutate.mockClear();
		leaveBot.mockClear();
		route.pathname = "/bots/b1";
	});

	it("leaves the open bot's page for where the user was, then deletes it", async () => {
		render(<DeleteBotDialog bot={{ id: "b1", name: "Bot 1" }} open onOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(order).toEqual(["leave", "delete"]));
		expect(mutate).toHaveBeenCalledWith("b1", expect.anything());
	});

	it("stays put when another page is open", async () => {
		route.pathname = "/sessions/s1";
		render(<DeleteBotDialog bot={{ id: "b1", name: "Bot 1" }} open onOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete" }));
		await waitFor(() => expect(order).toEqual(["delete"]));
		expect(leaveBot).not.toHaveBeenCalled();
	});
});
