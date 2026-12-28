# Shared chat delivery

`chatflow` applies the desktop's message intake, queue mutation, queue claim,
retry and steering-receipt rules through storage and operation ports.

The caller retains command serialization and the transaction boundary. Store
operations must use that same transaction or lock scope. In particular, queue
revision checks and claims cannot be separated from their writes.

Operation callbacks provide session readiness, current settings, time, IDs,
content preparation and provider hand-off. They do not select another delivery
policy. The package neither starts an agent process nor reads a provider stream.

A recorded message is not proof of provider acceptance. An accepted receipt can
be replayed, a definite refusal can permit fallback, and a reserved steer whose
outcome is unknown cannot be automatically dispatched again.

Retrying a failed turn creates a uniquely linked attempt using current chat
choices. Retrying a network request retains the original identity and payload.
