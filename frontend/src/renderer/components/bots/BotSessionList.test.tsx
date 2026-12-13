import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, query, calls } = vi.hoisted(() => ({
	navigate: vi.fn(),
	query: { data: undefined as unknown[] | undefined, isLoading: false, error: null as unknown },
	calls: [] as unknown[][],
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useBots", () => ({
	useBotSessions: (...args: unknown[]) => {
		calls.push(args);
		return query;
	},
}));

import { BotSessionList } from "./BotSessionList";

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
		expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w2" } });
	});

	it("says when there are none", () => {
		query.data = [];
		render(<BotSessionList botId="b1" homeSessionId="home-1" />);
		expect(screen.getByText("No sessions yet.")).toBeInTheDocument();
	});
});
