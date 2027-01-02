"""The real app starts, its daemon is healthy, and it comes back after it was quit."""
import re, time
from desk import *

open_screen()

def errors(): return [l for l in inside("cat", "/tmp/app.log").splitlines() if re.search(r"level=ERROR|Uncaught|Unhandled|panic:", l)]
def healthy():
    h = desk("health"); assert (h["healthz"]["status"], h["readyz"]["status"]) == (200, 200), h
    until("the home page", lambda: "Ask anything" in text()); assert not errors(), errors()

@check("The app starts and its daemon is healthy")
def _():
    healthy(); say("The real desktop app, on a test machine"); shot("1-started"); time.sleep(2)

@check("The sample project is there")
def _(): until("the project", lambda: "Sample shop" in text())

@check("Settings open")
def _():
    say("Settings open with one click"); button("Settings"); until("settings", lambda: find("button", "Back")); shot("2-settings"); time.sleep(2); button("Back")

@check("It closes completely and starts again")
def _():
    say("Now quit it completely"); closed = quit_app(); assert closed == {"app": "closed", "daemon": "gone"}, closed
    start_app(); healthy(); say("Started again, it is back without an error"); shot("3-again"); time.sleep(2)

finish()
