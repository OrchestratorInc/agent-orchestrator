"""Orchestrator's browser_run tool for Tau's extension API."""

import asyncio
import json
import os
import subprocess

from tau_agent.tools import AgentTool, AgentToolResult

COMMAND = os.environ.get("AO_BROWSER_RUN_COMMAND")


async def run_browser(tool_call_id, arguments, signal=None, on_update=None):
    child = await asyncio.create_subprocess_exec(
        COMMAND, "browser", "run",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    request = asyncio.create_task(child.communicate(json.dumps(arguments).encode()))
    try:
        while not request.done():
            if signal and signal.is_cancelled():
                raise asyncio.CancelledError
            await asyncio.wait({request}, timeout=0.2)
        output, _ = request.result()
    finally:
        if child.returncode is None:
            child.kill()
        await asyncio.gather(request, return_exceptions=True)
        await child.wait()
    result = json.loads(output)
    if child.returncode or result.get("isError"):
        raise RuntimeError(next((part["text"] for part in result["content"] if part["type"] == "text"), "browser_run failed"))
    return AgentToolResult(content=result["content"])


def setup(tau):
    if not COMMAND or not os.environ.get("AO_SESSION_ID") or not os.environ.get("AO_BROWSER_CAPABILITY"):
        return
    schema = subprocess.run(
        [COMMAND, "browser", "run", "--schema"],
        capture_output=True, check=True, timeout=5,
    )
    tool = json.loads(schema.stdout)
    tau.register_tool(AgentTool(
        name=tool["name"],
        label=tool["title"],
        description=tool["description"],
        parameters=tool["inputSchema"],
        execute_fn=run_browser,
    ))
