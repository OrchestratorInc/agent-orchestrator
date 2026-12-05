import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpRun } from "../lib/cloud-cp/types";
import { cloudRunFixture } from "../test/cloud-run-fixtures";
import { TooltipProvider } from "./ui/tooltip";
import { CloudRunGroupRow } from "./CloudRunGroupRow";
import { cloudSessionsQueryKey } from "../hooks/useWorkspaceQuery";

const cp = vi.hoisted(() => ({
	run: undefined as unknown as CloudCpRun,
	getRun: vi.fn(),
	resumeRun: vi.fn(),
	cancelRun: vi.fn(),
}));

vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: { getRun: cp.getRun, resumeRun: cp.resumeRun, cancelRun: cp.cancelRun },
		ready: true,
		baseUrl: "https://cp.test",
		userId: "user-1",
	}),
}));

function renderRow(props: Partial<Parameters<typeof CloudRunGroupRow>[0]> = {}) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const onToggle = vi.fn();
	render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<ul>
					<CloudRunGroupRow expanded onToggle={onToggle} orgId="org-1" runId="run-1" {...props} />
				</ul>
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return { onToggle, queryClient };
}

beforeEach(() => {
	cp.run = cloudRunFixture();
	cp.getRun.mockImplementation(async () => ({ run: cp.run }));
	cp.resumeRun.mockImplementation(async () => ({ run: { ...cp.run, status: "running" } }));
	cp.cancelRun.mockImplementation(async () => ({ run: { ...cp.run, status: "canceled" } }));
});

afterEach(() => {
	vi.clearAllMocks();
});

describe("CloudRunGroupRow", () => {
	it("names the recipe and shows how many items finished and the minutes used of the budget", async () => {
		renderRow();
		const toggle = await screen.findByRole("button", { name: "Toggle upgrade-lib run sessions" });
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(within(toggle).getByText("1/3")).toBeInTheDocument();
		expect(within(toggle).getByText("42/60 min")).toBeInTheDocument();
		expect(toggle).toHaveAccessibleDescription("1 of 3 items finished, 42 of 60 minutes used");
		// Running: the one glyph is the working spinner.
		expect(document.querySelector("[data-run-indicator]")).toHaveAttribute("data-run-indicator", "working");
		expect(cp.getRun).toHaveBeenCalledWith("org-1", "run-1", expect.anything());
	});

	it("shows only the minutes used when the run has no budget", async () => {
		cp.run = cloudRunFixture({ budgetMinutes: null });
		renderRow();
		expect(await screen.findByText("42 min")).toBeInTheDocument();
	});

	it("toggles its sessions", async () => {
		const user = userEvent.setup();
		const { onToggle } = renderRow({ expanded: false });
		const toggle = await screen.findByRole("button", { name: "Toggle upgrade-lib run sessions" });
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		await user.click(toggle);
		expect(onToggle).toHaveBeenCalledTimes(1);
	});

	it("retries the failed items", async () => {
		cp.run = cloudRunFixture({ status: "completed_with_failures", counts: { pending: 0, running: 0, succeeded: 2, failed: 1, canceled: 0, skipped: 0 } });
		const user = userEvent.setup();
		const { queryClient } = renderRow();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		await screen.findByText("3/3");
		expect(document.querySelector("[data-run-indicator]")).toHaveAttribute("data-run-indicator", "attention");
		await user.click(screen.getByRole("button", { name: "Run actions for upgrade-lib" }));
		expect(await screen.findByRole("menuitem", { name: "Cancel run" })).toHaveAttribute("data-disabled");
		await user.click(screen.getByRole("menuitem", { name: "Retry failed" }));
		await waitFor(() => expect(cp.resumeRun).toHaveBeenCalledWith("org-1", "run-1"));
		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: cloudSessionsQueryKey }));
		await waitFor(() => expect(document.querySelector("[data-run-indicator]")).toHaveAttribute("data-run-indicator", "working"));
	});

	it("cancels the run only after the confirm", async () => {
		const user = userEvent.setup();
		renderRow();
		await screen.findByText("1/3");
		await user.click(screen.getByRole("button", { name: "Run actions for upgrade-lib" }));
		// Nothing failed yet, so there is nothing to retry.
		expect(await screen.findByRole("menuitem", { name: "Retry failed" })).toHaveAttribute("data-disabled");
		await user.click(screen.getByRole("menuitem", { name: "Cancel run" }));
		const dialog = await screen.findByRole("dialog", { name: "Cancel upgrade-lib?" });
		expect(cp.cancelRun).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("button", { name: "Cancel run" }));
		await waitFor(() => expect(cp.cancelRun).toHaveBeenCalledWith("org-1", "run-1"));
		await waitFor(() => expect(document.querySelector("[data-run-indicator]")).toHaveAttribute("data-run-indicator", "idle"));
	});

	it("explains why a run out of budget cannot be retried from here", async () => {
		cp.run = cloudRunFixture({ status: "budget_exhausted", counts: { pending: 0, running: 0, succeeded: 1, failed: 0, canceled: 0, skipped: 2 } });
		const user = userEvent.setup();
		renderRow();
		await screen.findByText("3/3");
		await user.click(screen.getByRole("button", { name: "Run actions for upgrade-lib" }));
		const retry = await screen.findByRole("menuitem", { name: /Retry failed/ });
		expect(retry).toHaveAttribute("data-disabled");
		expect(retry).toHaveTextContent("Out of budget. Resume it from the CLI with a larger budget.");
	});
});
