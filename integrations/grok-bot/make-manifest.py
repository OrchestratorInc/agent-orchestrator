#!/usr/bin/env python3
"""Publish the Grok Bot skills: copy skills/ to published/ and write manifest.json.

Merging the result and pushing a grok-bot-<version> tag updates every installed bot.
usage: python3 make-manifest.py <version>   (for example 2026.12.18.1)
"""
import hashlib, json, os, re, shutil, sys

if len(sys.argv) != 2:
    sys.exit("usage: make-manifest.py <version>")
os.chdir(os.path.dirname(os.path.abspath(__file__)))
old = json.load(open("manifest.json"))
known = {s["id"]: s.get("known", []) for s in old["skills"]}
skills = []
for sid in sorted(os.listdir("skills")):
    data = open(f"skills/{sid}/SKILL.md", "rb").read()
    if not re.match(rf"---\nname: {sid}\ndescription: >-\n(  .*\n)+---\n", data.decode()):
        sys.exit(f"{sid}: installed bots can't read this frontmatter")
    mark = hashlib.sha256(b" ".join(data.split())).hexdigest()
    skills.append({"id": sid, "path": f"published/{sid}/SKILL.md", "bytes": len(data),
                   "sha256": hashlib.sha256(data).hexdigest(),
                   "known": [k for k in known.get(sid, []) if k != mark] + [mark]})
retired = sorted((set(known) | set(old.get("retired", []))) - {s["id"] for s in skills})
shutil.rmtree("published", ignore_errors=True)
shutil.copytree("skills", "published")
with open("manifest.json", "w") as f:
    json.dump({"name": "ao-grok-bot", "version": sys.argv[1], "skills": skills, "retired": retired}, f, indent=1)
print(f"manifest.json: {sys.argv[1]}, {len(skills)} skills, retired: {retired}")
