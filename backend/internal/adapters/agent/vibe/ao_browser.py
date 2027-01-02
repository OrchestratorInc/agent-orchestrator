"""Orchestrator's browser_run tool for Vibe."""
import asyncio
from collections.abc import AsyncGenerator
import json
import os
import subprocess

from pydantic import BaseModel
from vibe.core.tools.base import BaseTool, BaseToolConfig, BaseToolState

command = os.environ.get("AO_BROWSER_RUN_COMMAND")

# Vibe's default BaseToolConfig asks for permission. The loader runs
# this file only in a trusted workspace.
if command and os.path.isabs(command) and os.environ.get("AO_BROWSER_CAPABILITY"):
    tool = json.loads(subprocess.run(
        [command, "browser", "run", "--schema"],
        capture_output=True, check=True, timeout=5,
    ).stdout)

    class BrowserArgs(BaseModel):
        code: str | None = None
        title: str | None = None
        timeout_ms: int | None = None
        reset: bool | None = None

    class BrowserResult(BaseModel):
        content: list[dict]
        isError: bool = False

    class BrowserRun(BaseTool[BrowserArgs, BrowserResult, BaseToolConfig, BaseToolState]):
        description = tool["description"]

        @classmethod
        def get_parameters(cls):
            return tool["inputSchema"]

        async def run(self, args: BrowserArgs, ctx=None) -> AsyncGenerator[BrowserResult, None]:
            child = await asyncio.create_subprocess_exec(
                command, "browser", "run", stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                payload = args.model_dump_json(exclude_none=True).encode()
                output, _ = await child.communicate(payload)
                yield BrowserResult.model_validate_json(output)
            finally:
                if child.returncode is None:
                    child.kill()
                    await child.wait()
