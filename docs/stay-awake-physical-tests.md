# Stay Awake physical acceptance — colleague handoff

Status: **not performed by the implementation agent**. Automated policy tests
use fake power/device drivers; compilation and passing tests do not establish
physical lid behavior. Record tester, Mac model, Apple Silicon
chip, macOS build, AO build/commit, each result and any recovery notes. Missing
hardware/OS coverage remains **not run**, rather than passed.

## Current scope

The Stay Awake on/off toggle, closed-lid operation and battery/heat stopping.
Mobile access is not required.

## Core wake regression matrix

- Test AC and battery, charger changes, lid open/closed and docked/undocked states.
  Confirm the internal panel sleeps on lid close and screen-lock authentication
  remains required on reopening. Keep ventilation unobstructed.
- Test standalone use without mobile; simultaneous desktop/mobile owners;
  stopping one source while another remains active.
- On a Mac without the native guard (for example a lidless Mac or an isolated
  data directory), test wake while already idle past the normal sleep threshold.
  Check `pmset -g assertions`; verify no idle-sleep interruption and cleanup
  after Stop/daemon exit. This fallback test is pending physical verification.
- Test pause/resume and unknown battery readings.
- Test configured battery stop and injected critical-heat policy in automated
  tests. Do not intentionally exhaust the battery or force dangerous heat.
- Test daemon/coordinator SIGKILL, stalled coordinator, last owner disappearing,
  an update with an old registered helper, logout and shutdown. Confirm normal
  sleep and owned settings recover; preserve and report uncertain state.
- Test logout/login, normal quit, updater replacement and shutdown/reboot.
  Preserve recovery journals until the changes are reconciled. On upgrade from
  helper protocol 2, 3 or 4, follow ADR 0006's lid-open/off/unload/re-enable
  instructions. Check which helper is registered first: an older one still
  restores its own Low Power Mode and muted audio, but once the new helper is
  registered those stay on and the user turns them off in System Settings.

Cover representative supported macOS versions on Apple Silicon. Core wake is
capability-gated for macOS 13–27; a successful compiler target does not substitute
for that device matrix.
