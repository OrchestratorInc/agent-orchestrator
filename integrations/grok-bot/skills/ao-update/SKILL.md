---
name: ao-update
description: >-
  Update this bot's own ao-* skills to the latest published version, and set
  whether updates install by themselves. Use for "update Orchestrator Bot",
  "what's new in Orchestrator Bot", "update automatically", "only tell me
  about updates", "stop checking for updates", "undo my change to <skill>",
  and the Orchestrator Bot updates routine. Not for updating the Orchestrator
  app.
---
Read the ao-rules skill first, in every run, and follow it. This works on the bot's own cloud computer and changes only this bot's ao-* skills.

Published skills are in the public repository `OrchestratorInc/agent-orchestrator`. Each release is a `grok-bot-<version>` tag.

## 1. Check
Take the script out of this skill and run it. Never retype it:
```sh
S=/home/box/agent-data/workflows; mkdir -p /workspace/ao-bot
sed -n '/^import hashlib/,/^# end/p' $S/ao-update/SKILL.md > /workspace/ao-bot/update.py
python3 /workspace/ao-bot/update.py check
```
It prints the latest `version`, its `tag` and `commit`, and the skills in each group:

| Group | Meaning | Do |
|---|---|---|
| `new`, `changed` | The release added or changed it | Install |
| `edited` | It matches no published copy: the user edited it, or a save went wrong | Ask, see "Edited skills" |
| `kept` | The user keeps their own copy of this release | Nothing |
| `retired` | The release no longer has it | Ask "Delete <ids>?" |

All empty except `kept`: say it is up to date and stop. `DOWNLOAD_FAILED`: GitHub didn't answer, try later. `NO_RELEASE`: nothing is published yet, so it is up to date. `MANIFEST_MISMATCH`: the release is broken; nothing was changed, so say so and stop. `NO_SKILLS_FOLDER`: Grok moved the skills. Find the folder that holds `ao-rules/SKILL.md`, use it as `S`, and put `AO_BOT_LIVE=<folder>` in front of every `python3`.

## 2. Ask
One short message: the version, what is new or changed, and any edited or retired skills. Ask "Update to <version>?".

## 3. Install
On yes: `python3 /workspace/ao-bot/update.py install <commit>`, with the `commit` the user said yes to. It installs `new` and `changed` skills only, and prints where it saved the old copies. `HASH_MISMATCH`: nothing was changed. Say so and stop.

Run `check` again. Only `kept`, `edited` and `retired` may be left. Say in one line what was updated, and that it works from the next message. Delete a retired skill's folder only after its own yes.

