import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("./BotSessionList", () => ({ BotSessionList: () => <p>sessions</p> }));
vi.mock("./BotRepoAdder", () => ({ BotRepoAdder: () => null }));

import { TooltipProvider } from "../ui/tooltip";
import { BotPanel } from "./BotPanel";
import { type BotOps, BotOpsProvider, type BotView, type ProjectRoutine } from "./bot-ops";

const bot: BotView = { id: "proj", name: "Orchestrator", color: "blue", repos: [], orchestrator: true };

function ops(routines?: ProjectRoutine[]): BotOps {
	return {
		saveRepos: vi.fn(), savingRepos: false, reposError: null,
		update: vi.fn(), updating: false, updateError: null,
		recentRepos: [], sessions: { data: [], isLoading: false, failed: false },
		routines: { data: routines, failed: false },
	};
}

const dance: ProjectRoutine = {
	id: "rt_dance", name: "Dance reminder", schedule: "30 18 * * *", scheduleText: "Every day at 6:30 pm",
	instruction: "Tell me it's time to dance", runAs: "orchestrator", onlyIfChanged: false, catchUp: "2h",
	nextRunAt: "2026-12-15T13:00:00Z", lastResult: "missed", missedCount: 1,
};

function show(routines?: ProjectRoutine[]) {
	render(<TooltipProvider><BotOpsProvider ops={ops(routines)}><BotPanel bot={bot} /></BotOpsProvider></TooltipProvider>);
}

describe("BotPanel routines", () => {
	it("lists a routine the orchestrator set up, with its schedule and last run", () => {
		show([dance]);
		const list = screen.getByRole("list", { name: "Routines" });
		expect(list).toHaveTextContent("Dance reminder");
		expect(list).toHaveTextContent("Every day at 6:30 pm");
		expect(list).toHaveTextContent("Missed: Orchestrator wasn't running in time");
		// Its next run is on hover, not a line of the row.
		expect(list).not.toHaveTextContent("Next");
		expect(screen.getByRole("list", { name: "Routines" }).querySelector("li")!.title).toContain("Next");
	});

	it("keeps where a routine runs and a run that went fine on hover", () => {
		show([{ ...dance, runAs: "worker", lastResult: "woke", lastRunAt: "2026-12-14T13:00:00Z" }]);
		const row = screen.getByRole("list", { name: "Routines" }).querySelector("li")!;
		expect(row.title).toContain("Runs in a hidden worker");
		expect(row.textContent).toBe("Dance reminderEvery day at 6:30 pm");
	});

	it("hides the section when there are no routines", () => {
		show([]);
		expect(screen.queryByRole("list", { name: "Routines" })).toBeNull();
	});
});
