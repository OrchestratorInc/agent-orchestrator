import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as renderRaw, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, router, readAhead, query, calls } = vi.hoisted(() => ({
	navigate: vi.fn(),
	router: { state: { location: { pathname: "/bots/b1" } } },
	readAhead: vi.fn(),
	query: { data: undefined as unknown[] | undefined, isLoading: false, error: null as unknown },
	calls: [] as unknown[][],
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate, useRouter: () => router }));
vi.mock("../../hooks/useBots", () => ({
	useBotSessions: (...args: unknown[]) => {
		calls.push(args);
		return query;
	},
}));

vi.mock("../../lib/bot-navigation", () => ({ readBotSessionAhead: readAhead }));

import { BotSessionList } from "./BotSessionList";

const render = (ui: ReactElement) => renderRaw(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

const session = (over: object) => ({
	id: "w1",
	kind: "worker",
	displayName: "Fix login",
	displayStatus: "Working",
	status: "working",
	activity: { state: "active" },
	isTerminated: false,
	...over,
});

describe("BotSessionList", () => {
	beforeEach(() => {
		navigate.mockReset();
		router.state.location.pathname = "/bots/b1";
		readAhead.mockReset().mockResolvedValue(undefined);
		calls.length = 0;
		query.data = undefined;
		query.isLoading = false;
		query.error = null;
	});

	it("reads the sessions the home session started and shows each one's derived status", async () => {
		query.data = [session({}), session({ id: "w2", displayName: "Bump deps", displayStatus: "Mergeable", status: "mergeable" })];
		render(<BotSessionList botId="b1" homeSessionId="home-1" />);
		expect(calls[0]).toEqual(["b1", "home-1"]);
		expect(screen.getByText("Fix login")).toBeInTheDocument();
		expect(screen.getByText("Working")).toBeInTheDocument();
		expect(screen.getByText("Mergeable")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /Bump deps/ }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w2" } }));
	});

	it("keeps the bot on screen until the session's chat is read, then opens it", async () => {
		query.data = [session({})];
		let finish = () => {};
		readAhead.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
		render(<BotSessionList botId="b1" homeSessionId="home-1" />);
		await userEvent.click(screen.getByRole("button", { name: /Fix login/ }));
		expect(readAhead).toHaveBeenCalledWith(expect.anything(), "w1", expect.objectContaining({ id: "w1" }));
		expect(navigate).not.toHaveBeenCalled();
		finish();
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w1" } }));
	});

	it("opens only the last session clicked, even when an earlier click's read finishes later", async () => {
		query.data = [session({}), session({ id: "w2", displayName: "Bump deps" })];
		let finishFirst = () => {};
		readAhead
			.mockReturnValueOnce(new Promise<void>((resolve) => (finishFirst = resolve)))
			.mockResolvedValueOnce(undefined);
		render(<BotSessionList botId="b1" homeSessionId="home-1" />);
		await userEvent.click(screen.getByRole("button", { name: /Fix login/ }));
		await userEvent.click(screen.getByRole("button", { name: /Bump deps/ }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w2" } }));
		finishFirst();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(navigate).toHaveBeenCalledTimes(1);
	});

	it("opens nothing when the user went to another bot before the session's chat was read", async () => {
		query.data = [session({})];
		let finish = () => {};
		readAhead.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
		render(<BotSessionList botId="b1" homeSessionId="home-1" />);
		await userEvent.click(screen.getByRole("button", { name: /Fix login/ }));
		router.state.location.pathname = "/bots/b2";
		finish();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(navigate).not.toHaveBeenCalled();
	});

	it("opens nothing when the list went away before the session's chat was read", async () => {
		query.data = [session({})];
		let finish = () => {};
		readAhead.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
		const { unmount } = render(<BotSessionList botId="b1" homeSessionId="home-1" />);
		await userEvent.click(screen.getByRole("button", { name: /Fix login/ }));
		unmount();
		finish();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(navigate).not.toHaveBeenCalled();
	});

	it("says when there are none", () => {
		query.data = [];
		render(<BotSessionList botId="b1" homeSessionId="home-1" />);
		expect(screen.getByText("No sessions yet.")).toBeInTheDocument();
	});
});
