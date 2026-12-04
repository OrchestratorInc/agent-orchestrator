# ao app

Point at parts of the Orchestrator desktop app.

## ao app highlight

Draw a pulsing outline, with an optional one-line note, on a named part of the desktop app. It stays until the user clicks it or 10 seconds pass. It only draws, so it cannot change anything, and it works in every session.

**Syntax:**
```
ao app highlight <target> [--note "<text>"] [--json]
```

**Targets:**

| Target | What it outlines |
|---|---|
| `add-project` | The sidebar's add project (+) button |
| `new-chat` | The New task button at the top of a project's chat or board |
| `board` | The Board button at the top of a project's orchestrator chat |
| `settings-agents` | Agents in the Settings list (only while Settings is open) |
| `mobile-pair` | The Generate button on Settings, Mobile, or the Mobile row in Settings, or the sidebar's Connect mobile button |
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
