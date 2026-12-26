"""The queue instructions that an agent gets at session start, and the full queue guide.

The text comes from the queue constants, the create signature and the authority
table of the queue that answers. Thus the instructions agree with the queue
version that validates the commands.
"""
from __future__ import annotations

import inspect
import json

from .authority import PRINCIPAL, RELATIONS, RULES, is_principal
from .queue import (BATCH_KEY, BATCH_LIMIT, CONTRACT, DEFINITION_LIMIT, PRIORITIES, QUEUE_ROLES, SECTIONS,
                    SENTENCE_WORDS, TITLE_LIMIT, FIELDS, TaskQueue)

# What each queue role does. These replace the mission instructions of the
# legacy team roles for agents of a shared queue.
ROLE_INSTRUCTIONS = {
    "worker": (
        "You do the work in the queue. Find ready tasks with ao task ready. "
        "Claim one task before you start it. Do the work in your own worktree. "
        "Verify the result, then submit the result with evidence. "
        "You can create tasks for new work that you find. "
        "You can change only the open tasks that you created. "
        "If a task is not clear, post a question to its creator or ask the principal."),
    "planner": (
        "You plan the work in the queue together with the principal. "
        "Divide each large goal into groups and tasks. Give each task one result or one question. "
        "Write a complete definition for each task and add the dependencies between tasks. "
        "You can edit, move and change the dependencies of all open tasks, also tasks that other agents created. "
        "Do not change the intent of a task that another agent created without a reason in a task message. "
        "You cannot change a task after an agent claims it. "
        "You can also claim and do tasks, but planning is your primary work."),
    "orchestrator": (
        "You coordinate the work in the queue. Monitor the task states, the blockers and the task messages. "
        "Find tasks that are blocked or that do not move, and tell the owner, the creator or the principal. "
        "Make sure that each ready task has a clear definition and the correct dependencies. "
        "Agents claim tasks themselves. You cannot assign a task to an agent. Use task messages to coordinate. "
        "Your queue permissions are the same as those of a worker. "
        "To change tasks that other agents created, ask the principal for the planner role."),
}

# The ao task commands for each queue permission.
COMMANDS = {
    "queue.read": "list, show, tree, ready, why, deps, thread, role list, guide",
    "queue.create": "create, batch",
    "queue.plan": "edit, move, deps add, deps remove, split",
    "queue.claim": "claim, next",
    "queue.submit": "submit",
    "queue.link_pr": "link-pr, unlink-pr",
    "queue.release": "release",
    "queue.message": "post, reply",
    "queue.inbox": "inbox, ack",
    "queue.role_request": "role request",
    "queue.review": "review",
    "queue.archive": "archive, restore",
    "queue.cancel": "none",
    "queue.role_set": "role set, role approve, role deny",
}

# What to write in each definition section.
SECTION_HELP = {
    "objective": "What must change, who needs the change and why. Identify the evidence that is missing.",
    "inputs": "Links to the applicable revisions, specifications or previous tasks.",
    "implementation": "The agreed behavior, limits, sequence and the reasons for important choices. Let the owner select routine methods.",
    "deliverables": "The result and where the reviewer can examine it.",
    "verification": "The expected observation, how to find an incorrect pass, and the checks that belong to later tasks.",
    "question": "One question. If applicable, name the decision or the person that needs the answer.",
    "background": "The input, the observed result, the evidence links and the uncertainty.",
    "hypothesis": "A possible explanation. Omit this field if you have no hypothesis.",
    "method": "What to change, what to keep constant and which comparison can show the answer.",
    "expected_output": "The answer, the evidence, the limits, the effect on the next decision and when to stop for a decision.",
}

ERRORS = {
    "TASK_FORBIDDEN": "Your role or identity does not permit the action. Read the permission table.",
    "TASK_STALE": "The task changed. Read the current revision with ao task show, then try again.",
    "TASK_TAKEN": "Another agent owns the task.",
    "TASK_BUSY": "You already have a running task. Submit or release it first.",
    "TASK_BLOCKED": "The task is not ready. Run ao task why TASK to see the reasons.",
    "TASK_STATE": "The task state does not permit the action.",
    "TASK_CYCLE": "The change makes a dependency or parent cycle.",
    "TASK_REQUEST_CONFLICT": "You used the request ID for a different request. Use a new request ID.",
    "ROLE_PENDING": "The agent already has a pending role request.",
    "TASK_HOME_UNAVAILABLE": "The queue home did not answer. Retry with the same request ID.",
}

LEGACY_FIELDS = set(FIELDS)

