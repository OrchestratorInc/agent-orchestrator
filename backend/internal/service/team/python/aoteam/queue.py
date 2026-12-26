"""Local project queue. Only the home daemon writes these tables in team.sqlite3."""
from __future__ import annotations

import hashlib
import json
import re
import uuid
from datetime import datetime, timezone
from urllib.parse import urlsplit, urlunsplit

from .authority import PRINCIPAL, authorize, is_principal
from .config import ContractError, text
from .store import now


# Independent of legacy missions, which require a worker at creation.
SCHEMA = """
CREATE TABLE IF NOT EXISTS queue_tasks (
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
 title TEXT NOT NULL, creator TEXT NOT NULL, created_at TEXT NOT NULL,
 summary INTEGER NOT NULL CHECK(summary IN (0,1)), parent TEXT REFERENCES queue_tasks(id),
 priority TEXT NOT NULL CHECK(priority IN ('P0','P1','P2','P3')),
 hosts TEXT NOT NULL, reviewer TEXT, owner TEXT REFERENCES agents(id),
 state TEXT NOT NULL CHECK(state IN ('open','running','review','done','cancelled')),
 revision INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 0,
 execution_host TEXT, result TEXT, evidence TEXT, feedback TEXT,
 CHECK(state NOT IN ('running','review') OR owner IS NOT NULL),
 CHECK(summary=0 OR (state='open' AND owner IS NULL))
);
CREATE INDEX IF NOT EXISTS queue_parent ON queue_tasks(parent,seq);
CREATE INDEX IF NOT EXISTS queue_ready ON queue_tasks(state,priority,seq);
CREATE UNIQUE INDEX IF NOT EXISTS queue_running ON queue_tasks(owner) WHERE state='running';
CREATE TABLE IF NOT EXISTS queue_deps (
 task TEXT NOT NULL REFERENCES queue_tasks(id),
 prerequisite TEXT NOT NULL REFERENCES queue_tasks(id),
 PRIMARY KEY(task,prerequisite), CHECK(task<>prerequisite)
);
CREATE INDEX IF NOT EXISTS queue_reverse ON queue_deps(prerequisite,task);
CREATE TABLE IF NOT EXISTS queue_messages (
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, task TEXT NOT NULL REFERENCES queue_tasks(id),
 root TEXT NOT NULL REFERENCES queue_messages(id), parent TEXT REFERENCES queue_messages(id),
 sender TEXT NOT NULL REFERENCES agents(id), recipient TEXT NOT NULL REFERENCES agents(id),
 body TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT, acknowledged_at TEXT
);
CREATE INDEX IF NOT EXISTS queue_thread ON queue_messages(task,root,seq);
CREATE INDEX IF NOT EXISTS queue_inbox ON queue_messages(recipient,acknowledged_at,seq);
CREATE TABLE IF NOT EXISTS queue_runs (
 task TEXT NOT NULL REFERENCES queue_tasks(id), generation INTEGER NOT NULL,
 owner TEXT NOT NULL, host TEXT NOT NULL, session TEXT NOT NULL,
 started_at TEXT NOT NULL, ended_at TEXT, outcome TEXT,
 PRIMARY KEY(task,generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS queue_active_run ON queue_runs(task) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS queue_runs_by_session ON queue_runs(owner,session,started_at);
CREATE TABLE IF NOT EXISTS queue_pr_links (
 task TEXT NOT NULL REFERENCES queue_tasks(id), url TEXT NOT NULL,
 number INTEGER NOT NULL, repository TEXT NOT NULL,
 session TEXT, host TEXT NOT NULL, actor TEXT NOT NULL, removed INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(task,url)
);
CREATE TABLE IF NOT EXISTS queue_pr_facts (
 url TEXT PRIMARY KEY, state TEXT NOT NULL, ci TEXT NOT NULL, observed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS queue_history (
 task TEXT NOT NULL REFERENCES queue_tasks(id), revision INTEGER NOT NULL,
 actor TEXT NOT NULL, created_at TEXT NOT NULL, action TEXT NOT NULL, snapshot TEXT NOT NULL,
 PRIMARY KEY(task,revision)
);
CREATE TABLE IF NOT EXISTS queue_role_requests (
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL REFERENCES agents(id),
 role TEXT NOT NULL CHECK(role IN ('worker','planner','orchestrator')),
 requester TEXT NOT NULL REFERENCES agents(id), reason TEXT NOT NULL, created_at TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','approved','denied','superseded')),
 decided_by TEXT, decided_at TEXT, note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS queue_role_pending ON queue_role_requests(agent) WHERE state='pending';
CREATE TABLE IF NOT EXISTS queue_role_presets (
 host TEXT NOT NULL, label TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('worker','planner','orchestrator')),
 created_at TEXT NOT NULL, PRIMARY KEY(host,label)
);
CREATE TABLE IF NOT EXISTS queue_receipts (
 actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, response TEXT NOT NULL,
 PRIMARY KEY(actor,request_id)
);
"""

READS = {"list", "show", "tree", "ready", "why", "deps", "thread", "roles", "guide"}
WRITES = {"create", "batch", "split", "edit", "move", "dep_add", "dep_remove", "claim", "next",
          "release", "submit", "review", "cancel", "archive", "restore", "post", "reply", "inbox", "ack",
          "role_request", "role_set", "role_approve", "role_deny", "link_pr", "unlink_pr", "sync_pr"}
# Queue roles of pilot agents. Each role is also the agent's authority tier.
QUEUE_ROLES = ("worker", "planner", "orchestrator")
# Actions that the Principal's desktop can take through its planner certificate.
# "release" lets the Principal free a claim that a stopped session still holds.
DESKTOP_ACTIONS = {"list", "show", "tree", "deps", "create", "split", "edit", "move", "dep_add", "dep_remove",
                   "review", "cancel", "release", "archive", "restore", "roles", "role_set", "role_approve", "role_deny",
                   "link_pr", "unlink_pr"}
PRIORITIES = ("P0", "P1", "P2", "P3")
# Assessment of a task. The levels are coarse on purpose: no points or numbers.
LEVELS = ("low", "medium", "high")
SCOPES = ("small", "medium", "large")
ASSESSMENT_KEYS = ("judgement", "risk", "scope", "skills", "allowed_agents", "reason")
ASSESSMENT_REQUIRED = ("judgement", "risk", "scope", "reason")
FIELDS = {"brief": 12000, "acceptance": 8000, "source": 2048}
MAX_SPLIT_LEVEL = 3
# The agent guide reads these limits, so the instructions match the validation.
TITLE_LIMIT = 500
DEFINITION_LIMIT = 12000
SENTENCE_WORDS = 25
BATCH_LIMIT = 100
BATCH_KEY = r"[a-zA-Z][a-zA-Z0-9_-]{0,63}"
# Increase CONTRACT when an agent-visible queue action, field or limit changes.
# Each queue response gives it, so a daemon can compare it with its own value.
# Responses without a contract come from contract 1.
CONTRACT = 2


