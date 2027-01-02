"""Helpers for a test of the real desktop app: real clicks on its screen through `ao browser`, looks through desk.mjs.

The app has the settings of the person's own one, so a test must pass with both sidebars (orchestratorMode v1 and v2).
AO_DESKTOP_SETTINGS sets others, as `ao config export` writes them; empty starts with the defaults."""
import json, os, subprocess, sys, time

URL, OUT = os.environ["AO_VERIFY_URL"], os.environ["AO_VERIFY_DIR"]
HERE = os.path.dirname(os.path.abspath(__file__))
COMPOSE = [f"{HERE}/compose.sh"]
results = []

def run(cmd, timeout=300, stdin=None):
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, input=stdin)
    if p.returncode: raise AssertionError(f"{' '.join(cmd)[-160:]}: {(p.stderr or p.stdout).strip()[-600:]}")
    return p.stdout.strip()

def ao(*args): return run(["ao", "browser", *map(str, args)])
def inside(*cmd): return run([*COMPOSE, "exec", "-T", "-u", str(os.getuid()), "-e", "HOME=/home/desk", "app", *cmd])
def desk(*args):
    out = inside("node", "/src/.ao/desktop/desk.mjs", *args)
    return json.loads(out) if out else None
def js(code): return desk("eval", code)
def text(): return desk("text")
def web():
    """The text of the page in the web browser, where the app opens links such as a sign-in page. Empty without one."""
    try: return desk("browser", "text")
    except AssertionError: return ""

def until(what, check, seconds=20):
    end = time.time() + seconds
    while time.time() < end:
        value = check()
        if value: return value
        time.sleep(0.3)
    raise AssertionError(f"never happened within {seconds}s: {what}")

def say(words): run(["ao", "verify", "say", words])  # a subtitle in the video
def cut(): run(["ao", "verify", "cut"])  # what follows is not in the video
def ask(words, done, alone, seconds=1800):
    """A step for the person who takes part (`ao verify --with-me`): it waits until done() is true. Without one, alone() does the step."""
    if subprocess.run(["ao", "verify", "ask", words]).returncode: alone(); seconds = 60
    return until(words, done, seconds)

def find(css, name=None, browser=False): return desk(*(["browser"] if browser else []), "find", css, *([name] if name else []))
def point(css, name=None, browser=False):
    spot = until(f"{name or css} can be clicked", lambda: (f := find(css, name, browser)) and f["visible"] and not f["disabled"] and f)
    box = json.loads(json.loads(ao("eval", "JSON.stringify((() => { const c = document.querySelector('#screen canvas'), r = c.getBoundingClientRect(); return [r.x, r.y, r.width / c.width]; })())").splitlines()[-1]))
    return round(box[0] + spot["x"] * box[2]), round(box[1] + spot["y"] * box[2])
def click(css, name=None, pause=0.6, browser=False):
    x, y = point(css, name, browser)
    ao("mouse", "move", x, y); time.sleep(pause); ao("mouse", "down"); ao("mouse", "up"); time.sleep(0.3)
def button(name, **more): click("button", name, **more)
def write(words): inside("env", "DISPLAY=:9", "xdotool", "type", "--delay", "40", words); time.sleep(0.3)

def shot(name): run([*COMPOSE, "exec", "-T", "app", "import", "-display", ":9", "-window", "root", "/tmp/shot.png"]); run([*COMPOSE, "cp", "app:/tmp/shot.png", f"{OUT}/{name}.png"])

def quit_app():
    button("Application menu"); point("[role=menuitem]", "Quit Orchestrator Completely"); time.sleep(1)
    cut(); click("[role=menuitem]", "Quit Orchestrator Completely"); return desk("closed")  # the empty screen is not in the video
def start_app(): desk("start")
def close_browser(): inside("pkill", "-f", "user-data-dir=/home/desk/browser"); time.sleep(1)

def open_screen():
    ao("open", URL); until("the screen is connected", lambda: "yes" in ao("eval", "document.body.dataset.ready ?? ''"), 60)

def check(name):
    def wrap(fn):
        t = time.time()
        try: fn(); results.append((name, "PASS", ""))
        except Exception as e:
            results.append((name, "FAIL", str(e)[:700]))
            try: shot("FAIL-" + "".join(c if c.isalnum() else "-" for c in name)[:60])
            except Exception: pass
        print(f"{results[-1][1]}  {name}  ({time.time() - t:.0f}s)  {results[-1][2]}", flush=True)
    return wrap

def finish():
    try: run([*COMPOSE, "cp", "app:/tmp/app.log", f"{OUT}/desktop.log"])
    except Exception: pass
    json.dump(results, open(f"{OUT}/checks.json", "w"), indent=1)
    bad = [r for r in results if r[1] != "PASS"]
    print(f"{len(results) - len(bad)} passed, {len(bad)} failed"); sys.exit(1 if bad else 0)
