"""Real SQLite transactions, fresh runtime requests and independent connections."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

import json
import os
from unittest import mock

from aoteam.config import ContractError
from aoteam.guide import ROLE_INSTRUCTIONS
from aoteam.queue import CONTRACT, QueueError, TaskQueue
from aoteam.runtime import Team


EXECUTION = dict(type="execution", objective="Check the result.", inputs="See T-1.",
                 implementation="Run the test.", deliverables="Save the test log.",
                 verification="Check the test count and the result.")
ASSESSED = dict(judgement="medium", risk="low", scope="small", skills=["python", "desktop-verify"],
                reason="The change is small and has tests.")
DISCOVERY = dict(type="discovery", question="Which input fails?", background="See log 14.",
                 method="Change only the input.", expected_output="Record the input and the error.")


class QueueTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.request = dict(project_path=tmp.name, state_path=str(Path(tmp.name) / "state"),
                            project_id="demo", operation="queue", execution_host="The-Closet")
        self.store = Team(self.request).open()
        with self.store.connect(True) as db:
            db.execute("INSERT INTO settings VALUES ('enabled','true')")
            for name in ["alice", "bob", "carol"] + [f"worker{i}" for i in range(12)]:
                db.execute("INSERT INTO agents(id,tier,role,provider) VALUES (?,'worker','worker','codex')", (name,))
                db.execute("INSERT INTO native_agents(agent,session_id,request_id) VALUES (?,?,?)",
                           (name, "session-" + name, "req-" + name))

    def run_action(self, action, agent="alice", **args):
        req = self.request | {"arguments": dict(action=action, **args)}
        if agent:
            req["session_id"] = "session-" + agent
        return Team(req).execute()

    def create(self, title="Check result", **kw):
        if not kw.get("summary"):
            kw.update(definition=EXECUTION, ste_reviewed=True)
        return self.run_action("create", title=title, **kw)["task"]["id"]

    def ready(self, **filters):
        return [t["id"] for t in self.run_action("ready", **filters)["tasks"]]

    def ready_for(self, agent):
        return [t["id"] for t in self.run_action("ready", agent)["tasks"]]

    def finish(self, task, agent="alice"):
        row = self.run_action("claim", agent, task=task)["task"]
        return self.run_action("submit", agent, task=task, revision=row["revision"],
                               result="ok", evidence="test-123")["task"]

    def test_principal_can_review_and_edit_own_task_without_sending_self_mail(self):
        item = self.run_action("create", None, title="Review this", definition=DISCOVERY, review="principal")["task"]
        task = item["id"]
        self.run_action("edit", None, task=task, revision=1, priority="P0")
        submitted = self.finish(task)
        self.assertEqual(submitted["state"], "review")
        reviewed = self.run_action("review", None, task=task, revision=submitted["revision"],
                                   approve=True, body="Verified")
        self.assertEqual(reviewed["task"]["state"], "done")

    def test_review_history_and_return(self):
        task = self.create()
        self.run_action("edit", None, task=task, revision=1, review="principal")
        first = self.finish(task)
        request = dict(task=task, revision=first["revision"], approve=False,
                       body="Add the test count.", request_id="return1")
        self.run_action("review", None, **request)
        self.assertTrue(self.run_action("review", None, **request)["replayed"])
        self.assertEqual(self.run_action("ready", "bob")["tasks"], [])
        claim = self.run_action("claim", task=task)["task"]
        self.assertEqual(claim["feedback"], request["body"])
        second = self.run_action("submit", task=task, revision=claim["revision"],
                                 result="All 3 tests passed.", evidence="log2")["task"]
        self.assertIsNone(second["feedback"])
        self.run_action("review", None, task=task, revision=second["revision"], approve=True, body="OK")
        events = self.run_action("show", task=task)["history"]
        self.assertEqual([e["action"] for e in events], ["created", "edited", "submitted",
                                                         "reviewed", "submitted", "reviewed"])
        self.assertEqual(events[2]["result"], first["result"])
        self.assertEqual(events[3]["feedback"], request["body"])
        self.assertEqual(events[4]["evidence"], "log2")
        self.assertEqual(events[5]["state"], "done")

    def test_archive_preserves_dependencies_and_restores_groups(self):
        group = self.create(summary=True)
        task = self.create(parent=group)
        dependent = self.create(after=[task])
        with self.assertRaises(QueueError):
            self.run_action("archive", None, task=group, revision=1)
        result = self.finish(task)
        with self.assertRaises(QueueError):
            self.run_action("archive", task=task, revision=result["revision"])
        archived = self.run_action("archive", None, task=group, revision=1)["task"]
        self.assertTrue(archived["archived_at"])
        self.assertEqual(self.ready(), [dependent])
        self.assertEqual([t["id"] for t in self.run_action("list", archive="archived")["tasks"]], [group, task])
        self.assertEqual([t["id"] for t in self.run_action("list")["tasks"]], [dependent])
        row = self.run_action("show", task=task)["task"]
        with self.assertRaises(QueueError):
            self.run_action("restore", None, task=task, revision=row["revision"])
        self.run_action("restore", None, task=group, revision=archived["revision"])
        restored = self.run_action("show", task=task)
        self.assertIsNone(restored["task"]["archived_at"])
        self.assertEqual(restored["task"]["result"], result["result"])
        self.assertEqual([e["action"] for e in restored["history"]][-2:], ["archived", "restored"])

    def test_definition_contract(self):
        for invalid in (None, {}, EXECUTION | {"inputs": " "}, DISCOVERY | {"method": "TBD"},
                        DISCOVERY | {"objective": "Extra"}, DISCOVERY | {"question": 5},
                        DISCOVERY | {"method": "test " * 26}):
            with self.assertRaises(ContractError):
                self.run_action("create", title="Test", definition=invalid, ste_reviewed=True)
        with self.assertRaisesRegex(ContractError, "ste-reviewed"):
            self.run_action("create", title="Test", definition=EXECUTION)
        task = self.create()
        with self.assertRaises(ContractError):
            self.run_action("edit", task=task, revision=1, brief="Other instructions")
        update = DISCOVERY | {"hypothesis": "The file is empty."}
        self.run_action("edit", None, task=task, revision=1, definition=update)
        self.assertEqual(self.run_action("claim", task=task)["task"]["definition"], update)

    def test_assessment_on_create_edit_and_batch(self):
        task = self.create(assessment=ASSESSED)
        shown = self.run_action("show", task=task)["task"]
        self.assertEqual(shown["assessment"], ASSESSED)
        # Given keys replace old keys. Other keys stay.
        edited = self.run_action("edit", None, task=task, revision=1, assessment=dict(risk="high", skills=None))["task"]
        self.assertEqual(edited["assessment"], {k: v for k, v in dict(ASSESSED, risk="high").items() if k != "skills"})
        self.assertEqual(self.run_action("list")["tasks"][0]["assessment"]["risk"], "high")
        self.assertEqual(self.run_action("tree")["tasks"][0]["assessment"]["risk"], "high")
        history = self.run_action("show", task=task)["history"]
        self.assertEqual(history[-1]["assessment"]["risk"], "high")
        self.assertEqual(history[0]["assessment"], ASSESSED)
        result = self.run_action("batch", tasks=[
            dict(key="a", title="Build", definition=EXECUTION, ste_reviewed=True, assessment=ASSESSED),
            dict(key="b", title="Check", definition=EXECUTION, ste_reviewed=True)])
        self.assertEqual(self.run_action("show", task=result["ids"]["a"])["task"]["assessment"], ASSESSED)
        self.assertIsNone(self.run_action("show", task=result["ids"]["b"])["task"]["assessment"])

    def test_assessment_contract(self):
        bad = ([], "high", {}, ASSESSED | {"risk": "critical"}, ASSESSED | {"scope": "huge"},
               ASSESSED | {"judgement": 3}, ASSESSED | {"extra": 1}, ASSESSED | {"reason": ""},
               ASSESSED | {"reason": "word " * 26}, ASSESSED | {"reason": "One.\nTwo."},
               ASSESSED | {"skills": "go"}, ASSESSED | {"skills": ["Go Lang"]}, ASSESSED | {"skills": ["go", "go"]},
               ASSESSED | {"skills": ["x"] * 17}, ASSESSED | {"allowed_agents": [5]},
               {k: v for k, v in ASSESSED.items() if k != "reason"})
        for invalid in bad:
            with self.assertRaises(ContractError, msg=repr(invalid)):
                self.run_action("create", title="Test", definition=EXECUTION, ste_reviewed=True, assessment=invalid)
        with self.assertRaises(ContractError):
            self.run_action("create", title="Group", summary=True, assessment=ASSESSED)
        task = self.create()
        # A first assessment must be complete. A partial one is refused.
        with self.assertRaisesRegex(ContractError, "needs"):
            self.run_action("edit", None, task=task, revision=1, assessment=dict(risk="low"))
        with self.assertRaises(ContractError):
            self.run_action("edit", None, task=task, revision=1, assessment=dict(reason=None))
        self.assertIsNone(self.run_action("show", task=task)["task"]["assessment"])

    def test_assessment_keeps_allowed_agents_and_drops_an_empty_list(self):
        task = self.create(assessment=ASSESSED | {"allowed_agents": ["alice", "gpt-5", "claude-code:opus"]})
        self.assertEqual(self.run_action("show", task=task)["task"]["assessment"]["allowed_agents"],
                         ["alice", "gpt-5", "claude-code:opus"])
        edited = self.run_action("edit", None, task=task, revision=1, assessment=dict(allowed_agents=[]))["task"]
        self.assertIsNone(edited["assessment"]["allowed_agents"])

    def test_large_scope_suggests_a_split(self):
        row = self.run_action("create", title="Big", definition=EXECUTION, ste_reviewed=True,
                              assessment=ASSESSED | {"scope": "large"})
        self.assertEqual([(x["task"], x["action"]) for x in row["suggestions"]], [(row["task"]["id"], "split")])
        small = self.run_action("create", title="Small", definition=EXECUTION, ste_reviewed=True, assessment=ASSESSED)
        self.assertNotIn("suggestions", small)
        self.assertNotIn("suggestions", self.run_action("create", title="Old", definition=EXECUTION, ste_reviewed=True))
        batch = self.run_action("batch", tasks=[
            dict(key="a", title="Big", definition=EXECUTION, ste_reviewed=True, assessment=ASSESSED | {"scope": "large"}),
            dict(key="b", title="Small", definition=EXECUTION, ste_reviewed=True, assessment=ASSESSED)])
        self.assertEqual([x["task"] for x in batch["suggestions"]], [batch["ids"]["a"]])

    def refused(self, code, agent, action, **args):
        with self.assertRaises(QueueError) as caught:
            self.run_action(action, agent, **args)
        self.assertEqual(caught.exception.code, code)

    def test_allowed_agents_is_a_strict_claim_rule(self):
        with self.store.connect(True) as db:
            db.execute("UPDATE agents SET model='gpt-5-codex' WHERE id='carol'")
        task = self.create(assessment=ASSESSED | {"allowed_agents": ["alice"]})
        # A refused agent gets a clear code. It does not see the task as ready.
        self.refused("TASK_AGENT_NOT_ALLOWED", "bob", "claim", task=task)
        self.assertEqual(self.ready_for("bob"), [])
        self.assertIsNone(self.run_action("next", "bob")["task"])
        self.assertEqual(self.run_action("why", "bob", task=task)["reasons"], ["agent_not_allowed"])
        self.assertEqual(self.run_action("claim", "alice", task=task)["task"]["owner"], "alice")

    def test_allowed_agents_match_provider_model_and_family(self):
        with self.store.connect(True) as db:
            db.execute("UPDATE agents SET model='gpt-5-codex' WHERE id='carol'")
        by_provider = self.create(assessment=ASSESSED | {"allowed_agents": ["codex"]})
        by_family = self.create(assessment=ASSESSED | {"allowed_agents": ["gpt-5"]})
        by_pair = self.create(assessment=ASSESSED | {"allowed_agents": ["codex:gpt-5-codex"]})
        self.assertEqual(self.run_action("claim", "bob", task=by_provider)["task"]["owner"], "bob")
        self.refused("TASK_AGENT_NOT_ALLOWED", "bob", "claim", task=by_family)
        self.refused("TASK_AGENT_NOT_ALLOWED", "bob", "claim", task=by_pair)
        row = self.run_action("claim", "carol", task=by_family)["task"]
        self.assertEqual(row["owner"], "carol")
        self.run_action("submit", "carol", task=by_family, revision=row["revision"], result="ok", evidence="e")
        self.assertEqual(self.run_action("claim", "carol", task=by_pair)["task"]["owner"], "carol")

    def test_an_empty_allowed_agents_list_allows_every_agent(self):
        task = self.create(assessment=ASSESSED | {"allowed_agents": []})
        self.assertIsNone(self.run_action("show", task=task)["task"]["assessment"]["allowed_agents"])
        self.assertEqual(self.run_action("claim", "bob", task=task)["task"]["owner"], "bob")

    def test_the_queue_stores_no_restriction_as_null(self):
        for given in ({"allowed_agents": []}, {"allowed_agents": None}):
            stored = self.run_action("show", task=self.create(assessment=ASSESSED | given))["task"]["assessment"]
            self.assertIn("allowed_agents", stored)
            self.assertIsNone(stored["allowed_agents"])

    def test_high_risk_task_needs_the_principal_or_a_reviewer_the_principal_selects(self):
        high = ASSESSED | {"risk": "high"}
        # No reviewer given: the principal is the reviewer.
        task = self.create(assessment=high)
        self.assertEqual(self.run_action("show", task=task)["task"]["reviewer"], "principal")
        # A worker cannot pick another reviewer.
        with self.assertRaisesRegex(ContractError, "principal"):
            self.run_action("create", title="Risky", definition=EXECUTION, ste_reviewed=True, assessment=high, review="bob")
        # The principal can.
        chosen = self.run_action("create", None, title="Risky", definition=EXECUTION, assessment=high, review="bob")["task"]
        self.assertEqual(chosen["reviewer"], "bob")
        # A low-risk task keeps no reviewer.
        self.assertIsNone(self.run_action("show", task=self.create(assessment=ASSESSED))["task"]["reviewer"])

    def test_raising_the_risk_sets_the_principal_as_reviewer(self):
        task = self.create(assessment=ASSESSED)
        edited = self.run_action("edit", task=task, revision=1, assessment=dict(risk="high"))["task"]
        self.assertEqual(edited["reviewer"], "principal")
        # Lowering the risk later does not remove the review.
        lowered = self.run_action("edit", None, task=task, revision=edited["revision"], assessment=dict(risk="low"))["task"]
        self.assertEqual(lowered["reviewer"], "principal")
        # A worker cannot raise the risk of a task that an agent reviews.
        other = self.run_action("create", None, title="Plain", definition=EXECUTION, assessment=ASSESSED, review="bob")["task"]
        with self.assertRaisesRegex(ContractError, "principal"):
            self.run_action("edit", task=other["id"], revision=other["revision"], assessment=dict(risk="high"))
        # The principal selects the reviewer of a high-risk task.
        done = self.run_action("edit", None, task=other["id"], revision=other["revision"], assessment=dict(risk="high"), review="carol")["task"]
        self.assertEqual(done["reviewer"], "carol")

    def test_a_high_risk_task_cannot_finish_without_a_reviewer(self):
        task = self.create(assessment=ASSESSED | {"risk": "high"})
        row = self.run_action("claim", task=task)["task"]
        with self.store.connect(True) as db:
            db.execute("UPDATE queue_tasks SET reviewer=NULL WHERE id=?", (task,))
        self.refused("TASK_REVIEW_REQUIRED", "alice", "submit", task=task, revision=row["revision"], result="ok", evidence="e")

    def test_review_outcome_is_approved_first_or_returned(self):
        first = self.create(assessment=ASSESSED)
        self.run_action("edit", None, task=first, revision=1, review="principal")
        submitted = self.finish(first)
        done = self.run_action("review", None, task=first, revision=submitted["revision"], approve=True, body="Good")["task"]
        self.assertEqual((done["review_outcome"], done["review_returns"]), ("approved_first", 0))
        second = self.create(assessment=ASSESSED)
        self.run_action("edit", None, task=second, revision=1, review="principal")
        submitted = self.finish(second)
        back = self.run_action("review", None, task=second, revision=submitted["revision"], approve=False, body="Add tests")["task"]
        self.assertEqual((back["review_outcome"], back["review_returns"]), ("returned", 1))
        submitted = self.finish(second)
        done = self.run_action("review", None, task=second, revision=submitted["revision"], approve=True, body="Good")["task"]
        self.assertEqual((done["review_outcome"], done["review_returns"]), ("approved_after_return", 1))
        history = self.run_action("show", task=second)["history"]
        self.assertEqual([h.get("review_outcome") for h in history if h["action"] == "reviewed"], ["returned", "approved_after_return"])
        # A task that was never reviewed has no outcome.
        plain = self.create()
        self.finish(plain)
        self.assertIsNone(self.run_action("show", task=plain)["task"]["review_outcome"])

    def test_old_tasks_are_not_assessed(self):
        task = self.create()
        with self.store.connect(True) as db:
            db.execute("ALTER TABLE queue_tasks DROP COLUMN assessment")
        self.assertIsNone(self.run_action("show", task=task)["task"]["assessment"])
        self.assertIsNone(self.run_action("list")["tasks"][0]["assessment"])
        edited = self.run_action("edit", None, task=task, revision=1, assessment=ASSESSED)["task"]
        self.assertEqual(edited["assessment"], ASSESSED)

    def test_assessment_keeps_the_schema_version_for_rollback(self):
        self.create(assessment=ASSESSED)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT value FROM settings WHERE key='queue_schema'").fetchone()[0], "4")
            columns = {r[1] for r in db.execute("PRAGMA table_info(queue_tasks)")}
        self.assertIn("assessment", columns)

    def test_upgrade_v2(self):
        task = self.create()
        with self.store.connect(True) as db:
            db.execute("ALTER TABLE queue_tasks DROP COLUMN definition")
            db.execute("UPDATE settings SET value='2' WHERE key='queue_schema'")
            db.execute("UPDATE queue_tasks SET brief='Original'")
        self.assertIsNone(self.run_action("show", task=task)["task"]["definition"])
        row = self.run_action("edit", None, task=task, revision=1, definition=EXECUTION)["task"]
        self.assertEqual(row["brief"], "Original")
        self.assertEqual(row["definition"], EXECUTION)

    def test_split_preserves_specification_and_dependencies_until_review(self):
        prerequisite = self.create()
        parent = self.run_action("create", None, title="Original task", definition=EXECUTION,
                                 after=[prerequisite])["task"]
        task = parent["id"]
        dependent = self.create(after=[task])
        base = dict(title="Prepare", definition=EXECUTION, ste_reviewed=True)
        request = dict(task=task, revision=1, request_id="split-check", tasks=[
            base | dict(key="prepare"),
            base | dict(key="install", stacked_on="@prepare"),
            base | dict(key="check", after=["@install"], review="principal"),
        ])
        split = self.run_action("split", None, **request)
        self.assertEqual(self.run_action("split", None, **request)["ids"], split["ids"])
        for field in ("id", "title", "definition", "brief"):
            self.assertEqual(split["task"][field], parent[field])
        prepare, install, check = (split["ids"][key] for key in ("prepare", "install", "check"))
        self.assertEqual(self.ready(), [prerequisite])
        self.assertEqual(self.run_action("why", task=prepare)["blockers"], [prerequisite])
        self.assertEqual(self.run_action("why", task=task)["unfinished_subtasks"], [prepare, install, check])
        self.assertIn("split", self.run_action("why", task=task)["reasons"])
        self.assertEqual(self.run_action("show", task=dependent)["dependencies"], [task])
        self.assertEqual(self.run_action("show", task=task)["dependencies"], [prerequisite])
        self.assertEqual(self.run_action("show", task=install)["task"]["stacked_on"], prepare)
        self.finish(prerequisite)
        self.assertEqual(self.ready(), [prepare])
        self.finish(prepare)
        self.assertEqual(self.ready(), [install])
        self.finish(install)
        submitted = self.finish(check)
        self.assertEqual(self.run_action("why", task=dependent)["blockers"], [task])
        self.assertEqual(self.run_action("tree", task=task)["tasks"][0]["progress"], {"done": 2, "total": 3})
        self.run_action("review", None, task=check, revision=submitted["revision"], approve=True, body="Verified")
        self.assertEqual(self.run_action("show", task=task)["task"]["state"], "done")
        self.assertEqual(self.ready(), [dependent])

    def test_split_permissions_depth_and_rollback(self):
        parent = self.create()
        dependent = self.create(after=[parent])
        row = dict(key="part", title="Check the part", definition=EXECUTION, ste_reviewed=True)
        with self.assertRaises(QueueError) as rejected:
            self.run_action("split", "bob", task=parent, revision=1, tasks=[row])
        self.assertEqual(rejected.exception.code, "TASK_FORBIDDEN")
        with self.assertRaises(QueueError) as cycle:
            self.run_action("split", task=parent, revision=1, tasks=[row | dict(after=[dependent])])
        self.assertEqual(cycle.exception.code, "TASK_CYCLE")
        self.assertFalse(self.run_action("show", task=parent)["task"]["split"])
        self.assertEqual(len(self.run_action("list")["tasks"]), 2)
        with self.store.connect(True) as db:
            db.execute("UPDATE agents SET tier='planner', role='planner' WHERE id='bob'")
        middle = self.run_action("split", "bob", task=parent, revision=1, tasks=[row])["ids"]["part"]
        leaf = self.run_action("split", "bob", task=middle, revision=1, tasks=[row])["ids"]["part"]
        with self.assertRaisesRegex(QueueError, "three levels"):
            self.run_action("split", "bob", task=leaf, revision=1, tasks=[row])
        claimed = self.run_action("claim", task=leaf)["task"]
        with self.assertRaises(QueueError):
            self.run_action("split", "bob", task=leaf, revision=claimed["revision"], tasks=[row])
        self.run_action("submit", task=leaf, revision=claimed["revision"], result="Passed", evidence="log")
        self.assertEqual(self.ready(), [dependent])
        separate = self.create()
        claimed = self.run_action("claim", task=separate)["task"]
        released = self.run_action("release", task=separate, revision=claimed["revision"], reason="Reassign")["task"]
        with self.assertRaises(QueueError):
            self.run_action("split", task=separate, revision=released["revision"], tasks=[row])

    def test_split_keeps_the_schema_version_for_rollback(self):
        task = self.create(title="Original task")
        dependent = self.create(after=[task])
        with self.store.connect(True) as db:
            db.execute("DROP VIEW queue_requirements")
            db.execute("DROP VIEW queue_split_ancestors")
            db.execute("ALTER TABLE queue_tasks DROP COLUMN stacked_on")
            db.execute("ALTER TABLE queue_tasks DROP COLUMN split")
            self.assertEqual(db.execute("SELECT value FROM settings WHERE key='queue_schema'").fetchone()[0], "4")
        row = dict(key="part", title="Check the part", definition=EXECUTION, ste_reviewed=True)
        child = self.run_action("split", task=task, revision=1, tasks=[row])["ids"]["part"]
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT value FROM settings WHERE key='queue_schema'").fetchone()[0], "4")
            self.assertEqual(tuple(db.execute("SELECT id,title FROM queue_tasks WHERE id=?", (task,)).fetchone()),
                             (task, "Original task"))
            self.assertEqual(db.execute("SELECT prerequisite FROM queue_deps WHERE task=?", (dependent,)).fetchone()[0], task)
        self.assertEqual(self.run_action("tree", task=task)["tasks"][0]["children"][0]["id"], child)

    def test_only_principal_can_cancel_split_parent(self):
        task = self.create()
        row = dict(key="part", title="Check the part", definition=EXECUTION, ste_reviewed=True)
        child = self.run_action("split", task=task, revision=1, tasks=[row])["ids"]["part"]
        with self.assertRaises(QueueError):
            self.run_action("cancel", task=task, revision=2, reason="Cancel work")
        self.run_action("cancel", None, task=task, revision=2, reason="Cancel work")
        self.finish(child)
        self.assertEqual(self.run_action("show", task=task)["task"]["state"], "cancelled")

    def test_pull_request_links_follow_the_claim_at_the_event_time(self):
        task = self.create()
        claimed = self.run_action("claim", task=task)["task"]
        url = "https://github.com/owner/repo/pull/41"
        payload = dict(action="sync_pr", url=url, state="open", ci="pending",
                       observed_at="2026-12-21T10:01:00+00:00", associated_at="2026-12-21T10:01:00+00:00")
        with self.assertRaisesRegex(QueueError, "session daemon"):
            self.run_action("sync_pr", **{key: value for key, value in payload.items() if key != "action"})
        with self.store.connect(True) as db:
            db.execute("UPDATE queue_runs SET started_at='2026-12-21T10:00:00+00:00' WHERE task=?", (task,))
        sync = TaskQueue(self.store, "alice", "the-closet", "session-alice", pr_sync=True)
        sync.execute(payload)
        self.assertEqual(self.run_action("show", task=task)["task"]["pull_requests"], [
            dict(task_id=task, url=url, number=41, repository="owner/repo", session="session-alice",
                 host="the-closet", actor="alice", state="open", ci="pending")])
        sync.execute(payload | {"state": "merged", "ci": "passing", "associated_at": None,
                                "observed_at": "2026-12-21T10:02:00+00:00"})
        self.assertEqual(self.run_action("show", task=task)["task"]["state"], "running")
        submitted = self.run_action("submit", task=task, revision=claimed["revision"], result="Verified")["task"]
        self.assertEqual(submitted["evidence"], url)
        newer = self.create()
        self.run_action("claim", task=newer)
        sync.execute(payload)
        self.assertEqual(self.run_action("show", task=newer)["task"]["pull_requests"], [])
        sync.execute(payload)
        completed = self.run_action("show", task=task)["task"]
        self.assertEqual(completed["state"], "done")
        self.assertEqual(completed["pull_requests"][0]["state"], "merged")
        self.assertEqual(completed["pull_requests"][0]["ci"], "passing")
        self.run_action("unlink_pr", task=task, url=url)
        sync.execute(payload)
        self.assertEqual(self.run_action("show", task=task)["task"]["pull_requests"], [])

    def test_manual_pull_request_permissions_and_split_parent(self):
        parent = self.create()
        row = dict(key="part", title="Check the part", definition=EXECUTION, ste_reviewed=True)
        task = self.run_action("split", task=parent, revision=1, tasks=[row])["ids"]["part"]
        url = "https://gitlab.com/owner/group/repo/-/merge_requests/42"
        with self.assertRaises(QueueError):
            self.run_action("link_pr", task=task, url=url)
        self.run_action("link_pr", None, task=task, url=url)
        with self.store.connect(True) as db:
            db.execute("UPDATE agents SET tier='planner', role='planner' WHERE id='bob'")
        self.run_action("unlink_pr", "bob", task=task, url=url)
        claimed = self.run_action("claim", task=task)["task"]
        proof = self.run_action("submit", task=task, revision=claimed["revision"], result="Verified",
                                evidence="Test log", pr=url)["task"]
        self.assertEqual(proof["evidence"], "Test log\n" + url)
        self.assertEqual(self.run_action("tree", task=parent)["tasks"][0]["pull_requests"], proof["pull_requests"])
        with self.assertRaises(ContractError):
            self.run_action("link_pr", None, task=task, url="https://owner:password@github.com/owner/repo/pull/42")

    def test_batch_forward_refs_cycle_path_paging_and_progress(self):
        rows = [dict(key="group", title="Group", summary=True),
                dict(key="end", title="Publish", definition=EXECUTION, ste_reviewed=True, parent="@group", after=["@start"]),
                dict(key="start", title="Verify", parent="@group", definition=DISCOVERY, ste_reviewed=True, source="chat/41")]
        with self.assertRaises(QueueError) as error:
            self.run_action("batch", tasks=rows[:-1]+[rows[-1] | dict(after=["@end"])])
        self.assertEqual(error.exception.details["path"], ["T-3", "T-2", "T-3"])
        self.assertEqual(self.run_action("list")["tasks"], [])
        ids = self.run_action("batch", tasks=rows, request_id="plan-1")["ids"]
        self.assertEqual(self.run_action("batch", tasks=rows, request_id="plan-1")["ids"], ids)
        self.assertEqual(self.ready(), [ids["start"]])
        self.finish(ids["start"])
        page = self.run_action("tree", task=ids["group"], limit=1)["tasks"][0]
        self.assertEqual(page["progress"], {"done": 1, "total": 2})
        second = self.run_action("tree", task=ids["group"], limit=1, offset=page["next_offset"])
        self.assertEqual(second["tasks"][0]["children"][0]["definition"], DISCOVERY)
        self.assertEqual(second["tasks"][0]["children"][0]["source"], "chat/41")
        self.assertEqual(self.ready(), [ids["end"]])
        with self.assertRaises(ContractError):
            self.run_action("tree", depth=99)

    def test_upgrade_old_queue_preserves_results_and_fences_replaced_session(self):
        done = self.finish(self.create())
        task = self.create()
        self.run_action("claim", task=task)
        with self.store.connect(True) as db:
            db.execute("DROP TABLE queue_runs")
            for field in ("brief", "source", "acceptance"):
                db.execute(f"ALTER TABLE queue_tasks DROP COLUMN {field}")
            db.execute("DELETE FROM settings WHERE key='queue_schema'")
        self.assertEqual(self.run_action("show", task=done["id"])["task"], done)
        with self.store.connect(True) as db:
            db.execute("UPDATE native_agents SET session_id='session-new' WHERE agent='alice'")
        with self.assertRaisesRegex(QueueError, "no longer owns"):
            self.run_action("submit", "new", task=task, revision=2, result="bad", evidence="none")
        self.run_action("release", None, task=task, revision=2, reason="revoke old execution")
        self.assertEqual(self.finish(task, "new")["state"], "done")

    def test_simultaneous_claim_has_one_winner_and_one_event(self):
        task = self.create()
        start = threading.Barrier(12, timeout=15)

        def race(index):
            start.wait()
            try:
                return self.run_action("claim", f"worker{index}", task=task)["task"]["owner"]
            except QueueError as exc:
                return exc.code

        with ThreadPoolExecutor(12) as pool:
            results = list(pool.map(race, range(12)))
        self.assertEqual(results.count("TASK_TAKEN"), 11)
        owner = self.run_action("show", task=task)["task"]["owner"]
        self.assertIn(owner, results)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM events WHERE kind='queue.claimed'").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0], 0)

    def test_priority_host_next_and_retry_after_release(self):
        foreign = self.create(priority="P0", hosts=["windows-pc"])
        low = self.create(priority="P3")
        high = self.create(priority="P1", hosts=["THE-CLOSET", "windows-pc"])
        second = self.create(priority="P1")
        self.assertEqual(self.ready(owner="unassigned"), [high, second, low])
        self.assertEqual(self.run_action("why", task=foreign)["reasons"], ["host"])
        with self.assertRaisesRegex(QueueError, "host"):
            self.run_action("claim", task=foreign)
        taken = self.run_action("next", request_id="attempt-1")["task"]
        self.assertEqual(taken["id"], high)
        self.assertIsNone(self.run_action("next")["task"])
        with self.assertRaisesRegex(QueueError, "different action"):
            self.run_action("claim", task=second, request_id="attempt-1")
        with self.assertRaises(QueueError):
            self.run_action("release", "bob", task=high, revision=2, reason="wrong agent")
        self.run_action("release", task=high, revision=2, reason="switch")
        replay = self.run_action("next", request_id="attempt-1")
        self.assertEqual(replay["task"], taken)
        self.assertTrue(replay["replayed"])
        self.assertIn(high, self.ready())
        new = self.run_action("next", request_id="attempt-2")["task"]
        self.assertGreater(new["generation"], taken["generation"])
        with self.assertRaisesRegex(QueueError, "revision"):
            self.run_action("submit", task=high, revision=2, result="stale", evidence="old")

    def test_diamond_review_return_and_ownership(self):
        a = self.create()
        b = self.create(after=[a], review="bob")
        c = self.create(after=[a])
        d = self.create(after=[b, c])
        self.assertEqual(self.ready(), [a])
        self.assertEqual(set(self.run_action("deps", task=d, transitive=True)["dependencies"]), {a, b, c})
        self.assertEqual(set(self.run_action("deps", task=a, reverse=True)["dependencies"]), {b, c})
        self.finish(a)
        self.assertEqual(self.ready(), [b, c])
        self.assertEqual(self.finish(b)["state"], "review")
        self.finish(c)
        self.assertEqual(self.run_action("why", task=d)["blockers"], [b])
        with self.assertRaises(QueueError):
            self.run_action("review", "carol", task=b, revision=3, approve=True, body="wrong reviewer")
        self.run_action("review", "bob", task=b, revision=3, approve=False, body="more tests")
        self.assertEqual(self.ready(owner="me"), [b])
        self.assertFalse(self.ready(agent="carol"))
        self.assertFalse(self.ready(owner="unassigned"))
        item = self.finish(b)
        self.run_action("review", "bob", task=b, revision=item["revision"], approve=True, body="pass")
        self.assertEqual(self.ready(), [d])

    def test_dependency_and_hierarchy_cycles_roll_back(self):
        top = self.create(summary=True)
        sub = self.create(summary=True, parent=top)
        a = self.create(parent=sub)
        b = self.create(after=[a])
        c = self.create(after=[b])
        with self.assertRaises(QueueError):
            self.run_action("move", task=top, parent=sub, revision=1)
        with self.assertRaises(QueueError):
            self.run_action("dep_add", task=a, prerequisite=c, revision=1)
        with self.assertRaises(QueueError):
            self.create(after=[a, "T-999"])
        with self.assertRaises(ContractError):
            self.create(parent=b)
        self.assertEqual(len(self.run_action("list")["tasks"]), 5)
        self.assertEqual(self.ready(), [a])
        tree = self.run_action("tree", task=top)["tasks"][0]
        self.assertEqual(tree["children"][0]["children"][0]["id"], a)
        self.run_action("move", task=a, parent=None, revision=1)
        self.run_action("dep_remove", task=b, prerequisite=a, revision=1)
        self.assertEqual(self.ready(), [a, b])
        self.run_action("dep_add", task=b, prerequisite=a, revision=2)
        self.run_action("cancel", None, task=a, revision=2, reason="skip")
        self.assertFalse(self.ready())
        self.assertEqual(self.run_action("show", task=b)["dependencies"], [a])

    def test_event_failure_rolls_back_claim_and_receipt(self):
        task = self.create()
        with self.store.connect(True) as db:
            db.execute("""CREATE TRIGGER fail_claim BEFORE INSERT ON events
                        WHEN NEW.kind='queue.claimed' BEGIN SELECT RAISE(ABORT, 'stop'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.run_action("claim", task=task, request_id="retry")
        self.assertEqual(self.ready(), [task])
        with self.store.connect(True) as db:
            self.assertFalse(db.execute("SELECT 1 FROM queue_receipts").fetchall())

    def test_session_authority_and_validation(self):
        task = self.create()
        for agent in ("unknown", None):
            with self.assertRaises(ContractError):
                self.run_action("claim", agent, task=task)
        with self.assertRaises(QueueError):
            self.run_action("edit", "bob", task=task, revision=1, priority="P0")
        with self.assertRaises(ContractError):
            self.create(hosts=["any", "the-closet"])
        with self.assertRaises(ContractError):
            self.create(priority="P9")
        self.run_action("edit", task=task, revision=1, hosts=["pc"], priority="P0")
        self.assertEqual(self.ready(), [])
        with self.store.connect(True) as db:
            db.execute("UPDATE agents SET enabled=0 WHERE id='alice'")
        with self.assertRaises(QueueError):
            self.run_action("next")

    def test_messages_are_threaded_and_inspection_never_delivers(self):
        task, other = self.create(), self.create()
        args = dict(task=task, to="bob", body="Did it pass?", request_id="post1")
        mid = self.run_action("post", **args)["message"]["id"]
        self.assertEqual(self.run_action("post", **args)["message"]["id"], mid)
        inspection = self.run_action("thread", None, task=task, root=mid)["messages"]
        self.assertEqual(len(inspection), 1)
        self.assertIsNone(inspection[0]["delivered_at"])
        with self.assertRaises(ContractError):
            self.run_action("ack", "bob", message=mid)
        self.assertIsNotNone(self.run_action("inbox", "bob", unread=True)["messages"][0]["delivered_at"])
        with self.assertRaises(ContractError):
            self.run_action("ack", "carol", message=mid)
        self.run_action("ack", "bob", message=mid)
        self.assertFalse(self.run_action("inbox", "bob", unread=True)["messages"])
        reply = self.run_action("reply", "bob", message=mid, body="Passed")["message"]
        self.assertEqual((reply["task"], reply["root"], reply["recipient"]), (task, mid, "alice"))
        with self.assertRaises(ContractError):
            self.run_action("thread", task=other, root=mid)


class PilotRoleTests(unittest.TestCase):
    """Queue roles in a shared pilot project. Only the Principal's desktop can change a role."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = dict(project_path=tmp.name, state_path=str(Path(tmp.name) / "state"), project_id="demo")
        Team(self.base | dict(operation="pilot-init", workers=[
            dict(host="pc", agent="pc-worker", session="pc-session"),
            dict(host="the-closet", agent="closet-worker", session="closet-session")])).execute()
        self.store = Team(self.base).open()

    def chat(self, name, action, host="pc", **args):
        """Run a queue action as the native chat name on host. Return the response."""
        request = self.base | dict(operation="queue", execution_host=host, enrolled_hosts=["pc", "the-closet"],
                                   session_id=("pc" if host == "pc" else "closet") + "-session",
                                   desktop_session=name.encode().hex().ljust(32, "0")[:32],
                                   desktop_provider="codex", desktop_label="ao-" + name,
                                   arguments=dict(action=action, **args))
        return Team(request).execute()

    def desk(self, action, **args):
        """Run a queue action as the Principal through the desktop planner certificate."""
        request = self.base | dict(operation="queue", execution_host="pc", enrolled_hosts=["pc", "the-closet"],
                                   pilot_planner=True, arguments=dict(action=action, **args))
        return Team(request).execute()

    def agent(self, name):
        return self.chat(name, "list")["actor"]

    def tier(self, agent):
        return {row["id"]: row["tier"] for row in self.desk("roles")["agents"]}[agent]

    def events(self, kind):
        with self.store.connect() as db:
            return [dict(row) for row in db.execute("SELECT * FROM events WHERE kind=? ORDER BY seq", (kind,))]

    def test_new_and_existing_agents_keep_the_worker_role(self):
        alice = self.agent("alice")
        roles = self.desk("roles")
        row = next(item for item in roles["agents"] if item["id"] == alice)
        self.assertEqual((row["tier"], row["role"], row["host"], row["session"]), ("worker", "worker", "pc", "ao-alice"))
        self.assertEqual(self.tier("pc-worker"), "worker")
        self.assertEqual(roles["requests"], [])

    def test_agent_request_changes_nothing_until_the_principal_approves(self):
        alice, bob = self.agent("alice"), self.agent("bob")
        task = self.desk("create", title="Plan", definition=EXECUTION)["task"]["id"]
        request = self.chat("alice", "role_request", agent=alice, role="planner", reason="I plan the release.")["request"]
        self.assertEqual((request["state"], request["requester"]), ("pending", alice))
        self.assertEqual(self.tier(alice), "worker")
        with self.assertRaises(QueueError):
            self.chat("alice", "edit", task=task, revision=1, priority="P0")
        # No agent can apply, approve or deny a role change, for itself or for another agent.
        for name, action, args in (("alice", "role_approve", dict(request=request["id"])),
                                   ("bob", "role_approve", dict(request=request["id"])),
                                   ("alice", "role_deny", dict(request=request["id"])),
                                   ("alice", "role_set", dict(agent=alice, role="planner")),
                                   ("bob", "role_set", dict(agent=alice, role="orchestrator")),
                                   ("alice", "role_set", dict(host="pc", session="ao-alice", role="planner"))):
            with self.assertRaises(QueueError) as error:
                self.chat(name, action, **args)
            self.assertEqual(error.exception.code, "TASK_FORBIDDEN")
        with self.assertRaises(QueueError) as error:
            self.chat("bob", "role_request", agent=alice, role="orchestrator", reason="Alice leads.")
        self.assertEqual(error.exception.code, "ROLE_PENDING")
        with self.assertRaises(ContractError):
            self.desk("role_request", agent=alice, role="planner", reason="Not a request.")
        self.assertEqual(self.tier(alice), "worker")
        approved = self.desk("role_approve", request=request["id"])
        self.assertEqual((approved["request"]["state"], approved["agent"]["tier"]), ("approved", "planner"))
        self.assertEqual(self.tier(alice), "planner")
        self.assertEqual(self.tier(bob), "worker")
        with self.assertRaises(QueueError) as error:
            self.desk("role_deny", request=request["id"])
        self.assertEqual(error.exception.code, "ROLE_DECIDED")
        requested, decided = self.events("queue.role_requested")[0], self.events("queue.role_approved")[0]
        self.assertEqual((requested["actor"], decided["actor"]), (alice, "principal"))
        self.assertTrue(requested["at"] and decided["at"])
        self.assertIn('"authority": "principal"', decided["payload"])

    def test_deny_and_direct_change_are_recorded(self):
        alice, bob = self.agent("alice"), self.agent("bob")
        first = self.chat("bob", "role_request", agent=alice, role="orchestrator", reason="Alice leads.")["request"]
        denied = self.desk("role_deny", request=first["id"], reason="Not now.")["request"]
        self.assertEqual((denied["state"], denied["note"], denied["decided_by"]), ("denied", "Not now.", "principal"))
        self.assertEqual(self.tier(alice), "worker")
        second = self.chat("bob", "role_request", agent=bob, role="planner", reason="I plan.")["request"]
        self.assertEqual(self.desk("role_set", agent=bob, role="orchestrator")["agent"]["tier"], "orchestrator")
        states = {row["id"]: row["state"] for row in self.desk("roles")["requests"]}
        self.assertEqual(states, {first["id"]: "denied", second["id"]: "superseded"})
        with self.assertRaises(ContractError):
            self.desk("role_set", agent=bob, role="orchestrator")
        with self.assertRaises(ContractError):
            self.desk("role_set", agent=bob, role="chief")
        for kind in ("queue.role_denied", "queue.role_set", "queue.role_superseded"):
            self.assertEqual([event["actor"] for event in self.events(kind)], ["principal"])

    def test_role_chosen_before_the_chat_registers(self):
        preset = self.desk("role_set", host="the-closet", session="ao-carol", role="planner")
        self.assertEqual(preset["preset"], {"host": "the-closet", "session": "ao-carol", "role": "planner"})
        self.assertEqual(self.desk("roles")["presets"][0]["role"], "planner")
        # The same AO session ID on another host is a different chat.
        self.assertEqual(self.tier(self.agent("carol")), "worker")
        carol = self.chat("carol", "list", host="the-closet")["actor"]
        self.assertEqual(self.tier(carol), "planner")
        self.assertEqual(self.desk("roles")["presets"], [])
        self.assertEqual(self.events("queue.role_applied")[0]["actor"], "system")
        # A preset for a chat that already registered changes it at once.
        self.assertEqual(self.desk("role_set", host="pc", session="ao-carol", role="orchestrator")["agent"]["tier"],
                         "orchestrator")

    def test_principal_releases_a_claim_from_the_desktop_and_agents_cannot_release_others_claims(self):
        bob, carol = self.agent("bob"), self.agent("carol")
        task = self.desk("create", title="Stranded", definition=EXECUTION)["task"]["id"]
        claimed = self.chat("bob", "claim", task=task)["task"]
        self.assertEqual((claimed["state"], claimed["owner"]), ("running", bob))
        # An agent cannot release a task that it does not own.
        with self.assertRaises(QueueError) as refused:
            self.chat("carol", "release", task=task, revision=claimed["revision"], reason="Not mine.")
        self.assertEqual(refused.exception.code, "TASK_FORBIDDEN")
        # The desktop needs the current revision and a reason.
        with self.assertRaises(QueueError):
            self.desk("release", task=task, revision=claimed["revision"] - 1, reason="Old revision.")
        with self.assertRaises(ContractError):
            self.desk("release", task=task, revision=claimed["revision"], reason="  ")
        released = self.desk("release", task=task, revision=claimed["revision"], reason="Session stopped.")["task"]
        self.assertEqual((released["state"], released["owner"]), ("open", None))
        event = self.events("queue.released")[-1]
        self.assertEqual(event["actor"], "principal")
        self.assertIn("Session stopped.", event["payload"])
        self.assertIn(bob, event["payload"])
        self.assertTrue(event["at"])
        # The desktop still cannot work as an agent.
        with self.assertRaises(QueueError):
            self.desk("claim", task=task)
        # Another agent can claim the freed task.
        self.assertEqual(self.chat("carol", "claim", task=task)["task"]["owner"], carol)

    def test_planner_plans_principal_tasks_but_cannot_archive_cancel_or_review(self):
        alice, bob, carol = self.agent("alice"), self.agent("bob"), self.agent("carol")
        self.desk("role_set", agent=alice, role="planner")
        task = self.desk("create", title="Build", definition=EXECUTION)["task"]["id"]
        other = self.desk("create", title="Check", definition=EXECUTION)["task"]["id"]
        group = self.desk("create", title="Group", summary=True)["task"]["id"]
        reviewed = self.desk("create", title="Review", definition=EXECUTION, review="principal")["task"]["id"]
        with self.assertRaises(QueueError):
            self.chat("carol", "edit", task=task, revision=1, priority="P0")
        self.assertEqual(self.chat("alice", "edit", task=task, revision=1, priority="P0")["task"]["priority"], "P0")
        self.chat("alice", "edit", task=task, revision=2, title="Build the app", definition=DISCOVERY, ste_reviewed=True)
        self.chat("alice", "move", task=task, revision=3, parent=group)
        self.chat("alice", "dep_add", task=task, revision=4, prerequisite=other)
        self.assertEqual(self.desk("show", task=task)["dependencies"], [other])
        self.chat("alice", "dep_remove", task=task, revision=5, prerequisite=other)
        self.assertEqual(self.events("queue.edited")[-1]["payload"].count('"authority": "planner"'), 1)
        with self.assertRaises(QueueError):
            self.chat("alice", "cancel", task=task, revision=6, reason="Not needed.")
        done = self.chat("bob", "claim", task=other)["task"]
        done = self.chat("bob", "submit", task=other, revision=done["revision"], result="ok", evidence="log")["task"]
        with self.assertRaises(QueueError):
            self.chat("alice", "archive", task=other, revision=done["revision"])
        row = self.chat("carol", "claim", task=reviewed)["task"]
        row = self.chat("carol", "submit", task=reviewed, revision=row["revision"], result="ok", evidence="log")["task"]
        with self.assertRaises(QueueError):
            self.chat("alice", "review", task=reviewed, revision=row["revision"], approve=True, body="OK")
        # A planner cannot change a task after an agent claims it.
        with self.assertRaises(QueueError):
            self.chat("alice", "edit", task=reviewed, revision=row["revision"], priority="P0")

    def test_guide_gives_the_role_the_permission_table_and_the_task_format(self):
        alice = self.agent("alice")
        guide = self.chat("alice", "guide")
        self.assertEqual((guide["contract"], guide["agent"]["id"], guide["agent"]["role"]), (CONTRACT, alice, "worker"))
        text = guide["instructions"]
        self.assertIn(f"Your queue identity is {alice}. Your queue role is worker.", text)
        self.assertIn("Your supervisor is the principal. The principal is Principal.", text)
        self.assertIn(ROLE_INSTRUCTIONS["worker"], text)
        self.assertIn("| Action | ao task commands | Worker |", text)
        self.assertIn("| edit, move, and change dependencies of open queue tasks | edit, move, deps add, deps remove, split "
                      "| only when you are the task creator |", text)
        self.assertIn("| archive or restore closed queue work | archive, restore | no, only the principal |", text)
        self.assertIn("- Definition type execution: type, objective, inputs, implementation, deliverables, verification.", text)
        self.assertIn("- Definition type discovery: type, question, background, hypothesis (optional), method, expected_output.", text)
        self.assertIn("ao task batch JSON. JSON is an array of 1 to 100 objects.", text)
        self.assertIn("title, priority, summary, parent, hosts, after, review, definition, ste_reviewed", text)
        self.assertNotIn("brief", text)
        self.assertIn("ao task split TASK JSON --rev N", text)
        self.assertNotIn("--stacked-on", text)
        self.assertIn("Put a line with Task: T-N in each pull request description.", text)
        self.assertIn("| link or unlink a pull request | link-pr, unlink-pr |", text)
        self.assertTrue(guide["guide"].startswith(text))
        self.assertIn("TASK_STALE", guide["guide"])
        self.assertIn('"key":"release"', guide["guide"])
        self.assertNotIn('"key":"release"', text)
        # Each queue response gives the contract, so a daemon can compare versions.
        self.assertEqual(self.chat("alice", "list")["contract"], CONTRACT)
        self.assertEqual(self.desk("roles")["contract"], CONTRACT)

        self.desk("role_set", agent=alice, role="planner")
        planner = self.chat("alice", "guide")
        self.assertEqual(planner["agent"]["role"], "planner")
        self.assertIn(ROLE_INSTRUCTIONS["planner"], planner["instructions"])
        self.assertIn("| edit, move, and change dependencies of open queue tasks | edit, move, deps add, deps remove, split | yes |",
                      planner["instructions"])
        self.desk("role_set", agent=alice, role="orchestrator")
        self.assertIn(ROLE_INSTRUCTIONS["orchestrator"], self.chat("alice", "guide")["instructions"])

    def test_the_batch_example_in_the_guide_is_valid(self):
        example = self.chat("alice", "guide")["task_format"]["batch"]["example"]
        ids = self.chat("alice", "batch", tasks=example)["ids"]
        self.assertEqual(sorted(ids), ["compare", "linux", "release"])
        self.assertEqual(self.desk("show", task=ids["compare"])["dependencies"], [ids["linux"]])


class PilotMemoryTests(unittest.TestCase):
    """A linked daemon binds each pilot worktree to the project Datashard namespace."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.project, self.workspace, self.memory = (self.root / name for name in ("project", "worktree", "memory"))
        for path in (self.project, self.workspace, self.memory / "projects" / "ao-demo"):
            path.mkdir(parents=True)
        (self.memory / "projects" / "ao-demo" / "POLICY.md").write_text("Policy", encoding="utf-8")
        env = mock.patch.dict(os.environ, {"DATASHARD_MEMORY_ROOT": str(self.memory)})
        env.start()
        self.addCleanup(env.stop)

    def bind(self):
        return Team(dict(operation="memory-bind", project_id="aoq-demo", project_path=str(self.project),
                         state_path=str(self.root / "state"), workspace_path=str(self.workspace))).execute()

    @staticmethod
    def write(path, project_id):
        path.write_text(json.dumps({"schema": 2, "project_id": project_id}), encoding="utf-8")

    def test_worktree_gets_the_project_binding_and_the_policy_pointer(self):
        self.write(self.project / ".datashard.json", "ao-demo")
        result = self.bind()
        self.assertEqual((result["project_id"], result["policy"]),
                         ("ao-demo", str(self.memory / "projects" / "ao-demo" / "POLICY.md")))
        self.assertEqual(json.loads((self.workspace / ".datashard.json").read_text(encoding="utf-8"))["project_id"], "ao-demo")

    def test_committed_binding_in_the_worktree_is_enough(self):
        self.write(self.workspace / ".datashard.json", "ao-demo")
        self.assertEqual(self.bind()["project_id"], "ao-demo")
        self.write(self.workspace / ".datashard.json", "ao-other")
        self.write(self.project / ".datashard.json", "ao-demo")
        with self.assertRaises(ContractError):
            self.bind()

    def test_no_binding_and_no_policy(self):
        self.assertEqual(self.bind(), {"bound": False})
        self.write(self.project / ".datashard.json", "ao-missing")
        self.assertIsNone(self.bind()["policy"])
