---
name: ao-templates
description: >-
  Saved prompts with {variables} for work the user starts often: run, list,
  save and suggest them. Use for "run <template>", "my templates", "save this
  as a template", and when the user sends the same kind of request again and
  again.
---
Follow the ao-rules skill. Run only the template the user names.

Templates live on the box in `/workspace/ao-bot/templates.md`, one section each:
````
## <name>
purpose: <one line>
host: <host, or ask>
project: <project id, or ask>
send-to: orchestrator | worker
status: suggested | active
```
<prompt with {vars}>
```
````

- **Run**: match the name loosely and fill each `{var}` from the message. Ask for any that are missing. A host or project in the message overrides the template's. `send-to: orchestrator` (the default) goes through ao-orchestrator with the filled prompt as the request. `worker` starts one worker (ao-actions).
- **List**: name, purpose, host, project and status, one line each.
- **Save**: turn the given prompt, or a session's first request (ao-proof "The ask"), into a template with `{vars}` for the parts that change. Show it; write it after an OK.
- **Suggest**: when the user sends the same kind of request three or more times, offer a template with `status: suggested`. Once per kind.
- Edit or remove a template only when the user asks. Never put a key or password in a template.
