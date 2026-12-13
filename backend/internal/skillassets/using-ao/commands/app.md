# ao app

Point at parts of the Orchestrator desktop app.

## ao app highlight

Draw a pulsing outline, with an optional one-line note, on a named part of the desktop app. It stays until the user clicks it or 10 seconds pass. The active onboarding chat session can use it.

**Syntax:**
```
ao app highlight <target> [--note "<text>"] [--json]
```

**Targets:**

| Target | What it outlines |
|---|---|
| `add-project` | The sidebar's add project (+) button |
| `new-session` | The + next to Sessions in the sidebar (a new chat outside any project) |
| `new-chat` | The New task button at the top of a project's chat or board |
| `board` | The Board button at the top of a project's orchestrator chat |
| `settings-agents` | Agents in the Settings list (only while Settings is open) |
| `mobile-pair` | The phone button at the bottom left of the sidebar, beside Settings (opens mobile pairing). With Left sidebar v2 it is the Devices button instead: in the open sidebar, in the bottom row's right-hand group just before Projects (Settings is in the account menu at that row's left); with the sidebar collapsed to its icon rail, above the Settings button. It opens the Devices menu; choose Connect a device (or Connect another device) there to pair. It shows the pairing code when the phone connection is on and this computer has an address to offer (it does not check that the phone can reach that address; a phone on another network may still fail to connect); when the connection is off, or on with no address and none coming (no public tunnel, a tunnel this computer cannot run, or a tunnel error), it opens Mobile in Settings instead, which says what is missing (the connection may need turning on; once it has been on before, turning it on again unpairs every paired phone, and each must pair again). If the device list or the connection's status cannot be read, the menu shows Try again before the code. While the connection is on and its address is still being set up (a tunnel starting, or its connector still installing), the menu stays on Connect and offers Open in Settings until the code appears |
| `cloud-sign-in` | The Sign in button at the bottom of the sidebar (only while signed out) |

**Flags:**

| Flag | Meaning |
|---|---|
| `--note string` | One line shown beside the outline, at most 80 characters |
| `--json` | Print `{"target": ..., "outcome": ...}` |

**Output:** `shown`, or `not_visible` when that part of the app is not on screen (Settings closed, sidebar collapsed, another page showing). On `not_visible`, tell the user where to go instead, for example "open Settings, then Mobile".

**Examples:**

```bash
ao app highlight add-project --note "Click here to add a project"
ao app highlight mobile-pair
```
