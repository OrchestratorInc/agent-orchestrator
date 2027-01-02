# In-app links

Put these links in Orchestrator Chat (or the Orchestrator terminal) to say "open this"
instead of describing where to click. A click opens the place inside the running
desktop app, in place. Session and artifact links are in [session.md](session.md).
An Orchestrator V2 orchestrator does not link the Automations page or project
pages; its recurring work is routines, shown in its own panel.

```text
ao://settings                                   Settings
ao://settings/{section}                         one Settings page
ao://artifacts                                  the Artifacts page
ao://automations                                the Automations page
ao://projects/{project-id}                      a project's board
ao://projects/{project-id}/settings             a project's settings
ao://projects/{project-id}/settings/{section}   one page of a project's settings
```

Settings sections: `general`, `agents`, `connectors`, `teams`, `notifications`,
`billing`, `browser`, `computer-use`, `coder`, `remote-hosts`, `mobile`,
`secrets`, `slack`, `shortcuts`, `diagnostics`, `storage`, `updates`, `help`. Some only appear for signed-in
accounts or in Developer mode; a hidden one opens General.

Project settings sections: `general`, `agents`, `scripts`, `environment`,
`instructions` and `slack` where the project has it, and for Cloud projects
`repositories`, `sandbox`, `secrets`, `sharing`.

## A section of a page

End any of these links with `#{section-name}` to scroll to one section of the page
and outline it briefly: the section's heading or the setting's label, lowercase
with hyphens for spaces, as the person sees it in English. For example:

```text
ao://settings/general#appearance
```

When the section is not found, the page still opens and the person is told so.

## Rules

- Use the project ID from `ao project ls` or `AO_PROJECT_ID`, never a display name.
  Percent-encode it if it contains characters that are not safe in one path segment.
- No query strings, credentials, or other paths.
- A link to something that no longer exists (a deleted project, an unknown section)
  opens the nearest page and tells the person so; prefer links you know exist.
- The links only navigate. They never change a setting or run anything, and they
  work only inside the running Orchestrator desktop app, not from a browser or other apps.
- Write them as Markdown links with a short label, for example
  `[Mobile settings](ao://settings/mobile)`, or as the bare link.
