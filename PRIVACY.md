# Local fork privacy notice

This build keeps project paths, configuration, conversation history, worktree
references, automation state, attachments and local runtime data on the
machine. A chat can include prompts, tool results, diffs and sensitive files.
Treat the entire profile and its backups as private. Storage relies on local
filesystem protections. It is not an encrypted vault.

The default profile is `~/.ao/local`. A dedicated absolute `AO_DATA_DIR` changes
that location. Local discovery and session authentication files are sensitive.
Do not paste them into messages or attach a profile to a diagnostic report.
The fork does not ask for an AO account. Its shipping entry points have no
PostHog or Sentry uploader, managed remote sync or automatic update feed.
The daemon retains operational and task records required by the UI.
Known obsolete analytics rows, identifiers and queue files are cleaned in the
selected fork profile. The process does not request remote deletion, revoke
credentials or clean a separate installation. Historical data already sent
to a service may still exist there.

The Go daemon, CLI and Desktop use private files, local IPC and authenticated
loopback requests. A local preview can talk to an explicitly selected local
server. Such servers can themselves contact other systems. Agent programs,
shells, tools, project scripts and commands approved by the user run with
their own permissions. They can read files, send content to providers or
collect telemetry under their own policies. Review provider settings, local
agents, Git hooks, filters, automation schedules and repository scripts.
No global firewall, DNS, Git, SSH or provider configuration is installed.

Local diagnostic logs are distinct from session history. The build limits
logging and rotates files. Review logs before sharing them and keep secrets
out of commands, project settings and prompts. The test results document
observed network activity and outstanding coverage gaps. They cannot rule
out every transmission or every way sensitive text can reach a log.

See [local security](docs/local-security.md), the [verification report](docs/security-verification.uk.md)
and the [network test methodology](test/network/README.md).
