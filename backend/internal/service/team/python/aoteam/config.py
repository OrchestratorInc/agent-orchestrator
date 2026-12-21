"""Portable paths and an explicit project identity."""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
from pathlib import Path


class ContractError(ValueError):
    pass


# The harnesses the Principal can choose for any team agent or thread, and the
# interfaces each one supports. This is the single list; nothing else repeats it.
HARNESSES = {"claude-code": ("tui", "chat"), "codex": ("tui", "chat"), "agy": ("tui", "chat"), "muse": ("tui",)}
HARNESS_NAMES = {"claude-code": "Claude Code", "codex": "Codex", "agy": "Antigravity", "muse": "Muse"}


def agent_choice(provider, mode, model=None):
    """Validate a harness, interface and optional model, returning the model or None.

    The model is passed to the harness unchanged at launch; an empty value
    keeps the harness's own default.
    """
    if provider not in HARNESSES:
        raise ContractError("Agent provider must be one of " + ", ".join(sorted(HARNESSES)))
    if mode not in {"tui", "chat"}:
        raise ContractError("Agent interface must be tui or chat")
    if mode not in HARNESSES[provider]:
        raise ContractError(f"{HARNESS_NAMES[provider]} team agents use the terminal interface (tui)")
    if model is None or (isinstance(model, str) and not model.strip()):
        return None
    if not isinstance(model, str) or len(model.strip()) > 200 or re.search(r"\s", model.strip()):
        raise ContractError("Model must be a model ID of up to 200 characters with no spaces")
    return model.strip()


# Datashard was previously named llmwiki; legacy names are read when new ones are absent.
MEMORY_ROOT_VARIABLES = ("DATASHARD_MEMORY_ROOT", "LLMWIKI_MEMORY_ROOT")
SOURCE_VARIABLES = ("AO_DATASHARD_SOURCE", "AO_LLMWIKI_SOURCE")
BINDING_FILES = (".datashard.json", ".llmwiki.json")


def configured_memory_root():
    """Honor the inherited environment and fresh Windows user/system settings."""
    for name in MEMORY_ROOT_VARIABLES:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    if os.name == "nt":
        import winreg
        for name in MEMORY_ROOT_VARIABLES:
            for hive, key in ((winreg.HKEY_CURRENT_USER, "Environment"),
                              (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")):
                try:
                    with winreg.OpenKey(hive, key) as handle:
                        value, _ = winreg.QueryValueEx(handle, name)
                    if isinstance(value, str) and value.strip():
                        return winreg.ExpandEnvironmentStrings(value).strip()
                except OSError:
                    continue
    return None


def binding_path(project):
    """Return the project's memory binding, preferring the Datashard name."""
    project = Path(project)
    current, legacy = (project / name for name in BINDING_FILES)
    if current.exists():
        if legacy.exists():
            current_identity = json.loads(current.read_text(encoding="utf-8"))
            legacy_identity = json.loads(legacy.read_text(encoding="utf-8"))
            if current_identity.get("project_id") != legacy_identity.get("project_id"):
                raise ContractError(f"Conflicting Datashard project IDs in {current} and {legacy}")
        return current
    return legacy if legacy.exists() else current


def memory_store_class():
    """Import Datashard's Store, falling back to the legacy llmwiki package."""
    for name in SOURCE_VARIABLES:
        source = os.environ.get(name, "").strip()
        if source:
            if source not in sys.path:
                sys.path.insert(0, source)
            break
    try:
        from datashard.core import Store
    except ImportError:
        try:
            from llmwiki.core import Store
        except ImportError as exc:
            raise ContractError("Install datashard into AO_TEAM_PYTHON or set AO_DATASHARD_SOURCE to its src directory") from exc
    return Store


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", value):
        raise ContractError("IDs need 1..64 lowercase letters, digits, underscores or hyphens")
    return value


def text(value, name="text", limit=50000):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ContractError(f"{name} must contain 1..{limit} characters")
    return value


def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=".orchestrator-", suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(value, stream, indent=2, ensure_ascii=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
