import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MoveError, type MoveResult } from "../../../lib/move-session";
import type { MoveFitness } from "../../MoveStaysHere";
import type { WorkspaceSession } from "../../../types/workspace";

const capture = vi.hoisted(() => vi.fn(async (_event: string, _properties?: Record<string, unknown>) => true));
vi.mock("../../../lib/telemetry", async (importOriginal) => ({ ...(await importOriginal<object>()), captureRendererEvent: capture }));
vi.mock("../../../lib/cloud-suggestions/daemon", async (importOriginal) => ({ ...(await importOriginal<object>()), reportRequestOutcome: vi.fn(async () => undefined) }));

// Each session's move is scripted: what its checks find and how its move ends.
type Script = { unavailable?: string; access?: "sign_in" | "github"; completeError?: boolean; changes?: number; untracked?: boolean; withheld?: number; outcome: "moved" | "failed"; newProject?: boolean; fitness?: MoveFitness };
const scripts = vi.hoisted(() => new Map<string, Script>());
const started = vi.hoisted(() => [] as string[]);
// The Cloud project each start was told to move into ("" for none: it creates one when Cloud has none).
const startedInto = vi.hoisted(() => [] as string[]);
vi.mock("../../../hooks/useSessionMove", () => ({
	useSessionMove: (session: WorkspaceSession) => {
		const script = scripts.get(session.id) ?? { outcome: "moved" };
		const [result, setResult] = useState<MoveResult>();
		const [error, setError] = useState<Error>();
		const [moving, setMoving] = useState(false);
		const created = useRef<string>(undefined);
		return {
			loading: false,
			unavailable: script.unavailable,
			access: script.access,
			target: script.unavailable ? undefined : { orgId: "org", projectId: "cp", harness: "claude-code" },
			changes: Array.from({ length: script.changes ?? 0 }, (_, i) => ({ path: `f${i}`, status: "modified", untracked: script.untracked })),
			withheld: Array.from({ length: script.withheld ?? 0 }, (_, i) => `.env${i}`),
			fitness: script.fitness,
			branch: `branch-${session.id}`,
			repo: "github.com/acme/api",
			project: script.newProject ? undefined : { id: "cp" },
			step: moving ? "export" : undefined,
			result,
			error,
			moving,
			createdProjectId: () => created.current,
			start: async (options: { projectId?: string } = {}) => {
				started.push(session.id);
				startedInto.push(options.projectId ?? "");
				setMoving(true);
				await Promise.resolve();
				setMoving(false);
				// With no Cloud project for the repository, the move creates one unless told which to use.
				const projectId = script.newProject ? options.projectId ?? `created-by-${session.id}` : "cp";
				if (script.newProject && !options.projectId) created.current = projectId;
				if ((scripts.get(session.id) ?? script).outcome === "failed") {
					setError(new MoveError("push refused", "export", "MOVE_REMOTE_AHEAD", true));
					return undefined;
				}
				const moved = { projectId, sessionId: `cloud-${session.id}`, conversation: "transcript", ...(script.completeError ? { completeError: new Error("complete failed") } : {}) } as MoveResult;
				setError(undefined);
				setResult(moved);
				return moved;
			},
		};
	},
}));

import { MoveSessionsDialog } from "../MoveSessionsDialog";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../../../lib/cloud-suggestions/store";
import type { CloudSuggestion } from "../../../lib/cloud-suggestions/types";
import { useUiStore } from "../../../stores/ui-store";
import { renderWithApp, workerSession } from "./helpers";

const suggestion: CloudSuggestion = { ruleId: "plan_workers_strain", surface: "orchestrator_chat", priority: 50, subjectSessionId: "o1", targetSessionIds: ["w1", "w2", "w3"], workers: 3, reason: {} };
const sessions = [workerSession("w1"), workerSession("w2", { activity: { state: "active" } as WorkspaceSession["activity"] }), workerSession("w3")];

function open(ids = ["w1", "w2", "w3"]) {
	act(() => {
		useCloudSuggestionsStore.getState().markShown(suggestion, Date.now());
		useCloudSuggestionsStore.getState().publish({ visible: [suggestion], signals: {}, now: Date.now() });
		useCloudSuggestionsStore.getState().openBatchMove({ sessionIds: ids, suggestion, surface: "orchestrator_chat" });
	});
}

