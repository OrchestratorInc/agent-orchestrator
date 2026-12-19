# Cloud suggestions

The app suggests Orchestrator Cloud while people work locally: when an
orchestrator starts many workers on a strained Mac, when many agents run at
once, when a long task meets a low battery, or next to the lid-closed setting.
Accepting runs the existing Move to Orchestrator Cloud flow.

## How it fits together

```
signals/*  ->  readSignals()  ->  rules/*  ->  gates.ts  ->  engine.ts  ->  store.ts  ->  surfaces
(providers)    (cache, freshness)  (evaluate)  (every rule)   (arbitrate)    (history)     (hooks.ts)
```

- **Signals** (`signals/`): one typed fact each, read from the main process
  (`systemLoad:read` IPC: memory, power, heat), the renderer (Battery API),
  the daemon (sessions, projects, the lid-closed setting, agent requests),
  the control plane (sign-in, offering, billing, `useFreeCloud`) or settings
  storage (the switch, the history). `readSignals` reads them in registry
  order, reuses a reading while it is fresh, and leaves a signal out when its
  provider has nothing; rules that need a missing signal are skipped.
- **Rules** (`rules/`): pure `evaluate(ctx)` returning a suggestion, several,
  or null. Each declares its signals, priority and surface.
- **Gates** (`gates.ts`): applied to every rule's output alike: the user's
  switch, Cloud offered, snooze, remote hosts, sessions already in cloud,
  GitHub remote, local dependency, a session to move, the per-session cap,
  and never while the subject session is mid-turn. Not signed in is not a
  gate: accepting signs in first, then continues into the move.
- **Fitness** (`fitness.ts`): the daemon checks each local worker for what it
  needs from this computer (files outside its repository it ran, wrote or
  was told about, local keys, services and schedules; `POST
  /api/v1/sessions/move/fitness`). The sessions signal reads it in one batch,
  only for workers with no current check (none yet, a turn started or ended,
  or older than five minutes). The local dependency gate ticks only workers
  checked `ok`. A `warn` worker (something stays here that it may need) is
  listed for the person to tick, never pre-selected (`reviewSessionIds`); a
  `block` worker is not offered and the move dialog lists it as staying here
  (`keptSessionIds`); one not checked yet is left out. `agent_requested`, the
  orchestrator's own card, moves only `ok` workers and holds the rest
  (`heldSessionIds`).
- **Engine** (`engine.ts`): runs rules and gates and picks one suggestion per
  place; a suggestion already on screen keeps its place until answered.
- **Store** (`store.ts`, `history.ts`): what is on screen, the signals behind
  it, and the per-user history (snooze, shown counts, open suggestions,
  answered agent requests) in localStorage, scoped to the signed-in account.
- **Host** (`components/cloud-suggestions/CloudSuggestionsHost.tsx`): mounted
  once by the shell; gathers the environment, runs a cycle every 10 s and
  when anything changes, reports state to the daemon for `ao cloud advise`,
  answers agent requests that can never show, and finishes accepted
  suggestions (sign-in, move, accepted telemetry).
- **Agents** (`daemon.ts`, `report.ts`): `ao cloud advise` returns the state
  the app last reported; `ao cloud suggest` queues a request the
  `agent_requested` rule turns into a card, under the same gates and caps.
- **Telemetry** (`telemetry.ts`, `emit.ts`):
  `ao.renderer.cloud_suggestion_{shown,accepted,dismissed,snoozed}` with the
  rule, surface and coarse buckets only.

Thresholds come from the server (`offering.cloudSuggestions`, parsed in
`config.ts` field by field over the defaults).

## Add a rule

1. Write `rules/<name>.ts` exporting a `CloudSuggestionRule`:

   ```ts
   export const hotMacRule: CloudSuggestionRule = {
     id: "hot_mac",
     signals: ["thermal", "sessions"],
     priority: 35,
     surface: "session_list",
     evaluate({ signals }) {
       if (signals.thermal !== "serious" && signals.thermal !== "critical") return null;
       const targets = movableLocalSessions(signals.sessions ?? []);
       return targets.length ? { ruleId: "hot_mac", surface: "session_list", priority: 35, targetSessionIds: targets.map((s) => s.id), reason: {} } : null;
     },
   };
   ```

2. Add it to `CLOUD_SUGGESTION_RULES` in `rules/registry.ts`.

Gates, caps, telemetry and the surface apply without other wiring. Give it
words in `copy.ts` (and `cloudSuggest.*` strings in every locale) when the
default worker-card wording does not fit, and a test next to the others.

## Add a signal

1. Add its value type to `SignalValues` in `types.ts`.
2. Write `signals/<name>.ts` with `defineSignal({ id, source, freshnessMs, read })`.
   `read(env, { now, signals })` gets the host's `SignalEnvironment` and every
   signal registered before it. Add a field to `SignalEnvironment` (and fill it
   in the host) when the fact comes from somewhere new.
3. List it in `SIGNAL_PROVIDERS` in `signals/registry.ts`.

## Add a gate

Write a `Gate` in `gates.ts` and add it to `GATES`. A gate passes, narrows the
sessions a suggestion would move, or blocks it with a `GateId` that `ao cloud
advise` reports.
