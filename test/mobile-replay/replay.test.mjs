import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./replay.mjs', import.meta.url));
const profile = JSON.parse(readFileSync(new URL('./example.json', import.meta.url), 'utf8'));

test('the replay CLI rejects free text without leaking it to either output stream', () => {
  const marker = 'synthetic-only-marker';
  const inputs = [
    { ...profile, payload: marker },
    { ...profile, seed: marker },
    { ...profile, workers: { ...profile.workers, id: marker } },
    { ...profile, history: { ...profile.history, long: marker } },
    { ...profile, cadence: [{ everyMs: 250, ticks: 1, label: marker }] },
  ];
  for (const input of [...inputs.map(value => JSON.stringify(value)), marker]) {
    const result = spawnSync(process.execPath, [cli], { input, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Invalid synthetic replay profile\n');
  }
});