def initialize(db):
    db.executescript(SCHEMA)
    db.execute("BEGIN IMMEDIATE")
    version = db.execute("SELECT value FROM settings WHERE key='queue_schema'").fetchone()
    if version and version[0] not in ("1", "2", "3", "4"):
        raise ContractError("Unsupported queue schema")
    columns = {r[1] for r in db.execute("PRAGMA table_info(queue_tasks)")}
    if not version or version[0] in ("1", "2", "3"):
        for field in (*FIELDS, "definition", "archived_at"):
            if field not in columns:
                db.execute(f"ALTER TABLE queue_tasks ADD COLUMN {field} TEXT")
        # Preserve existing claims. An unattached agent requires explicit release.
        db.execute("""INSERT OR IGNORE INTO queue_runs
            (task,generation,owner,host,session,started_at)
            SELECT t.id,t.generation,t.owner,t.execution_host,n.session_id,?
            FROM queue_tasks t JOIN native_agents n ON n.agent=t.owner
            WHERE t.state='running' AND n.session_id IS NOT NULL""", (now(),))
        db.execute("INSERT OR REPLACE INTO settings VALUES ('queue_schema','4')")
    # The assessment and review columns are additive and the schema version stays 4. An older
    # build, which accepts only version 4, then opens and uses the same
    # database: it ignores the column and keeps its value.
    columns = {r[1] for r in db.execute("PRAGMA table_info(queue_tasks)")}
    for column, kind in (("assessment", "TEXT"), ("review_returns", "INTEGER NOT NULL DEFAULT 0"), ("review_outcome", "TEXT")):
        if column not in columns:
            db.execute(f"ALTER TABLE queue_tasks ADD COLUMN {column} {kind}")
    # Keep version 4 so the previous build can read this database.
    if "split" not in columns:
        db.execute("ALTER TABLE queue_tasks ADD COLUMN split INTEGER NOT NULL DEFAULT 0 CHECK(split IN (0,1))")
    if "stacked_on" not in columns:
        db.execute("ALTER TABLE queue_tasks ADD COLUMN stacked_on TEXT REFERENCES queue_tasks(id)")
    db.execute("""CREATE VIEW IF NOT EXISTS queue_split_ancestors AS
        WITH RECURSIVE chain(task, ancestor, depth) AS (
            SELECT t.id, p.id, 1 FROM queue_tasks t JOIN queue_tasks p ON p.id=t.parent WHERE p.split=1
            UNION ALL
            SELECT c.task, p.id, c.depth+1 FROM chain c
            JOIN queue_tasks a ON a.id=c.ancestor JOIN queue_tasks p ON p.id=a.parent WHERE p.split=1
        ) SELECT * FROM chain""")
    db.execute("""CREATE VIEW IF NOT EXISTS queue_requirements AS
        SELECT task, prerequisite FROM queue_deps
        UNION SELECT a.task, d.prerequisite FROM queue_split_ancestors a
            JOIN queue_deps d ON d.task=a.ancestor""")
    db.commit()


SECTIONS = {
    "execution": ("objective", "inputs", "implementation", "deliverables", "verification"),
    "discovery": ("question", "background", "hypothesis", "method", "expected_output"),
}


def task_definition(actor, summary, definition, ste_reviewed, title, fields, existing=None):
    if summary:
        if definition is not None:
            raise ContractError("Groups cannot have task definitions")
        return None
    if definition is None and existing is None:
        raise ContractError("Supply an execution or discovery definition with --definition")
    has_instructions = bool(fields.keys() - {"source"})
    if has_instructions and (definition is not None or existing["definition"]):
        raise ContractError("Put the instructions and acceptance criteria in the definition")
    if definition is None and has_instructions and not is_principal(actor):
        raise ContractError("Replace legacy instructions with a complete definition")
    if definition is None:
        result = existing["definition"]
    else:
        kind = definition.get("type") if isinstance(definition, dict) else None
        if not isinstance(kind, str) or kind not in SECTIONS:
            raise ContractError("Definition type must be execution or discovery")
        sections = SECTIONS[kind]
        if set(definition).difference(sections, {"type"}):
            raise ContractError(f"Allowed {kind} fields are type, {', '.join(sections)}")
        result = {"type": kind}
        for key in sections:
            if key == "hypothesis" and key not in definition:
                continue
            value = text(definition.get(key), key, DEFINITION_LIMIT).strip()
            if "\x00" in value or value.lower() in {"todo", "tbd", "...", "?"}:
                raise ContractError(f"Replace the placeholder in {key} with specific information")
            result[key] = value
        if sum(map(len, result.values())) - len(kind) > DEFINITION_LIMIT:
            raise ContractError(f"Task sections exceed {DEFINITION_LIMIT} characters in total")

    if not is_principal(actor) and (definition is not None or title is not None):
        if ste_reviewed is not True:
            raise ContractError("Check clarity, jargon and ASD-STE100 compliance before setting --ste-reviewed")
        prose = dict(result) if definition is not None else {}
        if title is not None:
            prose["title"] = text(title, "task title", TITLE_LIMIT)
        for key, value in prose.items():
            for sentence in re.split(r"[.!?](?:\s+|$)|\n", value):
                if len(sentence.split()) > SENTENCE_WORDS:
                    raise ContractError(f"Shorten the sentence in {key}. Use at most {SENTENCE_WORDS} words.")
    return json.dumps(result) if result else None


def tag_list(value, name, pattern, limit):
    if not isinstance(value, list) or len(value) > 16 or len(set(value)) != len(value):
        raise ContractError(f"Assessment {name} must be a list of at most 16 different items")
    for item in value:
        if not isinstance(item, str) or not re.fullmatch(pattern, item):
            raise ContractError(f"Invalid item in assessment {name}")
        if len(item) > limit:
            raise ContractError(f"An item in assessment {name} is longer than {limit} characters")
    return list(value)


def assessment_value(value, existing=None):
    """Check the assessment of a task. The given keys replace the old keys.

    A task has no assessment until a planner gives one. The first assessment
    must have the judgement, the risk, the scope and the reason.
    """
    if not isinstance(value, dict):
        raise ContractError("The assessment must be an object")
    unknown = set(value).difference(ASSESSMENT_KEYS)
    if unknown:
        raise ContractError(f"Allowed assessment fields are {', '.join(ASSESSMENT_KEYS)}")
    result = dict(existing or {})
    for key, item in value.items():
        if item is None:
            if key in ASSESSMENT_REQUIRED:
                raise ContractError(f"Assessment {key} cannot be empty")
            if key == "allowed_agents":
                result[key] = None
            else:
                result.pop(key, None)
        else:
            result[key] = item
    for key, levels in (("judgement", LEVELS), ("risk", LEVELS), ("scope", SCOPES)):
        if key in result and result[key] not in levels:
            raise ContractError(f"Assessment {key} must be {', '.join(levels[:-1])} or {levels[-1]}")
    missing = [key for key in ASSESSMENT_REQUIRED if key not in result]
    if missing:
        raise ContractError(f"The assessment needs {', '.join(missing)}")
    if "skills" in result:
        result["skills"] = tag_list(result["skills"], "skills", r"[a-z0-9][a-z0-9-]*", 40)
    # An empty list and null both mean no restriction. The queue stores null.
    if result.get("allowed_agents") is not None:
        result["allowed_agents"] = tag_list(result["allowed_agents"], "allowed_agents", r"[A-Za-z0-9][A-Za-z0-9_.:/-]*", 128) or None
    reason = text(result["reason"], "assessment reason", 300).strip()
    if not reason or "\n" in reason:
        raise ContractError("The assessment reason is one sentence")
    if len(reason.split()) > 25:
        raise ContractError("Shorten the assessment reason. Use at most 25 words.")
    result["reason"] = reason
    return {key: result[key] for key in ASSESSMENT_KEYS if key in result}


def agent_allowed(agent, allowed):
    """Does an agent match the strict allowed_agents list of a task?

    An entry is an agent ID, a provider, a model, provider:model or a model
    family (the model name before the next hyphen). No list means all agents.
    """
    if not allowed:
        return True
    names = {str(agent["id"]).lower(), str(agent["provider"]).lower()}
    model = str(agent["model"] or "").lower()
    if model:
        names |= {model, f"{str(agent['provider']).lower()}:{model}"}
    for entry in map(str.lower, allowed):
        if entry in names or (model and model.startswith(entry + "-")):
            return True
    return False


def high_risk(assessment):
    return bool(assessment) and assessment.get("risk") == "high"


def risk_reviewer(actor, assessment, reviewer):
    """The reviewer of a high-risk task is the principal, or an agent that the principal selected."""
    if not high_risk(assessment):
        return reviewer
    if reviewer is None:
        return PRINCIPAL
    if reviewer != PRINCIPAL and not is_principal(actor):
        raise ContractError("A high-risk task needs the principal as reviewer. Only the principal can select another reviewer")
    return reviewer


def metadata(values):
    return {field: text(value, field, FIELDS[field]) for field, value in values.items()
            if value is not None}


class QueueError(ContractError):
    def __init__(self, code, message, **details):
        self.code = code
        self.details = details
        super().__init__(message)


def host_list(hosts):
    if hosts == ["any"]:
        return hosts
    if not isinstance(hosts, list) or not hosts or len(hosts) > 128:
        raise ContractError("Specify any or a nonempty list of host names")
    if any(not isinstance(h, str) or not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,252}", h)
           or h.lower() == "any" for h in hosts):
        raise ContractError("Invalid host name or mixed 'any' and specific hosts")
    return sorted({h.lower() for h in hosts})


