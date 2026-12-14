"""Launch the isolated AO desktop with the pre-paired project and its local daemon."""
import os
from pathlib import Path
import subprocess
import sys
from tkinter import messagebox


def launch():
    root = Path(__file__).resolve().parent
    pilot = root.parent
    app = root / "app" / "agent-orchestrator.exe"
    host = (root / "paired-host.txt").read_text(encoding="utf-8").strip()
    if not host or not (pilot / "worker.json").is_file():
        raise RuntimeError("Missing AO pilot enrollment")
    env = dict(os.environ)
    for key in ("AO_SESSION_ID", "AO_PROJECT_ID", "AO_TEAM_SESSION_CREDENTIAL", "AO_RUNTIME_LAUNCH_ID",
                "AO_TASK_CLI", "AO_TEAM_MANAGED", "ELECTRON_RUN_AS_NODE"):
        env.pop(key, None)
    env.update(AO_DATA_DIR=str(root / "data"), AO_PORT="44732",
               AO_QUEUE_WORKER_CONFIG=str(pilot / "worker.json"), AO_PILOT_HOST_ID=host,
               AO_RUN_FILE=str(root / "running.json"), AO_KEEP_DAEMON="1",
               AO_TEAM_PYTHON=str(Path(sys.executable).with_name("python.exe")))
    env["PATH"] = os.pathsep.join([str(app.parent / "resources/daemon"),
                                 str(Path.home() / ".local/bin"),
                                 str(Path(env["LOCALAPPDATA"]) / "Programs/OpenAI/Codex/bin"),
                                 env.get("PATH", "")])
    subprocess.Popen([str(app)], env=env, cwd=root)


if __name__ == "__main__":
    try:
        launch()
    except (OSError, RuntimeError) as error:
        messagebox.showerror("AO desktop pilot", str(error))
