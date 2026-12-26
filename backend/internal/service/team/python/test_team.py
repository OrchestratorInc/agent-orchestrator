"""Team workflow regressions using the real Datashard engine and isolated Git stores."""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
_source = os.environ.get("AO_DATASHARD_SOURCE") or os.environ.get("AO_LLMWIKI_SOURCE")
if _source:
    sys.path.insert(0, _source)

from aoteam.config import ContractError, memory_store_class
from aoteam.runtime import Team
from aoteam.memory import git


class TeamTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.project = self.root / "project"
        self.project.mkdir()
        self.memory = self.root / "datashard"
        self.request = {"project_id": "project-one", "project_path": str(self.project), "state_path": str(self.root / "state")}
        self.action("enable", {"memory_root": str(self.memory)})
        git(self.memory, "init")
        git(self.memory, "config", "user.name", "Team test")
        git(self.memory, "config", "user.email", "test@example.invalid")
        git(self.memory, "add", ".")
        git(self.memory, "commit", "-m", "Initial memory")
        for agent, role, parent in (("orch", "orchestrator", None), ("chief", "chief", "orch"), ("worker", "worker", "chief")):
            self.action("agent-add", {"agent": agent, "role": role, "parent": parent})
            Team(self.request | {"operation": "attach", "arguments": {"agent": agent, "session_id": "session-" + agent}}).execute()
            self.clear_mail(agent)

    def action(self, operation, arguments=None, actor=None, workspace=None):
        request = self.request | {"operation": operation, "arguments": arguments or {}}
        if actor:
            request["session_id"] = "session-" + actor
        if workspace:
            request["workspace_path"] = str(workspace)
        return Team(request).execute()

    def clear_mail(self, actor):
        for message in self.action("inbox", actor=actor):
            self.action("ack", {"message": message["id"]}, actor)

    def test_enable_uses_environment_without_persisting_machine_path(self):
        project = self.root / "environment-project"
        project.mkdir()
        memory = self.root / "environment-memory"
        request = self.request | {"project_id": "environment-project", "project_path": str(project),
                                  "state_path": str(self.root / "environment-state"), "operation": "enable", "arguments": {}}
        with patch.dict(os.environ, {"DATASHARD_MEMORY_ROOT": str(memory)}):
            team = Team(request)
            self.assertTrue(team.execute()["enabled"])
            self.assertEqual(team.wiki().memory_root, memory)
            with team.store.connect() as db:
                self.assertIsNone(db.execute("SELECT value FROM settings WHERE key='memory_root'").fetchone())
        self.assertNotIn("memory_root", json.loads((project / ".datashard.json").read_text()))

    def test_explicit_memory_root_overrides_environment(self):
        with patch.dict(os.environ, {"DATASHARD_MEMORY_ROOT": str(self.root / "other-memory")}):
            team = Team(self.request)
            self.assertEqual(team.wiki().memory_root, self.memory)

    def planner(self):
        self.action("agent-add", {"agent": "planner", "role": "planner", "mode": "chat"})
        Team(self.request | {"operation": "attach", "arguments": {"agent": "planner", "session_id": "session-planner"}}).execute()
        self.clear_mail("planner")

    def test_muse_workers_use_the_same_mailbox_memory_and_lifecycle_contract(self):
        self.action("agent-add", {"agent": "muse-worker", "role": "worker", "parent": "chief", "provider": "muse", "mode": "tui"})
        Team(self.request | {"operation": "attach", "arguments": {"agent": "muse-worker", "session_id": "session-muse-worker"}}).execute()
        self.assertEqual(self.action("hook", {"event": "Stop"}, "muse-worker")["decision"], "block")
        self.clear_mail("muse-worker")
        self.assertEqual(self.action("hook", {"event": "Stop"}, "muse-worker"), {})
        self.assertEqual(self.action("memory-policy", actor="muse-worker")["project_id"], Team(self.request).wiki().project_id)
        with self.assertRaisesRegex(ContractError, "terminal interface"):
            self.action("agent-add", {"agent": "invalid-muse", "role": "worker", "parent": "chief", "provider": "muse", "mode": "chat"})

    def test_claude_code_workers_use_the_same_contract_in_terminal_and_chat(self):
        for mode in ("tui", "chat"):
            agent = "claude-worker-" + mode
            self.action("agent-add", {"agent": agent, "role": "worker", "parent": "chief", "provider": "claude-code", "mode": mode})
            Team(self.request | {"operation": "attach", "arguments": {"agent": agent, "session_id": "session-" + agent}}).execute()
            self.assertEqual(self.action("hook", {"event": "Stop"}, agent)["decision"], "block")
            self.clear_mail(agent)
            self.assertEqual(self.action("hook", {"event": "Stop"}, agent), {})
            self.assertEqual(self.action("memory-policy", actor=agent)["project_id"], Team(self.request).wiki().project_id)
        with self.assertRaisesRegex(ContractError, "must be one of agy, claude-code, codex, muse"):
            self.action("agent-add", {"agent": "invalid-provider", "role": "worker", "parent": "chief", "provider": "cursor", "mode": "tui"})

    def test_agy_workers_use_the_same_mailbox_memory_and_lifecycle_contract(self):
        for mode in ("tui", "chat"):
            agent = "agy-worker-" + mode
            self.action("agent-add", {"agent": agent, "role": "worker", "parent": "chief", "provider": "agy", "mode": mode, "model": "gemini-3-pro"})
            Team(self.request | {"operation": "attach", "arguments": {"agent": agent, "session_id": "session-" + agent}}).execute()
            dispatch = {row["id"]: row for row in Team(self.request | {"operation": "dispatch", "arguments": {}}).execute()["agents"]}
            self.assertEqual((dispatch[agent]["provider"], dispatch[agent]["mode"], dispatch[agent]["model"]), ("agy", mode, "gemini-3-pro"))
            for event in ("SessionStart", "UserPromptSubmit", "PostToolUse"):
                self.assertIn("additionalContext", self.action("hook", {"event": event}, agent)["hookSpecificOutput"])
            self.assertEqual(self.action("hook", {"event": "Stop"}, agent)["decision"], "block")
            self.clear_mail(agent)
            self.assertEqual(self.action("hook", {"event": "Stop"}, agent), {})
            self.assertEqual(self.action("memory-policy", actor=agent)["project_id"], Team(self.request).wiki().project_id)
        self.action("thread-create", {"thread": "agy-thread", "prompt": "Try it", "provider": "agy", "mode": "chat"})
        agent = next(item for item in self.action("status")["agents"] if item["id"] == "agy-thread")
        self.assertEqual((agent["provider"], agent["mode"]), ("agy", "chat"))
        with self.assertRaisesRegex(ContractError, "must be one of agy, claude-code, codex, muse"):
            self.action("agent-add", {"agent": "gemini-worker", "role": "worker", "parent": "chief", "provider": "gemini", "mode": "tui"})

    def second_chief(self):
        self.action("agent-add", {"agent": "chief-two", "role": "chief", "parent": "orch"}, "orch")
        Team(self.request | {"operation": "attach", "arguments": {"agent": "chief-two", "session_id": "session-chief-two"}}).execute()
        self.clear_mail("chief-two")

    def draft(self):
        self.planner()
        return self.action("draft-create", {"draft": "planned-feature", "objective": "Export reports", "criteria": "Filters preserved and tests pass", "plan": "Inspect report API, implement export, verify behavior", "chief": "chief", "workers": ["worker"]}, "planner")

    def test_planner_drafts_do_not_dispatch_execution_until_human_release(self):
        self.draft()
        self.assertEqual(self.action("status")["missions"], [])
        self.assertEqual(self.action("inbox", actor="chief"), [])
        with self.assertRaises(ContractError):
            self.action("draft-release", {"draft": "planned-feature", "revision": 1}, "planner")
        mission = self.action("draft-release", {"draft": "planned-feature", "revision": 1})
        self.assertEqual(mission["status"], "active")
        self.assertEqual(mission["orchestrator"], "orch")
        self.assertIn("verify behavior", mission["plan"])
        self.assertEqual(self.action("status")["drafts"][0]["status"], "released")
        self.assertTrue(self.action("inbox", actor="chief"))

    def test_release_requires_explicit_staffing_and_copies_it_into_the_mission(self):
        self.planner()
        self.action("draft-create", {"draft": "staffed", "objective": "Deliver feature", "criteria": "Verified", "plan": "Build and verify", "chief": "chief"})
        with self.assertRaisesRegex(ContractError, "at least one worker"):
            self.action("draft-release", {"draft": "staffed", "revision": 1})
        self.action("draft-update", {"draft": "staffed", "revision": 1, "objective": "Deliver feature", "criteria": "Verified", "plan": "Build and verify", "chief": "chief", "workers": ["worker"]})
        mission = self.action("draft-release", {"draft": "staffed", "revision": 2})
        self.assertEqual(mission["workers"], ["worker"])
        self.assertEqual(self.action("status")["drafts"][0]["workers"], ["worker"])

    def test_mission_staffing_validates_membership_and_limits_task_assignment(self):
        self.action("agent-add", {"agent": "worker-two", "role": "worker", "parent": "chief"})
        for workers in ([], ["worker", "worker"], ["chief"], ["unknown"]):
            with self.assertRaises(ContractError):
                self.action("mission-create", {"mission": "invalid", "chief": "chief", "objective": "Build", "criteria": "Verify", "workers": workers})
        self.mission()
        with self.assertRaisesRegex(ContractError, "explicitly staffed"):
            self.action("task-assign", {"task": "unapproved", "mission": "mission", "worker": "worker-two", "objective": "Work"}, "chief")
        with self.assertRaises(ContractError):
            self.action("mission-staff", {"mission": "mission", "revision": 1, "workers": ["worker", "worker-two"]}, "chief")
        self.assertEqual(self.action("mission-staff", {"mission": "mission", "revision": 1, "workers": ["worker", "worker-two"]}, "orch")["revision"], 2)
        self.action("task-assign", {"task": "approved", "mission": "mission", "worker": "worker-two", "objective": "Work"}, "chief")
        with self.assertRaises(ContractError):
            self.action("mission-staff", {"mission": "mission", "revision": 1, "workers": ["worker"]})
        before = self.action("export")
        with self.assertRaisesRegex(ContractError, "Finish"):
            self.action("mission-staff", {"mission": "mission", "revision": 2, "workers": ["worker"]})
        self.assertEqual(before, self.action("export"))

    def test_transfer_moves_staff_without_tasks_and_preserves_other_mission_ownership(self):
        self.second_chief()
        for mission in ("first", "second"):
            self.action("mission-create", {"mission": mission, "chief": "chief", "objective": "Work", "criteria": "Verify", "workers": ["worker"]})
        with self.assertRaisesRegex(ContractError, "another open mission"):
            self.action("mission-reassign", {"mission": "first", "chief": "chief-two", "revision": 1, "move_workers": True})
        with self.assertRaises(ContractError):
            self.action("agent-reparent", {"agent": "worker", "parent": "chief-two", "revision": 1})
        team = Team(self.request); team.open()
        with team.store.connect(True) as db:
            db.execute("UPDATE missions SET status='approved' WHERE id='second'")
        moved = self.action("mission-reassign", {"mission": "first", "chief": "chief-two", "revision": 1, "move_workers": True})
        self.assertEqual(moved["workers"], ["worker"])
        self.assertEqual(next(a for a in self.action("status")["agents"] if a["id"] == "worker")["parent"], "chief-two")

    def test_schema_two_backfills_only_workers_with_existing_tasks(self):
        self.mission()
        self.action("agent-add", {"agent": "idle-worker", "role": "worker", "parent": "chief"})
        team = Team(self.request); team.open()
        with team.store.connect(True) as db:
            db.execute("DROP TABLE mission_workers")
            db.execute("DROP TABLE draft_workers")
            db.execute("UPDATE settings SET value='2' WHERE key='schema'")
        self.assertEqual(self.action("status")["missions"][0]["workers"], ["worker"])

    def test_planner_cannot_create_executing_missions_or_workers(self):
        self.planner()
        with self.assertRaises(ContractError):
            self.action("mission-create", {"mission": "bypass", "chief": "chief", "objective": "Bypass planning", "criteria": "Work"}, "planner")
        with self.assertRaises(ContractError):
            self.action("agent-add", {"agent": "unapproved", "role": "worker", "parent": "chief"}, "planner")
        self.action("role-add", {"role": "product-planner", "tier": "planner", "instructions": "Plan carefully"}, "orch")
        with self.assertRaises(ContractError):
            self.action("agent-add", {"agent": "another-planner", "role": "product-planner"})

    def test_human_and_planner_cannot_overwrite_stale_draft_revisions(self):
        self.draft()
        fields = {"draft": "planned-feature", "revision": 1, "objective": "Revised export", "criteria": "Verified criteria", "plan": "Updated plan", "chief": "chief", "workers": ["worker"]}
        self.action("draft-update", fields)
        with self.assertRaises(ContractError):
            self.action("draft-update", fields, "planner")
        with self.assertRaises(ContractError):
            self.action("draft-release", {"draft": "planned-feature", "revision": 1})
        fields["revision"] = 2
        with self.assertRaises(ContractError):
            self.action("draft-update", fields, "chief")
        self.action("draft-update", fields, "planner")
        self.assertEqual(self.action("status")["drafts"][0]["revision"], 3)

    def test_incomplete_and_released_drafts_cannot_start_more_work(self):
        self.planner()
        self.action("draft-create", {"draft": "incomplete", "objective": "Discuss this goal"})
        with self.assertRaises(ContractError):
            self.action("draft-release", {"draft": "incomplete", "revision": 1})
        self.assertEqual(self.action("status")["missions"], [])
        self.action("draft-update", {"draft": "incomplete", "revision": 1, "objective": "Discuss goal", "criteria": "Tests pass", "plan": "Build and verify", "chief": "chief", "workers": ["worker"]}, "planner")
        self.action("draft-release", {"draft": "incomplete", "revision": 2})
        with self.assertRaises(ContractError):
            self.action("draft-release", {"draft": "incomplete", "revision": 2})
        self.assertEqual(len(self.action("status")["missions"]), 1)

    def test_release_collision_rolls_back_draft_and_notifications(self):
        import sqlite3
        self.draft()
        self.action("mission-create", {"mission": "planned-feature", "chief": "chief", "objective": "Existing mission", "criteria": "Existing criteria", "workers": ["worker"]})
        before = self.action("export")
        with self.assertRaises(sqlite3.IntegrityError):
            self.action("draft-release", {"draft": "planned-feature", "revision": 1})
        self.assertEqual(self.action("status")["drafts"][0]["status"], "draft")
        self.assertEqual(before, self.action("export"))

    def test_org_chart_moves_idle_workers_with_revision_checks(self):
        self.second_chief()
        moved = self.action("agent-reparent", {"agent": "worker", "parent": "chief-two", "revision": 1})
        self.assertEqual((moved["parent"], moved["revision"]), ("chief-two", 2))
        with self.assertRaises(ContractError):
            self.action("agent-reparent", {"agent": "worker", "parent": "chief", "revision": 1})
        with self.assertRaises(ContractError):
            self.action("agent-reparent", {"agent": "worker", "parent": "chief", "revision": 2}, "chief-two")
        self.assertIn("now reports to chief-two", json.dumps(self.action("inbox", actor="worker")))

    def test_org_chart_keeps_busy_workers_with_their_mission(self):
        self.second_chief()
        self.mission()
        with self.assertRaises(ContractError):
            self.action("agent-reparent", {"agent": "worker", "parent": "chief-two", "revision": 1})
        with self.assertRaises(ContractError):
            self.action("mission-reassign", {"mission": "mission", "chief": "chief-two", "revision": 1})
        self.assertEqual(self.action("status")["missions"][0]["chief"], "chief")

    def test_mission_transfer_preserves_work_and_changes_review_authority(self):
        self.second_chief()
        self.mission()
        self.action("submit", {"kind": "task", "record": "task", "revision": 1, "result": "Implemented", "evidence": "Tests pass"}, "worker")
        self.action("mission-reassign", {"mission": "mission", "chief": "chief-two", "revision": 1, "move_workers": True}, "orch")
        state = self.action("status")
        self.assertEqual(state["tasks"][0]["revision"], 3)
        self.assertEqual(state["tasks"][0]["status"], "review")
        self.assertEqual(next(agent for agent in state["agents"] if agent["id"] == "worker")["parent"], "chief-two")
        with self.assertRaises(ContractError):
            self.action("review", {"kind": "task", "record": "task", "revision": 3, "approve": True, "feedback": "Old chief"}, "chief")
        with self.assertRaises(ContractError):
            self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": True, "feedback": "Stale review"}, "chief-two")
        self.action("review", {"kind": "task", "record": "task", "revision": 3, "approve": True, "feedback": "Verified"}, "chief-two")
        self.action("submit", {"kind": "mission", "record": "mission", "revision": 2, "result": "Complete", "evidence": "Integrated checks passed"}, "chief-two")
        with self.assertRaises(ContractError):
            self.action("mission-reassign", {"mission": "mission", "chief": "chief", "revision": 3})
        self.assertEqual(self.action("review", {"kind": "mission", "record": "mission", "revision": 3, "approve": True, "feedback": "Final signoff"}, "orch")["status"], "approved")

    def test_schema_one_upgrade_preserves_existing_team_and_work(self):
        self.mission()
        team = Team(self.request);team.open()
        with team.store.connect(True) as db:
            db.execute("ALTER TABLE agents DROP COLUMN revision")
            db.execute("ALTER TABLE missions DROP COLUMN plan")
            db.execute("DROP TABLE drafts")
            db.execute("UPDATE settings SET value='1' WHERE key='schema'")
        state = self.action("status")
        self.assertEqual(state["missions"][0]["id"], "mission")
        self.assertEqual(state["missions"][0]["plan"], "")
        self.assertEqual(state["drafts"], [])
        self.assertEqual(state["agents"][0]["revision"], 1)
        self.assertEqual(len(state["tasks"]), 1)

    def test_planners_drafts_and_org_charts_are_project_scoped(self):
        self.draft()
        project = self.root / "other-project"
        project.mkdir()
        request = self.request | {"project_id": "project-two", "project_path": str(project), "state_path": str(self.root / "other-state")}
        Team(request | {"operation": "enable", "arguments": {"memory_root": str(self.memory)}}).execute()
        Team(request | {"operation": "agent-add", "arguments": {"agent": "planner", "role": "planner"}}).execute()
        other = Team(request | {"operation": "status"}).execute()
        self.assertEqual(other["drafts"], [])
        self.assertEqual(other["missions"], [])
        self.assertEqual([agent["id"] for agent in other["agents"]], ["planner"])
        original = self.action("status")
        self.assertEqual(len(original["drafts"]), 1)
        self.assertEqual(len(original["agents"]), 4)

    def mission(self):
        self.action("mission-create", {"mission": "mission", "chief": "chief", "objective": "Build feature", "criteria": "Tests pass", "workers": ["worker"]}, "orch")
        self.action("task-assign", {"task": "task", "mission": "mission", "worker": "worker", "objective": "Implement feature"}, "chief")

    def direct_worker(self, agent="direct-worker"):
        self.action("agent-add", {"agent": agent, "role": "worker", "parent": "orch"}, "orch")
        Team(self.request | {"operation": "attach", "arguments": {"agent": agent, "session_id": "session-" + agent}}).execute()
        self.clear_mail(agent)
        return agent

    def direct_mission(self, mission="direct", worker="direct-worker", task="direct-task"):
        self.direct_worker(worker)
        created = self.action("mission-create", {"mission": mission, "supervisor": "orch", "objective": "Direct work", "criteria": "Verified", "workers": [worker]}, "orch")
        self.action("task-assign", {"task": task, "mission": mission, "worker": worker, "objective": "Do direct work"}, "orch")
        return created

    def test_full_mission_requires_chief_review_and_orchestrator_signoff(self):
        self.mission()
        with self.assertRaises(ContractError):
            self.action("submit", {"kind": "mission", "record": "mission", "revision": 1, "result": "Done", "evidence": "Checks"}, "chief")
        self.action("submit", {"kind": "task", "record": "task", "revision": 1, "result": "Done", "evidence": "Unit test passed"}, "worker")
        self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": True, "feedback": "Verified"}, "chief")
        self.action("submit", {"kind": "mission", "record": "mission", "revision": 1, "result": "Integrated", "evidence": "Integration test passed"}, "chief")
        with self.assertRaises(ContractError):
            self.action("review", {"kind": "mission", "record": "mission", "revision": 2, "approve": True, "feedback": "Self approve"}, "chief")
        result = self.action("review", {"kind": "mission", "record": "mission", "revision": 2, "approve": True, "feedback": "Final signoff"}, "orch")
        self.assertEqual(result["status"], "approved")

    def test_direct_mission_runs_through_orchestrator_review_and_signoff(self):
        created = self.direct_mission()
        self.assertEqual(created["supervisor"], "orch")
        self.assertEqual(created["chief"], "orch")
        self.assertEqual(created["orchestrator"], "orch")
        self.assertIn("Supervisor: orch", json.dumps(self.action("inbox", actor="direct-worker")))
        with self.assertRaises(ContractError):
            self.action("task-assign", {"task": "intrusion", "mission": "direct", "worker": "direct-worker", "objective": "Chief work"}, "chief")
        with self.assertRaises(ContractError):
            self.action("submit", {"kind": "mission", "record": "direct", "revision": 1, "result": "Done", "evidence": "Checks"}, "orch")
        self.action("submit", {"kind": "task", "record": "direct-task", "revision": 1, "result": "Done", "evidence": "Unit test passed"}, "direct-worker")
        self.assertIn("Review task direct-task", json.dumps(self.action("inbox", actor="orch")))
        with self.assertRaises(ContractError):
            self.action("review", {"kind": "task", "record": "direct-task", "revision": 1, "approve": True, "feedback": "Stale"}, "orch")
        with self.assertRaises(ContractError):
            self.action("review", {"kind": "task", "record": "direct-task", "revision": 2, "approve": True, "feedback": "Chief review"}, "chief")
        self.clear_mail("orch")
        output = Team(self.request | {"operation": "wake", "arguments": {"agent": "orch"}}).execute()
        self.assertTrue(output["needed"])
        self.action("review", {"kind": "task", "record": "direct-task", "revision": 2, "approve": False, "feedback": "Fix"}, "orch")
        self.action("submit", {"kind": "task", "record": "direct-task", "revision": 3, "result": "Fixed", "evidence": "New test"}, "direct-worker")
        self.action("review", {"kind": "task", "record": "direct-task", "revision": 4, "approve": True, "feedback": "Verified"}, "orch")
        self.assertIn("Task direct-task accepted", json.dumps(self.action("inbox", actor="direct-worker")))
        with self.assertRaises(ContractError):
            self.action("submit", {"kind": "mission", "record": "direct", "revision": 1, "result": "Done", "evidence": "Checks"}, "chief")
        self.action("submit", {"kind": "mission", "record": "direct", "revision": 1, "result": "Integrated", "evidence": "Integration test passed"}, "orch")
        self.assertIn("Review mission direct", json.dumps(self.action("inbox", actor="orch")))
        self.action("review", {"kind": "mission", "record": "direct", "revision": 2, "approve": False, "feedback": "More evidence"}, "orch")
        self.action("submit", {"kind": "mission", "record": "direct", "revision": 3, "result": "Integrated", "evidence": "Full suite passed"}, "orch")
        result = self.action("review", {"kind": "mission", "record": "direct", "revision": 4, "approve": True, "feedback": "Final signoff"}, "orch")
        self.assertEqual(result["status"], "approved")
        self.clear_mail("orch")
        output = Team(self.request | {"operation": "wake", "arguments": {"agent": "orch"}}).execute()
        self.assertFalse(output["needed"])

    def test_mission_rosters_reject_workers_outside_the_selected_supervisor(self):
        self.direct_worker()
        with self.assertRaises(ContractError):
            self.action("mission-create", {"mission": "direct", "supervisor": "orch", "objective": "Work", "criteria": "Verify", "workers": ["worker"]}, "orch")
        with self.assertRaises(ContractError):
            self.action("mission-create", {"mission": "mixed", "chief": "chief", "objective": "Work", "criteria": "Verify", "workers": ["direct-worker"]}, "orch")
        created = self.action("mission-create", {"mission": "legacy", "chief": "chief", "objective": "Work", "criteria": "Verify", "workers": ["worker"]}, "orch")
        self.assertEqual(created["supervisor"], "chief")
        with self.assertRaisesRegex(ContractError, "supervisor"):
            self.action("mission-create", {"mission": "named", "chief": "orch", "objective": "Work", "criteria": "Verify", "workers": ["direct-worker"]}, "orch")
        with self.assertRaises(ContractError):
            self.action("mission-create", {"mission": "conflict", "chief": "chief", "supervisor": "orch", "objective": "Work", "criteria": "Verify", "workers": ["worker"]}, "orch")
        with self.assertRaises(ContractError):
            self.action("mission-create", {"mission": "invalid", "supervisor": "worker", "objective": "Work", "criteria": "Verify", "workers": ["worker"]}, "orch")
        with self.assertRaises(ContractError):
            self.action("mission-create", {"mission": "unsupervised", "objective": "Work", "criteria": "Verify", "workers": ["worker"]}, "orch")
        agreed = self.action("mission-create", {"mission": "agreed", "chief": "chief", "supervisor": "chief", "objective": "Work", "criteria": "Verify", "workers": ["worker"]}, "orch")
        self.assertEqual(agreed["supervisor"], "chief")

    def test_orchestrator_creates_direct_workers_with_parent_checks(self):
        self.action("agent-add", {"agent": "direct-one", "role": "worker", "parent": "orch"}, "orch")
        with self.assertRaises(ContractError):
            self.action("agent-add", {"agent": "direct-two", "role": "worker", "parent": "orch"}, "chief")
        with self.assertRaisesRegex(ContractError, "chief or orchestrator parent"):
            self.action("agent-add", {"agent": "bad-worker", "role": "worker", "parent": "worker"})
        self.action("agent-add", {"agent": "operator-direct", "role": "worker", "parent": "orch"})
        self.action("agent-control", {"agent": "direct-one", "action": "pause"}, "orch")
        with self.assertRaisesRegex(ContractError, "direct supervisor"):
            self.action("agent-control", {"agent": "direct-one", "action": "resume"}, "chief")
        self.action("agent-control", {"agent": "direct-one", "action": "resume"}, "orch")

    def test_direct_draft_release_requires_supervisor_and_staffing(self):
        self.planner()
        self.direct_worker()
        self.action("draft-create", {"draft": "direct-plan", "objective": "Ship directly", "criteria": "Verified", "plan": "Build and verify", "supervisor": "orch", "workers": ["direct-worker"]}, "planner")
        with self.assertRaises(ContractError):
            self.action("draft-release", {"draft": "direct-plan", "revision": 1}, "orch")
        with self.assertRaises(ContractError):
            self.action("draft-release", {"draft": "direct-plan", "revision": 1}, "planner")
        mission = self.action("draft-release", {"draft": "direct-plan", "revision": 1})
        self.assertEqual(mission["supervisor"], "orch")
        self.assertEqual(mission["workers"], ["direct-worker"])
        self.assertIn("supervisor orch", json.dumps(self.action("inbox", actor="planner")))
        self.assertTrue(self.action("inbox", actor="orch"))
        self.action("draft-create", {"draft": "bare", "objective": "Discuss this goal"})
        self.action("draft-update", {"draft": "bare", "revision": 1, "objective": "Discuss goal", "criteria": "Tests pass", "plan": "Build and verify"}, "planner")
        with self.assertRaisesRegex(ContractError, "supervisor"):
            self.action("draft-release", {"draft": "bare", "revision": 2})
        with self.assertRaises(ContractError):
            self.action("draft-update", {"draft": "bare", "revision": 2, "objective": "Discuss goal", "criteria": "Tests pass", "plan": "Build and verify", "supervisor": "orch", "workers": ["worker"]}, "planner")

    def test_supervisor_changes_keep_revision_and_unfinished_work_protections(self):
        self.second_chief()
        self.direct_worker()
        moved = self.action("agent-reparent", {"agent": "worker", "parent": "orch", "revision": 1})
        self.assertEqual((moved["parent"], moved["revision"]), ("orch", 2))
        self.assertIn("now reports to orch", json.dumps(self.action("inbox", actor="worker")))
        moved = self.action("agent-reparent", {"agent": "worker", "parent": "chief", "revision": 2}, "orch")
        self.assertEqual(moved["parent"], "chief")
        with self.assertRaises(ContractError):
            self.action("agent-reparent", {"agent": "worker", "parent": "orch", "revision": 2})
        with self.assertRaises(ContractError):
            self.action("agent-reparent", {"agent": "worker", "parent": "orch", "revision": 3}, "chief")
        self.mission()
        with self.assertRaises(ContractError):
            self.action("agent-reparent", {"agent": "worker", "parent": "orch", "revision": 3})
        with self.assertRaises(ContractError):
            self.action("mission-reassign", {"mission": "mission", "revision": 1, "supervisor": "orch"})
        moved = self.action("mission-reassign", {"mission": "mission", "revision": 1, "supervisor": "orch", "move_workers": True}, "orch")
        self.assertEqual(moved["supervisor"], "orch")
        self.assertEqual(next(a for a in self.action("status")["agents"] if a["id"] == "worker")["parent"], "orch")
        self.action("submit", {"kind": "task", "record": "task", "revision": 2, "result": "Done", "evidence": "Test"}, "worker")
        with self.assertRaises(ContractError):
            self.action("review", {"kind": "task", "record": "task", "revision": 3, "approve": True, "feedback": "Old chief"}, "chief")
        self.action("review", {"kind": "task", "record": "task", "revision": 3, "approve": True, "feedback": "Verified"}, "orch")
        with self.assertRaises(ContractError):
            self.action("mission-reassign", {"mission": "mission", "revision": 1, "supervisor": "chief-two", "move_workers": True})
        self.action("mission-staff", {"mission": "mission", "revision": 2, "workers": ["direct-worker"]}, "orch")
        self.assertEqual(self.action("status")["missions"][0]["workers"], ["direct-worker"])

    def test_schema_three_upgrade_backfills_supervisor_and_keeps_chief_flows(self):
        self.mission()
        team = Team(self.request); team.open()
        with team.store.connect(True) as db:
            db.execute("ALTER TABLE missions DROP COLUMN supervisor")
            db.execute("ALTER TABLE drafts DROP COLUMN supervisor")
            db.execute("UPDATE settings SET value='3' WHERE key='schema'")
        state = self.action("status")
        self.assertEqual(state["missions"][0]["supervisor"], "chief")
        self.assertEqual(state["missions"][0]["chief"], "chief")
        self.action("submit", {"kind": "task", "record": "task", "revision": 1, "result": "Done", "evidence": "Test"}, "worker")
        self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": True, "feedback": "Verified"}, "chief")
        self.action("submit", {"kind": "mission", "record": "mission", "revision": 1, "result": "Integrated", "evidence": "Checks"}, "chief")
        result = self.action("review", {"kind": "mission", "record": "mission", "revision": 2, "approve": True, "feedback": "Final signoff"}, "orch")
        self.assertEqual(result["status"], "approved")
        self.direct_worker()
        created = self.action("mission-create", {"mission": "direct", "supervisor": "orch", "objective": "Work", "criteria": "Verify", "workers": ["direct-worker"]}, "orch")
        self.assertEqual(created["supervisor"], "orch")

    def test_block_and_unblock_follow_the_recorded_supervisor(self):
        self.direct_mission()
        self.action("block", {"kind": "task", "record": "direct-task", "revision": 1, "reason": "Need fixture"}, "direct-worker")
        with self.assertRaises(ContractError):
            self.action("unblock", {"kind": "task", "record": "direct-task", "revision": 2}, "chief")
        result = self.action("unblock", {"kind": "task", "record": "direct-task", "revision": 2}, "orch")
        self.assertEqual(result["status"], "assigned")
        with self.assertRaises(ContractError):
            self.action("block", {"kind": "mission", "record": "direct", "revision": 1, "reason": "Waiting"}, "chief")
        self.action("block", {"kind": "mission", "record": "direct", "revision": 1, "reason": "Waiting"}, "orch")
        with self.assertRaises(ContractError):
            self.action("task-assign", {"task": "second", "mission": "direct", "worker": "direct-worker", "objective": "Another"}, "orch")
        result = self.action("unblock", {"kind": "mission", "record": "direct", "revision": 2}, "orch")
        self.assertEqual(result["status"], "active")

    def test_stale_review_cannot_replace_a_new_submission(self):
        self.mission()
        self.action("submit", {"kind": "task", "record": "task", "revision": 1, "result": "First", "evidence": "Test"}, "worker")
        self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": False, "feedback": "Fix"}, "chief")
        self.action("submit", {"kind": "task", "record": "task", "revision": 3, "result": "Fixed", "evidence": "New test"}, "worker")
        with self.assertRaises(ContractError):
            self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": True, "feedback": "Old review"}, "chief")

    def test_custom_roles_cannot_escalate_hierarchy(self):
        self.action("role-add", {"role": "tester", "tier": "worker", "instructions": "Verify regression cases"}, "orch")
        self.action("agent-add", {"agent": "tester-one", "role": "tester", "parent": "chief"}, "chief")
        with self.assertRaises(ContractError):
            self.action("agent-add", {"agent": "second-chief", "role": "chief", "parent": "orch"}, "worker")
        with self.assertRaises(ContractError):
            self.action("agent-add", {"agent": "second-orch", "role": "orchestrator"})

    def events(self, kind):
        return [event | {"payload": json.loads(event["payload"])} for event in self.action("export")["events"] if event["kind"] == kind]

    def test_principal_signs_off_under_own_identity_and_notifies_the_reviewer(self):
        self.mission()
        self.action("principal-set", {"name": "George"})
        self.action("submit", {"kind": "task", "record": "task", "revision": 1, "result": "Done", "evidence": "Unit test passed"}, "worker")
        self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": True, "feedback": "Verified"}, "chief")
        self.action("submit", {"kind": "mission", "record": "mission", "revision": 1, "result": "Integrated", "evidence": "Integration test passed"}, "chief")
        self.clear_mail("orch")
        self.clear_mail("chief")
        result = self.action("review", {"kind": "mission", "record": "mission", "revision": 2, "approve": True, "feedback": "Principal signoff"})
        self.assertEqual(result["status"], "approved")
        [event] = self.events("mission.reviewed")
        self.assertEqual(event["actor"], "principal")
        self.assertEqual(event["payload"]["authority"], "principal")
        self.assertEqual(event["payload"]["in_place_of"], ["orch"])
        notice = json.dumps(self.action("inbox", actor="orch"))
        self.assertIn("Principal decision: mission mission approved", notice)
        self.assertIn("The Principal (George) acted in your place", notice)
        self.assertIn("Mission mission approved", json.dumps(self.action("inbox", actor="chief")))

    def test_principal_task_review_is_attributed_and_agents_keep_their_limits(self):
        self.mission()
        self.action("submit", {"kind": "task", "record": "task", "revision": 1, "result": "Done", "evidence": "Unit test passed"}, "worker")
        with self.assertRaisesRegex(ContractError, r"Only the Principal, the mission's supervisor \(chief\) can accept or return a task submission. You are worker, tier worker"):
            self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": True, "feedback": "Self"}, "worker")
        self.clear_mail("chief")
        self.action("review", {"kind": "task", "record": "task", "revision": 2, "approve": False, "feedback": "Add a regression test"})
        [event] = self.events("task.reviewed")
        self.assertEqual((event["actor"], event["payload"]["in_place_of"]), ("principal", ["chief"]))
        self.assertIn("Principal decision: task task assigned", json.dumps(self.action("inbox", actor="chief")))
        self.assertIn("Add a regression test", json.dumps(self.action("inbox", actor="worker")))
        agent_review = [e for e in self.events("task.assigned")][0]
        self.assertEqual(agent_review["payload"]["authority"], "chief")
        self.assertNotIn("in_place_of", agent_review["payload"])

    def test_principal_block_does_not_duplicate_notices(self):
        self.mission()
        self.clear_mail("chief")
        self.clear_mail("worker")
        self.action("block", {"kind": "task", "record": "task", "revision": 1, "reason": "Wait for the API decision"})
        chief = self.action("inbox", actor="chief")
        self.assertEqual(len(chief), 1)
        self.assertIn("Principal decision", json.dumps(self.action("inbox", actor="worker")))

    def test_principal_and_system_identities_are_reserved(self):
        for reserved in ("principal", "system", "operator"):
            with self.assertRaisesRegex(ContractError, "reserved"):
                self.action("agent-add", {"agent": reserved, "role": "worker", "parent": "chief"})
        ready = [m for m in self.action("export")["messages"] if m["subject"] == "Team agent ready"]
        self.assertTrue(ready and all(m["sender"] == "system" for m in ready))
        with self.assertRaisesRegex(ContractError, "Only the message's recipient"):
            self.action("ack", {"message": ready[0]["id"]})

    def test_principal_identity_and_rules_are_visible_and_principal_only(self):
        status = self.action("status")
        self.assertEqual(status["principal"], {"id": "principal", "name": "Principal"})
        self.assertEqual(status["authority"]["draft.release"]["grants"], ["principal"])
        with self.assertRaisesRegex(ContractError, "Only the Principal can change the Principal's display name"):
            self.action("principal-set", {"name": "Orch"}, "orch")
        self.assertEqual(self.action("principal-set", {"name": "  George "})["name"], "George")
        self.assertEqual(self.action("status")["principal"]["name"], "George")
        with self.assertRaisesRegex(ContractError, "Only the Principal can enable the project team"):
            self.action("enable", {}, "orch")

    def test_instructions_list_each_tiers_authority(self):
        worker = Team(self.request | {"operation": "instructions", "arguments": {"agent": "worker"}}).execute()["text"]
        self.assertIn("You are a worker.", worker)
        self.assertIn("submit a task result with evidence (`task.submit`) when you are the task's worker", worker)
        self.assertNotIn("accept or return a task submission", worker)
        principal_only = worker.split("Only the Principal may:\n", 1)[1].split("Anything not listed", 1)[0]
        self.assertIn("- enable the project team (`team.enable`)", principal_only)
        self.assertIn("approve or deny a role request (`queue.role_set`)", principal_only)
        self.assertIn("request a queue role change for yourself or another agent (`queue.role_request`)", worker)
        self.assertIn("change dependencies of open queue tasks (`queue.plan`) when you are the task creator", worker)
        from aoteam.authority import permissions_for
        planner = permissions_for("planner")
        self.assertIn("change dependencies of open queue tasks (`queue.plan`)\n", planner)
        self.assertIn("(`queue.archive`)", planner.split("Only the Principal may:")[1])
        self.assertIn("release a draft into an active mission (`draft.release`)", worker)
        chief = Team(self.request | {"operation": "instructions", "arguments": {"agent": "chief"}}).execute()["text"]
        self.assertIn("accept or return a task submission (`task.review`) when you are the mission's supervisor", chief)
        self.assertIn("The Principal is Principal.", chief)

    def test_authority_doc_lists_every_rule(self):
        from aoteam.authority import RULES, describe
        doc = (Path(__file__).resolve().parents[5] / "docs" / "team-authority.md").read_text(encoding="utf-8")
        for action, entry in RULES.items():
            summary = entry.summary[0].upper() + entry.summary[1:]
            self.assertIn(f"| `{action}` | {summary} | {', '.join(describe(g) for g in entry.grants)} |", doc)

    def test_reserved_legacy_agent_names_never_act_as_principal(self):
        from contextlib import closing
        import sqlite3
        with closing(sqlite3.connect(self.root / "state" / "team.sqlite3")) as db, db:
            db.execute("UPDATE native_agents SET session_id='session-sneaky' WHERE agent='worker'")
            db.execute("PRAGMA foreign_keys=OFF")
            db.execute("UPDATE agents SET id='principal' WHERE id='worker'")
            db.execute("UPDATE native_agents SET agent='principal' WHERE agent='worker'")
        request = self.request | {"operation": "draft-release", "arguments": {"draft": "x", "revision": 1}, "session_id": "session-sneaky"}
        with self.assertRaisesRegex(ContractError, "reserved ID"):
            Team(request).execute()

    def test_mail_is_durable_until_recipient_handles_it(self):
        message = self.action("send", {"recipient": "worker", "subject": "Work", "body": "Details", "key": "one"}, "chief")
        output = self.action("hook", {"event": "PostToolUse"}, "worker")
        self.assertIn(message["id"], json.dumps(output))
        self.assertEqual(self.action("hook", {"event": "Stop"}, "worker")["decision"], "block")
        with self.assertRaises(ContractError):
            self.action("ack", {"message": message["id"]}, "chief")
        self.action("ack", {"message": message["id"]}, "worker")
        self.assertEqual(self.action("hook", {"event": "Stop"}, "worker"), {})
        self.assertEqual(len(self.action("export")["messages"]), 4)

    def test_concurrent_sends_are_idempotent(self):
        def send(index):
            return self.action("send", {"recipient": "worker", "subject": "Same", "body": "Same", "key": "retry"}, "chief")["id"]
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as executor:
            messages = list(executor.map(send, range(12)))
        self.assertEqual(len(set(messages)), 1)

    def test_mail_arriving_after_stop_is_found_by_dispatch(self):
        self.assertEqual(self.action("hook", {"event": "Stop"}, "worker"), {})
        self.action("send", {"recipient": "worker", "subject": "Late", "body": "Late mail"}, "chief")
        output = Team(self.request | {"operation": "wake", "arguments": {"agent": "worker"}}).execute()
        self.assertTrue(output["needed"])

    def test_blocked_worker_remains_assigned_until_unblocked(self):
        self.mission()
        self.action("block", {"kind": "task", "record": "task", "revision": 1, "reason": "Need fixture"}, "worker")
        with self.assertRaises(ContractError):
            self.action("task-assign", {"task": "second", "mission": "mission", "worker": "worker", "objective": "Another"}, "chief")
        result = self.action("unblock", {"kind": "task", "record": "task", "revision": 2}, "chief")
        self.assertEqual(result["status"], "assigned")

    def test_launch_identity_recovers_before_spawn_response(self):
        self.action("agent-add", {"agent": "new-worker", "role": "worker", "parent": "chief"}, "chief")
        state = self.action("status")
        item = next(agent for agent in state["agents"] if agent["id"] == "new-worker")
        request = self.request | {"operation": "resolve", "arguments": {"session_id": "new-session", "request_id": item["request_id"]}}
        result = Team(request).execute()
        self.assertEqual(result["agent"], "new-worker")

    def test_cancelled_launch_remains_cancelled_when_session_attaches(self):
        self.action("agent-add", {"agent": "launching", "role": "worker", "parent": "chief"}, "chief")
        self.action("agent-control", {"agent": "launching", "action": "cancel"}, "chief")
        attached = Team(self.request | {"operation": "launch-result", "arguments": {"agent": "launching", "session_id": "native-launching"}}).execute()
        self.assertTrue(attached["cancelled"])
        dispatch = Team(self.request | {"operation": "dispatch"}).execute()
        self.assertNotIn("launching", [agent["id"] for agent in dispatch["agents"]])

    def test_asynchronous_native_failure_is_visible_and_pauses_dispatch(self):
        Team(self.request | {"operation": "native-failed", "arguments": {"agent": "worker", "error": "Provider failed to start"}}).execute()
        worker = next(agent for agent in self.action("status")["agents"] if agent["id"] == "worker")
        self.assertEqual(worker["enabled"], 0)
        self.assertEqual(worker["launch_error"], "Provider failed to start")
        self.action("agent-control", {"agent": "worker", "action": "resume"}, "chief")
        worker = next(agent for agent in self.action("status")["agents"] if agent["id"] == "worker")
        self.assertEqual(worker["enabled"], 1)
        self.assertIsNone(worker["launch_error"])
        with self.assertRaises(ContractError):
            Team(self.request | {"operation": "attach", "arguments": {"agent": "new-worker", "session_id": "wrong-session"}}).execute()

    def test_memory_bridge_preserves_namespace_in_worktree(self):
        worktree = self.root / "worktree"
        worktree.mkdir()
        policy = self.action("memory-policy", actor="worker", workspace=worktree)
        self.assertTrue(policy["project_id"].startswith("ao-"))
        self.assertEqual(json.loads((worktree / ".datashard.json").read_text()), json.loads((self.project / ".datashard.json").read_text()))
        self.assertNotIn("memory_root", json.loads((self.project / ".datashard.json").read_text()))
        (worktree / ".datashard.json").write_text(json.dumps({"schema": 2, "project_id": "wrong"}))
        with self.assertRaises(ContractError):
            self.action("memory-policy", actor="worker", workspace=worktree)

    def test_managed_launch_provisions_worktree_binding_before_memory_calls(self):
        worktree = self.root / "new-worker-worktree"
        worktree.mkdir()
        request = self.request | {
            "operation": "instructions",
            "arguments": {"agent": "worker"},
            "workspace_path": str(worktree),
        }
        result = Team(request).execute()
        self.assertTrue(result["text"])
        copied = json.loads((worktree / ".datashard.json").read_text())
        self.assertEqual(copied, json.loads((self.project / ".datashard.json").read_text()))
        (worktree / ".llmwiki.json").write_text(json.dumps({"schema": 2, "project_id": "wrong"}))
        with self.assertRaises(ContractError):
            Team(request).execute()

    def write_memory(self):
        return self.action("memory-write", {"record": {"title": "Useful finding", "summary": "A durable observation", "body": "Verified local behavior", "kind": "finding", "scope": "project/team", "status": "draft"}}, "worker")

    def test_memory_commit_excludes_unrelated_staged_edits(self):
        unrelated = self.memory / "unrelated.txt"
        unrelated.write_text("user edit", encoding="utf-8")
        git(self.memory, "add", "unrelated.txt")
        self.write_memory()
        self.assertTrue(self.pending_memory("worker"))
        commit = self.action("memory-commit", {"message": "Record useful finding"}, "worker")
        self.assertTrue(commit["paths"])
        self.assertIn("A  unrelated.txt", git(self.memory, "status", "--porcelain").stdout)
        self.assertNotIn("unrelated.txt", git(self.memory, "show", "--pretty=format:", "--name-only", "HEAD").stdout)
        self.assertEqual(self.pending_memory("worker"), [])

    def pending_memory(self, agent):
        team = Team(self.request)
        team.open()
        return team.memory_pending(agent)

    def test_memory_commit_refuses_intervening_changes(self):
        result = self.write_memory()
        wiki = Team(self.request | {"operation": "status"}); wiki.open()
        page = wiki.wiki().path(result["path"])
        page.write_text(page.read_text() + "\nConcurrent user edit\n", encoding="utf-8")
        with self.assertRaises(ContractError):
            self.action("memory-commit", {"message": "Unsafe mixed commit"}, "worker")
        self.assertIn("Concurrent user edit", page.read_text())

    def test_interrupted_memory_tracking_recovers_from_durable_operation(self):
        with patch("aoteam.memory.track_operation", side_effect=OSError("Simulated interruption")):
            with self.assertRaises(OSError):
                self.write_memory()
        self.assertTrue(self.pending_memory("worker"))
        committed = self.action("memory-commit", {"message": "Recover interrupted finding"}, "worker")
        self.assertTrue(committed["paths"])
        self.assertEqual(self.pending_memory("worker"), [])

    def test_memory_operation_tracks_only_its_own_page_and_event(self):
        import aoteam.memory as module
        original = module.track_operation
        unrelated = self.memory / "projects" / next((self.memory / "projects").iterdir()).name / "wiki" / "unrelated.md"
        def concurrent_user_edit(*args):
            unrelated.parent.mkdir(parents=True, exist_ok=True)
            unrelated.write_text("User's independent work", encoding="utf-8")
            return original(*args)
        with patch("aoteam.memory.track_operation", side_effect=concurrent_user_edit):
            self.write_memory()
        committed = self.action("memory-commit", {"message": "Record only my finding"}, "worker")
        self.assertNotIn(unrelated.relative_to(self.memory).as_posix(), committed["paths"])
        self.assertIn("unrelated.md", git(self.memory, "status", "--porcelain").stdout)

    def start_thread(self, thread="explore-export", prompt="Explore report export\nCheck how filters survive the export path.", model=None):
        created = self.action("thread-create", {"thread": thread, "prompt": prompt, "provider": "claude-code", "mode": "chat", "model": model})
        Team(self.request | {"operation": "attach", "arguments": {"agent": thread, "session_id": "session-" + thread}}).execute()
        return created

    def test_thread_starts_flat_with_its_ask_and_datashard_context(self):
        self.action("memory-write", {"record": {"title": "Useful finding", "summary": "A durable observation", "body": "Verified local behavior", "kind": "finding", "scope": "project/team", "status": "active", "sources": ["user:2026-11-29:George confirmed it"]}}, "worker")
        self.action("memory-commit", {"message": "Record useful finding"}, "worker")
        created = self.start_thread(prompt="Useful finding follow-up\nRevisit the durable observation.")
        self.assertEqual(created["title"], "Useful finding follow-up")
        self.assertEqual(created["status"], "open")
        self.assertIn(Team(self.request).wiki().project_id, created["bootstrap"])
        self.assertIn("Useful finding", created["bootstrap"])
        state = self.action("status")
        agent = next(item for item in state["agents"] if item["id"] == "explore-export")
        self.assertEqual((agent["tier"], agent["parent"]), ("thread", None))
        self.assertEqual(state["threads"][0]["id"], "explore-export")
        self.assertEqual(self.action("inbox", actor="explore-export"), [])
        launch = Team(self.request | {"operation": "dispatch", "arguments": {}}).execute()
        row = next(item for item in launch["agents"] if item["id"] == "explore-export")
        self.assertEqual(row["title"], "Useful finding follow-up")
        self.assertIn("Revisit the durable observation", row["prompt"])
        self.assertIsNone(next(item for item in launch["agents"] if item["id"] == "worker")["prompt"])

    def test_thread_instructions_carry_context_at_start_only(self):
        self.start_thread()
        text = Team(self.request | {"operation": "instructions", "arguments": {"agent": "explore-export"}}).execute()["text"]
        self.assertIn("Project thread", text)
        self.assertIn("Project context this thread started with", text)
        self.assertIn("push true", text)
        self.assertNotIn("Mission staffing is part of the spec", text)
        start = self.action("hook", {"event": "SessionStart"}, "explore-export")["hookSpecificOutput"]["additionalContext"]
        prompt = self.action("hook", {"event": "UserPromptSubmit"}, "explore-export")["hookSpecificOutput"]["additionalContext"]
        bootstrap = self.action("status")["threads"][0]["bootstrap"]
        self.assertIn(bootstrap, start)
        self.assertNotIn(bootstrap, prompt)
        self.assertFalse(Team(self.request | {"operation": "wake", "arguments": {"agent": "explore-export"}}).execute()["needed"])

    def test_threads_are_started_only_by_the_principal_through_thread_create(self):
        with self.assertRaisesRegex(ContractError, "thread-create"):
            self.action("agent-add", {"agent": "sneaky", "role": "thread"})
        with self.assertRaisesRegex(ContractError, "Only the Principal"):
            self.action("thread-create", {"thread": "agent-thread", "prompt": "Do something"}, "orch")
        self.start_thread()
        with self.assertRaisesRegex(ContractError, "already in use"):
            self.action("thread-create", {"thread": "worker", "prompt": "Collide"})

    def test_thread_memory_is_not_enforced_and_close_backfills_it(self):
        self.start_thread()
        self.action("memory-write", {"record": {"title": "Thread finding", "summary": "Found while exploring", "body": "Evidence", "kind": "finding", "scope": "project/team", "status": "draft"}}, "explore-export")
        self.assertEqual(self.action("hook", {"event": "Stop"}, "explore-export"), {})
        before = git(self.memory, "rev-parse", "HEAD").stdout.strip()
        closed = self.action("thread-close", {"thread": "explore-export"})
        self.assertEqual(closed["status"], "done")
        self.assertTrue(closed["backfill"]["paths"])
        self.assertFalse(closed["backfill"]["pushed"])  # No remote in the test store: reported, not fatal.
        self.assertNotEqual(git(self.memory, "rev-parse", "HEAD").stdout.strip(), before)
        self.assertIn("Backfill memory from thread explore-export", git(self.memory, "log", "-1", "--pretty=%s").stdout)
        dispatch = Team(self.request | {"operation": "dispatch", "arguments": {}}).execute()
        self.assertNotIn("explore-export", [item["id"] for item in dispatch["agents"]])
        reopened = self.action("thread-reopen", {"thread": "explore-export"})
        self.assertEqual(reopened["status"], "open")

    def test_memory_commit_can_push(self):
        remote = self.root / "remote.git"
        subprocess.run(["git", "init", "--bare", str(remote)], check=True, capture_output=True)
        git(self.memory, "remote", "add", "origin", str(remote))
        branch = git(self.memory, "rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
        git(self.memory, "push", "-u", "origin", branch)
        self.write_memory()
        result = self.action("memory-commit", {"message": "Record and push", "push": True}, "worker")
        self.assertTrue(result["pushed"])
        self.assertEqual(git(remote, "rev-parse", branch).stdout.strip(), result["commit"])
        with self.assertRaisesRegex(ContractError, "push must be a boolean"):
            self.action("memory-commit", {"message": "Bad push", "push": "yes"}, "worker")

    def test_promoting_a_thread_keeps_its_agent_and_seeds_a_draft(self):
        self.start_thread()
        draft = self.action("thread-promote", {"thread": "explore-export", "draft": "report-export", "criteria": "Filters preserved", "supervisor": "chief"})
        self.assertEqual(draft["planner"], "explore-export")
        self.assertEqual(draft["workers"], ["explore-export"])
        self.assertIn("Original ask:", draft["plan"])
        state = self.action("status")
        agent = next(item for item in state["agents"] if item["id"] == "explore-export")
        self.assertEqual((agent["tier"], agent["parent"], agent["session_id"]), ("worker", "chief", "session-explore-export"))
        thread = state["threads"][0]
        self.assertEqual((thread["status"], thread["draft"]), ("promoted", "report-export"))
        self.assertTrue(self.action("inbox", actor="explore-export"))
        updated = self.action("draft-update", {"draft": "report-export", "revision": 1, "objective": "Export reports with filters", "criteria": "Filters preserved", "plan": "Implement and verify", "supervisor": "chief"}, "explore-export")
        mission = self.action("draft-release", {"draft": "report-export", "revision": updated["revision"]})
        self.assertEqual((mission["supervisor"], mission["workers"]), ("chief", ["explore-export"]))
        with self.assertRaisesRegex(ContractError, "open thread"):
            self.action("thread-promote", {"thread": "explore-export", "draft": "again"})

    def test_promoting_without_a_supervisor_leaves_the_thread_agent_as_author(self):
        self.start_thread()
        draft = self.action("thread-promote", {"thread": "explore-export", "draft": "report-export"})
        self.assertEqual((draft["supervisor"], draft["workers"], draft["objective"]), (None, [], "Explore report export"))
        agent = next(item for item in self.action("status")["agents"] if item["id"] == "explore-export")
        self.assertEqual(agent["tier"], "thread")
        with self.assertRaisesRegex(ContractError, "Only the Principal"):
            self.action("thread-close", {"thread": "explore-export"}, "explore-export")


    def test_memory_browse_lists_filters_and_links_pages_without_writing(self):
        source = ["user:2026-11-29:George confirmed it"]
        first = self.action("memory-write", {"record": {"title": "Export filters", "summary": "Filters survive CSV export", "body": "Verified", "kind": "finding", "scope": "project/team", "status": "active", "sources": source, "confidence": "high", "review_after": "2027-01-15"}}, "worker")
        second = self.action("memory-write", {"record": {"title": "Old plan", "summary": "Superseded plan", "body": "Related to " + first["id"], "kind": "decision", "scope": "project/plan", "status": "archived", "sources": source, "related": [first["id"]]}}, "worker")
        listing = self.action("memory-browse", {})
        self.assertTrue(listing["bound"])
        self.assertEqual([page["title"] for page in listing["results"]], ["Export filters"])
        page = listing["results"][0]
        self.assertEqual((page["kind"], page["status"], page["confidence"], page["review_after"]), ("finding", "active", "high", "2027-01-15"))
        self.assertEqual([page["title"] for page in self.action("memory-browse", {"query": "CSV"})["results"]], ["Export filters"])
        self.assertEqual(self.action("memory-browse", {"query": "nomatchword"})["results"], [])
        self.assertEqual([page["title"] for page in self.action("memory-browse", {"scope": "project/plan", "status": "all"})["results"]], ["Old plan"])
        self.assertEqual(len(self.action("memory-browse", {"status": "all"})["results"]), 2)
        self.assertEqual([page["title"] for page in self.action("memory-browse", {"status": "archived"})["results"]], ["Old plan"])
        links = self.action("memory-related", {"memory_id": first["id"]})["results"]
        self.assertEqual([link["id"] for link in links], [second["id"]])
        with self.assertRaises(ContractError):
            self.action("memory-browse", {"query": 5})
        with self.assertRaisesRegex(Exception, "Invalid status"):
            self.action("memory-browse", {"status": "bogus"})

    def test_memory_browse_reports_a_project_without_a_binding(self):
        project = self.root / "unbound"
        project.mkdir()
        state = self.root / "unbound-state"
        request = self.request | {"project_id": "unbound", "project_path": str(project), "state_path": str(state), "operation": "memory-browse", "arguments": {}}
        self.assertEqual(Team(request).execute(), {"bound": False, "results": [], "next_offset": None})
        self.assertFalse(state.exists())

    def test_memory_browse_reads_a_bound_project_that_has_no_team(self):
        project = self.root / "no-team"
        project.mkdir()
        Wiki = memory_store_class()
        Wiki.initialize(project, project_id="no-team-memory", memory_root=str(self.memory))
        state = self.root / "no-team-state"
        request = self.request | {"project_id": "no-team", "project_path": str(project), "state_path": str(state), "operation": "memory-browse", "arguments": {}}
        with patch.dict(os.environ, {"DATASHARD_MEMORY_ROOT": str(self.memory)}):
            result = Team(request).execute()
        self.assertEqual((result["bound"], result["results"]), (True, []))
        self.assertFalse(state.exists())

    def test_mission_agents_start_with_datashard_context_for_their_work(self):
        self.action("memory-write", {"record": {"title": "Export filters", "summary": "Filters survive CSV export", "body": "Verified", "kind": "finding", "scope": "project/team", "status": "active", "sources": ["user:2026-11-29:George confirmed it"]}}, "worker")
        self.action("memory-commit", {"message": "Record export filters"}, "worker")
        instructions = lambda agent: Team(self.request | {"operation": "instructions", "arguments": {"agent": agent}}).execute()["text"]
        self.assertIn("Project context from datashard", instructions("worker"))
        self.assertIn("Memory index", instructions("worker"))
        self.assertNotIn("Export filters (", instructions("worker"))
        self.action("mission-create", {"mission": "csv-export", "chief": "chief", "objective": "Keep export filters", "criteria": "Tests pass", "workers": ["worker"]}, "orch")
        for agent in ("orch", "chief", "worker"):
            self.assertIn("Export filters (", instructions(agent))
        start = self.action("hook", {"event": "SessionStart"}, "worker")["hookSpecificOutput"]["additionalContext"]
        prompt = self.action("hook", {"event": "UserPromptSubmit"}, "worker")["hookSpecificOutput"]["additionalContext"]
        self.assertIn("Export filters (", start)
        self.assertNotIn("Export filters (", prompt)

    def remember(self, title, summary):
        self.action("memory-write", {"record": {"title": title, "summary": summary, "body": "Verified", "kind": "finding", "scope": "project/team", "status": "active", "sources": ["user:2026-11-29:George confirmed it"]}}, "worker")
        self.action("memory-commit", {"message": "Record " + title}, "worker")

    def wake(self, agent):
        return Team(self.request | {"operation": "wake", "arguments": {"agent": agent}}).execute()

    def test_context_broadcast_reaches_running_agents_without_waking_them(self):
        self.action("mission-create", {"mission": "csv-export", "chief": "chief", "objective": "Keep export filters", "criteria": "Tests pass", "workers": ["worker"]}, "orch")
        for agent in ("orch", "chief", "worker"):
            self.clear_mail(agent)
        self.action("task-assign", {"task": "filters", "mission": "csv-export", "worker": "worker", "objective": "Keep filters"}, "chief")
        self.clear_mail("worker")
        self.remember("Export filters", "Filters survive CSV export")
        result = self.action("context-broadcast", {"reason": "Datashard policy revised"})
        self.assertEqual(result["notified"], ["chief", "orch", "worker"])
        # The notice never wakes an agent or holds its turn open, so capped and idle agents cannot loop on it.
        self.assertFalse(self.wake("orch")["needed"])
        self.assertEqual(self.action("hook", {"event": "Stop"}, "orch"), {})
        self.assertEqual(self.action("hook", {"event": "Stop"}, "worker").get("decision"), None)
        inbox = self.action("inbox", actor="chief")
        self.assertEqual([m["subject"] for m in inbox], ["Team context updated"])
        # The next tool call injects freshly built context, then the notice is acknowledged.
        output = self.action("hook", {"event": "PostToolUse"}, "worker")["hookSpecificOutput"]["additionalContext"]
        self.assertIn("Team context updated: Datashard policy revised", output)
        self.assertIn("Export filters (", output)
        self.assertIn("## Project memory policy", output)
        self.assertEqual(self.action("hook", {"event": "PostToolUse"}, "worker"), {})
        prompt = self.action("hook", {"event": "UserPromptSubmit"}, "worker")["hookSpecificOutput"]["additionalContext"]
        self.assertNotIn("Export filters (", prompt)
        self.assertEqual(self.action("inbox", actor="worker"), [])
        kinds = [event["kind"] for event in self.action("export")["events"]]
        self.assertIn("context.broadcast", kinds)
        self.assertIn("context.delivered", kinds)

    def test_context_broadcasts_coalesce_and_skip_agents_not_running(self):
        self.action("agent-add", {"agent": "queued", "role": "worker", "parent": "chief"})
        self.action("agent-control", {"agent": "worker", "action": "pause"}, "chief")
        self.action("agent-control", {"agent": "chief", "action": "cancel"})
        self.action("context-broadcast", {})
        second = self.action("context-broadcast", {"reason": "Deployed new build"})
        # Paused agents keep the notice for when they resume; cancelled and never-launched agents get none.
        self.assertEqual(second["notified"], ["orch", "worker"])
        notices = [m for m in self.action("inbox", actor="worker") if m["subject"] == "Team context updated"]
        self.assertEqual(len(notices), 1)
        self.assertIn("Deployed new build", notices[0]["body"])
        self.assertEqual([m["subject"] for m in self.action("inbox", {"agent": "queued"})], ["Team agent ready"])
        self.assertFalse(self.wake("worker")["needed"])

    def test_context_broadcast_follows_the_authority_table(self):
        with self.assertRaisesRegex(ContractError, "reload their team context"):
            self.action("context-broadcast", {}, "worker")
        self.assertEqual(self.action("context-broadcast", {}, "orch")["reason"], "Team context changed")
        system = Team(self.request | {"operation": "startup-broadcast", "arguments": {"reason": "AO daemon started"}}).execute()
        self.assertEqual(system["notified"], ["chief", "orch", "worker"])
        events = [e for e in self.action("export")["events"] if e["kind"] == "context.broadcast"]
        self.assertEqual([e["actor"] for e in events], ["orch", "system"])

    def test_context_update_rebuilds_a_threads_snapshot_from_current_memory(self):
        self.start_thread(prompt="Export filters follow-up\nRevisit the export filters.")
        stored = self.action("status")["threads"][0]["bootstrap"]
        self.assertNotIn("Export filters (", stored)
        self.remember("Export filters", "Filters survive CSV export")
        self.action("context-broadcast", {})
        start = self.action("hook", {"event": "SessionStart"}, "explore-export")["hookSpecificOutput"]["additionalContext"]
        self.assertIn("Export filters (", start)
        self.assertEqual(self.action("status")["threads"][0]["bootstrap"], stored)
        self.assertEqual(self.action("inbox", actor="explore-export"), [])

    def test_any_agent_may_leave_memory_uncommitted_and_sign_off_backfills_it(self):
        self.action("mission-create", {"mission": "csv-export", "chief": "chief", "objective": "Keep export filters", "criteria": "Tests pass", "workers": ["worker"]}, "orch")
        task = self.action("task-assign", {"task": "filters", "mission": "csv-export", "worker": "worker", "objective": "Keep filters"}, "chief")
        for agent in ("orch", "chief", "worker"):
            self.clear_mail(agent)
        self.write_memory()
        # No tier is held at Stop for memory: agents commit and push on their own.
        self.assertEqual(self.action("hook", {"event": "Stop"}, "worker"), {})
        submitted = self.action("submit", {"kind": "task", "record": "filters", "revision": task["revision"], "result": "Done", "evidence": "Tests pass"}, "worker")
        accepted = self.action("review", {"kind": "task", "record": "filters", "revision": submitted["revision"], "approve": True, "feedback": "Accepted"}, "chief")
        self.assertEqual(accepted["status"], "accepted")
        self.assertTrue(accepted["backfill"]["paths"])
        self.assertFalse(accepted["backfill"]["pushed"])  # No remote in the test store: reported, not fatal.
        self.assertIn("Backfill memory from task filters", git(self.memory, "log", "-1", "--pretty=%s").stdout)
        self.assertEqual(self.pending_memory("worker"), [])
        kinds = [event["kind"] for event in self.action("export")["events"]]
        self.assertIn("memory.backfilled", kinds)

    def test_returned_work_is_not_backfilled(self):
        self.action("mission-create", {"mission": "csv-export", "chief": "chief", "objective": "Keep export filters", "criteria": "Tests pass", "workers": ["worker"]}, "orch")
        task = self.action("task-assign", {"task": "filters", "mission": "csv-export", "worker": "worker", "objective": "Keep filters"}, "chief")
        self.write_memory()
        submitted = self.action("submit", {"kind": "task", "record": "filters", "revision": task["revision"], "result": "Done", "evidence": "Tests pass"}, "worker")
        returned = self.action("review", {"kind": "task", "record": "filters", "revision": submitted["revision"], "approve": False, "feedback": "Add a test"}, "chief")
        self.assertNotIn("backfill", returned)
        self.assertTrue(self.pending_memory("worker"))

    def test_agent_instructions_say_memory_is_pushed_freely(self):
        text = Team(self.request | {"operation": "instructions", "arguments": {"agent": "worker"}}).execute()["text"]
        self.assertIn("memory-commit(message,push)", text)
        self.assertIn("write, commit, and push the project's datashard freely", text)
        self.assertNotIn("Push only when separately authorized", text)

    def test_principal_chooses_harness_and_model_per_agent_and_thread(self):
        self.action("agent-add", {"agent": "strong-worker", "role": "worker", "parent": "chief", "provider": "claude-code", "mode": "chat", "model": " claude-opus-5-5 "})
        self.start_thread(thread="cheap-thread", model="gpt-5-mini")
        dispatch = {row["id"]: row for row in Team(self.request | {"operation": "dispatch", "arguments": {}}).execute()["agents"]}
        self.assertEqual((dispatch["strong-worker"]["provider"], dispatch["strong-worker"]["mode"], dispatch["strong-worker"]["model"]), ("claude-code", "chat", "claude-opus-5-5"))
        self.assertEqual(dispatch["cheap-thread"]["model"], "gpt-5-mini")
        self.assertIsNone(dispatch["worker"]["model"])  # Empty keeps the harness's default model.
        with self.assertRaisesRegex(ContractError, "no spaces"):
            self.action("agent-add", {"agent": "bad-model", "role": "worker", "parent": "chief", "model": "two words"})
        with self.assertRaisesRegex(ContractError, "must be one of agy, claude-code, codex, muse"):
            self.action("thread-create", {"thread": "ollama", "prompt": "Try it", "provider": "ollama"})
        with self.assertRaisesRegex(ContractError, "terminal interface"):
            self.action("thread-create", {"thread": "muse-chat", "prompt": "Try it", "provider": "muse", "mode": "chat"})

    def test_promotion_keeps_the_threads_harness_model_and_links_the_draft(self):
        self.start_thread(model="claude-opus-5-5")
        draft = self.action("thread-promote", {"thread": "explore-export", "draft": "report-export"})
        self.assertEqual(draft["thread"], "explore-export")
        agent = next(item for item in self.action("status")["agents"] if item["id"] == "explore-export")
        self.assertEqual((agent["provider"], agent["mode"], agent["model"]), ("claude-code", "chat", "claude-opus-5-5"))
        promoted = [e for e in self.action("export")["events"] if e["kind"] == "thread.promoted"]
        self.assertIn('"model": "claude-opus-5-5"', promoted[0]["payload"])
        text = Team(self.request | {"operation": "instructions", "arguments": {"agent": "explore-export"}}).execute()["text"]
        self.assertIn("promoted this thread into mission draft report-export", text)


class DatashardMigrationTests(unittest.TestCase):
    def test_binding_and_memory_root_prefer_datashard_names(self):
        from aoteam.config import ContractError, binding_path, configured_memory_root
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            self.assertEqual(binding_path(project), project / ".datashard.json")
            (project / ".llmwiki.json").write_text("{}")
            self.assertEqual(binding_path(project), project / ".llmwiki.json")
            (project / ".datashard.json").write_text("{}")
            self.assertEqual(binding_path(project), project / ".datashard.json")
            (project / ".llmwiki.json").write_text('{"project_id":"legacy"}')
            (project / ".datashard.json").write_text('{"project_id":"current"}')
            with self.assertRaisesRegex(ContractError, "Conflicting Datashard project IDs"):
                binding_path(project)
        with patch.dict(os.environ, {"DATASHARD_MEMORY_ROOT": "new", "LLMWIKI_MEMORY_ROOT": "old"}):
            self.assertEqual(configured_memory_root(), "new")
        with patch.dict(os.environ, {"DATASHARD_MEMORY_ROOT": "", "LLMWIKI_MEMORY_ROOT": "old"}):
            self.assertEqual(configured_memory_root(), "old")

if __name__ == "__main__":
    unittest.main()
