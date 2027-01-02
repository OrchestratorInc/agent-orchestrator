import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
	limitBoardPullRequests,
	SessionCardView,
	SessionsBoardGridView,
	type BoardPullRequestLabels,
	type BoardPullRequestPresentation,
	type BoardSessionPresentation,
	type BoardColumnLabels,
} from "./SessionsBoardView";
import {
	boardKanbanColumnOrder,
	getKanbanColumnView,
	getSessionStatusView,
} from "./session-presentation";
import type { ExternalLinkProps } from "./external-link";

function ExternalLink({ ariaLabel, children, stopPropagation, ...props }: ExternalLinkProps) {
	return (
		<a
			{...props}
			aria-label={ariaLabel}
			onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
		>
			{children}
		</a>
	);
}

const columnLabels: BoardColumnLabels = {
	columnAria: (label) => `${label} sessions`,
};

const baseSession: BoardSessionPresentation = {
	id: "session-1",
	kanbanColumn: "building",
	provider: "codex",
	status: "idle",
	title: "portable task",
	updatedAt: "2026-08-09T10:00:00Z",
};

const progressLabels: BoardPullRequestLabels = {
	progress: ({ closed, draft, merged, open, total }) => {
		const parts = [`${merged} of ${total} ${total === 1 ? "PR" : "PRs"} merged`];
		if (open > 0) parts.push(`${open} open`);
		if (draft > 0) parts.push(`${draft} draft`);
		if (closed > 0) parts.push(`${closed} closed`);
		return parts.join(" · ");
	},
	short: "PR",
	states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
};

