// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createWrappedStatsCache } from "./wrapped-cache";
import { readWrappedSnapshot } from "./wrapped-stats";

let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "wrapped-stats-"));
	file = path.join(dir, "ao.db");
	const db = new DatabaseSync(file);
	db.exec(`
		create table goose_db_version (id integer primary key, version_id integer, is_applied integer, tstamp text);
		create table sessions (id text, kind text, project_id text, created_at text, is_task_preparation integer default 0, requested_output text default '', started_by_user integer default 0);
		create table session_telemetry (session_id text, created_by text, waiting_input_count integer);
		create table conversation_turns (id text, handled_by_session_id text, started_at text, completed_at text);
		create table session_terminal_turns (session_id text, requested_at text, responded_at text);
		create table conversations (id text, session_id text, current_session_id text);
		create table conversation_activities (id text, conversation_id text, turn_id text, kind text, created_at text);
		create table pr (url text, session_id text, provider text, host text, author text, additions integer, is_merged integer, created_at_provider text, merged_at_provider text, state_changed_at text);
		create table session_transfers (session_id text, dest_host_id text, dest_session_id text);
		create table scm_viewer_logins (scope text, login text collate nocase);
		create table session_artifacts (session_id text, created_at text);
		create table usage_bindings (id integer, session_id text);
		create table model_usage_events (binding_id integer, model_id text, input_tokens integer, cached_input_tokens integer, output_tokens integer, estimated_cost_nanos integer, created_at text);
		create table deleted_session_account_usage (day text, model_id text, input_tokens integer, cached_input_tokens integer, output_tokens integer, estimated_cost_nanos integer);

		insert into goose_db_version values (1, 20261029072736970, 1, '2026-10-29 12:00:00');
		insert into sessions (id, kind, project_id, created_at, started_by_user) values
			('mine', 'worker', 'p', '2026-06-10 12:00:00 +0000 UTC', 1),
			('agents', 'worker', 'p', '2026-11-10 12:00:00 +0000 UTC', 0),
			('helper', 'subagent', 'p', '2026-11-10 12:00:00 +0000 UTC', 0);
		insert into session_telemetry values ('agents', 'orchestrator', 2);
		insert into conversation_turns values
			('t1', 'mine', '2026-06-10 12:00:00 +0000 UTC', '2026-06-10 15:00:00 +0000 UTC'),
			('t2', 'agents', '2026-11-10 12:00:00 +0000 UTC', '2026-11-10 13:00:00 +0000 UTC'),
			('t3', 'helper', '2026-11-10 12:00:00 +0000 UTC', '2026-11-10 13:00:00 +0000 UTC');
		insert into pr values
			('polled', 'mine', 'github', 'github.com', 'me', 10, 1, '2026-06-10 12:00:00 +0000 UTC', '2026-06-11 12:00:00 +0000 UTC', '2026-06-11 12:00:00 +0000 UTC'),
			('merged-in-app', 'mine', 'github', 'github.com', 'Me', 5, 1, '2026-06-10 12:00:00 +0000 UTC', null, '2026-06-12 12:00:00 +0000 UTC'),
			('teammate', 'agents', 'github', 'github.com', 'them', 1000, 1, '2026-06-10 12:00:00 +0000 UTC', '2026-06-11 12:00:00 +0000 UTC', '2026-06-11 12:00:00 +0000 UTC');
		insert into scm_viewer_logins values ('github', 'me');
		insert into session_transfers values ('mine', 'studio', 's-9');
		insert into usage_bindings values (1, 'mine');
		insert into model_usage_events values (1, 'opus', 100, 50, 10, 0, '2026-06-10 12:00:00 +0000 UTC');
		insert into deleted_session_account_usage values ('2026-06-01', 'opus', 200, 100, 20, 0), ('2025-06-01', 'opus', 9000, 0, 0, 0);
	`);
	db.close();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("counts the person's own pull requests, including ones merged in the app", () => {
	expect(readWrappedSnapshot(file, 2026).stats).toMatchObject({ prs: 2, prs_merged: 2, prs_mine: true, additions: 15 });
	expect(readWrappedSnapshot(file, 2026).stats?.links).toEqual({ prs: [["polled", "m"], ["merged-in-app", "m"], ["teammate", ""]], moved: [["studio/s-9", 0]] });
});

it("counts every linked pull request while the person's login is unknown", () => {
	const db = new DatabaseSync(file);
	db.exec("delete from scm_viewer_logins");
	db.close();
	expect(readWrappedSnapshot(file, 2026).stats).toMatchObject({ prs: 3, prs_merged: 3, prs_mine: false });
});

it("leaves helpers out of sessions, keeps deleted sessions' tokens and rates questions over the time they were counted", () => {
	const stats = readWrappedSnapshot(file, 2026).stats;
	expect(stats).toMatchObject({ sessions: 2, peak_parallel: 1, agent_hours: 5, asked_you: 2, asked_hours: 1, tokens: 330 });
	expect(stats?.asked_since).toMatch(/^2026-10-(29|30)$/);
	expect(stats?.per_session.map((session) => session.u)).toEqual([1, 0]);
});

it("keeps the command tally when the saved stats are in an older shape, so an update does not rescan every command", async () => {
	const tally = { year: 2026, zone: "UTC", upTo: 5, upToId: "a5", conversations: [["c1", 3, [["t1", 3]]]] };
	const saved = path.join(dir, "wrapped-stats.json");
	writeFileSync(saved, JSON.stringify({ version: 2, db: file, year: 2026, at: 1, stats: { sessions: 9 }, tally }));
	const worker = path.join(dir, "worker.mjs");
	writeFileSync(worker, 'import { parentPort, workerData } from "node:worker_threads"; parentPort.postMessage({ stats: { given: workerData.tally }, tally: workerData.tally });');
	const cache = createWrappedStatsCache({ file: saved, db: file, year: 2026, worker });
	expect(await cache.stats()).toEqual({ given: tally });
});
