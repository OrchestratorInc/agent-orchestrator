import assert from 'node:assert/strict';
import test from 'node:test';

import {
  THRESHOLDS,
  analyzeTestDelta,
  classifyTestFile,
  countPatchTestCases,
  formatNotice,
  formatSummary,
} from './ci-test-delta.mjs';

test('classifyTestFile maps repo test paths to suites and ignores production code', () => {
  assert.equal(classifyTestFile('backend/internal/service/chat/prewarm_test.go'), 'go');
  assert.equal(classifyTestFile('backend/e2e/chat_lifecycle_test.go'), 'go-e2e');
  assert.equal(classifyTestFile('backend/internal/cli/e2e_test.go'), 'go-e2e');
  assert.equal(classifyTestFile('frontend/src/renderer/lib/hosts.test.ts'), 'vitest');
  assert.equal(classifyTestFile('frontend/scripts/build-wake-helper.node-test.mjs'), 'node');
  assert.equal(classifyTestFile('frontend/e2e/smoke-t0.spec.ts'), 'playwright');
  assert.equal(classifyTestFile('test/e2e-pod/real-app.spec.ts'), 'playwright');
  assert.equal(classifyTestFile('packages/mobile/lib/chat/foo.test.ts'), 'mobile');
  assert.equal(classifyTestFile('scripts/ci-test-delta.test.mjs'), 'other');
  assert.equal(classifyTestFile('.github/scripts/pr-review-leaderboard.test.mjs'), 'other');
  assert.equal(classifyTestFile('backend/internal/service/chat/service.go'), null);
  assert.equal(classifyTestFile('frontend/src/renderer/App.tsx'), null);
});

test('countPatchTestCases counts net Go and JS/TS test cases while ignoring comments', () => {
  const goPatch = [
    '+++ b/backend/internal/cli/foo_test.go',
    '+func TestAlpha(t *testing.T) {',
    '+  // func TestCommentedOut(t *testing.T) {',
    '+  t.Run("sub1", func(t *testing.T) {})',
    '-func TestOld(t *testing.T) {',
  ].join('\n');
  assert.deepEqual(countPatchTestCases('backend/internal/cli/foo_test.go', goPatch), { added: 2, deleted: 1 });

  const tsPatch = [
    '+++ b/frontend/src/renderer/lib/a.test.ts',
    '+  it("handles edge", () => {});',
    '+  test.each([1, 2])("case %i", () => {});',
    '+  // it("ignored comment", () => {});',
    '-  it("old case", () => {});',
  ].join('\n');
  assert.deepEqual(countPatchTestCases('frontend/src/renderer/lib/a.test.ts', tsPatch), { added: 2, deleted: 1 });
});

test('analyzeTestDelta flags new files, net case threshold, and net line threshold', () => {
  const newVitest = analyzeTestDelta([
    {
      filename: 'frontend/src/renderer/components/Foo.test.tsx',
      status: 'added',
      additions: 40,
      deletions: 0,
      patch: '+it("renders", () => {});',
    },
  ]);
  assert.equal(newVitest.flagged, true);
  assert.equal(newVitest.newFiles.length, 1);
  assert.equal(newVitest.newHighCostFiles.length, 1);
  assert.match(formatNotice(newVitest), /per-file boot cost/);

  const newNodeTest = analyzeTestDelta([
    {
      filename: 'frontend/scripts/build-wake-helper.node-test.mjs',
      status: 'added',
      additions: 20,
      deletions: 0,
      patch: '+test("builds", () => {});',
    },
  ]);
  assert.equal(newNodeTest.newHighCostFiles.length, 0);
  assert.doesNotMatch(formatNotice(newNodeTest), /per-file boot cost/);

  const bigTableEdit = analyzeTestDelta([
    {
      filename: 'backend/internal/session_manager/manager_test.go',
      status: 'modified',
      additions: THRESHOLDS.netLines + 10,
      deletions: 5,
      patch: Array.from({ length: THRESHOLDS.netCases }, (_, i) => `+func TestCase${i}(t *testing.T) {`).join('\n'),
    },
  ]);
  assert.equal(bigTableEdit.flagged, true);
  assert.equal(bigTableEdit.reasons.length, 2);

  const smallDeletion = analyzeTestDelta([
    {
      filename: 'backend/internal/storage/sqlite/migrate_old_test.go',
      status: 'removed',
      additions: 0,
      deletions: 80,
      patch: '-func TestOld(t *testing.T) {',
    },
  ]);
  assert.equal(smallDeletion.flagged, false);
  assert.equal(formatNotice(smallDeletion), '');
  assert.match(formatSummary(smallDeletion), /1 removed/);
});

test('formatSummary handles PRs with no test changes cleanly', () => {
  const report = analyzeTestDelta([{ filename: 'AGENTS.md', status: 'modified', additions: 10, deletions: 2 }]);
  assert.equal(report.totalTestFiles, 0);
  assert.equal(report.flagged, false);
  assert.match(formatSummary(report), /No test files changed/);
});
