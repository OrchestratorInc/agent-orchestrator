import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("./BotSessionList", () => ({ BotSessionList: () => <p>sessions</p> }));
vi.mock("./BotRepoAdder", () => ({ BotRepoAdder: () => null }));

import { TooltipProvider } from "../ui/tooltip";
import { BotPanel } from "./BotPanel";
import { type BotOps, BotOpsProvider, type BotView, type ProjectRoutine } from "./bot-ops";

const bot: BotView = { id: "proj", name: "Orchestrator", color: "blue", repos: [] };

function ops(routines?: ProjectRoutine[], setPaused?: (id: string, paused: boolean) => void): BotOps {
	return {
		saveRepos: vi.fn(), savingRepos: false, reposError: null,
		update: vi.fn(), updating: false, updateError: null,
		recentRepos: [], sessions: { data: [], isLoading: false, failed: false },
		routines: { data: routines, failed: false, setPaused },
	};
}

// lastResult "missed" is a run an older version recorded past its catch-up window; the API now always reports catchUp "next".
const dance: ProjectRoutine = {
	id: "rt_dance", name: "Dance reminder", schedule: "30 18 * * *", scheduleText: "Every day at 6:30 pm",
	instruction: "Tell me it's time to dance", runAs: "orchestrator", onlyIfChanged: false, catchUp: "next",
	nextRunAt: "2026-12-15T13:00:00Z", lastResult: "missed", missedCount: 1, paused: false,
};

function show(routines?: ProjectRoutine[], setPaused?: (id: string, paused: boolean) => void) {
	render(<TooltipProvider><BotOpsProvider ops={ops(routines, setPaused)}><BotPanel bot={bot} /></BotOpsProvider></TooltipProvider>);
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

	it("keeps how a routine runs out of the panel, and a run that went fine on hover", () => {
		show([{ ...dance, runAs: "worker", lastResult: "woke", lastRunAt: "2026-12-14T13:00:00Z" }]);
		const row = screen.getByRole("list", { name: "Routines" }).querySelector("li")!;
		expect(row.title).not.toMatch(/hidden worker/i);
		expect(row.title).toContain("Last ran");
		expect(row.textContent).toBe("Dance reminderEvery day at 6:30 pm");
	});

	it("pauses a routine from its switch", () => {
		const setPaused = vi.fn();
		show([dance], setPaused);
		const toggle = screen.getByRole("switch", { name: "Run Dance reminder" });
		expect(toggle).toBeChecked();
		fireEvent.click(toggle);
		expect(setPaused).toHaveBeenCalledWith("rt_dance", true);
	});

	it("shows a paused routine as paused, with no next run, and resumes it", () => {
		const setPaused = vi.fn();
		show([{ ...dance, paused: true, nextRunAt: undefined }], setPaused);
		const list = screen.getByRole("list", { name: "Routines" });
		expect(list).toHaveTextContent("Paused");
		expect(list).not.toHaveTextContent("Next");
		const toggle = screen.getByRole("switch", { name: "Run Dance reminder" });
		expect(toggle).not.toBeChecked();
		fireEvent.click(toggle);
		expect(setPaused).toHaveBeenCalledWith("rt_dance", false);
	});

	it("keeps every routine with a pause still saving disabled, not only the latest", () => {
		const walk = { ...dance, id: "rt_walk", name: "Walk reminder" };
		const rest = { ...dance, id: "rt_rest", name: "Rest reminder" };
		const base = ops([dance, walk, rest], vi.fn());
		render(
			<TooltipProvider>
				<BotOpsProvider ops={{ ...base, routines: { ...base.routines!, pausing: ["rt_dance", "rt_walk"] } }}><BotPanel bot={bot} /></BotOpsProvider>
			</TooltipProvider>,
		);
		const [first, second, third] = screen.getAllByRole("switch");
		expect(first).toBeDisabled();
		expect(second).toBeDisabled();
		expect(third).not.toBeDisabled();
	});

	it("hides the switch where routines can't be changed", () => {
		show([dance]);
		expect(screen.queryByRole("switch")).toBeNull();
	});

	it("hides the section when there are no routines", () => {
		show([]);
		expect(screen.queryByRole("list", { name: "Routines" })).toBeNull();
	});
});

describe("BotPanel subagents", () => {
	it("lists those at work first, then the newest, and opens one from its row", () => {
		const onOpen = vi.fn();
		const agent = (id: string, startedAt: number, state: "working" | "done" | "failed") => ({ id, title: id, harness: "codex", state, startedAt, endedAt: state === "working" ? undefined : startedAt + 5_000 });
		render(
			<TooltipProvider>
				<BotOpsProvider ops={ops()}>
					<BotPanel bot={bot} subagents={[agent("busy", 1, "working"), agent("old", 2, "failed"), agent("new", 3, "done")]} onOpenSubagent={onOpen} />
				</BotOpsProvider>
			</TooltipProvider>,
		);
		const rows = screen.getByRole("list", { name: "Subagents" }).querySelectorAll("li");
		expect([...rows].map((row) => row.querySelector(".truncate")!.textContent)).toEqual(["busy", "new", "old"]);
		expect(rows[1]).toHaveTextContent("Done");
		expect(rows[2]).toHaveTextContent("Failed");
		fireEvent.click(screen.getByRole("button", { name: /old/ }));
		expect(onOpen).toHaveBeenCalledWith("old");
	});
});
