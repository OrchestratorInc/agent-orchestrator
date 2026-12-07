import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { useLeaveBot, useRememberPlaceBeforeBots } from "./useBotReturnPlace";

function Shell() {
	useRememberPlaceBeforeBots();
	return <Outlet />;
}

function BotPage() {
	const leaveBot = useLeaveBot();
	return <button type="button" onClick={() => void leaveBot()}>leave</button>;
}

function makeRouter(start: string) {
	const root = createRootRoute({ component: Shell });
	const home = createRoute({ getParentRoute: () => root, path: "/", component: () => <p>home</p> });
	const session = createRoute({ getParentRoute: () => root, path: "/sessions/$sessionId", component: () => <p>session</p> });
	const bot = createRoute({ getParentRoute: () => root, path: "/bots/$botId", component: BotPage });
	return createRouter({ routeTree: root.addChildren([home, session, bot]), history: createMemoryHistory({ initialEntries: [start] }) });
}

describe("leaving a bot's page", () => {
	it("goes back to the place before the bot, past other bots on the way", async () => {
		const router = makeRouter("/sessions/s1?view=chat");
		render(<RouterProvider router={router} />);
		await screen.findByText("session");
		await act(() => router.navigate({ to: "/bots/$botId", params: { botId: "b1" } }));
		await act(() => router.navigate({ to: "/bots/$botId", params: { botId: "b2" } }));
		await userEvent.click(await screen.findByRole("button", { name: "leave" }));
		await waitFor(() => expect(router.state.location.href).toBe("/sessions/s1?view=chat"));
		expect(screen.getByText("session")).toBeInTheDocument();
	});
});