beforeEach(() => {
	window.localStorage.clear();
	resetCloudSuggestionsStore();
	scripts.clear();
	started.length = 0;
	startedInto.length = 0;
	capture.mockClear();
	useUiStore.setState({ globalToast: null } as never);
});

describe("moving several sessions", () => {
	it("lists each session with what it would push", () => {
		scripts.set("w1", { changes: 2, outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByRole("heading", { name: "Move 3 sessions to cloud" })).toBeInTheDocument();
		expect(screen.getByText("2 uncommitted files")).toBeInTheDocument();
		expect(screen.getByText("No uncommitted files · Working. Moving stops it first.")).toBeInTheDocument();
		expect(screen.getByText("branch-w3")).toBeInTheDocument();
		expect(screen.getByText(/with its uncommitted files as one commit/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeEnabled();
	});

	it("warns about untracked and secret files the way the single move does", () => {
		scripts.set("w1", { changes: 1, untracked: true, withheld: 1, outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByText(/They are committed and pushed too, so check them for secrets/)).toBeInTheDocument();
		expect(screen.getByText(/Secret environment files such as .env are never pushed/)).toBeInTheDocument();
	});

	it("moves them one after another, closes, and records the suggestion accepted", async () => {
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3"]);
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.objectContaining({ rule: "plan_workers_strain", result: "moved" }));
		expect(useCloudSuggestionsStore.getState().history.open).toEqual({});
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
	});

	it("creates a repository's Cloud project once and moves the rest into it", async () => {
		for (const id of ["w1", "w2", "w3"]) scripts.set(id, { outcome: "moved", newProject: true });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3"]);
		expect(startedInto).toEqual(["", "created-by-w1", "created-by-w1"]);
	});

	it("reuses a project the first move created even when that move failed later", async () => {
		scripts.set("w1", { outcome: "failed", newProject: true });
		scripts.set("w2", { outcome: "moved", newProject: true });
		scripts.set("w3", { outcome: "moved", newProject: true });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await screen.findByText(/2 of 3 moved/);
		expect(startedInto).toEqual(["", "created-by-w1", "created-by-w1"]);
	});

	it("disables the move while nothing can move", () => {
		for (const id of ["w1", "w2", "w3"]) scripts.set(id, { unavailable: "Claude Code isn't connected in Orchestrator Cloud.", outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeDisabled();
	});

	it("skips a session that cannot move and says why", () => {
		scripts.set("w3", { unavailable: "w3 is on the default branch", outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByText("w3 is on the default branch")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeEnabled();
	});

	it("shows a failed move's error, keeps the dialog, and offers to try again", async () => {
		scripts.set("w2", { outcome: "failed" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await screen.findByText("2 of 3 moved. The others stay on this computer; each row says why.");
		expect(screen.getAllByRole("alert").some((node) => node.textContent?.includes("push refused"))).toBe(true);
		expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.objectContaining({ result: "partial" }));
		// Trying again moves the failed one and closes, without counting the acceptance twice.
		scripts.set("w2", { outcome: "moved" });
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3", "w2"]);
		expect(capture.mock.calls.filter(([event]) => event === "ao.renderer.cloud_suggestion_accepted")).toHaveLength(1);
	});

	it("does not record acceptance when nothing moved", async () => {
		for (const id of ["w1", "w2", "w3"]) scripts.set(id, { outcome: "failed" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await screen.findByText(/0 of 3 moved/);
		expect(capture).not.toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.anything());
		expect(Object.keys(useCloudSuggestionsStore.getState().history.open)).toHaveLength(1);
	});

	it("Cancel leaves everything as it was", async () => {
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(useCloudSuggestionsStore.getState().batchMove).toBeUndefined();
		expect(started).toEqual([]);
		expect(Object.keys(useCloudSuggestionsStore.getState().history.open)).toHaveLength(1);
	});

	it("leaves out sessions that can no longer move", () => {
		renderWithApp(<MoveSessionsDialog />, [workerSession("w1"), workerSession("w2", { movedTo: { orgId: "o", sessionId: "c" } }), workerSession("w3", { isTerminated: true })]);
		open();
		expect(screen.getByRole("heading", { name: "Move 1 session to cloud" })).toBeInTheDocument();
	});
});

// MoveCloudAccess's own sign-in and GitHub steps are covered by MoveSessionDialog.test.tsx.
vi.mock("../../MoveCloudAccess", () => ({
	MoveCloudAccess: ({ access, repos }: { access: string; repos?: string[] }) => <p data-testid="move-access">{access}:{(repos ?? []).join(",")}</p>,
}));

describe("what the moves need first", () => {
	it("asks once above the rows: signing in first, then GitHub for each repository", async () => {
		scripts.set("w1", { outcome: "moved", unavailable: "Sign in", access: "sign_in" });
		scripts.set("w2", { outcome: "moved", unavailable: "GitHub", access: "github" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w2"]);
		expect(await screen.findByTestId("move-access")).toHaveTextContent("sign_in:");
		expect(screen.getAllByText("Waiting on the step above")).toHaveLength(2);
		expect(screen.getByTestId("move-sessions-submit")).toBeDisabled();
	});

	it("names the repositories GitHub must reach once signed in", async () => {
		scripts.set("w1", { outcome: "moved", unavailable: "GitHub", access: "github" });
		scripts.set("w3", { outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		expect(await screen.findByTestId("move-access")).toHaveTextContent("github:acme/api");
	});
});

describe("after the moves", () => {
	it("stays open and says so when a session moved but this computer could not finish it", async () => {
		scripts.set("w1", { outcome: "moved" });
		scripts.set("w3", { outcome: "moved", completeError: true });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("move-sessions-submit"));
		expect(await screen.findByText(/This computer has not marked it as moved yet/)).toBeTruthy();
		expect(screen.getByTestId("move-sessions-dialog")).toBeTruthy();
		expect(useUiStore.getState().globalToast).toBeFalsy();
	});

	it("keeps asking for access after moving the sessions that were ready", async () => {
		scripts.set("w1", { outcome: "moved" });
		scripts.set("w3", { outcome: "moved", unavailable: "GitHub", access: "github" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("move-sessions-submit"));
		await waitFor(() => expect(started).toEqual(["w1"]));
		expect(await screen.findByTestId("move-access")).toHaveTextContent("github:acme/api");
	});
});

describe("what counts as the whole batch", () => {
	it("closes with the success toast when every session that could move moved", async () => {
		scripts.set("w1", { outcome: "moved" });
		scripts.set("w3", { outcome: "moved", unavailable: "The move includes Git LFS files, which cannot move yet." });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open(["w1", "w3"]);
		const user = userEvent.setup();
		await user.click(await screen.findByTestId("move-sessions-submit"));
		await waitFor(() => expect(useCloudSuggestionsStore.getState().batchMove).toBeUndefined());
		expect(useUiStore.getState().globalToast?.title).toBeTruthy();
		const accepted = capture.mock.calls.find(([event]) => event === "ao.renderer.cloud_suggestion_accepted");
		expect(accepted?.[1]).toMatchObject({ result: "moved" });
	});
});

describe("what stays on this computer", () => {
	const needsThisComputer: MoveFitness = {
		verdict: "block",
		checkedAt: "2026-12-18T09:00:00Z",
		touches: 3,
		findings: [
			{ code: "outside_run", severity: "block", summary: "Runs scripts outside the repository.", remedy: "Commit them.", evidence: [{ source: "command", sample: "~/ops/backup/run.sh" }] },
			{ code: "local_key_file", severity: "block", summary: "Reads a key.", remedy: "Add it.", evidence: [{ source: "command", sample: "~/ops/backup/.api_key" }] },
		],
	};

	it("says what each session leaves here and starts with only the ones that can run without it", async () => {
		scripts.set("w1", { outcome: "moved", fitness: needsThisComputer });
		scripts.set("w2", { outcome: "moved", fitness: { verdict: "ok", checkedAt: "2026-12-18T09:00:00Z", touches: 0, findings: [] } });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		const row = screen.getByText("billing: w1").closest("li") as HTMLElement;
		expect(within(row).getByText("Runs ~/ops/backup/run.sh, outside the repository")).toBeInTheDocument();
		expect(within(row).getByText("Reads a key kept on this computer: ~/ops/backup/.api_key")).toBeInTheDocument();
		expect(screen.getByRole("checkbox", { name: "Move billing: w1" })).not.toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Move billing: w2" })).toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Move billing: w3" })).toBeChecked();
		expect(screen.getByRole("heading", { name: "Move 2 sessions to cloud" })).toBeInTheDocument();
		expect(screen.getByText("Each worktree here is then removed, ignored files included.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w2", "w3"]);
	});

	it("moves a session that needs this computer only on an explicit Move anyway", async () => {
		scripts.set("w1", { outcome: "moved", fitness: needsThisComputer });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("checkbox", { name: "Move billing: w1" }));
		const submit = screen.getByRole("button", { name: "Move to cloud" });
		expect(submit).toBeDisabled();
		await userEvent.click(screen.getByRole("checkbox", { name: /^Move anyway/ }));
		expect(submit).toBeEnabled();
		await userEvent.click(submit);
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3"]);
	});

	const keepsSomethingHere: MoveFitness = {
		verdict: "warn",
		checkedAt: "2026-12-18T09:00:00Z",
		touches: 0,
		findings: [{ code: "secret_env_file", severity: "warn", summary: "Has secret environment files.", remedy: "Add the values.", evidence: [{ source: "worktree", sample: ".env" }] }],
	};
	const fit: MoveFitness = { verdict: "ok", checkedAt: "2026-12-18T09:00:00Z", touches: 0, findings: [] };

	function openSuggested(review: string[], kept: string[]) {
		const banner: CloudSuggestion = { ruleId: "parallel_sessions", surface: "session_list", priority: 30, targetSessionIds: ["w1", "w2"], reviewSessionIds: review, keptSessionIds: kept, reason: { runningSessions: 6 } };
		act(() => {
			useCloudSuggestionsStore.getState().markShown(banner, Date.now());
			useCloudSuggestionsStore.getState().openBatchMove({ sessionIds: ["w1", "w2", "w3"], suggestion: banner, surface: "session_list" });
		});
	}

	it("from a suggestion ticks fit sessions, lists warn ones unticked with their reason, and block ones as staying here", async () => {
		scripts.set("w1", { outcome: "moved", fitness: fit });
		scripts.set("w2", { outcome: "moved", fitness: keepsSomethingHere });
		scripts.set("w3", { outcome: "moved", fitness: needsThisComputer });
		renderWithApp(<MoveSessionsDialog />, sessions);
		openSuggested(["w2"], ["w3"]);
		expect(screen.getByRole("checkbox", { name: "Move billing: w1" })).toBeChecked();
		const warnRow = screen.getByText("billing: w2").closest("li") as HTMLElement;
		expect(within(warnRow).getByRole("checkbox", { name: "Move billing: w2" })).not.toBeChecked();
		expect(within(warnRow).getByText("Secret environment files: .env")).toBeInTheDocument();
		expect(screen.getByText("Sessions that use something on this computer start unticked. Tick one to move it anyway.")).toBeInTheDocument();
		const staying = screen.getByRole("list", { name: "Stays on this computer" });
		expect(within(staying).getByText("billing: w3")).toBeInTheDocument();
		expect(within(staying).getByRole("checkbox", { name: "Move billing: w3" })).not.toBeChecked();
		expect(screen.getByRole("list", { name: "Sessions to move" })).not.toHaveTextContent("billing: w3");
		expect(screen.getByRole("heading", { name: "Move 1 session to cloud" })).toBeInTheDocument();
		// A block session moves only on Move anyway; a warn one on its own tick.
		await userEvent.click(within(staying).getByRole("checkbox", { name: "Move billing: w3" }));
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeDisabled();
		await userEvent.click(within(staying).getByRole("checkbox", { name: "Move billing: w3" }));
		await userEvent.click(within(warnRow).getByRole("checkbox", { name: "Move billing: w2" }));
		expect(screen.queryByTestId("move-anyway")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2"]);
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.objectContaining({ rule: "parallel_sessions", result: "moved", fit_ok: "1", fit_warn: "1", fit_block: "1", warn_ticked: "1" }));
	});

	it("with only warn sessions ticks nothing and moves nothing until the person picks", async () => {
		for (const id of ["w1", "w2"]) scripts.set(id, { outcome: "moved", fitness: keepsSomethingHere });
		renderWithApp(<MoveSessionsDialog />, sessions.slice(0, 2));
		openSuggested(["w1", "w2"], []);
		expect(screen.getByRole("heading", { name: "Choose sessions to move to cloud" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeDisabled();
		await userEvent.click(screen.getByRole("checkbox", { name: "Move billing: w2" }));
		expect(screen.getByRole("heading", { name: "Move 1 session to cloud" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w2"]);
	});

	it("leaves a session out that the person clears", async () => {
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("checkbox", { name: "Move billing: w2" }));
		expect(screen.queryByTestId("move-anyway")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Move to cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w3"]);
	});
});