describe("SessionsBoardView", () => {
	it.each(["checking", "unavailable"] as const)("withholds provisional activity while %s", (statusReadiness) => {
		render(<SessionCardView externalLink={ExternalLink}
			labels={{ formatTime: () => "now", intakeIssue: (id) => id, pr: progressLabels, updatedAt: (at) => at }}
			renderAvatar={() => null}
			session={{ ...baseSession, status: "working", displayStatus: "Working", statusReadiness }} />);
		expect(screen.queryByText("Working")).not.toBeInTheDocument();
		expect(screen.getByText(statusReadiness === "checking" ? "Checking…" : "Unable to verify")).toBeInTheDocument();
	});

	it("renders one lane per Kanban column, newest first, with one scroller each", () => {
		const sessions: BoardSessionPresentation[] = [
			baseSession,
			{ ...baseSession, id: "later", title: "later task", updatedAt: "2026-08-09T12:00:00Z" },
			{
				...baseSession,
				id: "ready",
				kanbanColumn: "ready",
				status: "mergeable",
				title: "ready task",
			},
			{
				...baseSession,
				id: "attention",
				kanbanColumn: "needs_attention",
				status: "ci_failed",
				displayStatus: "CI failing",
				title: "attention task",
			},
			{
				...baseSession,
				id: "finished",
				kanbanColumn: "finished",
				status: "merged",
				displayStatus: "Merged",
				title: "finished task",
			},
		];
		render(
			<SessionsBoardGridView
				columns={boardKanbanColumnOrder.map((column) => getKanbanColumnView(column))}
				labels={columnLabels}
				renderSessionCard={(session) => <div data-testid={`card-${session.id}`}>{session.title}</div>}
				sessions={sessions}
			/>,
		);

		const buildingLane = screen.getByRole("region", { name: "Working sessions" });
		const buildingHeader = buildingLane.firstElementChild as HTMLElement;
		expect(buildingHeader).not.toHaveAttribute("style");
		// The lane's glyph, beside its visible name, so it carries no label of its own.
		const glyph = within(buildingLane).getByTestId("board-column-glyph");
		expect(glyph).toHaveAttribute("data-kanban-glyph", "building");
		expect(glyph).toHaveAttribute("aria-hidden", "true");
		const title = within(buildingLane).getByText("Working");
		expect(title).toHaveClass("text-xs", "font-medium");
		expect(title).not.toHaveClass("font-mono", "uppercase", "tracking-wide-sm");
		const count = within(buildingLane).getByText("2");
		expect(count).toHaveClass("tabular-nums", "text-xs");
		expect(count).not.toHaveClass("font-mono");
		expect(
			within(buildingLane)
				.getAllByTestId(/^card-/)
				.map((card) => card.textContent),
		).toEqual(["later task", "portable task"]);
		expect(buildingLane.querySelectorAll(".overflow-y-auto")).toHaveLength(1);

		expect(within(screen.getByRole("region", { name: "Ready to merge sessions" })).getByTestId("card-ready")).toBeInTheDocument();
		expect(within(screen.getByRole("region", { name: "Needs attention sessions" })).getByTestId("card-attention")).toBeInTheDocument();
		// Nothing automated picks up a card in Needs attention, and only that lane
		// says so, once, under its header.
		expect(within(screen.getByRole("region", { name: "Needs attention sessions" })).getByTestId("board-column-hint")).toHaveTextContent(
			"Nothing here is picked up automatically. Each card says what it needs from you.",
		);
		expect(screen.getAllByTestId("board-column-hint")).toHaveLength(1);
		expect(within(screen.getByRole("region", { name: "Finished sessions" })).getByTestId("card-finished")).toBeInTheDocument();
		// Empty lanes still render, so the five-column grid never collapses.
		expect(screen.getByRole("region", { name: "Validating sessions" })).toBeInTheDocument();
		expect(screen.queryByRole("region", { name: "In review sessions" })).not.toBeInTheDocument();
		expect(screen.getByTestId("board-horizontal-scroll")).toHaveClass("board-horizontal-scrollbar");
		// Every lane sits in one row, however many there are: a fixed column
		// count wrapped the fifth lane onto a second row and halved every lane.
		const grid = screen.getByRole("region", { name: "Working sessions" }).parentElement!;
		expect(grid).toHaveClass("grid-flow-col", "auto-cols-fr");
		expect(grid.className).not.toMatch(/\bgrid-cols-\d/);
	});

	it("pins attention-required sessions first inside every lane without changing lanes", () => {
		const columns = boardKanbanColumnOrder.map((column) => getKanbanColumnView(column));
		const sessions: BoardSessionPresentation[] = columns.flatMap(({ column }, index) => [
			{
				...baseSession,
				id: `${column}-newer`,
				kanbanColumn: column,
				status: column === "ready" ? "mergeable" : "idle",
				title: `${column} newer`,
				updatedAt: `2026-08-09T1${index}:00:00Z`,
			},
			{
				...baseSession,
				id: `${column}-attention`,
				kanbanColumn: column,
				status: "needs_input",
				title: `${column} attention`,
				updatedAt: "2026-08-08T09:00:00Z",
			},
		]);

		render(
			<SessionsBoardGridView
				columns={columns}
				labels={columnLabels}
				renderSessionCard={(session) => <div data-testid={`card-${session.id}`}>{session.title}</div>}
				sessions={sessions}
			/>,
		);

		for (const column of columns) {
			const lane = screen.getByRole("region", { name: `${column.label} sessions` });
			expect(
				within(lane)
					.getAllByTestId(/^card-/)
					.map((card) => card.textContent),
			).toEqual([`${column.column} attention`, `${column.column} newer`]);
		}
	});

	// A card waiting on a person's decision leads its lane, ahead of a red card
	// that is only failing, as its sidebar row leads the sidebar.
	it("puts cards waiting on a decision first in their lane, ahead of other attention cards", () => {
		const columns = boardKanbanColumnOrder.map((column) => getKanbanColumnView(column));
		const sessions: BoardSessionPresentation[] = [
			{ ...baseSession, id: "failing", kanbanColumn: "needs_attention", status: "ci_failed", displayStatus: "CI failing", title: "failing", updatedAt: "2026-08-09T12:00:00Z" },
			{ ...baseSession, id: "plain", kanbanColumn: "needs_attention", status: "idle", displayStatus: "Idle", title: "plain", updatedAt: "2026-08-09T13:00:00Z" },
			{ ...baseSession, id: "asking", kanbanColumn: "needs_attention", status: "idle", displayStatus: "Needs input", title: "asking", updatedAt: "2026-08-08T09:00:00Z" },
		];
		render(
			<SessionsBoardGridView
				columns={columns}
				labels={columnLabels}
				renderSessionCard={(session) => <div data-testid={`card-${session.id}`}>{session.title}</div>}
				sessions={sessions}
			/>,
		);
		const lane = screen.getByRole("region", { name: "Needs attention sessions" });
		expect(within(lane).getAllByTestId(/^card-/).map((card) => card.textContent)).toEqual(["asking", "failing", "plain"]);
	});

	it("pins display-status attention cards first inside the lane", () => {
		render(
			<SessionsBoardGridView
				columns={boardKanbanColumnOrder.map((column) => getKanbanColumnView(column))}
				labels={columnLabels}
				renderSessionCard={(session) => <div data-testid={`card-${session.id}`}>{session.title}</div>}
				sessions={[
					{
						...baseSession,
						id: "newer-neutral",
						kanbanColumn: "validating",
						status: "idle",
						title: "newer neutral",
						updatedAt: "2026-08-09T12:00:00Z",
					},
					{
						...baseSession,
						id: "older-attention",
						displayStatus: "Changes requested",
						kanbanColumn: "validating",
						status: "idle",
						title: "older attention",
						updatedAt: "2026-08-08T09:00:00Z",
					},
				]}
			/>,
		);

		const lane = screen.getByRole("region", { name: "Validating sessions" });
		expect(
			within(lane)
				.getAllByTestId(/^card-/)
				.map((card) => card.textContent),
		).toEqual(["older attention", "newer neutral"]);
	});

	it.each([
		{ displayStatus: "Blocked", status: "idle" as const },
		{ displayStatus: "Needs input", status: "idle" as const },
		{ displayStatus: "CI failing", status: "idle" as const },
		{ displayStatus: "Merge conflicts", status: "idle" as const },
		{ displayStatus: "Changes requested", status: "idle" as const },
		{ displayStatus: undefined, status: "ci_failed" as const },
		{ displayStatus: undefined, status: "changes_requested" as const },
	] as const)(
		"gives %s cards the persistent orange attention treatment",
		({ displayStatus, status }) => {
			render(
				<SessionCardView
					externalLink={ExternalLink}
					labels={{
						formatTime: () => "5m ago",
						intakeIssue: (id) => `Issue ${id}`,
						pr: {
							short: "PR",
							states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
						},
						updatedAt: (timestamp) => `Updated ${timestamp}`,
					}}
					renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
					session={{ ...baseSession, status, displayStatus }}
				/>,
			);

			const card = screen.getByTestId("board-session-card");
			expect(card).toHaveClass(
				"animate-attention-card-pulse",
				"border-status-needs-you",
				"bg-[color-mix(in_srgb,var(--color-status-needs-you)_8%,var(--color-surface))]",
			);
		},
	);

	it("shows a session branch as its topic and hides it when it only repeats the title", () => {
		const renderCard = (branch: string, title: string) =>
			render(
				<SessionCardView
					externalLink={ExternalLink}
					labels={{
						formatTime: () => "5m ago",
						intakeIssue: (id) => `Issue ${id}`,
						pr: progressLabels,
						updatedAt: (timestamp) => `Updated ${timestamp}`,
					}}
					onOpen={vi.fn()}
					renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
					session={{ ...baseSession, branch, title }}
				/>,
			);

		const first = renderCard("ao/agent-orchestrator-132/archived-sessions-label", "Rename the archive");
		const topic = screen.getByText("archived-sessions-label");
		expect(topic).toHaveAttribute("title", "ao/agent-orchestrator-132/archived-sessions-label");
		first.unmount();

		renderCard("ao/fix-login/root", "Fix login");
		expect(screen.queryByText("fix-login")).not.toBeInTheDocument();
	});

	it("leaves ordinary cards on the neutral surface", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={baseSession}
			/>,
		);

		const card = screen.getByTestId("board-session-card");
		expect(card).toHaveClass("border", "border-border", "bg-surface");
		expect(card).toHaveClass("rounded-lg");
		expect(card).not.toHaveClass("animate-attention-card-pulse", "border-status-needs-you");
	});

	it("does not show the attention border for non-attention display statuses", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, status: "changes_requested", displayStatus: "Awaiting review" }}
			/>,
		);

		expect(screen.getByTestId("board-session-card")).not.toHaveClass(
			"animate-attention-card-pulse",
			"border-status-needs-you",
		);
	});

	it("does not show attention styling when a custom status presentation overrides the card", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					status: "changes_requested",
					displayStatus: "Changes requested",
					statusPresentation: {
						className: "text-status-working",
						indicatorClassName: "bg-status-working",
						label: "Switching to Codex",
					},
				}}
			/>,
		);

		expect(screen.getByTestId("board-session-card")).not.toHaveClass(
			"animate-attention-card-pulse",
			"border-status-needs-you",
		);
	});

	it("renders a neutral card with grouped multi-PR, usage, and action presentation", () => {
		const onOpen = vi.fn();
		const { container } = render(
			<SessionCardView
				action={<button type="button">Restore</button>}
				branchAction={<button type="button">Copy branch</button>}
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				onOpen={onOpen}
				prs={[
					{
						commentCount: 1,
						number: 10,
						reviewers: [
							{
								id: "ada-lovelace",
								avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
							},
						],
						state: "open",
						url: "https://example.com/pull/10",
					},
					{
						commentCount: 1,
						number: 11,
						reviewers: [{ id: "grace-hopper" }],
						state: "open",
						url: "https://example.com/pull/11",
					},
					{ number: 12, state: "merged", url: "https://example.com/pull/12" },
				]}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, branch: "feat/portable" }}
				usage={{ accessibleLabel: "12,400 tokens", compactLabel: "12.4K tok" }}
			/>,
		);

		expect(screen.getByRole("link", { name: "PR #10 open" })).toHaveAttribute(
			"href",
			"https://example.com/pull/10",
		);
		expect(screen.getByRole("link", { name: "PR #11 open" })).toHaveAttribute(
			"href",
			"https://example.com/pull/11",
		);
		expect(screen.getByRole("link", { name: "PR #12 merged" })).toHaveAttribute(
			"href",
			"https://example.com/pull/12",
		);
		const reviewerAvatar = container.querySelector(
			'img[src="https://avatars.githubusercontent.com/u/1?v=4"]',
		);
		expect(reviewerAvatar).not.toBeNull();
		expect(reviewerAvatar).toHaveAttribute("src", "https://avatars.githubusercontent.com/u/1?v=4");
		expect(reviewerAvatar).toHaveAttribute("referrerpolicy", "no-referrer");
		const fallback = screen.getByText("GH");
		expect(fallback).toHaveAttribute("aria-hidden", "true");
		// The full label is real text, not an aria-label on a generic span, and
		// the compact form is hidden so it is not read out alongside it.
		expect(screen.getByText("12,400 tokens")).toHaveClass("sr-only");
		expect(screen.getByText("12.4K tok")).toHaveAttribute("aria-hidden", "true");
		expect(screen.getByText("5m ago")).toHaveAttribute("title", "Updated 2026-08-09T10:00:00Z");
		expect(screen.getByText("feat/portable")).toHaveClass("text-muted-foreground");
		expect(screen.getByText("5m ago")).toHaveClass("tabular-nums", "text-muted-foreground");

		fireEvent.click(screen.getByRole("button", { name: "portable task" }));
		expect(onOpen).toHaveBeenCalledOnce();
	});

	it("links the session's tracker issue before it has a PR", () => {
		const onOpen = vi.fn();
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				onOpen={onOpen}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					trackerIssue: { number: 42, repo: "acme/demo", url: "https://github.com/acme/demo/issues/42" },
				}}
			/>,
		);

		const issue = screen.getByRole("link", { name: "Issue acme/demo#42" });
		expect(issue).toHaveAttribute("href", "https://github.com/acme/demo/issues/42");
		expect(issue).toHaveTextContent("#42");
		issue.addEventListener("click", (event) => event.preventDefault());
		fireEvent.click(issue);
		expect(onOpen).not.toHaveBeenCalled();
	});

	it.each([
		[true, "Intake issue acme/demo#42"],
		[false, "Typed issue acme/demo#42"],
	])("labels an issue by where it came from (intake=%s)", (intake, name) => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Intake issue ${id}`,
					issue: (id) => `Typed issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				onOpen={vi.fn()}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					trackerIssue: { number: 42, repo: "acme/demo", url: "https://github.com/acme/demo/issues/42", intake },
				}}
			/>,
		);
		expect(screen.getByRole("link", { name })).toHaveAttribute("href", "https://github.com/acme/demo/issues/42");
	});

	it("keeps a crowded PR row wrapping instead of crushing entries past the card edge", () => {
		const { container } = render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "10h ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				prs={[5146, 5147, 5148, 5149, 5217, 5218, 5219, 5221, 5223, 5290].map((number) => ({
					number,
					state: "open" as const,
					url: `https://example.com/pull/${number}`,
				}))}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={baseSession}
			/>,
		);

		// Ten open PRs share one state, so they share one row. The card caps
		// them initially and wraps the full row once expanded; it must never
		// squeeze entries into a single line past the card edge.
		const row = screen.getByRole("link", { name: "PR #5146 open" }).parentElement;
		expect(row).toHaveClass("flex", "flex-wrap");

		expect(screen.getAllByRole("link", { name: /^PR #\d+ open$/ })).toHaveLength(6);
		fireEvent.click(screen.getByTestId("session-pr-overflow-toggle"));

		const links = screen.getAllByRole("link", { name: /^PR #\d+ open$/ });
		expect(links).toHaveLength(10);
		for (const link of links) {
			// Unshrinkable, so a full row wraps rather than compressing entries.
			expect(link).toHaveClass("shrink-0");
			// Capped at the row for the one case wrapping cannot fix — a single
			// entry wider than the row — which truncates inside the card instead.
			expect(link).toHaveClass("max-w-full");
		}

		// The number carries no box of its own to be clipped by, so it needs to
		// truncate; otherwise it is the glyphs that escape the card.
		const number = screen.getByText("#5146");
		expect(number).toHaveClass("truncate");
		expect(container.querySelector(".pr-link")).toBe(links[0]);
	});

	it("uses the shared loading and error fallback for reviewer avatars", () => {
		const avatarUrl = "https://avatars.githubusercontent.com/ada?size=64";
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				prs={[{
					commentCount: 1,
					number: 10,
					reviewers: [{ id: "ada-lovelace", avatarUrl }],
					state: "open",
					url: "https://example.com/pull/10",
				}]}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={baseSession}
			/>,
		);

		const prLink = screen.getByRole("link", { name: "PR #10 open" });
		const image = prLink.querySelector("img");
		expect(prLink).toHaveTextContent("AL");
		expect(image).toHaveAttribute("src", avatarUrl);
		if (image) fireEvent.load(image);
		expect(prLink).not.toHaveTextContent("AL");
		if (image) fireEvent.error(image);
		expect(prLink).toHaveTextContent("AL");
		expect(prLink.querySelector("img")).not.toBeInTheDocument();
	});

	it("shows exact PR completion on completed and terminated cards without changing their status", () => {
		const card = (
			status: BoardSessionPresentation["status"],
			prs: BoardPullRequestPresentation[],
		) => (
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: progressLabels,
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				prs={prs}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, status }}
			/>
		);
		const mixed: BoardPullRequestPresentation[] = [
			{ number: 10, state: "merged", url: "https://example.com/pull/10" },
			{ number: 11, state: "open", url: "https://example.com/pull/11" },
		];
		const { rerender } = render(card("terminated", mixed));

		expect(screen.getByText("Terminated")).toBeInTheDocument();
		const mixedProgress = screen.getByTestId("session-pr-progress");
		expect(mixedProgress).toHaveTextContent(
			"1 of 2 PRs merged · 1 open",
		);
		expect(mixedProgress).toHaveAttribute("title", "1 of 2 PRs merged · 1 open");
		expect(mixedProgress).toHaveClass("col-span-2", "truncate");

		rerender(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: progressLabels,
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				prs={[
					{ number: 10, state: "merged", url: "https://example.com/pull/10" },
					{ number: 11, state: "merged", url: "https://example.com/pull/11" },
				]}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, status: "merged", isTerminated: true }}
			/>,
		);
		expect(screen.getByText("Merged")).toBeInTheDocument();
		expect(screen.getByTestId("session-pr-progress")).toHaveTextContent("2 of 2 PRs merged");

		rerender(
			card("terminated", [
				{ number: 10, state: "closed", url: "https://example.com/pull/10" },
				{ number: 11, state: "draft", url: "https://example.com/pull/11" },
			]),
		);
		expect(screen.getByTestId("session-pr-progress")).toHaveTextContent(
			"0 of 2 PRs merged · 1 draft · 1 closed",
		);

		rerender(card("pr_open", mixed));
		expect(screen.queryByTestId("session-pr-progress")).not.toBeInTheDocument();

		rerender(card("terminated", []));
		expect(screen.queryByTestId("session-pr-progress")).not.toBeInTheDocument();
	});

	it("hides PR progress for a live merged session that has not actually terminated", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "5m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: progressLabels,
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				prs={[
					{ number: 10, state: "merged", url: "https://example.com/pull/10" },
					{ number: 11, state: "open", url: "https://example.com/pull/11" },
				]}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, status: "merged", isTerminated: false }}
			/>,
		);
		expect(screen.queryByTestId("session-pr-progress")).not.toBeInTheDocument();
	});

	it("truncates the status before card metrics can collide", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1h ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, status: "review_pending" }}
				usage={{ accessibleLabel: "24,600,000 tokens", compactLabel: "24.6M tok" }}
			/>,
		);

		const statusLabel = screen.getByText("Review pending");
		const status = statusLabel.parentElement;
		const statusSlot = status?.parentElement;
		const metadataRow = statusSlot?.parentElement;
		expect(statusLabel).toHaveClass("min-w-0", "truncate");
		expect(status).toHaveClass("min-w-0", "max-w-full");
		expect(statusSlot).toHaveClass("min-w-0", "flex-1");
		expect(metadataRow).toHaveClass("grid", "grid-cols-[minmax(0,1fr)_auto]", "items-center");
		expect(metadataRow).not.toHaveClass("flex-wrap");
		expect(screen.getByText("24.6M tok").parentElement).toHaveClass("shrink-0", "whitespace-nowrap");
	});

	it("prints the daemon's display status in place of the derived status label", () => {
		const labels = {
			formatTime: () => "1h ago",
			intakeIssue: (id: string) => `Issue ${id}`,
			pr: {
				short: "PR",
				states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
			},
			updatedAt: (timestamp: string) => `Updated ${timestamp}`,
		};
		const { rerender } = render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					displayStatus: "Fixing CI failures",
					kanbanColumn: "validating",
					status: "ci_failed",
				}}
			/>,
		);
		expect(screen.getByText("Fixing CI failures")).toBeInTheDocument();

		// A daemon too old to derive one leaves the status badge in charge.
		rerender(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, status: "ci_failed" }}
			/>,
		);
		expect(screen.queryByText("Fixing CI failures")).not.toBeInTheDocument();
		expect(screen.getByText(getSessionStatusView("ci_failed").label)).toBeInTheDocument();
	});

	it("counts a multi-PR session's other PRs beside the daemon's status", () => {
		const labels = {
			formatTime: () => "1h ago",
			intakeIssue: (id: string) => `Issue ${id}`,
			pr: {
				short: "PR",
				states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
			},
			updatedAt: (timestamp: string) => `Updated ${timestamp}`,
		};
		const session: BoardSessionPresentation = {
			...baseSession,
			displayStatus: "Needs approval",
			kanbanColumn: "ready",
			prMix: { lead: "2 awaiting review", detail: "1 waiting on #8277" },
			status: "review_pending",
		};
		const { rerender } = render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={session}
			/>,
		);
		expect(screen.getByTestId("session-status")).toHaveTextContent("2 awaiting review · 1 waiting on #8277");
		expect(screen.queryByText("Needs approval")).not.toBeInTheDocument();

		// What happens next gets its own muted line under the status, so a loop
		// that will pick the work up reads differently from a stall, and a narrow
		// lane cannot cut it off.
		rerender(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, displayStatus: "Merge conflicts", kanbanColumn: "validating", nextStep: "Follow-up due 11:16 (reminded 1 of 3)", status: "idle" }}
			/>,
		);
		expect(screen.getByTestId("session-status")).toHaveTextContent(/^Merge conflicts$/);
		expect(screen.getByTestId("session-next-step")).toHaveTextContent("Follow-up due 11:16 (reminded 1 of 3)");

		// A PR another waits on is named by number, and the number opens it.
		rerender(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					displayStatus: "Draft",
					kanbanColumn: "needs_attention",
					nextStep: "Waiting on #11855 (immybot-459), which needs your approval",
					nextStepLinks: [{ text: "#11855", url: "https://github.com/immense/immybot/pull/11855" }],
					status: "idle",
				}}
			/>,
		);
		expect(screen.getByTestId("session-next-step")).toHaveTextContent("Waiting on #11855 (immybot-459), which needs your approval");
		expect(within(screen.getByTestId("session-next-step")).getByRole("link", { name: "#11855" })).toHaveAttribute("href", "https://github.com/immense/immybot/pull/11855");

		// The daemon's phrase decides the tone even where the older derived status still reads mergeable.
		rerender(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, displayStatus: "Waiting on base PR", kanbanColumn: "ready", status: "mergeable" }}
			/>,
		);
		expect(screen.getByTestId("session-status")).toHaveTextContent("Waiting on base PR");
		expect(screen.getByTestId("session-status")).not.toHaveClass("text-success");

		// While the status is still being checked, the counts stay out of it.
		rerender(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...session, statusReadiness: "checking" }}
			/>,
		);
		expect(screen.getByTestId("session-status")).not.toHaveTextContent("1 waiting on #8277");
	});

	it("translates the daemon's display status instead of printing raw English", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1h ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					displayStatus: "Fixing CI failures",
					kanbanColumn: "validating",
					status: "ci_failed",
				}}
				translate={(key) => (key === "displayStatus.fixingCiFailures" ? "CI-Fehler werden behoben" : key)}
			/>,
		);

		expect(screen.getByText("CI-Fehler werden behoben")).toBeInTheDocument();
	});

	it("shows a display status this build does not recognize as raw English rather than a key", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1h ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, displayStatus: "Rebasing onto main", status: "pr_open" }}
				translate={(key) => `translated:${key}`}
			/>,
		);

		expect(screen.getByText("Rebasing onto main")).toBeInTheDocument();
	});

	it("styles the display status with the daemon-owned Kanban column", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1h ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					displayStatus: "Fixing CI failures",
					kanbanColumn: "validating",
					status: "ci_failed",
				}}
			/>,
		);

		const label = screen.getByText("Fixing CI failures");
		const status = label.parentElement;
		expect(status).toHaveAttribute("data-kanban-column", "validating");
		expect(status).toHaveClass("text-status-validating");
		expect(status).not.toHaveClass("rounded-sm", "border");
		expect(status?.style.getPropertyValue("--session-status-tone")).toBe("");
		expect(status?.querySelector(".rounded-full")).toBeNull();
	});

	// A task done with no PR must not read as a merged PR: only a merged PR
	// draws the merge, and the Finished lane's own glyph is the check.
	it("draws a Finished card's glyph from how its work ended", () => {
		const glyphShape = (displayStatus: string, prs: BoardPullRequestPresentation[]) => {
			const { unmount } = render(
				<SessionCardView
					externalLink={ExternalLink}
					labels={{
						formatTime: () => "1h ago",
						intakeIssue: (id) => `Issue ${id}`,
						pr: { short: "PR", states: { closed: "closed", draft: "draft", merged: "merged", open: "open" } },
						updatedAt: (timestamp) => `Updated ${timestamp}`,
					}}
					prs={prs}
					renderAvatar={() => null}
					session={{ ...baseSession, displayStatus, kanbanColumn: "finished", status: "idle" }}
				/>,
			);
			const glyph = screen.getByTestId("session-status-glyph");
			expect(glyph).toHaveAttribute("data-kanban-glyph", "finished");
			const shape = glyph.querySelector("svg")!.getAttribute("class")!.match(/icon-[a-z-]+/)![0];
			unmount();
			return shape;
		};
		const pr = (state: BoardPullRequestPresentation["state"]): BoardPullRequestPresentation => ({
			number: 7,
			state,
			url: "https://github.com/acme/app/pull/7",
		});
		expect(glyphShape("Done", [])).toBe("icon-circle-check");
		expect(glyphShape("Merged", [pr("merged")])).toBe("icon-git-merge");
		expect(glyphShape("Closed without merge", [pr("closed")])).toBe("icon-git-pull-request-closed");

		render(
			<SessionsBoardGridView
				columns={boardKanbanColumnOrder.map((column) => getKanbanColumnView(column))}
				labels={columnLabels}
				renderSessionCard={() => null}
				sessions={[]}
			/>,
		);
		const header = within(screen.getByRole("region", { name: "Finished sessions" })).getByTestId("board-column-glyph");
		expect(header.querySelector("svg")!.getAttribute("class")).toContain("icon-circle-check");
	});

	// An older daemon leaves a merged PR in "ready"; it shows in Finished, purple.
	it.each(["Merged", undefined])("paints an older daemon's merged Ready card purple, in Finished (display status %s)", (displayStatus) => {
		const { container } = render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1h ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					displayStatus,
					kanbanColumn: "ready",
					status: "merged",
				}}
			/>,
		);

		const status = container.querySelector('[data-kanban-column="finished"]');
		expect(status).toHaveClass("text-status-merged");
		expect(status).not.toHaveClass("text-status-ready");
	});

	it("keeps a supplied status line's own color on a merged card without a display status", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1h ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						short: "PR",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{
					...baseSession,
					displayStatus: undefined,
					kanbanColumn: "ready",
					status: "merged",
					statusPresentation: {
						className: "text-status-working",
						indicatorClassName: "bg-status-working",
						label: "Sam working",
					},
				}}
			/>,
		);

		const status = screen.getByText("Sam working").parentElement;
		expect(status).toHaveClass("text-status-working");
		expect(status).not.toHaveClass("text-status-merged");
	});

	it("caps merged PRs to the most recent entries and expands on demand without opening the card", () => {
		const onOpen = vi.fn();
		const mergedNumbers = [8853, 8947, 9001, 9120, 9125, 9137, 9155, 9157, 9162, 9202, 9218, 9220];
		const prs: BoardPullRequestPresentation[] = [
			{ number: 9203, state: "draft", url: "https://example.com/pull/9203" },
			...mergedNumbers.map((number) => ({
				number,
				state: "merged" as const,
				url: `https://example.com/pull/${number}`,
			})),
		];
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: progressLabels,
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				onOpen={onOpen}
				prs={prs}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={{ ...baseSession, status: "terminated", isTerminated: true }}
			/>,
		);

		expect(screen.getByRole("link", { name: "PR #9203 draft" })).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "PR #9202 merged" })).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "PR #9218 merged" })).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "PR #9220 merged" })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "PR #8853 merged" })).not.toBeInTheDocument();
		expect(screen.getByTestId("session-pr-progress")).toHaveTextContent("12 of 13 PRs merged");

		const toggle = screen.getByTestId("session-pr-overflow-toggle");
		expect(toggle).toHaveTextContent("+9 more");
		expect(toggle).toHaveAttribute("aria-expanded", "false");

		fireEvent.click(toggle);
		expect(onOpen).not.toHaveBeenCalled();
		expect(toggle).toHaveTextContent("Show less");
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByRole("link", { name: "PR #8853 merged" })).toBeInTheDocument();

		fireEvent.click(toggle);
		expect(onOpen).not.toHaveBeenCalled();
		expect(toggle).toHaveTextContent("+9 more");
		expect(screen.queryByRole("link", { name: "PR #8853 merged" })).not.toBeInTheDocument();
	});

	it("caps total PRs while prioritizing open and draft PRs over merged ones", () => {
		const openNumbers = [101, 102, 103, 104, 105, 106, 107];
		const prs: BoardPullRequestPresentation[] = [
			...openNumbers.map((number) => ({
				number,
				state: "open" as const,
				url: `https://example.com/pull/${number}`,
			})),
			{ number: 90, state: "merged", url: "https://example.com/pull/90" },
			{ number: 91, state: "merged", url: "https://example.com/pull/91" },
		];
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={{
					formatTime: () => "1m ago",
					intakeIssue: (id) => `Issue ${id}`,
					pr: {
						more: (count) => `+${count} extra`,
						short: "PR",
						showLess: "Collapse",
						states: { closed: "closed", draft: "draft", merged: "merged", open: "open" },
					},
					updatedAt: (timestamp) => `Updated ${timestamp}`,
				}}
				prs={prs}
				renderAvatar={(provider) => <span role="img" aria-label={provider}>C</span>}
				session={baseSession}
			/>,
		);

		for (const number of [101, 102, 103, 104, 105, 106]) {
			expect(screen.getByRole("link", { name: `PR #${number} open` })).toBeInTheDocument();
		}
		expect(screen.queryByRole("link", { name: "PR #107 open" })).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "PR #91 merged" })).not.toBeInTheDocument();

		const toggle = screen.getByTestId("session-pr-overflow-toggle");
		expect(toggle).toHaveTextContent("+3 extra");
		fireEvent.click(toggle);
		expect(toggle).toHaveTextContent("Collapse");
		expect(screen.getByRole("link", { name: "PR #107 open" })).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "PR #91 merged" })).toBeInTheDocument();
	});
});