_EXECUTION = {
    "type": "execution",
    "objective": "Run the Linux test suite on the release branch. The release needs a pass result.",
    "inputs": "Release branch at commit abc1234.",
    "implementation": "Run the full suite on the-closet. Do not change the code.",
    "deliverables": "The test log and the pass and fail counts in the task result.",
    "verification": "The log shows each test name one time and the counts agree with the log.",
}
EXAMPLE_BATCH = [
    {"key": "release", "title": "Validate the release", "summary": True},
    {"key": "linux", "title": "Run the Linux tests", "parent": "@release", "priority": "P1",
     "hosts": ["the-closet"], "definition": _EXECUTION, "ste_reviewed": True},
    {"key": "compare", "title": "Compare the test results", "parent": "@release", "after": ["@linux"],
     "definition": {"type": "discovery", "question": "Do the Linux results agree with the last release?",
                    "background": "The last release had 412 passed tests.",
                    "method": "Compare each test name and result with the last release log.",
                    "expected_output": "A list of tests with a different result, or the word none."},
     "ste_reviewed": True},
]


CREATE_PARAMETERS = inspect.signature(TaskQueue.create_task).parameters


def create_fields():
    """The public fields that ao task create and each batch object accept."""
    return [name for name in CREATE_PARAMETERS if name not in ("self", "db", "split_parent", "stacked_on")]


def task_format():
    fields = create_fields()
    return {
        "definition_types": {kind: list(sections) for kind, sections in SECTIONS.items()},
        "optional_sections": ["hypothesis"],
        "section_help": SECTION_HELP,
        "title_limit": TITLE_LIMIT,
        "definition_limit": DEFINITION_LIMIT,
        "sentence_words": SENTENCE_WORDS,
        "priorities": list(PRIORITIES),
        "default_priority": CREATE_PARAMETERS["priority"].default,
        "create_fields": [name for name in fields if name not in LEGACY_FIELDS],
        "legacy_fields": [name for name in fields if name in LEGACY_FIELDS],
        "batch": {"limit": BATCH_LIMIT, "key_pattern": BATCH_KEY, "reference": "@key", "example": EXAMPLE_BATCH},
    }


def permission(role, action):
    """The permission of one role for one queue action, as a short phrase."""
    grants = RULES[action].grants
    if role == PRINCIPAL:
        return "yes" if PRINCIPAL in grants else "no"
    if role in grants:
        return "yes"
    relations = [RELATIONS[grant][2] for grant in grants if grant in RELATIONS and role in RELATIONS[grant][3]]
    if relations:
        return "only when you are " + " or ".join(relations)
    return "no, only the principal" if grants == (PRINCIPAL,) else "no"


def permissions(role):
    return [{"action": action, "commands": COMMANDS.get(action, ""), "summary": entry.summary,
             "permission": permission(role, action)}
            for action, entry in RULES.items() if action.startswith("queue.")]


def supervisor_of(agent):
    return agent.get("parent") or "the principal"


def flag(name):
    return "--" + name.replace("_", "-")


def render_table(role, rows):
    lines = [f"| Action | ao task commands | {role.capitalize()} |", "| --- | --- | --- |"]
    lines += [f"| {row['summary']} | {row['commands']} | {row['permission']} |" for row in rows]
    return "\n".join(lines)


def render_format(spec):
    sections = spec["definition_types"]
    options = [name for name in spec["create_fields"] if name not in ("title", "definition", "ste_reviewed", "summary")]
    return "\n".join([
        "- Group: ao task create TITLE --summary. A group has no definition.",
        "- Task: ao task create TITLE --definition JSON --ste-reviewed. Other flags: "
        + ", ".join(flag(name) for name in options) + f". Priority is {', '.join(spec['priorities'])}. "
        f"The default is {spec['default_priority']}.",
        *(f"- Definition type {kind}: type, " + ", ".join(
            name + (" (optional)" if name in spec["optional_sections"] else "") for name in names) + "."
          for kind, names in sections.items()),
        f"- Limits: a title has at most {spec['title_limit']} characters. All sections together have at most "
        f"{spec['definition_limit']} characters. A sentence has at most {spec['sentence_words']} words.",
        "- Edit: ao task edit TASK --rev N. Give the complete definition again.",
        f"- Batch: ao task batch JSON. JSON is an array of 1 to {spec['batch']['limit']} objects. "
        "Each object has a key and the create fields: " + ", ".join(spec["create_fields"]) + ". "
        "Use \"@key\" in parent or after to refer to an object in the same batch. "
        "Run ao task guide --json for an example.",
        "- Split: ao task split TASK JSON --rev N. Use the batch format. Give each subtask one result and one check. "
        "Add a final subtask that checks the parent acceptance criteria. Make it wait for the work it checks. "
        "Use stacked_on to identify a subtask whose PR must merge first.",
    ])


