# Bitwarden provider keys for terminal agents

On a trusted host, install the [Bitwarden CLI](https://bitwarden.com/help/cli/)
and sign in with `bw login`. Start the local daemon in the foreground from a
shell with tracing disabled. Replace the project ID and vault item UUID below.

```sh
export AO_BITWARDEN_LINKS='[{"project":"demo","agent":"claude-code","key":"ANTHROPIC_API_KEY","item":"12345678-1234-1234-1234-123456789abc","field":"fields.api-key"}]'
session=$(bw unlock --raw) || exit 1
BW_SESSION="$session" ao serve --foreground
unset session
```

Use `login.password` for a login password or `fields.<name>` for a unique,
case-sensitive custom field. Each project, agent and key combination can have
one link. Use a provider variable supported by that agent in AO. Remove any
conflicting saved or project key first. Changes to links or the unlock session
require a daemon restart. Keep the unlock session out of shell profiles,
service files and project settings.

The daemon removes both variables from its inherited environment and passes
the session key only to `bw`. On terminal start or restore it reads the matching
item from the local CLI vault. A failed lookup blocks that launch. Sync changes
with `bw sync`. Already running terminals keep their original environment.

Only authorize trusted projects and agents. The terminal process and its
children can read the resolved key. Processes running as the same OS user
may also be able to read process environments. This does not configure Chat,
reviewers, sign-in probes or device-wide keys.
