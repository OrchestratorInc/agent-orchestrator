import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

import type { WorkspaceSession } from "../../types/workspace";
import { BotSessionList } from "./BotSessionList";
import { type BotOps, BotOpsProvider } from "./bot-ops";

const session = (over: Partial<WorkspaceSession>) => ({
	id: "w1",
	workspaceId: "p",
	workspaceName: "p",
	kind: "worker",
	title: "Fix login",
	displayStatus: "Working",
	status: "working",
	provider: "claude-code",
	updatedAt: "2026-12-09T00:00:00Z",
	prs: [],
	...over,
}) as WorkspaceSession;

/** The list reads its sessions from the bot's operations, whatever the bot is. */
function show(sessions: WorkspaceSession[] | undefined) {
	const ops = { sessions: { data: sessions, isLoading: false, failed: false } } as unknown as BotOps;
	render(<BotOpsProvider ops={ops}><BotSessionList /></BotOpsProvider>);
}

describe("BotSessionList", () => {
	beforeEach(() => {
		navigate.mockReset();
	});

	it("shows each session the bot started with its derived status", async () => {
		show([session({}), session({ id: "w2", title: "Bump deps", displayStatus: "Mergeable", status: "mergeable" })]);
		expect(screen.getByText("Fix login")).toBeInTheDocument();
		expect(screen.getByText("Working")).toBeInTheDocument();
		expect(screen.getByText("Mergeable")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /Bump deps/ }));
		expect(navigate).toHaveBeenCalledWith({ to: "/sessions/$sessionId", params: { sessionId: "w2" } });
	});

	it("says when there are none", () => {
		show([]);
		expect(screen.getByText("No sessions yet.")).toBeInTheDocument();
	});
});
