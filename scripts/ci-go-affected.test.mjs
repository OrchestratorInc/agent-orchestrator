import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  ALWAYS_RUN_CORE_PACKAGES,
  buildGoGraph,
  DEDICATED_STORAGE_PACKAGES,
  extractModuleImports,
  GO_MODULE,
  pickGoTargets,
} from './ci-go-affected.mjs';

const BACKEND_ROOT = fileURLToPath(new URL('../backend', import.meta.url));
const repoGraph = buildGoGraph(BACKEND_ROOT);

test('extractModuleImports handles single, grouped, aliased, semicolon, and commented imports', () => {
  const src = `
// comment import "${GO_MODULE}/internal/ignored1"
package foo;
/* block
   import "${GO_MODULE}/internal/ignored2"
*/
import "${GO_MODULE}/internal/single"; import "${GO_MODULE}/internal/semi"
import (
  "fmt";
  alias "${GO_MODULE}/internal/aliased"
  _ "${GO_MODULE}/internal/blank"
  . \`${GO_MODULE}/internal/dot\`
  // "${GO_MODULE}/internal/ignored3"
)
func bar() { _ = "${GO_MODULE}/internal/infunc" }
`;
  assert.deepEqual(
    [...extractModuleImports(src)].sort(),
    [
      `${GO_MODULE}/internal/aliased`,
      `${GO_MODULE}/internal/blank`,
      `${GO_MODULE}/internal/dot`,
      `${GO_MODULE}/internal/semi`,
      `${GO_MODULE}/internal/single`,
    ],
  );
});

test('buildGoGraph discovers repo packages and reverse prod/test edges', () => {
  assert.ok(repoGraph.packages.size > 100);
  for (const rel of DEDICATED_STORAGE_PACKAGES) {
    assert.ok(repoGraph.packages.has(`${GO_MODULE}/${rel.slice(2)}`), `missing ${rel}`);
  }
  assert.ok(repoGraph.revProd.get(`${GO_MODULE}/internal/cli`)?.has(`${GO_MODULE}/pkg/aocli`));
  assert.ok(repoGraph.revProd.get(`${GO_MODULE}/pkg/aocli`)?.has(`${GO_MODULE}/cmd/ao`));
  assert.ok(repoGraph.revProd.get(`${GO_MODULE}/internal/domain`)?.has(`${GO_MODULE}/internal/httpd/controllers`));
});

test('test-only edit stays local and skips storage-race when outside dedicated packages', () => {
  const pick = pickGoTargets({
    full: false,
    lanes: ['go'],
    files: [{ filename: 'backend/internal/cli/status_test.go' }],
    graph: repoGraph,
  });
  assert.equal(pick.corePackages, './internal/cli');
  assert.deepEqual(pick.coreShards, [0]);
  assert.equal(pick.storagePackages, '');
});

test('prod edit propagates transitively, triggers ./e2e via cmd/ao, and includes repo-wide audit packages', () => {
  const pick = pickGoTargets({
    full: false,
    lanes: ['go'],
    files: [{ filename: 'backend/internal/cli/status.go' }],
    graph: repoGraph,
  });
  const core = pick.corePackages.split(' ');
  assert.ok(core.includes('./internal/cli'));
  assert.ok(core.includes('./cmd/ao'));
  assert.ok(core.includes('./e2e'));
  for (const audit of ALWAYS_RUN_CORE_PACKAGES) {
    assert.ok(core.includes(audit), `missing audit package ${audit}`);
  }
  assert.deepEqual(pick.coreShards, [0]);
  assert.equal(pick.storagePackages, '');
});

test('backend root non-Go files (sqlc.yaml) and deleted Go packages fail open to full Go targets', () => {
  for (const file of [
    { filename: 'backend/sqlc.yaml' },
    { status: 'removed', filename: 'backend/internal/deletedpkg/foo.go' },
    { status: 'renamed', filename: 'backend/internal/cli/status.go', previous_filename: 'backend/internal/deletedpkg/old.go' },
  ]) {
    const pick = pickGoTargets({
      full: false,
      lanes: ['go'],
      files: [file],
      graph: repoGraph,
    });
    assert.equal(pick.corePackages, 'all', JSON.stringify(file));
    assert.deepEqual(pick.coreShards, [0, 1, 2], JSON.stringify(file));
    assert.equal(pick.storagePackages, DEDICATED_STORAGE_PACKAGES.join(' '), JSON.stringify(file));
  }
});

test('test-only edit in a storage-race package runs only that storage package and skips backend-core', () => {
  const pick = pickGoTargets({
    full: false,
    lanes: ['go'],
    files: [{ filename: 'backend/internal/service/chat/service_test.go' }],
    graph: repoGraph,
  });
  assert.equal(pick.corePackages, '');
  assert.deepEqual(pick.coreShards, [0]);
  assert.equal(pick.storagePackages, './internal/service/chat');
});

test('go.mod and cross-boundary contract edits fail open to full Go targets', () => {
  for (const filename of ['backend/go.mod', 'contracts/session-start-interface.json', 'frontend/src/api/schema.ts']) {
    const pick = pickGoTargets({
      full: false,
      lanes: ['go'],
      files: [{ filename }],
      graph: repoGraph,
    });
    assert.equal(pick.corePackages, 'all', filename);
    assert.deepEqual(pick.coreShards, [0, 1, 2], filename);
    assert.equal(pick.storagePackages, DEDICATED_STORAGE_PACKAGES.join(' '), filename);
  }
});

test('full runs always execute all backend-core shards and all storage-race packages', () => {
  const pick = pickGoTargets({
    full: true,
    lanes: ['go'],
    files: [{ filename: 'backend/internal/cli/status_test.go' }],
    graph: repoGraph,
  });
  assert.equal(pick.corePackages, 'all');
  assert.deepEqual(pick.coreShards, [0, 1, 2]);
  assert.equal(pick.storagePackages, DEDICATED_STORAGE_PACKAGES.join(' '));
});
