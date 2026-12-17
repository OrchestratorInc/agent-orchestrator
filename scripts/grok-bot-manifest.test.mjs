import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const bot = new URL('../integrations/grok-bot/', import.meta.url);

test('every published Grok Bot skill matches its manifest hash, or no installed bot can update', () => {
  const { skills } = JSON.parse(readFileSync(new URL('manifest.json', bot), 'utf8'));
  assert.ok(skills.length > 0);
  for (const { id, path, sha256 } of skills) {
    assert.equal(path, `published/${id}/SKILL.md`);
    const actual = createHash('sha256').update(readFileSync(new URL(path, bot))).digest('hex');
    assert.equal(actual, sha256, `${path}: publish with make-manifest.py, never edit published/ by hand`);
  }
});
