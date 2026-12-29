# Mobile chat recovery soak

Run this opt-in check from the repository root with Node 24. Install the pinned mobile dependencies once with `(cd packages/mobile && npm ci)`. The runs themselves work offline.

```sh
cd packages/mobile
./node_modules/.bin/tsgo --noEmit -p ../../test/mobile-soak/tsconfig.json
./node_modules/.bin/vitest run --config ../../test/mobile-soak/vitest.config.mts
```

To prove the check can fail, run this from the same directory.

```sh
SOAK_CONTROL=drop-sync ./node_modules/.bin/vitest run --config ../../test/mobile-soak/vitest.config.mts
```

The control withholds the first steady recovery frame. Expect a nonzero exit on cycle 4, one stale row, `recoveryMs: null` and clean teardown. A socket reopening alone cannot pass the check.

## What runs

The React test renderer mounts the mobile conversation hook, live reply reader and event transport. In-memory reads, event bytes and storage replace the native boundaries. No server, credentials or device are needed. The test drives foreground state and verified connection inputs directly and switches keyed chat screens. OS suspension, navigation animations, disk saves and painted pixels are outside its scope.

Three warmup cycles precede twelve steady cycles by default. Set `SOAK_STEADY_CYCLES` to an integer from 1 to 60 for a shorter check or a longer drift measurement. Each cycle backgrounds the chat, resumes with new data, then switches through three other chats and back at 10 ms intervals. Three delayed pages of roughly 384 KiB each overlap the return read. A reply grows over 320 pushed updates at 50 ms intervals. The stream breaks before the final update. The client must reconnect within two virtual seconds at the expected cursor and show the final row when the sync arrives.

After the last cycle, the test unmounts during a pending read and reconnect delay. It checks that no new read or stream starts, waits past listener grace and verifies the registry, timers and operations drain. The Vitest timeout is 45 seconds.

## Reading the JSON output

- Each sample includes the phase and cycle. `recoveryMs` measures virtual time from disconnect through the first correct sync, with reconnect sampled every 50 ms. An unresolved recovery has no latency value.
- `activeSubscriptions` counts chat subscriptions. `openStreams` counts event streams. `pendingOperations` and `peakPending` count outstanding synthetic page reads. Timers are counted separately.
- `duplicateRows` counts repeated IDs. `staleRows` counts missing, extra or mismatched rows in order, including the text read by the live reply. Checkpoints cover background, resume, return, stream progress and settled recovery.
- `settledHeapBytes` samples Node heap usage after explicit GC, one second beyond listener grace. `steadyHeapGrowthBytes` is the last minus the first comparable steady sample. It is null with fewer than two samples or without GC. It includes the test runtime. Repeat in fresh processes before interpreting drift. Native memory and wall-clock latency require separate device measurements.
