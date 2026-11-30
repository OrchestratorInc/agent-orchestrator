import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionProvisionStep } from "../../types/workspace";
import { TooltipProvider } from "../ui/tooltip";
import { SessionStartup } from "./SessionStartup";

vi.mock("../../lib/bridge", () => ({ aoBridge: { clipboard: { writeText: vi.fn() } } }));

const steps: SessionProvisionStep[] = [
	{ id: "worktree", status: "running" },
	{ id: "agent", status: "pending" },
];

function show(props: Partial<Parameters<typeof SessionStartup>[0]>) {
	return render(
		<TooltipProvider>
			<SessionStartup failed steps={steps} agentName="Codex" {...props} />
		</TooltipProvider>,
	);
}

describe("SessionStartup error ID", () => {
	it("shows a failed start's error ID under its reason", () => {
		show({ error: "could not create the worktree", errorId: "1418000121" });
		const startup = within(screen.getByTestId("session-startup"));
		expect(startup.getByText("could not create the worktree")).toBeInTheDocument();
		expect(startup.getByTestId("error-id")).toHaveTextContent("Error ID");
		expect(startup.getByTestId("error-id")).toHaveTextContent("1-418-0001-21");
		expect(startup.getByRole("button", { name: "Copy error ID" })).toBeInTheDocument();
	});

	it("shows nothing extra when the daemon sent no ID", () => {
		show({ error: "could not create the worktree" });
		expect(screen.getByText("could not create the worktree")).toBeInTheDocument();
		expect(screen.queryByTestId("error-id")).not.toBeInTheDocument();
	});

	it("shows no ID while the start is still running", () => {
		show({ failed: false, errorId: "1418000121" });
		expect(screen.queryByTestId("error-id")).not.toBeInTheDocument();
	});
});