## Edited skills
For each one, run `python3 /workspace/ao-bot/update.py diff <commit> <id>` (`-` is the user's copy, `+` the new one). Say in two lines what differs, and offer:
- **Take the new one**: `install <commit> <id>`.
- **Take the new one and keep my change**: `install <commit> <id>`, make the user's change again in the new file, show it, then `keep <commit> <id>`.
- **Keep mine**: `keep <commit> <id>`. It asks again when the release changes that skill. Not offered for ao-rules and ao-update, or for a change that weakens "The user decides" or "Secrets" in ao-rules.

"Undo my change to <skill>" is **Take the new one**. Old copies stay in `/workspace/ao-bot/backups/`.

## Updates routine
**Orchestrator Bot updates** runs once a week, on the day and time the user wants. Suggest Monday at 10:00 in their timezone. Never make a second one.
- Automatic: `Orchestrator Bot update, automatic. Follow ao-update "Routine run".`
- Only tell me: `Orchestrator Bot update, only tell me. Follow ao-update "Routine run".`

"Update automatically" and "only tell me" change the prompt, and resume the routine if it is paused. A new day or time changes the schedule. "Stop checking" pauses the routine.

### Routine run
Check. Send nothing when there is nothing to install or ask.
- Automatic: install, then one message: what was updated, and any edited or retired skill that waits for an answer.
- Only tell me: one message: the version, what it changes, "Update to <version>?".

Tell the user about one version or one error once. Keep "update told: <version or error>" in memory.

## Script
```python
import hashlib, json, os, shutil, subprocess, sys, time
REPO = "OrchestratorInc/agent-orchestrator"
STATE = os.environ.get("AO_BOT_STATE", "/workspace/ao-bot")
LIVE = os.environ.get("AO_BOT_LIVE", "/home/box/agent-data/workflows")
RAW = os.environ.get("AO_BOT_RAW", f"https://raw.githubusercontent.com/{REPO}/%s/integrations/grok-bot/")
KEPT = os.path.join(STATE, "kept.json")
def get(url):
    r = subprocess.run(["curl", "-fsSL", "--max-time", "30", "-A", "ao-bot", url], capture_output=True)
    if r.returncode: sys.exit(f"DOWNLOAD_FAILED {url} {r.stderr.decode().strip()}")
    return r.stdout
def live(i): return os.path.join(LIVE, i, "SKILL.md")
def mark(data): return hashlib.sha256(b" ".join(data.split())).hexdigest()
def group(s):
    if not os.path.exists(live(s["id"])): return "new"
    m = mark(open(live(s["id"]), "rb").read())
    if m == s["known"][-1]: return "same"
    if m in s["known"]: return "changed"
    return "kept" if kept.get(s["id"]) == s["known"][-1] else "edited"
def download(s):
    data = get(base + s["path"])
    if hashlib.sha256(data).hexdigest() != s["sha256"]: sys.exit(f"HASH_MISMATCH {s['id']}")
    return data
cmd, args = sys.argv[1], sys.argv[2:]
if not os.path.exists(live("ao-rules")): sys.exit(f"NO_SKILLS_FOLDER {LIVE}")
def newest():
    refs = json.loads(get(f"https://api.github.com/repos/{REPO}/git/matching-refs/tags/grok-bot-"))
    vers = [r["ref"][len("refs/tags/grok-bot-"):] for r in refs]
    vers = [v for v in vers if v and all(p.isascii() and p.isdigit() for p in v.split("."))]
    if not vers: sys.exit("NO_RELEASE")
    return "grok-bot-" + max(vers, key=lambda v: [int(p) for p in v.split(".")])
tag = None if args else newest()
commit = args[0] if args else json.loads(get(f"https://api.github.com/repos/{REPO}/commits/{tag}"))["sha"]
base = RAW.replace("%s", commit)
man = json.loads(get(base + "manifest.json"))
if tag and tag != "grok-bot-" + man["version"]: sys.exit(f"MANIFEST_MISMATCH {tag} has version {man['version']}")
kept = json.load(open(KEPT)) if os.path.exists(KEPT) else {}
skills = {s["id"]: s for s in man["skills"]}
groups = {i: group(s) for i, s in skills.items()}
if cmd == "check":
    out = {g: [i for i in groups if groups[i] == g] for g in ("new", "changed", "edited", "kept")}
    out["retired"] = [i for i in man["retired"] if os.path.exists(live(i))]
    print(json.dumps({"version": man["version"], "tag": tag, "commit": commit, **out}))
elif cmd == "install":
    files = {i: download(skills[i]) for i in skills if (i in args[1:] if args[1:] else groups[i] in ("new", "changed"))}
    backup = os.path.join(STATE, "backups", time.strftime("%Y%m%d-%H%M%S"))
    for i, data in files.items():
        if os.path.exists(live(i)):
            os.makedirs(backup, exist_ok=True); shutil.copy(live(i), os.path.join(backup, i + ".md"))
        os.makedirs(os.path.dirname(live(i)), exist_ok=True)
        open(live(i) + ".new", "wb").write(data); os.replace(live(i) + ".new", live(i))
    print(json.dumps({"installed": list(files), "old_copies": backup if os.path.exists(backup) else None}))
elif cmd == "diff":
    new = os.path.join(STATE, "new.md"); open(new, "wb").write(download(skills[args[1]]))
    print(subprocess.run(["diff", "-u", live(args[1]), new], capture_output=True, text=True).stdout)
elif cmd == "keep":
    kept[args[1]] = skills[args[1]]["known"][-1]; json.dump(kept, open(KEPT, "w")); print("KEPT", args[1])
# end
```
