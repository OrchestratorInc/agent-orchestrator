import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MoveError, type MoveResult } from "../../../lib/move-session";
import type { WorkspaceSession } from "../../../types/workspace";

const capture = vi.hoisted(() => vi.fn(async (_event: string, _properties?: Record<string, unknown>) => true));
vi.mock("../../../lib/telemetry", async (importOriginal) => ({ ...(await importOriginal<object>()), captureRendererEvent: capture }));
vi.mock("../../../lib/cloud-suggestions/daemon", async (importOriginal) => ({ ...(await importOriginal<object>()), reportRequestOutcome: vi.fn(async () => undefined) }));

// Each session's move is scripted: what its checks find and how its move ends.
type Script = { unavailable?: string; changes?: number; untracked?: boolean; withheld?: number; outcome: "moved" | "failed" };
const scripts = vi.hoisted(() => new Map<string, Script>());
const started = vi.hoisted(() => [] as string[]);
vi.mock("../../../hooks/useSessionMove", () => ({
	useSessionMove: (session: WorkspaceSession) => {
		const script = scripts.get(session.id) ?? { outcome: "moved" };
		const [result, setResult] = useState<MoveResult>();
		const [error, setError] = useState<Error>();
		const [moving, setMoving] = useState(false);
		return {
			loading: false,
			unavailable: script.unavailable,
			target: script.unavailable ? undefined : { orgId: "org", projectId: "cp", harness: "claude-code" },
			changes: Array.from({ length: script.changes ?? 0 }, (_, i) => ({ path: `f${i}`, status: "modified", untracked: script.untracked })),
			withheld: Array.from({ length: script.withheld ?? 0 }, (_, i) => `.env${i}`),
			branch: `branch-${session.id}`,
			repo: "github.com/acme/api",
			step: moving ? "export" : undefined,
			result,
			error,
			moving,
			start: async () => {
				started.push(session.id);
				setMoving(true);
				await Promise.resolve();
				setMoving(false);
				if ((scripts.get(session.id) ?? script).outcome === "failed") {
					setError(new MoveError("push refused", "export", "MOVE_REMOTE_AHEAD", true));
					return undefined;
				}
				const moved = { projectId: "cp", sessionId: `cloud-${session.id}`, conversation: "transcript" } as MoveResult;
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
	capture.mockClear();
	useUiStore.setState({ globalToast: null } as never);
});

describe("moving several sessions", () => {
	it("lists each session with what it would push", () => {
		scripts.set("w1", { changes: 2, outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByRole("heading", { name: "Move 3 sessions to Orchestrator Cloud" })).toBeInTheDocument();
		expect(screen.getByText("2 uncommitted files")).toBeInTheDocument();
		expect(screen.getByText("No uncommitted files · Working. Moving stops it first.")).toBeInTheDocument();
		expect(screen.getByText("branch-w3")).toBeInTheDocument();
		expect(screen.getByText(/with its uncommitted files as one commit/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Move 3 to Orchestrator Cloud" })).toBeEnabled();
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
		await userEvent.click(screen.getByRole("button", { name: "Move 3 to Orchestrator Cloud" }));
		await waitFor(() => expect(screen.queryByTestId("move-sessions-dialog")).not.toBeInTheDocument());
		expect(started).toEqual(["w1", "w2", "w3"]);
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.objectContaining({ rule: "plan_workers_strain", result: "moved" }));
		expect(useCloudSuggestionsStore.getState().history.open).toEqual({});
		expect(useCloudSuggestionsStore.getState().visible).toEqual([]);
	});

	it("skips a session that cannot move and says why", () => {
		scripts.set("w3", { unavailable: "w3 is on the default branch", outcome: "moved" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		expect(screen.getByText("w3 is on the default branch")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Move 2 to Orchestrator Cloud" })).toBeEnabled();
	});

	it("shows a failed move's error, keeps the dialog, and offers to try again", async () => {
		scripts.set("w2", { outcome: "failed" });
		renderWithApp(<MoveSessionsDialog />, sessions);
		open();
		await userEvent.click(screen.getByRole("button", { name: "Move 3 to Orchestrator Cloud" }));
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
		await userEvent.click(screen.getByRole("button", { name: "Move 3 to Orchestrator Cloud" }));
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
		expect(screen.getByRole("heading", { name: "Move 1 session to Orchestrator Cloud" })).toBeInTheDocument();
	});
});
