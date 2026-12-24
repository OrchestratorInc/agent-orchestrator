# State machines

[inventory.md](inventory.md) lists the daemon's implicit state machines, ranked by
risk. [specs/](specs/) holds TLA+ models of the four riskiest ones, checked with TLC.

| Model                     | What it covers                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `ReportDelivery.tla`      | Worker reports reaching an orchestrator, by the delivery loop or with a user message |
| `ChatTurnDispatch.tla`    | A Chat message from the queue to the provider                                        |
| `InterfaceTransition.tla` | Switching a session away from Chat, cancelling, and switching again                  |
| `SessionTransfer.tla`     | Moving a session to another computer                                                 |

Each model covers daemon crashes, repeated delivery and concurrent callers. The header
of each file names the functions it follows.

## Running TLC

You need Java 11 or later and `tla2tools.jar`. The results below used release v1.7.4
(SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`):

```bash
curl -fLo /tmp/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
cd docs/state-machines/specs
java -XX:+UseParallelGC -cp /tmp/tla2tools.jar tlc2.TLC -workers auto \
  -metadir "$(mktemp -d)" -config SessionTransfer.cfg SessionTransfer.tla
```

A configuration is named after its model, with a suffix for a variant. CI does not run
TLC. Run it when you change code that a model follows, and update the model with it.

## Results

These must report no error. They model the code with every bug below fixed.

| Configuration                 | Distinct states | Time on 4 cores |
| ----------------------------- | --------------- | --------------- |
| `ReportDelivery.cfg`          | 358,842         | 85 s            |
| `ReportDelivery_StableText.cfg` | 358,842       | 85 s            |
| `ChatTurnDispatch.cfg`        | 5,886           | seconds         |
| `ChatTurnDispatch_Persistent.cfg` | 7,464       | seconds         |
| `ChatTurnDispatch_Deferred.cfg` | 2,979         | seconds         |
| `InterfaceTransition.cfg`     | 97,040          | seconds         |
| `SessionTransfer.cfg`         | 1,665           | seconds         |

These must report a violation. Each switches one fix off, which is how `main` behaved at
`3de35e8ca8`, with two exceptions: `InterfaceTransition_CancelWhileArming` switches off
half of a fix, and `ReportDelivery_JoinedBatch` shows what accepting a reworded retry
(`ReportDelivery_RewordedRetry`) would cause if a pause still cleared the batch id. Every
bug was reproduced with a Go test before it was called one. Each fix is its own pull
request:

- `ReportDelivery_CancelledRequest`: #12280.
- `ReportDelivery_RewordedRetry` and `ReportDelivery_JoinedBatch`: #12282.
- `ReportDelivery_RefusedTurn` and `ReportDelivery_ExpiredAfterLoss`: no fix yet.
- `ChatTurnDispatch_*`: #12281, in `main`.
- `InterfaceTransition_*`: #12289.
- `SessionTransfer_RepeatedPrepare`: #12283.

| Configuration                            | Violated                      | What happens                                                                             |
| ---------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------- |
| `ReportDelivery_CancelledRequest.cfg`    | `ClaimHasOwner`               | A user's request ends while it carries reports; they stay claimed until a restart        |
| `ReportDelivery_RewordedRetry.cfg`       | `FailedWasNotHeard`           | A retried wake has new text, so Chat refuses it and a report it already holds is failed   |
| `ReportDelivery_RefusedTurn.cfg`         | `AcknowledgedWasHeard`        | The provider refuses a wake; the retry finds the failed turn and counts as delivered     |
| `ReportDelivery_JoinedBatch.cfg`         | `AcknowledgedWasHeard`        | A wake arrives but its acknowledgement is lost; a pause lets a newer report join its batch, and the retry marks that one delivered too |
| `ReportDelivery_ExpiredAfterLoss.cfg`    | `FailedWasNotHeard`           | An acknowledgement is lost; a day later Chat refuses the retry and the report is failed though it arrived |
| `ChatTurnDispatch_CancelledRequest.cfg`  | `QueuedHasTrigger`            | The request ends before the turn is marked; the message stays queued                     |
| `ChatTurnDispatch_CancelledBind.cfg`     | `RunningHasOwner`             | The request ends before the provider's turn id is saved; the turn stays running and the reply lands on a second one |
| `ChatTurnDispatch_DeferredCancelledRequest.cfg` | `QueuedHasTrigger`     | The same with a deferred driver; the message stays queued                                |
| `InterfaceTransition_LateAbort.cfg`      | `NoAcceptedWorkKilled`        | A cancelled switch reopens Chat during the next one; a message accepted then is lost     |
| `InterfaceTransition_RefusedSwitch.cfg`  | `NotRefusedByCancelledSwitch` | A new switch fails because the cancelled one still fences Chat                           |
| `InterfaceTransition_CancelWhileArming.cfg` | `NoAcceptedWorkKilled`     | The next switch waits, but cannot see a cancelled one that is still arming; same loss    |
| `SessionTransfer_RepeatedPrepare.cfg`    | `NeverLiveOnBothHosts`        | A move repeated with its id fails to prepare and resumes here while it runs there        |

## Limits

- The models are small: three reports, messages or switches, and one to three crashes.
  A clean run is evidence, not proof.
- Only `ReportDelivery` and `InterfaceTransition` check that work eventually settles.
  The others check safety.
- `ReportDelivery` lets any refused attempt be the one after 24 hours, instead of
  modelling time. A provider error or a terminal that did not confirm the
  prompt counts as a refusal, although the agent may have taken the message. So it
  cannot show such a report being failed although it was heard.
- `ReportDelivery` names a batch after its first report, so it does not check that
  random batch ids stay unique.
- `AcknowledgedWasHeard` covers only reports that a delivery claimed. AO also
  acknowledges some pending reports without sending them, such as a checkpoint that a
  newer one replaced; that filtering is not modelled, and neither are repeat counts.
- `ReportDelivery` does not model a user cancelling a queued wake. Nothing in it checks
  that a report is heard only once.
