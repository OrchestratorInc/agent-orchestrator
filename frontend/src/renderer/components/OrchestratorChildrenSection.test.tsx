import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { OrchestratorChildView } from "../hooks/useOrchestratorChildren";
import { resetWorkerListOptionsForTests } from "../lib/worker-list-options";
import type { PullRequestFacts, WorkspaceSession } from "../types/workspace";
import { TooltipProvider } from "./ui/tooltip";

const { captureRendererEvent, navigate, childrenQuery, killMutate, sendMutate } = vi.hoisted(() => ({
	captureRendererEvent: vi.fn(),
	navigate: vi.fn(),
	childrenQuery: {
		data: undefined as OrchestratorChildView[] | undefined,
		isLoading: false,
		isError: false,
	},
	killMutate: vi.fn(),
	sendMutate: vi.fn(),
}));

vi.mock("../lib/telemetry", () => ({ captureRendererEvent }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../hooks/useOrchestratorChildren", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useOrchestratorChildren: () => childrenQuery,
}));
vi.mock("../hooks/useWorkerActions", () => ({
	useWorkerActions: () => ({
		kill: { mutate: killMutate, isPending: false },
		sendMessage: { mutate: sendMutate, isPending: false },
	}),
}));

import { OrchestratorChildrenSection } from "./OrchestratorChildrenSection";

const session = {
	id: "orch-1",
	workspaceId: "project-1",
	kind: "orchestrator",
	cloud: { orgId: "org-1" },
} as unknown as WorkspaceSession;

const recent = () => new Date(Date.now() - 6 * 60_000).toISOString();

const pr = (overrides: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
	url: "https://github.com/acme/app/pull/42",
	number: 42,
	state: "open",
	ci: "passing",
	review: "none",
	mergeability: "mergeable",
	reviewComments: false,
	updatedAt: recent(),
	...overrides,
});

const childView = (overrides: Partial<OrchestratorChildView>): OrchestratorChildView => ({
	id: "child-1",
	title: "Fix CI",
	provider: "claude-code",
	status: "working",
	activity: { state: "active", lastActivityAt: "2026-08-30T12:00:00Z" },
	isTerminated: false,
	updatedAt: recent(),
	prs: [],
	branch: "ao/child-1",
	...overrides,
});

const renderSection = (ui: ReactElement = <OrchestratorChildrenSection session={session} />) =>
	render(<TooltipProvider>{ui}</TooltipProvider>);

const row = (name: RegExp | string) => screen.getByRole("button", { name });