describe("limitBoardPullRequests", () => {
	const pr = (number: number, state: BoardPullRequestPresentation["state"]): BoardPullRequestPresentation => ({
		number,
		state,
		url: `https://example.com/pull/${number}`,
	});

	it("returns all PRs unchanged when within both merged and total limits", () => {
		const prs = [pr(1, "open"), pr(2, "draft"), pr(3, "merged"), pr(4, "merged"), pr(5, "closed")];
		expect(limitBoardPullRequests(prs)).toEqual({ hiddenCount: 0, visible: prs });
	});

	it("caps merged and closed PRs to the latest 3 even when there are no open PRs", () => {
		const prs = [1, 2, 3, 4, 5].map((n) => pr(n, "merged"));
		const result = limitBoardPullRequests(prs);
		expect(result.hiddenCount).toBe(2);
		expect(result.visible.map((p) => p.number)).toEqual([3, 4, 5]);
	});

	it("shrinks settled PR slots when open PRs use most of the total budget", () => {
		const prs = [
			pr(1, "open"),
			pr(2, "open"),
			pr(3, "open"),
			pr(4, "open"),
			pr(5, "open"),
			pr(10, "merged"),
			pr(11, "merged"),
			pr(12, "merged"),
		];
		const result = limitBoardPullRequests(prs);
		expect(result.hiddenCount).toBe(2);
		expect(result.visible.map((p) => p.number)).toEqual([1, 2, 3, 4, 5, 12]);
	});
});

