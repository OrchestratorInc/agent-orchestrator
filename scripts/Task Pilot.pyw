"""Windows launcher for the isolated two-machine AO pilot."""
import json
import queue
import subprocess
import sys
import threading
import tkinter as tk
from pathlib import Path
from tkinter import ttk

ROOT = Path(__file__).resolve().parent
PYTHON = Path(sys.executable).with_name("python.exe")
events = queue.Queue()


def run(*args):
    return subprocess.Popen([str(ROOT / "bin/ao-pilot.exe"), "run", "worker.json", *map(str, args)],
                            cwd=ROOT, creationflags=subprocess.CREATE_NO_WINDOW, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def load(exercise):
    try:
        if exercise:
            with run(PYTHON, "-B", ROOT / "task-pilot.py", "exercise") as proc:
                for line in proc.stdout:
                    events.put(("log", line))
                if proc.wait():
                    raise RuntimeError("Check interrupted. Run again to resume.")
        with run(ROOT / "bin/ao.exe", "task", "tree", "--json") as proc:
            output = proc.communicate()[0]
            if proc.returncode:
                raise RuntimeError(output.strip())
            events.put(("tree", json.loads(output)))
    except Exception as exc:
        events.put(("error", str(exc)))
    finally:
        events.put(("idle", None))


def start(exercise=False):
    check.state(["disabled"])
    refresh.state(["disabled"])
    status.set("Checking both hosts…" if exercise else "Connecting to the-closet…")
    if exercise:
        messages.delete("1.0", "end")
    threading.Thread(target=load, args=(exercise,), daemon=True).start()


def render(result):
    tree.delete(*tree.get_children())

    def add(item, parent=""):
        progress = item.get("progress")
        state = f"{progress['done']} of {progress['total']}" if progress else item["state"]
        tree.insert(parent, "end", iid=item["id"], text=item["id"] + "   " + item["title"],
                    values=(item["execution_host"] or "", state), open=True)
        for child in item.get("children", []):
            add(child, item["id"])

    for item in reversed(result["tasks"]):
        add(item)
    progress = result["progress"]
    status.set(f"Connected to the-closet    •    {progress['done']} of {progress['total']} tasks complete")


def poll():
    while not events.empty():
        kind, data = events.get()
        if kind == "tree":
            render(data)
        if kind == "error":
            status.set("Check incomplete")
            messages.insert("end", data + "\n")
        if kind == "log":
            messages.insert("end", data)
            messages.see("end")
        if kind == "idle":
            check.state(["!disabled"])
            refresh.state(["!disabled"])
    window.after(100, poll)


window = tk.Tk()
window.title("AO  /  Native host pilot")
window.geometry("810x570")
window.minsize(670, 460)
panel = ttk.Frame(window, padding=22)
panel.pack(fill="both", expand=True)
header = ttk.Frame(panel)
header.pack(fill="x")
ttk.Label(header, text="PC  +  the-closet", font=("Segoe UI", 18, "bold")).pack(side="left")
check = ttk.Button(header, text="Run host check", command=lambda: start(True))
check.pack(side="right", padx=4)
refresh = ttk.Button(header, text="Refresh", command=start)
refresh.pack(side="right")
status = tk.StringVar()
ttk.Label(panel, textvariable=status).pack(anchor="w", pady=(6, 15))
body = ttk.Frame(panel)
body.pack(fill="both", expand=True)
tree = ttk.Treeview(body, columns=("host", "state"), height=8)
for name, label, width in [("#0", "Shared tasks", 390), ("host", "Machine", 110), ("state", "Status", 110)]:
    tree.heading(name, text=label, anchor="w")
    tree.column(name, width=width)
scroll = ttk.Scrollbar(body, command=tree.yview)
tree.configure(yscrollcommand=scroll.set)
scroll.pack(side="right", fill="y")
tree.pack(fill="both", expand=True)
ttk.Label(panel, text="Run log", font=("Segoe UI", 10, "bold")).pack(anchor="w", pady=(12, 5))
messages = tk.Text(panel, height=7, font=("Consolas", 10), bg="#172335", fg="#e4edf9",
                   borderwidth=0, padx=12, pady=10, wrap="word")
messages.pack(fill="x")
messages.insert("end", "Run host check creates three tasks and verifies a message, a review and a dependency.\n"
                "Only scripted workers run in this isolated project. No provider credits are used.")
start()
poll()
window.mainloop()