def render_start(context):
    agent = context["agent"]
    role = agent["role"]
    return "\n".join([
        "## Shared project task queue",
        f"Queue contract {context['contract']}. Your queue identity is {agent['id']}. Your queue role is {role}. "
        f"Your supervisor is {context['supervisor']}. The principal is {context['principal']}.",
        "",
        f"### Your role: {role}",
        ROLE_INSTRUCTIONS.get(role, "The principal acts in place of any role."),
        "",
        "### How to use the queue",
        "Use only the ao task CLI for shared work. In chat, use the AO task_cli tool. "
        "It runs the CLI with the arguments that follow \"ao task\", for example {\"args\":[\"ready\"]}. "
        "The tool adds --json. Use it, not a sandboxed shell that cannot reach the daemon.",
        "Run ao task guide --json for the field instructions, the error codes and the instructions of all roles.",
        "",
        render_table(role, context["permissions"]),
        "",
        "### Task format",
        render_format(context["task_format"]),
        "",
        "### Work rules",
        "Claim with ao task claim TASK --request-id KEY --json before you start. Use the same KEY only to retry the same request.",
        "Read the feedback on each claim. Run ao task show TASK to see earlier submissions and decisions.",
        "If you claim a subtask, read its parent specification with ao task show. Open one PR for the subtask. "
        "Use main as the base unless stacked_on names a subtask. Use the PR branch of that subtask.",
        "Put a line with Task: T-N in each pull request description. Use your task ID in place of T-N.",
        "The daemon links tracked pull requests to the task you claimed. Use ao task link-pr TASK URL to add a link. "
        "Use ao task submit --pr URL to link a pull request at submission.",
        "Apply all requested changes. Give new evidence for each change. Identify the exact artifact revision.",
        "Verify the result, then run ao task submit TASK --rev N --result RESULT --evidence REF.",
        "Run ao task inbox --unread --json for messages. Run ao task post TASK --to AGENT --body BODY to send a message.",
        "Use ASD-STE100 Simplified Technical English for all messages, definitions and work products. "
        "Use short active sentences. Set --ste-reviewed only after you check the text and the title.",
        "To ask for a different role, run ao task role request AGENT ROLE --reason TEXT. Only the principal can change a role.",
        "The JSON actor is your queue identity. Never show credentials. "
        "The queue is shared across hosts, but files stay in your own worktree. "
        "Ask before you share changes outside this project.",
    ])


def render_guide(context):
    spec = context["task_format"]
    return "\n".join([
        render_start(context),
        "",
        "## Batch example",
        "ao task batch '" + json.dumps(spec["batch"]["example"], separators=(",", ":")) + "' --request-id KEY",
        "",
        "## Field instructions",
        *(f"- {name}: {text}" for name, text in spec["section_help"].items()),
        "- " + ", ".join(spec["legacy_fields"]) + ": group details and fields of old tasks. "
        "Put the instructions of a new task in its definition.",
        "",
        "## Readiness",
        "A task is ready when it is open, all its prerequisites are done and your host is in its hosts list. "
        "A cancelled prerequisite stays blocking. You can have one running task at a time. "
        "A group cannot be claimed.",
        "",
        "## Error codes",
        *(f"- {code}: {text}" for code, text in ERRORS.items()),
        "",
        "## Queue roles",
        *(f"- {name}: {ROLE_INSTRUCTIONS[name]}" for name in QUEUE_ROLES),
    ])


def build(store, db, actor):
    principal = store.principal(db)
    if is_principal(actor):
        agent = {"id": PRINCIPAL, "role": PRINCIPAL, "provider": None, "revision": None, "parent": None}
    else:
        row = store.get(db, "agents", actor)
        agent = {"id": row["id"], "role": row["tier"], "provider": row["provider"], "revision": row["revision"],
                 "parent": row["parent"]}
    context = {
        "contract": CONTRACT,
        "agent": agent,
        "principal": principal["name"],
        "supervisor": supervisor_of(agent) if not is_principal(actor) else None,
        "role_instructions": ROLE_INSTRUCTIONS.get(agent["role"]),
        "permissions": permissions(agent["role"]),
        "task_format": task_format(),
    }
    context["instructions"] = render_start(context)
    context["guide"] = render_guide(context)
    return context
