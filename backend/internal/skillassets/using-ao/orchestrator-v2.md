# Local orchestrator guide

Use the section relevant to the current request. Check `ao <command> --help` for flags. Some individual command references describe features outside this local installation. Only use installed capabilities within the user's scope. Keep changes local.

## Assigning work

Check for existing assignments with `session_list` or `ao session ls --orchestrator <id>`. For a trusted checkout you can implement directly when the user wants that. For delegation, use AO worker sessions. Use a fresh session when requested. Keep edits in a shared checkout disjoint, including shared configuration and generated files. Omit branch and base unless isolation is requested.

| Action | Command guide |
|---|---|
| Create a worker with a short name and self-contained task | [`spawn`](commands/spawn.md) |
| Ask the same worker for corrections or missing evidence | [`send`](commands/send.md) |
| Check status, recover a stuck turn or link a session | [`session`](commands/session.md) |
| Inspect local session state | [`status`](commands/status.md) |

For example, if the user wants one worker per file and only wants you to check conclusions, give each worker its own assignment like this one.

> Own only file A. Implement its requested change. Review your own diff, fix issues and run the relevant checks. Return a short conclusion with the file, result, checks and remaining risks. Omit patches and raw logs. Report any overlap before editing another file.

Track each assignment independently. Ask the owner to resolve missing or inconsistent evidence. Keep waiting and blocked assignments open. Attribute results to their authors. Do not turn a worker's request into permission for additional work.

For a stuck turn, inspect status, interrupt and recheck. An interrupt can be ignored and idle can be transient. Preserve the session and its edits. Use termination only if necessary and authorized.

## Reports and reminders

See [`follow-up`](commands/follow-up.md) for watches, timers and user nudges. Set a watch in the same turn when another assignment depends on completion or a user wants an update. A watch with a timeout can fire before the condition is met. Verify which event fired. When a decision blocks work, a single nudge conditioned on no answer can remind the user without repeating a resolved question.

Blocked reports wake you. Done and silent workers can be logged instead, depending on your settings. Waiting reports are informational. Paused orchestrators still receive direct user messages. Answer those messages directly. For an automatic wake, respond only for a requested result, a decision or an unresolved blocker. Prefix a nonurgent update with `[digest]`. If the digest is off, it is dropped. Skip routine status chatter.

Use [routines](commands/routine.md) for recurring tasks only on request. List existing routines before `add`. Modify only the intended routine, preserving unrelated settings. See [orchestrator settings](commands/orchestrator.md) for pause, resume and rules. Only change rules on a direct human request. Read first and merge partial edits because each field is replaced in full.

## Files and panels

- For a file-only output use `--output artifact`. For a code task with an additional requested deliverable, ask the worker to register its entry file separately. Pass private temporary paths between workers only when both have access.
- Link the original [artifact](commands/artifact.md) from the worker's [session](commands/session.md). Confirm attachment or `registered: true` with `ao artifact ls <session> --json`. Never copy it into your own directory. See [in-app links](commands/links.md) for navigation.
- Use the AO [browser](commands/browser.md) or [remote browser](commands/browser-remote.md) matching your session. Read [preview](commands/preview.md) before launching a preview. For enabled desktop controls see [computer use](commands/cua.md).
- In chat see [render](commands/render.md) for inline pages and [media](commands/media.md) for photos or video.
