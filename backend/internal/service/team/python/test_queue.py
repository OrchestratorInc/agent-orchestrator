"""Real SQLite transactions, fresh runtime requests and independent connections."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

from aoteam.config import ContractError
from aoteam.queue import QueueError
from aoteam.runtime import Team


EXECUTION = dict(type="execution", objective="Check the result.", inputs="See T-1.",
                 implementation="Run the test.", deliverables="Save the test log.",
                 verification="Check the test count and the result.")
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
