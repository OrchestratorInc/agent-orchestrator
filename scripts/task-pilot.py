"""Native test workers for the isolated AO pilot. No model calls or task-supplied commands."""
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import time
import uuid


ROOT = Path(__file__).resolve().parent
AO = ROOT / "bin" / ("ao.exe" if os.name == "nt" else "ao")
SOURCE = "ao-pilot://native-host-check/v1"
QUESTION = "Confirm the native Linux host"
WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def task(*args):
    proc = subprocess.run([str(AO), "task", *map(str, args), "--json"], timeout=50,
                          capture_output=True, text=True, creationflags=WINDOW)
    if not proc.stdout:
        raise RuntimeError(proc.stderr.strip() or "No task response")
    result = json.loads(proc.stdout)
    if proc.returncode:
        raise RuntimeError(result["error"]["message"])
    return result


def verify(condition, message):
    if not condition:
        raise RuntimeError(message)


def show(tid):
    return task("show", tid)["task"]


def acquire(tid):
    item = show(tid)
    if item["state"] == "open":
        result = task("claim", tid, "--request-id", f"pick-{tid}-{item['revision']}")
        item = show(tid)
        verify(item["generation"] == result["task"]["generation"] and
               item["execution_host"] == result["host"] and item["owner"] == result["actor"],
               "Claim changed before execution")
    return item


def submit(item, result, evidence):
    return task("submit", item["id"], "--rev", item["revision"], "--result", result,
                "--evidence", evidence, "--request-id", f"finish-{item['id']}-{item['revision']}")["task"]


def evidence():
    return f"{platform.node()} / {platform.system()} / {platform.machine()}"


def linux_once():
    # Only process this test's exact message, task, reviewer and placement.
    # Nothing in a message, title or brief is interpreted as a command.
    for msg in task("inbox", "--unread")["messages"]:
        if msg["sender"] != "pc-worker" or msg["body"] != QUESTION or msg["parent"]:
            continue
        tid = msg["task"]
        item = show(tid)
        if (item["source"] != SOURCE or item["hosts"] != ["the-closet"]
                or item["reviewer"] != "pc-worker" or item["creator"] != "pc-worker"):
            continue
        item = acquire(tid)
        if item["state"] == "running" and item["owner"] == "closet-worker":
            task("reply", msg["id"], "--body", evidence(), "--request-id", "reply-" + msg["id"])
            item = submit(item, "Native Linux runtime verified", evidence())
        if item["state"] in ("review", "done"):
            task("ack", msg["id"], "--request-id", "ack-" + msg["id"])


def linux():
    verify(platform.system() == "Linux" and platform.node() == "the-closet", "Unexpected host")
    while True:
        try:
            linux_once()
        except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired) as err:
            print(err, file=sys.stderr, flush=True)
        time.sleep(20)


def exercise():
    verify(platform.system() == "Windows", "Start this check on the PC")
    pending = ROOT / "pending.txt"
    if not pending.exists():
        pending.write_text(uuid.uuid4().hex, encoding="ascii")
    run = pending.read_text(encoding="ascii")
    plan = [
        dict(key="root", title="Native host check " + run[:8], summary=True),
        dict(key="pc", title="Verify Windows runtime", parent="@root", hosts=["pc"]),
        dict(key="linux", title="Verify Linux runtime", parent="@root", hosts=["the-closet"],
             review="pc-worker"),
        dict(key="join", title="Compare native runtime evidence", parent="@root", after=["@pc", "@linux"]),
    ]
    for row in plan[1:]:
        compare = row["key"] == "join"
        row.update(ste_reviewed=True, definition=dict(
            type="execution", objective="Show the operator which system ran each check. The machine name alone is insufficient.",
            inputs=SOURCE, implementation="Compare both reports." if compare else "Read the local system name and version.",
            deliverables="Record the result and evidence in this task.",
            verification="Check for one Windows report and one Linux report." if compare else
                         "Compare the system name with the required system. Do not use the host name as proof."))
    ids = task("batch", json.dumps([dict(row, source=SOURCE) for row in plan]),
               "--request-id", "check-" + run)["ids"]
    print(ids["root"], "  Shared plan created on the-closet", flush=True)
    verify("host" in task("why", ids["linux"])["reasons"], "Linux placement missing")
    message = task("post", ids["linux"], "--to", "closet-worker", "--body", QUESTION,
                   "--request-id", "ask-" + run)["message"]
    pc = acquire(ids["pc"])
    if pc["state"] == "running" and pc["owner"] == "pc-worker":
        pc = submit(pc, "Native Windows runtime verified", evidence())
    verify(pc["state"] == "done" and pc["execution_host"] == "pc", "PC task incomplete")
    print(ids["pc"], "  " + pc["evidence"], flush=True)
    print(ids["linux"], "  Waiting for the native Linux worker", flush=True)
    for _ in range(40):
        item = show(ids["linux"])
        if item["state"] in ("review", "done"):
            break
        time.sleep(2)
    verify(item["state"] in ("review", "done"), "Linux worker timeout. Run again to resume.")
    verify(item["execution_host"] == "the-closet" and item["owner"] == "closet-worker"
           and item["evidence"].startswith("the-closet / Linux / "), "Unexpected Linux evidence")
    messages = task("thread", ids["linux"], "--root", message["id"])["messages"]
    reply = next((m for m in messages if m["sender"] == "closet-worker" and
                  m["body"] == item["evidence"] and m["parent"] == message["id"]), None)
    verify(reply, "No matching reply from the Linux worker")
    task("inbox", "--unread")
    task("ack", reply["id"], "--request-id", "ack-" + reply["id"])
    print(ids["linux"], "  " + item["evidence"], flush=True)
    if item["state"] == "review":
        verify(ids["linux"] in task("why", ids["join"])["blockers"], "Review gate failed")
        task("review", ids["linux"], "--rev", item["revision"], "--approve",
             "--body", "Verified Linux evidence against worker reply", "--request-id", "review-" + run)
        print(ids["linux"], "  Reply matched. PC worker approved the review.", flush=True)
    join = acquire(ids["join"])
    if join["state"] == "running" and join["owner"] == "pc-worker":
        submit(join, "Both native runtimes verified", pc["evidence"] + " and " + item["evidence"])
    tree = task("tree", ids["root"])["tasks"][0]
    verify(tree["progress"] == {"done": 3, "total": 3}, "Unexpected task progress")
    pending.unlink()
    print(ids["join"], "  3 of 3 tasks complete. Both machines verified.", flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["worker"]:
        linux()
    elif sys.argv[1:] == ["exercise"]:
        exercise()
    else:
        raise SystemExit("Expected worker or exercise")