def priority_value(value):
    if value not in PRIORITIES:
        raise ContractError("Priority must be P0, P1, P2 or P3")
    return value


def links(db, task, reverse=False, transitive=False, *, effective=False):
    source, target = ("prerequisite", "task") if reverse else ("task", "prerequisite")
    table = "queue_requirements" if effective else "queue_deps"
    walk = f"SELECT {target} FROM {table} WHERE {source}=?"
    if transitive:
        walk = f"""WITH RECURSIVE walk(id) AS (
          {walk} UNION SELECT d.{target} FROM {table} d JOIN walk w ON d.{source}=w.id
        ) SELECT id FROM walk"""
    return [r[0] for r in db.execute(walk + " ORDER BY 1", (task,))]


def pr_reference(value):
    try:
        url = urlsplit(text(value, "PR URL", 2048))
        port = url.port
    except ValueError as error:
        raise ContractError("Supply a valid HTTPS pull request URL") from error
    parts = url.path.rstrip("/").split("/")[1:]
    scope = parts[:-2] if parts[-2:-1] == ["pull"] else parts[:-3] if parts[-3:-1] == ["-", "merge_requests"] else []
    if (url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None
            or (port is not None and port <= 0) or not re.fullmatch(r"[a-zA-Z0-9.-]+", url.hostname)
            or len(scope) < 2 or not all(re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", part) for part in scope)
            or not re.fullmatch(r"[1-9][0-9]{0,8}", parts[-1])):
        raise ContractError("Supply a valid HTTPS pull request URL")
    address = url.hostname.lower() + (f":{port}" if port not in (None, 443) else "")
    if parts[-2] == "pull":
        address = "github.com" if address == "www.github.com" else address
        scope = [part.lower() for part in scope]
    path = "/" + "/".join(scope + parts[len(scope):])
    return urlunsplit(("https", address, path, "", "")), int(parts[-1]), "/".join(scope)


def pr_links(db, task=None):
    result = {}
    ancestors = {}
    for child, parent in db.execute("SELECT task,ancestor FROM queue_split_ancestors WHERE ? IS NULL OR ancestor=? ORDER BY depth",
                                    (task, task)):
        ancestors.setdefault(child, []).append(parent)
    for row in db.execute("""SELECT p.task AS task_id,p.url,p.number,p.repository,p.session,p.host,p.actor,
                         COALESCE(f.state,'unknown') AS state, COALESCE(f.ci,'unknown') AS ci
                         FROM queue_pr_links p LEFT JOIN queue_pr_facts f ON f.url=p.url
                         JOIN queue_tasks t ON t.id=p.task WHERE p.removed=0
                         AND (? IS NULL OR p.task=? OR p.task IN (SELECT task FROM queue_split_ancestors WHERE ancestor=?))
                         ORDER BY t.seq,p.url""", (task, task, task)):
        link = dict(row)
        child = link["task_id"]
        for target in (child, *ancestors.get(child, [])):
            result.setdefault(target, []).append(link)
    return result


def decode(row):
    item = dict(row)
    item["hosts"] = json.loads(item["hosts"])
    item["summary"] = bool(item["summary"])
    item["split"] = bool(item["split"])
    if item["definition"]:
        item["definition"] = json.loads(item["definition"])
    item["review_returns"] = item.get("review_returns") or 0
    item.setdefault("review_outcome", None)
    # An old task has no assessment: null means "not assessed".
    item["assessment"] = json.loads(item["assessment"]) if item.get("assessment") else None
    return item


def get_task(db, task):
    row = db.execute("SELECT * FROM queue_tasks WHERE id=?", (task,)).fetchone()
    if not row:
        raise QueueError("TASK_NOT_FOUND", f"Unknown queue task {task}")
    return decode(row)


def check_revision(item, revision):
    if type(revision) is not int or revision < 1:
        raise ContractError("A positive revision is required")
    if item["revision"] != revision:
        raise QueueError("TASK_STALE", "Task changed. Read the current revision",
                         task=item["id"], revision=item["revision"])


def check_parent(db, parent, task=None, *, splitting=False):
    if parent is None:
        return
    parent_item = get_task(db, parent)
    if parent_item["archived_at"]:
        raise ContractError("Restore the parent group first")
    if not (parent_item["summary"] or (splitting and parent_item["split"])):
        raise ContractError("Only a summary task can contain subtasks")
    row = db.execute("""WITH RECURSIVE ancestors(id) AS (
        SELECT ? UNION SELECT q.parent FROM queue_tasks q JOIN ancestors a ON q.id=a.id
        WHERE q.parent IS NOT NULL)
        SELECT 1 FROM ancestors WHERE id=?""", (parent, task)).fetchone()
    if row:
        raise QueueError("TASK_CYCLE", "A task cannot be its own ancestor")


def add_edge(db, task, prerequisite):
    other = get_task(db, prerequisite)
    if other["summary"]:
        raise ContractError("Dependencies must reference executable tasks")
    # A split task completes only after all its direct children complete.
    # Include those implicit edges in the cycle check and its error path.
    cycle = db.execute("""WITH RECURSIVE walk(id) AS (
        SELECT ? UNION SELECT d.prerequisite FROM queue_requirements d JOIN walk w ON d.task=w.id
        UNION SELECT c.id FROM queue_tasks c JOIN walk w ON c.parent=w.id
            JOIN queue_tasks p ON p.id=w.id WHERE p.split=1
        ) SELECT 1 FROM walk WHERE id=?""", (prerequisite, task)).fetchone()
    if cycle:
        previous = {prerequisite: None}
        pending = [prerequisite]
        for node in pending:
            if node == task:
                break
            steps = links(db, node, effective=True)
            steps.extend(r[0] for r in db.execute("""SELECT c.id FROM queue_tasks c
                JOIN queue_tasks p ON c.parent=p.id WHERE p.id=? AND p.split=1 ORDER BY c.seq""", (node,)))
            for child in steps:
                if child not in previous:
                    previous[child] = node
                    pending.append(child)
        path = [task]
        while previous[path[-1]] is not None:
            path.append(previous[path[-1]])
        path = [task, *reversed(path)]
        raise QueueError("TASK_CYCLE", "Dependency cycle: " + " -> ".join(path), path=path)
    db.execute("INSERT INTO queue_deps VALUES (?,?)", (task, prerequisite))


def pilot_tables(db):
    return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pilot_sessions'").fetchone())


def session_label(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*", value) or len(value) > 200:
        raise ContractError("Expected an AO session ID")
    return value


def role_request(db, request):
    row = db.execute("SELECT * FROM queue_role_requests WHERE id=?", (request,)).fetchone()
    if not row:
        raise QueueError("ROLE_REQUEST_NOT_FOUND", f"Unknown role request {request}")
    return dict(row)


def role_agent(db, agent):
    row = db.execute("SELECT id,tier,role,provider,revision FROM agents WHERE id=?", (agent,)).fetchone()
    return dict(row)


def role_target(store, db, agent, role, same=False):
    """The pilot agent whose queue role can change to role."""
    if role not in QUEUE_ROLES:
        raise ContractError("Role must be worker, planner or orchestrator")
    if not isinstance(agent, str):
        raise ContractError("Name the agent")
    target = store.get(db, "agents", agent)
    if not pilot_tables(db) or not db.execute(
            "SELECT 1 FROM pilot_sessions WHERE agent=?1 UNION ALL SELECT 1 FROM pilot_hosts WHERE agent=?1", (agent,)).fetchone():
        raise ContractError("Queue roles apply only to agents of a shared pilot project")
    if target["cancelled"] or target["tier"] not in QUEUE_ROLES:
        raise ContractError(f"Agent {agent} cannot change its queue role")
    if target["tier"] == role and not same:
        raise ContractError(f"Agent {agent} already has the role {role}")
    return target


def change_role(store, db, decision, target, role, kind, **extra):
    db.execute("UPDATE agents SET tier=?,role=?,revision=revision+1 WHERE id=?", (role, role, target["id"]))
    store.record(db, decision, kind, {"agent": target["id"], "role": role, "from": target["tier"], **extra})


def apply_preset(store, db, host, label, agent):
    """Give a newly attached chat the role that the Principal chose before it registered."""
    if not label:
        return
    row = db.execute("SELECT role FROM queue_role_presets WHERE host=? AND label=?", (host, label)).fetchone()
    if not row:
        return
    db.execute("DELETE FROM queue_role_presets WHERE host=? AND label=?", (host, label))
    target = store.get(db, "agents", agent)
    if target["tier"] in QUEUE_ROLES and target["tier"] != row[0]:
        db.execute("UPDATE agents SET tier=?,role=?,revision=revision+1 WHERE id=?", (row[0], row[0], agent))
    store.event(db, "system", "queue.role_applied",
                {"agent": agent, "role": row[0], "from": target["tier"], "host": host, "session": label})


class TaskQueue:
    def __init__(self, store, actor, host, session, hosts=None, *, planner=False, display_session=None, pr_sync=False):
        self.store = store
        self.actor = actor
        self.host = text(host, "execution host", 253).lower()
        self.session = session
        self.hosts = hosts
        self.planner = planner
        self.display_session = display_session or session
        self.pr_sync = pr_sync

    def placement(self, hosts):
        ids = host_list(hosts)
        if self.hosts is not None and ids != ["any"] and not set(ids).issubset(self.hosts):
            raise ContractError("Unknown or revoked host ID")
        return ids

    def permit(self, db, action, item=None):
        try:
            return authorize(self.store, db, self.actor, "queue." + action, item=item)
        except ContractError as error:
            raise QueueError("TASK_FORBIDDEN", str(error)) from error

    def execute(self, arguments):
        args = dict(arguments)
        action = args.pop("action", None)
        request_id = args.pop("request_id", None)
        if action not in READS | WRITES:
            raise ContractError("Unknown queue action")
        if (action == "sync_pr") != self.pr_sync:
            raise QueueError("TASK_FORBIDDEN", "Only the session daemon can send pull request state")
        write = action in WRITES
        if request_id is not None:
            text(request_id, "request ID", 128)
            if not write:
                raise ContractError("Request IDs apply only to mutations")

        # executescript commits any pending transaction. Run initialization
        # before taking the claim lock, never between selection and update.
        with self.store.connect() as db:
            initialize(db)
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            enabled = db.execute("SELECT value FROM settings WHERE key='enabled'").fetchone()
            if not enabled or enabled[0] != "true":
                raise ContractError("Enable the project team first")
            if db.execute("SELECT 1 FROM settings WHERE key='pilot_project'").fetchone():
                if not self.hosts or self.host not in self.hosts:
                    raise QueueError("TASK_FORBIDDEN", "Unregistered host")
                if self.planner:
                    if self.actor != PRINCIPAL or self.session or action not in DESKTOP_ACTIONS:
                        raise QueueError("TASK_FORBIDDEN", "Desktop access permits planning and principal review only")
                elif not db.execute(
                        """SELECT 1 FROM pilot_hosts WHERE id=?1 AND agent=?2 AND session=?3
                           UNION ALL SELECT 1 FROM pilot_sessions WHERE host=?1 AND agent=?2 AND session=?3""",
                        (self.host, self.actor, self.session)).fetchone():
                    raise QueueError("TASK_FORBIDDEN", "Unregistered worker identity")
            self.permit(db, "read")
            if not is_principal(self.actor):
                if not db.execute("SELECT 1 FROM native_agents WHERE agent=? AND session_id=?",
                                  (self.actor, self.session)).fetchone():
                    raise QueueError("TASK_FORBIDDEN", "Agent session is no longer attached")
                agent = self.store.get(db, "agents", self.actor)
                if action != "sync_pr" and (agent["cancelled"] or not agent["enabled"]):
                    raise QueueError("TASK_FORBIDDEN", "Agent is paused or cancelled")
            if request_id:
                digest = hashlib.sha256(json.dumps(arguments, sort_keys=True).encode()).hexdigest()
                receipt = db.execute("SELECT digest,response FROM queue_receipts WHERE actor=? AND request_id=?",
                                     (self.actor, request_id)).fetchone()
                if receipt:
                    if digest != receipt[0]:
                        raise QueueError("TASK_REQUEST_CONFLICT", "Request ID already used for a different action")
                    return json.loads(receipt[1]) | {"replayed": True}

            # Only names in the explicit action sets are callable.
            result = getattr(self, action)(db, **args)
            response = {"version": 1, "contract": CONTRACT, "actor": self.actor, "host": self.host, **result}
            if request_id:
                response["request_id"] = request_id
                db.execute("INSERT INTO queue_receipts VALUES (?,?,?,?)",
                           (self.actor, request_id, digest, json.dumps(response)))
            return response

    def record(self, db, decision, action, task, **extra):
        item = get_task(db, task)
        if action in ("archived", "restored", "split", "split_completed", "cancelled") or (
                action in ("created", "edited", "submitted", "reviewed") and not item["summary"]):
            snapshot = {key: item[key] for key in (
                "title", "definition", "brief", "source", "acceptance", "reviewer", "state", "generation", "archived_at",
                "assessment")}
            if action in ("submitted", "reviewed"):
                snapshot.update(result=item["result"], evidence=item["evidence"])
            if action == "reviewed":
                snapshot.update(feedback=item["feedback"], review_outcome=item["review_outcome"],
                                review_returns=item["review_returns"])
            db.execute("""INSERT INTO queue_history(task,revision,actor,created_at,action,snapshot)
                       VALUES (?,?,?,?,?,?)""",
                       (task, item["revision"], self.actor, now(), action, json.dumps(snapshot)))
        self.store.record(db, decision, "queue." + action, {
            "id": task, "revision": item["revision"], "generation": item["generation"],
            "owner": item["owner"], "state": item["state"], **extra})
        return {"task": dict(item, pull_requests=pr_links(db, task).get(task, []))}

    def create(self, db, **fields):
        if {"split_parent", "stacked_on"} & fields.keys():
            raise ContractError("Use split to set a split parent or stack base")
        return self.create_task(db, **fields)

    def create_task(self, db, title, priority="P2", summary=False, parent=None, hosts=None, after=None, review=None,
                    brief=None, acceptance=None, source=None, definition=None, ste_reviewed=False, assessment=None, *,
                    split_parent=None, stacked_on=None):
        decision = self.permit(db, "create")
        if type(summary) is not bool or (summary and (after or review or hosts)):
            raise ContractError("Summary tasks group work and cannot have hosts, prerequisites or a reviewer")
        if after is not None and (not isinstance(after, list) or not all(isinstance(x, str) for x in after)
                                  or len(set(after)) != len(after)):
            raise ContractError("Expected distinct prerequisite IDs")
        if split_parent:
            parent = split_parent
        check_parent(db, parent, splitting=bool(split_parent))
        if review is not None and review != PRINCIPAL:
            self.store.get(db, "agents", review)
        seq = db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM queue_tasks").fetchone()[0]
        task = f"T-{seq}"
        placement = self.placement(["any"] if hosts is None else hosts)
        fields = metadata(dict(brief=brief, acceptance=acceptance, source=source))
        encoded = task_definition(self.actor, summary, definition, ste_reviewed, title, fields)
        if assessment is not None and summary:
            raise ContractError("Groups cannot have an assessment")
        checked = None if assessment is None else json.dumps(assessment_value(assessment))
        if not summary:
            review = risk_reviewer(self.actor, checked and json.loads(checked), review)
        db.execute("""INSERT INTO queue_tasks
            (seq,id,title,creator,created_at,summary,parent,priority,hosts,reviewer,state,brief,acceptance,source,definition,assessment,stacked_on)
            VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?,?,?)""",
                   (seq, task, text(title, "task title", TITLE_LIMIT), self.actor, now(), summary, parent,
                    priority_value(priority), json.dumps(placement), review,
                    fields.get("brief"), fields.get("acceptance"), fields.get("source"), encoded, checked, stacked_on))
        for dep in after or ():
            add_edge(db, task, dep)
        return self.record(db, decision, "created", task, parent=parent, after=after or []) | self.suggest(task, checked)

    @staticmethod
    def suggest(task, assessment):
        """A large task needs a split before an agent claims it. Only a hint."""
        if assessment and json.loads(assessment).get("scope") == "large":
            return {"suggestions": [dict(task=task, action="split",
                                         message="The scope is large. Split the task before an agent claims it.")]}
        return {}

    def batch(self, db, tasks):
        return self.create_batch(db, tasks)

    def create_batch(self, db, tasks, split_parent=None):
        if not isinstance(tasks, list) or not 1 <= len(tasks) <= BATCH_LIMIT:
            raise ContractError(f"Expected 1..{BATCH_LIMIT} tasks")
        start = db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM queue_tasks").fetchone()[0]
        ids = {}
        for index, item in enumerate(tasks):
            if not isinstance(item, dict) or not isinstance(item.get("key"), str):
                raise ContractError("Each task requires a key")
            key = item["key"]
            if key in ids or not re.fullmatch(BATCH_KEY, key):
                raise ContractError("Invalid or duplicate task key")
            ids[key] = f"T-{start+index}"

        def resolve(ref):
            if not isinstance(ref, str):
                raise ContractError("Expected a task ID or @key")
            if ref.startswith("@") and ref[1:] in ids:
                return ids[ref[1:]]
            if not re.fullmatch(r"T-[1-9][0-9]*", ref) or int(ref[2:]) >= start:
                raise ContractError("Unknown task reference")
            return ref

        edges = {}
        suggestions = []
        earlier = set()
        for row in tasks:
            item = dict(row)
            task = ids[item.pop("key")]
            stacked_on = None
            if split_parent:
                if "parent" in item or item.get("summary"):
                    raise ContractError("A split must contain individual tasks of the same parent")
                if "stacked_on" in item:
                    stacked_on = resolve(item.pop("stacked_on"))
                    if stacked_on not in earlier:
                        raise ContractError("Stack on an earlier subtask")
                item.setdefault("hosts", split_parent["hosts"])
                item.setdefault("priority", split_parent["priority"])
            elif "parent" in item:
                item["parent"] = resolve(item["parent"])
            after = item.pop("after", [])
            if not isinstance(after, list) or (after and item.get("summary")):
                raise ContractError("Only executable tasks can have prerequisites")
            edges[task] = [resolve(ref) for ref in after]
            if len(set(edges[task])) != len(after):
                raise ContractError("Duplicate prerequisite")
            if stacked_on and stacked_on not in edges[task]:
                edges[task].append(stacked_on)
            if split_parent is None:
                result = self.create(db, **item)
            else:
                if "split_parent" in item:
                    raise ContractError("The split sets the parent")
                result = self.create_task(db, **item, split_parent=split_parent["id"], stacked_on=stacked_on)
            suggestions += result.get("suggestions", [])
            earlier.add(task)
        for task, deps in edges.items():
            for dep in deps:
                add_edge(db, task, dep)
        self.store.record(db, self.permit(db, "create"), "queue.planned", {"ids": ids, "after": edges})
        return {"ids": ids} | ({"suggestions": suggestions} if suggestions else {})

    def split(self, db, task, revision, tasks):
        item, decision = self.plan(db, task, revision)
        if item["summary"] or item["generation"] or item["owner"] is not None:
            raise QueueError("TASK_STATE", "Only a task that has never had an owner can be split")
        level = 1 + db.execute("SELECT count(*) FROM queue_split_ancestors WHERE task=?", (task,)).fetchone()[0]
        if level >= MAX_SPLIT_LEVEL:
            raise QueueError("TASK_STATE", "A split can contain at most three levels")
        db.execute("UPDATE queue_tasks SET split=1,revision=revision+1 WHERE id=?", (task,))
        result = self.create_batch(db, tasks, split_parent=item)
        return self.record(db, decision, "split", task, ids=result["ids"]) | result

    def plan(self, db, task, revision):
        item = get_task(db, task)
        decision = self.permit(db, "plan", item)
        check_revision(item, revision)
        if item["state"] != "open" or item["archived_at"] or item["split"]:
            raise QueueError("TASK_STATE", "Only active, open tasks can be changed before a split")
        return item, decision

    def edit(self, db, task, revision, title=None, priority=None, hosts=None,
             brief=None, acceptance=None, source=None, definition=None, ste_reviewed=False, review=None,
             assessment=None):
        item, decision = self.plan(db, task, revision)
        fields = metadata(dict(brief=brief, acceptance=acceptance, source=source))
        if (title is None and priority is None and hosts is None and not fields and definition is None
                and review is None and assessment is None):
            raise ContractError("Specify at least one change")
        if assessment is not None and item["summary"]:
            raise ContractError("Groups cannot have an assessment")
        checked = item["assessment"] if assessment is None else assessment_value(assessment, item["assessment"])
        if review is not None:
            # The principal adds the principal as reviewer. On a high-risk task the
            # principal can also select any other reviewer.
            plain = review == PRINCIPAL and not item["reviewer"]
            if item["summary"] or not is_principal(self.actor) or not (plain or high_risk(checked)):
                raise ContractError("Only the principal can add a review to a task without a reviewer")
            if review != PRINCIPAL:
                self.store.get(db, "agents", review)
        reviewer = review or item["reviewer"]
        if not item["summary"] and high_risk(checked) and (review is not None or not high_risk(item["assessment"])):
            # A task that becomes high-risk gets the principal as reviewer.
            reviewer = risk_reviewer(self.actor, checked, reviewer)
        if hosts is not None and item["summary"]:
            raise ContractError("Summary tasks do not have placement")
        encoded = task_definition(self.actor, item["summary"], definition, ste_reviewed, title, fields, item)
        db.execute("""UPDATE queue_tasks SET title=?,priority=?,hosts=?,brief=?,acceptance=?,source=?,definition=?,reviewer=?,
                   assessment=?,revision=revision+1 WHERE id=?""",
                   (item["title"] if title is None else text(title, "task title", TITLE_LIMIT),
                    item["priority"] if priority is None else priority_value(priority),
                    json.dumps(item["hosts"] if hosts is None else self.placement(hosts)),
                    *(fields.get(field, item[field]) for field in FIELDS), encoded, reviewer,
                    None if checked is None else json.dumps(checked), task))
        return self.record(db, decision, "edited", task)

    def move(self, db, task, revision, parent):
        item, decision = self.plan(db, task, revision)
        if item["parent"] and get_task(db, item["parent"])["split"]:
            raise ContractError("A split subtask must stay with its parent")
        check_parent(db, parent, task)
        db.execute("UPDATE queue_tasks SET parent=?,revision=revision+1 WHERE id=?", (parent, task))
        return self.record(db, decision, "moved", task, parent=parent)

    def dep_add(self, db, task, prerequisite, revision):
        item, decision = self.plan(db, task, revision)
        if item["summary"] or prerequisite in links(db, task):
            raise ContractError("A dependency requires executable tasks and a new edge")
        add_edge(db, task, prerequisite)
        db.execute("UPDATE queue_tasks SET revision=revision+1 WHERE id=?", (task,))
        return self.record(db, decision, "dependency_added", task, prerequisite=prerequisite)

    def dep_remove(self, db, task, prerequisite, revision):
        item, decision = self.plan(db, task, revision)
        if item["stacked_on"] == prerequisite:
            raise ContractError("A stacked subtask must wait for its base task")
        if not db.execute("DELETE FROM queue_deps WHERE task=? AND prerequisite=?", (task, prerequisite)).rowcount:
            raise ContractError("Dependency does not exist")
        db.execute("UPDATE queue_tasks SET revision=revision+1 WHERE id=?", (task,))
        return self.record(db, decision, "dependency_removed", task, prerequisite=prerequisite)

    def deps(self, db, task, reverse=False, transitive=False):
        get_task(db, task)
        return {"task_id": task, "reverse": reverse, "transitive": transitive,
                "dependencies": links(db, task, reverse, transitive, effective=True)}

    def show(self, db, task):
        history = [dict(revision=row["revision"], actor=row["actor"], created_at=row["created_at"],
                        action=row["action"], **json.loads(row["snapshot"]))
                   for row in db.execute("SELECT * FROM queue_history WHERE task=? ORDER BY revision", (task,))]
        direct = links(db, task)
        inherited = sorted(set(links(db, task, effective=True)) - set(direct))
        return {"task": dict(get_task(db, task), pull_requests=pr_links(db, task).get(task, [])),
                "history": history, "dependencies": direct,
                "inherited_dependencies": inherited,
                "dependents": links(db, task, reverse=True)}

    def tree(self, db, task=None, limit=100, offset=0, depth=12, include_archived=False):
        if type(include_archived) is not bool:
            raise ContractError("Expected a boolean archive option")
        include_archived = include_archived or bool(task and get_task(db, task)["archived_at"])
        if (type(limit) is not int or not 1 <= limit <= 100 or type(offset) is not int or offset < 0
                or type(depth) is not int or not 1 <= depth <= 20):
            raise ContractError("Tree requires limit 1..100, nonnegative offset and depth 1..20")
        # Page immediate children. Full descendant progress is independent of
        # pagination. Limit nested expansion to 500 nodes across the response.
        remaining = 500

        def expand(item, levels, start=0):
            nonlocal remaining
            if item is not None and not (item["summary"] or item["split"]):
                return
            parent = item["id"] if item is not None else None
            result = item if item is not None else {}
            total, done = db.execute("""WITH RECURSIVE nodes(id,summary,split,state) AS (
                SELECT id,summary,split,state FROM queue_tasks WHERE parent IS ? AND (? OR archived_at IS NULL)
                UNION ALL SELECT t.id,t.summary,t.split,t.state FROM queue_tasks t JOIN nodes n ON t.parent=n.id
                WHERE (? OR t.archived_at IS NULL))
                SELECT count(*),count(*) FILTER (WHERE state='done') FROM nodes WHERE summary=0 AND split=0""",
                                     (parent, include_archived or bool(item and item["split"]),
                                      include_archived or bool(item and item["split"]))).fetchone()
            result["progress"] = {"done": done, "total": total}
            size = min(limit, remaining) if levels else 0
            rows = db.execute("""SELECT * FROM queue_tasks WHERE parent IS ? AND (? OR archived_at IS NULL) ORDER BY seq
                               LIMIT ? OFFSET ?""", (parent, include_archived, size+1, start)).fetchall()
            children = [dict(decode(row), pull_requests=pull_requests.get(row["id"], [])) for row in rows[:size]]
            remaining -= len(children)
            result["children"] = children
            if len(rows) > size:
                result["next_offset"] = start + size
            for child in children:
                expand(child, levels-1)
            return result

        pull_requests = pr_links(db)
        if task is not None:
            root = get_task(db, task)
            root["pull_requests"] = pull_requests.get(task, [])
            expand(root, depth, offset)
            return {"tasks": [root]}
        root = expand(None, depth, offset)
        root["tasks"] = root.pop("children")
        return root

    def list(self, db, state=None, owner="any", reviewer=None, archive="active"):
        if archive not in ("active", "archived", "all"):
            raise ContractError("Archive filter must be active, archived or all")
        if state is not None and state not in ("open", "running", "review", "done", "cancelled"):
            raise ContractError("Unknown task state")
        rows = db.execute("SELECT * FROM queue_tasks ORDER BY priority,seq")
        who = self.actor if owner == "me" else None if owner == "unassigned" else owner
        reviewer = self.actor if reviewer == "me" else reviewer
        planner = is_principal(self.actor) or self.store.get(db, "agents", self.actor)["tier"] == "planner"
        prerequisites = {}
        for task, prerequisite in db.execute("SELECT task, prerequisite FROM queue_deps ORDER BY task, prerequisite"):
            prerequisites.setdefault(task, []).append(prerequisite)
        levels = dict(db.execute("SELECT task, 1+max(depth) FROM queue_split_ancestors GROUP BY task"))
        pull_requests = pr_links(db)
        return {"tasks": [dict(decode(r), dependencies=prerequisites.get(r["id"], []), split_level=levels.get(r["id"], 1),
                               split_allowed=planner or r["creator"] == self.actor,
                               pull_requests=pull_requests.get(r["id"], []))
                          for r in rows if (state is None or r["state"] == state)
                          and (archive == "all" or bool(r["archived_at"]) == (archive == "archived"))
                          and (owner == "any" or r["owner"] == who)
                          and (reviewer is None or r["reviewer"] == reviewer)]}

    def archive(self, db, task, revision):
        return self.set_archive(db, task, revision, True)

    def restore(self, db, task, revision):
        return self.set_archive(db, task, revision, False)

    def set_archive(self, db, task, revision, archive):
        item = get_task(db, task)
        decision = self.permit(db, "archive", item)
        check_revision(item, revision)
        if bool(item["archived_at"]) == archive:
            raise QueueError("TASK_STATE", "Task already has the requested archive state")
        if not archive and item["parent"] and get_task(db, item["parent"])["archived_at"]:
            raise QueueError("TASK_STATE", "Restore the parent group first")
        rows = list(db.execute("""WITH RECURSIVE nodes(id) AS (
            SELECT ? UNION ALL SELECT t.id FROM queue_tasks t JOIN nodes n ON t.parent=n.id)
            SELECT t.* FROM queue_tasks t JOIN nodes n ON t.id=n.id ORDER BY t.seq""", (task,)))
        if archive and any(not r["summary"] and r["state"] not in ("done", "cancelled") for r in rows):
            raise QueueError("TASK_STATE", "Finish or cancel all tasks before archiving")
        stamp = now() if archive else None
        for row in rows:
            if bool(row["archived_at"]) != archive:
                db.execute("UPDATE queue_tasks SET archived_at=?,revision=revision+1 WHERE id=?",
                           (stamp, row["id"]))
                self.record(db, decision, "archived" if archive else "restored", row["id"])
        return {"task": dict(get_task(db, task), pull_requests=pr_links(db, task).get(task, []))}

    def candidates(self, db, task=None):
        # Reads and claims use exactly the same snapshot and eligibility rules.
        busy = db.execute("SELECT id FROM queue_tasks WHERE owner=? AND state='running'",
                          (self.actor,)).fetchone()
        blocked = {}
        for edge in db.execute("""SELECT d.task,d.prerequisite FROM queue_requirements d
               LEFT JOIN queue_tasks p ON p.id=d.prerequisite
               WHERE p.state IS NOT 'done' ORDER BY d.prerequisite"""):
            blocked.setdefault(edge[0], []).append(edge[1])
        pull_requests = pr_links(db, task)
        items = [get_task(db, task)] if task is not None else (
            decode(row) for row in db.execute(
                "SELECT * FROM queue_tasks WHERE state='open' AND summary=0 AND split=0 ORDER BY priority,seq"))
        for item in items:
            item["pull_requests"] = pull_requests.get(item["id"], [])
            reasons = []
            if item["summary"]:
                reasons.append("summary")
            if item["split"]:
                reasons.append("split")
            if item["state"] != "open":
                reasons.append(item["state"])
            if item["owner"] not in (None, self.actor):
                reasons.append("owned")
            if item["reviewer"] == self.actor:
                reasons.append("reviewer")
            if item["hosts"] != ["any"] and self.host not in item["hosts"]:
                reasons.append("host")
            if is_principal(self.actor):
                reasons.append("agent_required")
            if busy:
                reasons.append("busy")
            allowed = (item["assessment"] or {}).get("allowed_agents")
            if allowed and not is_principal(self.actor) and not agent_allowed(self.store.get(db, "agents", self.actor), allowed):
                reasons.append("agent_not_allowed")
            blockers = blocked.get(item["id"], [])
            if blockers:
                reasons.append("dependencies")
            result = {"task": item, "eligible": not reasons, "reasons": reasons,
                      "blockers": blockers, "active_task": busy[0] if busy else None}
            if item["split"]:
                result["unfinished_subtasks"] = [r[0] for r in db.execute(
                    "SELECT id FROM queue_tasks WHERE parent=? AND state<>'done' ORDER BY seq", (item["id"],))]
            yield result

    def why(self, db, task):
        return next(self.candidates(db, task))

    def ready(self, db, owner="any"):
        if owner not in ("any", "me", "unassigned"):
            raise ContractError("Ready owner must be me, unassigned or any")
        return {"tasks": [row["task"] for row in self.candidates(db) if row["eligible"]
                          and (owner == "any" or (row["task"]["owner"] is None) == (owner == "unassigned"))]}

    def next(self, db):
        self.permit(db, "claim")
        for row in self.candidates(db):
            if row["eligible"]:
                return self.take(db, row)
        return {"task": None}

    def claim(self, db, task):
        return self.take(db, self.why(db, task))

    def take(self, db, row):
        decision = self.permit(db, "claim")
        item = row["task"]
        task = item["id"]
        if not row["eligible"]:
            reasons = row["reasons"]
            if "owned" in reasons or "running" in reasons:
                code = "TASK_TAKEN"
            elif "agent_not_allowed" in reasons:
                code = "TASK_AGENT_NOT_ALLOWED"
            elif "busy" in reasons:
                code = "TASK_BUSY"
            else:
                code = "TASK_BLOCKED"
            raise QueueError(code, f"Cannot claim {task}: " + ", ".join(reasons),
                             reasons=reasons, blockers=row["blockers"], revision=item["revision"])
        updated = db.execute("""UPDATE queue_tasks SET state='running',owner=?,execution_host=?,
            generation=generation+1,revision=revision+1
            WHERE id=? AND revision=? AND state='open' AND (owner IS NULL OR owner=?)""",
                             (self.actor, self.host, task, item["revision"], self.actor))
        if updated.rowcount != 1:
            raise QueueError("TASK_STALE", "Claim lost. Refresh the queue")
        db.execute("""INSERT INTO queue_runs(task,generation,owner,host,session,started_at)
                   VALUES (?,?,?,?,?,?)""", (task, item["generation"]+1, self.actor, self.host, self.session, now()))
        return self.record(db, decision, "claimed", task, host=self.host)

    def transition(self, db, task, revision, action, states):
        item = get_task(db, task)
        decision = self.permit(db, action, item)
        check_revision(item, revision)
        if item["summary"] or (item["split"] and action != "cancel") or item["state"] not in states:
            raise QueueError("TASK_STATE", f"Cannot {action} this task in its current state")
        if item["state"] == "running":
            run = db.execute("SELECT * FROM queue_runs WHERE task=? AND generation=? AND ended_at IS NULL",
                             (task, item["generation"])).fetchone()
            if not is_principal(self.actor) and (not run or run["session"] != self.session
                                                 or run["host"] != self.host or run["owner"] != self.actor):
                raise QueueError("TASK_FORBIDDEN", "The execution no longer owns this claim")
            db.execute("UPDATE queue_runs SET ended_at=?,outcome=? WHERE task=? AND generation=?",
                       (now(), action, task, item["generation"]))
        return item, decision

    def release(self, db, task, revision, reason):
        item, decision = self.transition(db, task, revision, "release", ("running", "open"))
        if item["owner"] is None:
            raise ContractError("Task has no owner")
        db.execute("""UPDATE queue_tasks SET state='open',owner=NULL,execution_host=NULL,
                   revision=revision+1,generation=generation+1 WHERE id=?""", (task,))
        return self.record(db, decision, "released", task, reason=text(reason, "reason"))

    def submit(self, db, task, revision, result, evidence=None, pr=None):
        item, decision = self.transition(db, task, revision, "submit", ("running",))
        if item["execution_host"] != self.host:
            raise QueueError("TASK_FORBIDDEN", "Submit from the owning execution host")
        if high_risk(item["assessment"]) and not item["reviewer"]:
            raise QueueError("TASK_REVIEW_REQUIRED", "A high-risk task needs a review by the principal or by a reviewer that the principal selected")
        if pr is not None:
            self.set_pr_link(db, task, pr, restore=True)
        proof = [text(evidence, "evidence")] if evidence is not None else []
        supplied = set(proof[0].splitlines()) if proof else set()
        proof.extend(row[0] for row in db.execute(
            "SELECT url FROM queue_pr_links WHERE task=? AND removed=0 ORDER BY url", (task,)) if row[0] not in supplied)
        state = "review" if item["reviewer"] else "done"
        db.execute("UPDATE queue_tasks SET state=?,result=?,evidence=?,feedback=NULL,revision=revision+1 WHERE id=?",
                   (state, text(result, "result"), text("\n".join(proof), "evidence"), task))
        response = self.record(db, decision, "submitted", task)
        if state == "done":
            self.complete_parents(db, item, decision)
        return response

    def review(self, db, task, revision, approve, body):
        item, decision = self.transition(db, task, revision, "review", ("review",))
        if self.planner and item["reviewer"] != PRINCIPAL:
            raise QueueError("TASK_FORBIDDEN", "This task has a different reviewer")
        if type(approve) is not bool or self.actor == item["owner"]:
            raise ContractError("Review requires a decision by a separate reviewer")
        state = "done" if approve else "open"
        # The outcome shows if the first assessment was too low: a task that came back needed more work.
        returns = item["review_returns"] + (0 if approve else 1)
        outcome = ("approved_first" if returns == 0 else "approved_after_return") if approve else "returned"
        db.execute("""UPDATE queue_tasks SET state=?,feedback=?,review_returns=?,review_outcome=?,
                   revision=revision+1 WHERE id=?""", (state, text(body, "feedback"), returns, outcome, task))
        response = self.record(db, decision, "reviewed", task, feedback=body)
        if state == "done":
            self.complete_parents(db, item, decision)
        return response

    def complete_parents(self, db, item, decision):
        parent = item["parent"]
        while parent and db.execute("""UPDATE queue_tasks SET state='done',revision=revision+1
                WHERE id=? AND split=1 AND state='open'
                AND NOT EXISTS (SELECT 1 FROM queue_tasks WHERE parent=? AND state<>'done')""",
                                    (parent, parent)).rowcount:
            parent = self.record(db, decision, "split_completed", parent)["task"]["parent"]

    def set_pr_link(self, db, task, value, *, restore=False):
        url, number, repository = pr_reference(value)
        db.execute("""INSERT INTO queue_pr_links(task,url,number,repository,session,host,actor)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(task,url) DO NOTHING""",
                   (task, url, number, repository, self.display_session, self.host, self.actor))
        if restore:
            db.execute("""UPDATE queue_pr_links SET removed=0,session=?,host=?,actor=?
                WHERE task=? AND url=? AND removed=1""", (self.display_session, self.host, self.actor, task, url))
        return url

    def link_pr(self, db, task, url):
        item = get_task(db, task)
        decision = self.permit(db, "link_pr", item)
        if item["summary"]:
            raise ContractError("Link the pull request to a task")
        return self.record(db, decision, "pr_linked", task, url=self.set_pr_link(db, task, url, restore=True))

    def unlink_pr(self, db, task, url):
        decision = self.permit(db, "link_pr", get_task(db, task))
        url, _, _ = pr_reference(url)
        if not db.execute("UPDATE queue_pr_links SET removed=1 WHERE task=? AND url=? AND removed=0", (task, url)).rowcount:
            raise ContractError("The task has no link to this pull request")
        return self.record(db, decision, "pr_unlinked", task, url=url)

    def sync_pr(self, db, url, state, ci, observed_at, associated_at=None):
        url, _, _ = pr_reference(url)
        if state not in ("open", "draft", "merged", "closed") or ci not in ("unknown", "passing", "pending", "failing"):
            raise ContractError("Invalid pull request state")
        at = datetime.fromisoformat(observed_at.replace("Z", "+00:00"))
        if at.tzinfo is None:
            raise ContractError("Expected a pull request observation time with an offset")
        stamp = at.astimezone(timezone.utc).isoformat(timespec="microseconds")
        db.execute("""INSERT INTO queue_pr_facts VALUES(?,?,?,?) ON CONFLICT(url) DO UPDATE SET
            state=excluded.state, ci=excluded.ci, observed_at=excluded.observed_at
            WHERE excluded.observed_at >= queue_pr_facts.observed_at""", (url, state, ci, stamp))
        if associated_at is not None:
            at = datetime.fromisoformat(associated_at.replace("Z", "+00:00"))
            for run in db.execute("""SELECT task,started_at,ended_at FROM queue_runs
                    WHERE owner=? AND session=? AND host=? ORDER BY started_at DESC""",
                                  (self.actor, self.session, self.host)):
                if datetime.fromisoformat(run["started_at"]) <= at and (
                        not run["ended_at"] or at < datetime.fromisoformat(run["ended_at"])):
                    self.set_pr_link(db, run["task"], url)
                    break
        return {}

    def cancel(self, db, task, revision, reason):
        item = get_task(db, task)
        if self.planner and not item["split"]:
            raise QueueError("TASK_FORBIDDEN", "The desktop can cancel only a split parent")
        _, decision = self.transition(db, task, revision, "cancel", ("open",))
        db.execute("UPDATE queue_tasks SET state='cancelled',owner=NULL,revision=revision+1 WHERE id=?", (task,))
        return self.record(db, decision, "cancelled", task, reason=text(reason, "reason"))

    def roles(self, db):
        """Queue roles of pilot agents, role requests, and roles set before an agent registered."""
        sessions = pilot_tables(db)
        rows = db.execute(f"""SELECT a.id,a.tier,a.role,a.provider,a.revision,
            {"COALESCE(s.host,h.id)" if sessions else "NULL"} AS host,
            {"s.label" if sessions else "NULL"} AS session
            FROM agents a {"LEFT JOIN pilot_sessions s ON s.agent=a.id LEFT JOIN pilot_hosts h ON h.agent=a.id" if sessions else ""}
            WHERE a.cancelled=0 AND a.tier IN ('worker','planner','orchestrator') ORDER BY a.id""")
        requests = db.execute("""SELECT * FROM queue_role_requests
            WHERE state='pending' OR seq > (SELECT COALESCE(MAX(seq),0)-50 FROM queue_role_requests) ORDER BY seq""")
        presets = db.execute("SELECT host,label AS session,role,created_at FROM queue_role_presets ORDER BY host,label")
        return {"agents": [dict(row) for row in rows], "requests": [dict(row) for row in requests],
                "presets": [dict(row) for row in presets]}

    def guide(self, db):
        """Your queue identity, role instructions, permissions and the task format of this queue."""
        from .guide import build
        return build(self.store, db, self.actor)

    def role_request(self, db, agent, role, reason):
        decision = self.permit(db, "role_request")
        target = role_target(self.store, db, agent, role)
        reason = text(reason, "reason", 2000).strip()
        if not reason:
            raise ContractError("Give a reason for the role change")
        pending = db.execute("SELECT id FROM queue_role_requests WHERE agent=? AND state='pending'", (agent,)).fetchone()
        if pending:
            raise QueueError("ROLE_PENDING", f"Agent {agent} already has a pending role request {pending[0]}",
                             request=pending[0])
        seq = db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM queue_role_requests").fetchone()[0]
        request = f"R-{seq}"
        db.execute("""INSERT INTO queue_role_requests(seq,id,agent,role,requester,reason,created_at,state)
                   VALUES (?,?,?,?,?,?,?,'pending')""", (seq, request, agent, role, self.actor, reason, now()))
        # The request is only a record. The role stays the same until the Principal approves it.
        self.store.record(db, decision, "queue.role_requested",
                          {"id": request, "agent": agent, "role": role, "from": target["tier"], "reason": reason})
        return {"request": role_request(db, request)}

    def role_set(self, db, role, agent=None, host=None, session=None):
        decision = self.permit(db, "role_set")
        if (agent is None) != (host is not None and session is not None) or (agent is not None and (host or session)):
            raise ContractError("Name an agent, or a host and an AO session")
        if agent is None:
            host = text(host, "host", 253).lower()
            session = session_label(session)
            if role not in QUEUE_ROLES:
                raise ContractError("Role must be worker, planner or orchestrator")
            row = pilot_tables(db) and db.execute(
                "SELECT agent FROM pilot_sessions WHERE host=? AND label=? ORDER BY rowid DESC", (host, session)).fetchone()
            if not row:
                # The chat has not used the queue yet. Apply the role when it registers.
                db.execute("INSERT OR REPLACE INTO queue_role_presets VALUES (?,?,?,?)", (host, session, role, now()))
                self.store.record(db, decision, "queue.role_preset", {"host": host, "session": session, "role": role})
                return {"preset": {"host": host, "session": session, "role": role}}
            agent = row[0]
        target = role_target(self.store, db, agent, role)
        change_role(self.store, db, decision, target, role, "queue.role_set")
        for (request,) in db.execute("SELECT id FROM queue_role_requests WHERE agent=? AND state='pending'", (agent,)).fetchall():
            db.execute("UPDATE queue_role_requests SET state='superseded',decided_by=?,decided_at=? WHERE id=?",
                       (self.actor, now(), request))
            self.store.record(db, decision, "queue.role_superseded", {"id": request, "agent": agent})
        return {"agent": role_agent(db, agent)}

    def role_approve(self, db, request):
        return self.decide_role(db, request, True, None)

    def role_deny(self, db, request, reason=None):
        return self.decide_role(db, request, False, reason)

    def decide_role(self, db, request, approve, note):
        decision = self.permit(db, "role_set")
        item = role_request(db, request)
        if item["state"] != "pending":
            raise QueueError("ROLE_DECIDED", f"Role request {request} is already {item['state']}", state=item["state"])
        if note is not None:
            note = text(note, "reason", 2000).strip() or None
        if approve:
            target = role_target(self.store, db, item["agent"], item["role"], same=True)
            change_role(self.store, db, decision, target, item["role"], "queue.role_approved", request=request)
        else:
            self.store.record(db, decision, "queue.role_denied",
                              {"id": request, "agent": item["agent"], "role": item["role"], "note": note})
        db.execute("UPDATE queue_role_requests SET state=?,decided_by=?,decided_at=?,note=? WHERE id=?",
                   ("approved" if approve else "denied", self.actor, now(), note, request))
        return {"request": role_request(db, request), "agent": role_agent(db, item["agent"])}

    @staticmethod
    def message(db, message):
        row = db.execute("SELECT * FROM queue_messages WHERE id=?", (message,)).fetchone()
        if not row:
            raise ContractError("Unknown task message")
        return dict(row)

    def send(self, db, task, recipient, body, parent=None):
        decision = self.permit(db, "message")
        target = self.store.get(db, "agents", recipient)
        if target["cancelled"] or recipient == self.actor:
            raise ContractError("Choose another non-cancelled agent")
        mid = "M-" + uuid.uuid4().hex
        db.execute("""INSERT INTO queue_messages(id,task,root,parent,sender,recipient,body,created_at)
                      VALUES (?,?,?,?,?,?,?,?)""",
                   (mid, task, parent["root"] if parent else mid, parent["id"] if parent else None,
                    self.actor, recipient, text(body, "message body"), now()))
        self.store.record(db, decision, "queue.posted", {"id": mid, "task": task, "recipient": recipient})
        return {"message": self.message(db, mid)}

    def post(self, db, task, to, body):
        get_task(db, task)
        return self.send(db, task, to, body)

    def reply(self, db, message, body):
        parent = self.message(db, message)
        recipient = parent["recipient"] if self.actor == parent["sender"] else parent["sender"]
        return self.send(db, parent["task"], recipient, body, parent)

    def thread(self, db, task, root=None):
        get_task(db, task)
        if root is not None:
            first = self.message(db, root)
            if first["task"] != task or first["parent"]:
                raise ContractError("Expected a root message on this task")
        rows = db.execute("""SELECT * FROM queue_messages WHERE task=?
                             AND (? IS NULL OR root=?) ORDER BY seq""", (task, root, root))
        return {"messages": [dict(row) for row in rows]}

    def inbox(self, db, unread=False):
        self.permit(db, "inbox")
        db.execute("UPDATE queue_messages SET delivered_at=? WHERE recipient=? AND delivered_at IS NULL",
                   (now(), self.actor))
        rows = db.execute("""SELECT * FROM queue_messages WHERE recipient=?
                             AND (NOT ? OR acknowledged_at IS NULL) ORDER BY seq""", (self.actor, unread))
        return {"messages": [dict(row) for row in rows]}

    def ack(self, db, message):
        item = self.message(db, message)
        decision = authorize(self.store, db, self.actor, "mail.ack", message=item)
        if not item["delivered_at"]:
            raise ContractError("Retrieve the message through your task inbox first")
        if not item["acknowledged_at"]:
            db.execute("UPDATE queue_messages SET acknowledged_at=? WHERE id=?", (now(), message))
            self.store.record(db, decision, "queue.acknowledged", {"id": message})
        return {"message": self.message(db, message)}