// immybot-485 waits on #11991, which immybot-497 owns: the card links the PR
// (opened outside the app) and the session (opened in it), and neither click
// opens the card itself.
describe("SessionCardView next-step links", () => {
	const labels = { formatTime: () => "now", intakeIssue: (id: string) => id, pr: progressLabels, updatedAt: (at: string) => at };
	const waiting: BoardSessionPresentation = {
		...baseSession,
		displayStatus: "Waiting on base PR",
		kanbanColumn: "ready",
		nextStep: "Waiting on #11991 (immybot-497) to land",
		nextStepLinks: [
			{ text: "#11991", url: "https://github.com/immense/immybot/pull/11991" },
			{ text: "immybot-497", session: "immybot-497" },
		],
		prMix: { detail: "1 waiting on #11991" },
		status: "idle",
	};

	it("links the base PR and its session", () => {
		const onOpen = vi.fn();
		const openOwner = vi.fn();
		const openSessionFor = vi.fn((id: string) => (id === "immybot-497" ? openOwner : undefined));
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				onOpen={onOpen}
				openSessionFor={openSessionFor}
				renderAvatar={() => null}
				session={waiting}
			/>,
		);
		const card = screen.getByTestId("board-session-card");
		for (const link of within(card).getAllByRole("link", { name: "#11991" })) {
			expect(link).toHaveAttribute("href", "https://github.com/immense/immybot/pull/11991");
			fireEvent.click(link);
		}
		fireEvent.click(within(card).getByRole("button", { name: "immybot-497" }));
		expect(openOwner).toHaveBeenCalledTimes(1);
		expect(onOpen).not.toHaveBeenCalled();
	});

	it("leaves a session it cannot open, and a longer number, as text", () => {
		render(
			<SessionCardView
				externalLink={ExternalLink}
				labels={labels}
				openSessionFor={() => undefined}
				renderAvatar={() => null}
				session={{ ...waiting, nextStep: "Follow-up due now · blocks #11991", nextStepLinks: [{ text: "#1199", url: "https://example.com/1199" }, { text: "immybot-497", session: "immybot-497" }] }}
			/>,
		);
		const step = screen.getByTestId("session-next-step");
		expect(step).toHaveTextContent("Follow-up due now · blocks #11991");
		expect(within(step).queryByRole("link")).toBeNull();
		expect(within(step).queryByRole("button")).toBeNull();
	});
});
