import assert from 'node:assert/strict';
import test from 'node:test';
import { judge } from './audit-shipped-deps.mjs';

const advisory = (id, severity = 'high') => ({ url: `https://github.com/advisories/${id}`, severity, range: '<2', title: id });
const report = (...entries) => ({ vulnerabilities: Object.fromEntries(entries.map(entry => [entry.name, entry])) });

test('an unusable npm audit report fails instead of passing', () => {
  for (const bad of [{}, { error: { code: 'E503' } }, { error: {}, vulnerabilities: {} }]) {
    assert.throws(() => judge(bad, { dir: 'app', packages: {} }), /no vulnerability report/);
  }
});

test('blocks moderate and above, and only the named packages', () => {
  const found = report(
    { name: 'a', nodes: ['node_modules/a'], via: [advisory('GHSA-1', 'moderate'), advisory('GHSA-2', 'low'), 'b'] },
    { name: 'electron', nodes: ['node_modules/electron'], via: [advisory('GHSA-3')] },
  );
  assert.deepEqual(judge(found, { dir: 'app', packages: {} }).blocking.map(item => item.id), ['GHSA-1', 'GHSA-3']);
  assert.deepEqual(judge(found, { dir: 'app', packages: {}, only: ['electron'] }).blocking.map(item => item.id), ['GHSA-3']);
});

test('an accepted advisory covers one advisory in one installed copy', () => {
  const accepted = [{ dir: 'app', packages: {}, id: 'GHSA-1', node: 'node_modules/p/node_modules/a', reason: 'no fix' }];
  const found = report({ name: 'a', nodes: ['node_modules/a', 'node_modules/p/node_modules/a'], via: [advisory('GHSA-1'), advisory('GHSA-2')] });
  const { blocking, waived } = judge(found, { dir: 'app', packages: {}, accepted });
  assert.deepEqual(waived.map(item => `${item.id} ${item.node}`), ['GHSA-1 node_modules/p/node_modules/a']);
  assert.deepEqual(blocking.map(item => `${item.id} ${item.node}`), ['GHSA-1 node_modules/a', 'GHSA-2 node_modules/a', 'GHSA-2 node_modules/p/node_modules/a']);
  assert.equal(judge(found, { dir: 'other', packages: {}, accepted }).waived.length, 0);
});

test('an advisory blocks only the copies in its range, and any copy it cannot place', () => {
  const nodes = ['node_modules/a', 'node_modules/p/node_modules/a', 'node_modules/q/node_modules/a'];
  const packages = { [nodes[0]]: { version: '2.1.0' }, [nodes[1]]: { version: '1.9.0' } };
  const blocked = range => judge(report({ name: 'a', nodes, via: [{ ...advisory('GHSA-1'), range }] }), { dir: 'app', packages }).blocking.map(item => item.node);
  assert.deepEqual(blocked('<2'), [nodes[1], nodes[2]]);
  assert.deepEqual(blocked('unreadable'), nodes);
});
