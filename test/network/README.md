# Local network observation

Use Python 3.9+, a local C compiler and permission to bind an ephemeral TCP
listener on 127.0.0.1. Run with a reviewed local build in an isolated test
environment with external traffic blocked. This instrumentation applies only to
the processes started by the script. No installation or system settings change
is needed. On Linux use glibc and an isolated X display for the desktop.

```sh
python3 test/network/observe.py
python3 test/network/observe.py --ao /path/to/ao
python3 test/network/observe.py --binary "/path/to/Orchestrator Local Desktop.app/Contents/MacOS/Orchestrator Local Desktop"
python3 test/network/observe.py --ao "/path/to/Orchestrator Local Desktop.app/Contents/Resources/daemon/ao" --default-daemon-profile
```

Each run compiles the observer in a private temporary directory. The first
command runs just the control. The other commands repeat it before starting
the application. The control performs a resolver call for `control.invalid`
with `AI_NUMERICHOST` and calls TCP connect and UDP sendto for the documentation
address 192.0.2.1 on deliberately invalid descriptors. These inputs cannot
generate an external request even if observation fails. The control also
establishes a real connection to the local test server. Expect one each of
`attached`, `deny-lookup`, `deny-connect`, `deny-sendto` and `loopback`.

The executable tests run three cycles in one throwaway home. They exercise
fresh startup, restart with synthetic obsolete state and a second restart.
They check cleanup of an obsolete installation marker and, on desktop, a
synthetic event queue. Each cycle checks the unauthorized API response and
waits four seconds by default. Use `--idle 60` for longer observation.
The CLI test runs `ao status` and `ao stop`. The desktop test terminates
only the test instance and cleans up its daemon. Test both binaries because
the desktop strips instrumentation variables from the daemon environment.
No agent is launched or provider account required. Output contains process
names, PIDs and event counts. A forbidden call fails the run. Missing main
process attachment or a missing expected client loopback reports BLOCKED.

## Measurement limits

The shim instruments libc name resolution, connect and addressed datagram
sends, including connectx on macOS and sendmmsg on Linux. It allows numeric
loopback traffic and local IPC. It denies other names and IP destinations
at these entry points before contacting the operating system. Counts refer
to observed calls. A static binary, direct system calls, OS services and
custom resolvers may bypass these entry points. Hardened runtimes can reject
library loading. A sandboxed helper can lose access to the event log after
loading the library. Retain the separate Go network tests and Chromium network
log checks. Never disable signing protections or the renderer sandbox to
force a result.
