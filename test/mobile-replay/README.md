# Offline mobile replay

Use Node 20 or later from the repository root. The fixture runs without dependencies, a device or a network. Keep it in an offline test harness with actions disconnected. Never feed in captured traffic, accounts, identifiers, logs or message text. Choose a public test seed and invented aggregate counts.

```sh
node test/mobile-replay/replay.mjs < test/mobile-replay/example.json > /tmp/board.json
node test/mobile-replay/replay.mjs < test/mobile-replay/example.json | cmp /tmp/board.json -
shasum -a 256 /tmp/board.json
node --test test/mobile-replay/replay.test.mjs
```

Record the SHA-256 of the compact JSON including its final LF, the generator revision, the app revision and the tested binary digest separately. Match platform, viewport, font scale, theme and gesture schedule. A matching fixture alone says nothing about frame delivery or pixels.

## Profile version 1

Only the numeric fields in [example.json](example.json) are accepted. Unknown fields and invalid values fail the whole run with a fixed error. There is no payload importer. A seed is a test parameter, never a hash of a person or device.

- Choose an integer seed from 0 to 65535 and 1 to 200 projects.
- `workers` gives exact initial counts of short, medium and long titles (16, 40 and 88 UTF-16 code units). Use 1 to 3000 workers in total.
- Optional `history` gives the same three counts for 32, 256 and 1024 unit messages, up to 3000 total. Messages alternate user and assistant, oldest first. Start with `history.slice(-60)` and prepend older pages of 60.
- `cadence` lists up to 32 ordered phases. Each has an integer interval of 1 to 60000 ms and a positive integer tick count. The total limit is 1000 ticks. An empty array keeps the initial board still.

## Matched Workers → Projects → Workers example

```js
import { readFileSync } from 'node:fs';
import { replay, frames } from './test/mobile-replay/replay.mjs';

const profile = JSON.parse(readFileSync('test/mobile-replay/example.json', 'utf8'));
const { projects, workers, history, events } = replay(profile);
for (const { atMs, workers: rows } of frames(profile)) {
  console.log(atMs, rows.length);
}
```

The example has projects P0–P11, workers W0000–W0319 and messages C0000–C0599. In both builds, start with the initial board and no events. Scroll until W0040 is the first visible worker. Switch to Projects, verify the project rows actually appear, return and compare the anchor and offset. Repeat separately with events starting at the same gesture landmark.

The generator yields the initial board at zero, then a new array at each logical deadline. Drive it with a test clock. Each event contains `atMs`, `kind` and the complete synthetic `worker`. Every four events append an older worker, prepend a newer one, promote the appended worker by timestamp, then toggle W0000's unread flag. Unchanged rows retain their references. Pass the rows through the mobile board's normal grouping and ordering. The generator leaves promoted rows in their source slots.

With the example profile, W4000 arrives last at 250 ms, W5000 leads at 500 ms, W4000 leads sorted Recent at 750 ms, and W0000 becomes read at 1000 ms. After 40 events at 10000 ms there are 340 workers. Assess the held reading position separately from the fresh order shown at the top.