describe("OrchestratorChildrenSection", () => {
	beforeEach(() => {
		captureRendererEvent.mockClear();
		navigate.mockClear();
		killMutate.mockReset();
		sendMutate.mockReset();
		childrenQuery.data = undefined;
		childrenQuery.isLoading = false;
		childrenQuery.isError = false;
		window.localStorage.clear();
		resetWorkerListOptionsForTests();
	});

	test("renders empty, loading, and error states", () => {
		childrenQuery.isLoading = true;
		const { rerender, unmount } = renderSection();
		expect(screen.getByRole("status", { name: "Loading workers…" })).toHaveAttribute("aria-busy", "true");

		childrenQuery.isLoading = false;
		childrenQuery.data = [];
		rerender(<TooltipProvider><OrchestratorChildrenSection session={session} /></TooltipProvider>);
		expect(screen.getByText("No workers spawned yet.")).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Search workers" })).not.toBeInTheDocument();

		childrenQuery.data = undefined;
		childrenQuery.isError = true;
		rerender(<TooltipProvider><OrchestratorChildrenSection session={session} /></TooltipProvider>);
		expect(screen.getByRole("status")).toHaveTextContent("Workers are unavailable right now.");
		unmount();
	});

	test("groups workers by who owns the next step, Needs you first and Done folded", () => {
		childrenQuery.data = [
			childView({ id: "w-work", title: "busy" }),
			childView({ id: "w-ask", title: "asks", status: "needs_input", activity: { state: "waiting_input", lastActivityAt: "" } }),
			childView({ id: "w-ci", title: "red-ci", status: "ci_failed", activity: { state: "idle", lastActivityAt: "" }, prs: [pr({ ci: "failing", failingChecks: [{ name: "typecheck", status: "failed", conclusion: "failure" }] })] }),
			childView({ id: "w-review", title: "reviewing", status: "review_pending", activity: { state: "idle", lastActivityAt: "" }, prs: [pr({ number: 7 })] }),
			childView({ id: "w-done", title: "landed", status: "merged", isTerminated: true, activity: null, prs: [pr({ number: 8, state: "merged" })] }),
		];
		renderSection();

		expect(screen.getByText("2 need you")).toBeInTheDocument();
		const headers = [...document.querySelectorAll("[data-worker-group-toggle]")];
		expect(headers.map((header) => header.textContent)).toEqual(["Needs you2", "Working1", "In review1", "Done1"]);
		expect(headers.map((header) => header.getAttribute("aria-expanded"))).toEqual(["true", "true", "true", "false"]);
		expect(within(screen.getByTestId("worker-group-needs_you")).getAllByTestId("orchestrator-child-row")).toHaveLength(2);
		expect(row(/^red-ci, CI failing: typecheck$/)).toBeInTheDocument();
		expect(row(/^asks, Asked you a question$/)).toBeInTheDocument();
		expect(screen.getByText("CI failing: typecheck")).toBeInTheDocument();
		// Done starts folded.
		expect(screen.queryByText("landed")).not.toBeInTheDocument();
	});

	test("labels a worker queued for cloud capacity instead of an unknown status", () => {
		childrenQuery.data = [
			childView({
				title: "credits-backend",
				status: "unknown",
				activity: { state: "unknown", lastActivityAt: "" },
				startupError: { code: "capacity_unavailable", message: "Waiting for AO Cloud capacity", at: recent() },
				runtimeState: "provisioning",
			}),
		];
		renderSection();
		expect(row(/^credits-backend, Waiting for capacity · starts on its own$/)).toBeInTheDocument();
		expect(screen.queryByText(/Unknown status/)).not.toBeInTheDocument();
		expect(within(screen.getByTestId("worker-group-needs_you")).getByText("Waiting for capacity · starts on its own")).toBeInTheDocument();
	});

	test("PR chips show repo and number with state and CI, dim merged ones, and never truncate", () => {
		childrenQuery.data = [
			childView({
				title: "multi",
				status: "review_pending",
				activity: { state: "idle", lastActivityAt: "" },
				prs: [
					pr({ url: "https://github.com/acme/app/pull/9666", number: 9666, ci: "failing" }),
					pr({ url: "https://github.com/acme/control/pull/282", number: 282, state: "draft", ci: "pending" }),
					pr({ url: "https://github.com/acme/control/pull/263", number: 263, state: "merged" }),
				],
			}),
		];
		renderSection();
		const open = screen.getByRole("link", { name: "acme/app pull request #9666, open, CI failing" });
		expect(open).toHaveAttribute("href", "https://github.com/acme/app/pull/9666");
		expect(open).toHaveTextContent("app#9666");
		expect(open.className).not.toContain("truncate");
		expect(open.querySelector("[data-ci='failing']")).not.toBeNull();
		const draft = screen.getByRole("link", { name: "acme/control pull request #282, draft, CI running" });
		expect(draft).toHaveAttribute("data-pr-state", "draft");
		const merged = screen.getByRole("link", { name: "acme/control pull request #263, merged" });
		expect(merged.className).toContain("opacity-60");
		expect(merged.querySelector("[data-ci]")).toBeNull();
	});

	test("single-repository chips leave the repository out", () => {
		childrenQuery.data = [childView({ status: "review_pending", activity: { state: "idle", lastActivityAt: "" }, prs: [pr()] })];
		renderSection();
		expect(screen.getByRole("link", { name: "acme/app pull request #42, open, CI passing" })).toHaveTextContent(/^#42$/);
	});

	test("row click navigates to the worker and reports telemetry", async () => {
		childrenQuery.data = [childView({})];
		renderSection();
		await userEvent.click(screen.getByText("Fix CI"));
		expect(navigate).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "project-1", sessionId: "child-1" },
		});
		expect(captureRendererEvent).toHaveBeenCalledWith("ao.renderer.cloud_worker_opened", { has_pr: false });
	});

	test("reports the workers-viewed event once with the count", () => {
		childrenQuery.data = [childView({}), childView({ id: "child-2" })];
		const { rerender } = renderSection();
		rerender(<TooltipProvider><OrchestratorChildrenSection session={session} /></TooltipProvider>);
		const viewed = captureRendererEvent.mock.calls.filter((c) => c[0] === "ao.renderer.cloud_workers_viewed");
		expect(viewed).toEqual([["ao.renderer.cloud_workers_viewed", { worker_count: 2 }]]);
	});

	test("kill asks for confirmation before deleting the worker", async () => {
		const user = userEvent.setup();
		childrenQuery.data = [childView({ title: "verify-issue-9200", prs: [pr()] })];
		renderSection();
		await user.click(screen.getByRole("button", { name: "Actions for verify-issue-9200" }));
		await user.click(await screen.findByRole("menuitem", { name: "Kill worker…" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Kill verify-issue-9200?")).toBeInTheDocument();
		expect(within(dialog).getByText(/open pull requests stay on GitHub/)).toBeInTheDocument();
		expect(killMutate).not.toHaveBeenCalled();
		expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();

		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(killMutate).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "Actions for verify-issue-9200" }));
		await user.click(await screen.findByRole("menuitem", { name: "Kill worker…" }));
		await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Kill worker" }));
		expect(killMutate).toHaveBeenCalledWith(expect.objectContaining({ id: "child-1" }), expect.anything());
	});

	test("sends a worker a message from its row", async () => {
		const user = userEvent.setup();
		childrenQuery.data = [childView({ title: "fork-push-rca", status: "needs_input", activity: { state: "waiting_input", lastActivityAt: "" } })];
		renderSection();
		await user.click(screen.getByRole("button", { name: "Send fork-push-rca a message" }));
		const field = screen.getByRole("textbox", { name: "Message fork-push-rca" });
		expect(field).toHaveFocus();
		await user.type(field, "Yes, force-push is fine{Enter}");
		expect(sendMutate).toHaveBeenCalledWith({ worker: expect.objectContaining({ id: "child-1" }), text: "Yes, force-push is fine" }, expect.anything());
	});

	test("arrow keys move between rows, / returns to search, and M opens the composer", async () => {
		const user = userEvent.setup();
		// Workers sort newest first; one shared time leaves bravo and charlie in id order.
		const updatedAt = recent();
		childrenQuery.data = [
			childView({ id: "a", title: "alpha", status: "needs_input", activity: { state: "waiting_input", lastActivityAt: "" } }),
			childView({ id: "b", title: "bravo", updatedAt }),
			childView({ id: "c", title: "charlie", updatedAt }),
		];
		renderSection();
		const search = screen.getByRole("textbox", { name: "Search workers" });
		await user.click(search);
		await user.keyboard("{ArrowDown}");
		expect(row(/^alpha,/)).toHaveFocus();
		// One tab stop for the list: only the active row is tabbable.
		expect(row(/^bravo,/)).toHaveAttribute("tabindex", "-1");
		await user.keyboard("{ArrowDown}");
		expect(row(/^bravo,/)).toHaveFocus();
		await user.keyboard("{End}");
		expect(row(/^charlie,/)).toHaveFocus();
		await user.keyboard("{Home}");
		expect(row(/^alpha,/)).toHaveFocus();
		await user.keyboard("{ArrowUp}");
		expect(search).toHaveFocus();
		await user.keyboard("{ArrowDown}{ArrowDown}/");
		expect(search).toHaveFocus();
		await user.keyboard("{ArrowDown}m");
		expect(screen.getByRole("textbox", { name: "Message alpha" })).toHaveFocus();
	});

	test("ArrowLeft folds the row's group and remembers it", async () => {
		const user = userEvent.setup();
		childrenQuery.data = [childView({ id: "a", title: "alpha" })];
		renderSection();
		await user.click(screen.getByRole("textbox", { name: "Search workers" }));
		await user.keyboard("{ArrowDown}{ArrowLeft}");
		const header = screen.getByRole("button", { name: /^Working/ });
		expect(header).toHaveAttribute("aria-expanded", "false");
		expect(header).toHaveFocus();
		expect(JSON.parse(window.localStorage.getItem("ao.inspector.workers") ?? "{}")).toMatchObject({ groups: { working: false } });
	});

	test("search narrows rows across groups, opens Done, and says when nothing matches", async () => {
		const user = userEvent.setup();
		childrenQuery.data = [
			childView({ id: "a", title: "fork-push-rca" }),
			childView({ id: "b", title: "move-session-rca", isTerminated: true, status: "terminated", activity: null }),
			childView({ id: "c", title: "billing" }),
		];
		renderSection();
		const search = screen.getByRole("textbox", { name: "Search workers" });
		await user.type(search, "rca");
		expect(screen.getByText("fork-push-rca")).toBeInTheDocument();
		expect(screen.getByText("move-session-rca")).toBeInTheDocument();
		expect(screen.queryByText("billing")).not.toBeInTheDocument();

		await user.clear(search);
		await user.type(search, "stripe");
		expect(screen.getByText("No workers match “stripe”")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Clear search and filters" }));
		expect(search).toHaveValue("");
		expect(screen.getByText("billing")).toBeInTheDocument();
	});

	test("filters by repository and pull request with removable chips", async () => {
		const user = userEvent.setup();
		childrenQuery.data = [
			childView({ id: "a", title: "app-worker", prs: [pr({ url: "https://github.com/acme/app/pull/1", number: 1 })] }),
			childView({ id: "b", title: "cp-worker", prs: [pr({ url: "https://github.com/acme/control/pull/2", number: 2 })] }),
			childView({ id: "c", title: "no-pr" }),
		];
		renderSection();
		await user.click(screen.getByRole("button", { name: "Filter" }));
		await user.click(await screen.findByRole("menuitemcheckbox", { name: "control" }));
		await user.keyboard("{Escape}");
		expect(screen.queryByText("app-worker")).not.toBeInTheDocument();
		expect(screen.getByText("cp-worker")).toBeInTheDocument();
		expect(screen.getByText("1 of 3")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Remove filter acme/control" }));
		expect(screen.getByText("app-worker")).toBeInTheDocument();
		expect(screen.getByText("no-pr")).toBeInTheDocument();
	});

	test("compact density keeps one line per worker with its first open PR", () => {
		window.localStorage.setItem("ao.inspector.workers", JSON.stringify({ density: "compact" }));
		resetWorkerListOptionsForTests();
		childrenQuery.data = [
			childView({
				title: "in-app-nudges",
				prs: [pr({ url: "https://github.com/acme/app/pull/1", number: 1 }), pr({ url: "https://github.com/acme/control/pull/2", number: 2 })],
			}),
		];
		renderSection();
		const chips = screen.getAllByRole("link", { name: /pull request/ });
		expect(chips).toHaveLength(1);
		expect(chips[0]).toHaveTextContent(/^#1$/);
		expect(screen.getByText("+1")).toBeInTheDocument();
	});

	test("handles an orchestrator with 60+ workers", () => {
		childrenQuery.data = Array.from({ length: 66 }, (_, index) =>
			childView({
				id: `w-${index}`,
				title: `worker-${index}`,
				status: index % 3 === 0 ? "working" : "idle",
				activity: { state: index % 3 === 0 ? "active" : "idle", lastActivityAt: "" },
				isTerminated: index % 5 === 0 && index % 3 !== 0,
			}),
		);
		renderSection();
		const working = within(screen.getByTestId("worker-group-working")).getAllByTestId("orchestrator-child-row");
		const idle = within(screen.getByTestId("worker-group-idle")).getAllByTestId("orchestrator-child-row");
		const done = screen.getByRole("button", { name: /^Done/ });
		expect(done).toHaveAttribute("aria-expanded", "false");
		expect(working.length + idle.length + Number(done.textContent?.replace(/\D/g, ""))).toBe(66);
		expect(screen.getByText("66")).toBeInTheDocument();
	});
});
