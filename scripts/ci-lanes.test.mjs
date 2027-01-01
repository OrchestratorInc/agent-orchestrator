import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import test from 'node:test';

import { DEDICATED_STORAGE_PACKAGES } from './ci-go-affected.mjs';
import { LANES, OUTSIDE_FRONTEND_TEST_FILES, TESTED_BASES, outputs, pickLanes } from './ci-lanes.mjs';

const pr = (paths, extra = {}) => ({
  event: 'pull_request',
  files: paths.map(path => (typeof path === 'string' ? { status: 'modified', filename: path } : path)),
  ...extra,
});
const everyLane = Object.keys(LANES).filter(lane => lane !== 'mac-native');
const fullGo = { goCore: 'all', goCoreShards: [0, 1, 2], goStorage: DEDICATED_STORAGE_PACKAGES.join(' ') };
const emptyGo = { goCore: '', goCoreShards: [0], goStorage: '' };

test('docs reference sources trigger validation and main deploy', () => {
  const deploy = readFileSync(new URL('../.github/workflows/deploy-docs.yml', import.meta.url), 'utf8');
  const patterns = [...deploy.matchAll(/^      - "([^"]+)"$/gm)].map(match => match[1]);
  for (const path of [
    'backend/cmd/docsref/main.go',
    'backend/internal/cli/task.go',
    'backend/internal/skillassets/using-ao/SKILL.md',
    'backend/internal/adapters/agent/registry/registry.go',
    'backend/internal/adapters/agent/codewhale/codewhale.go',
    'backend/internal/adapters/chatdriver/registry/registry.go',
    'backend/internal/adapters/reviewer/registry.go',
    'backend/internal/adapters/registry.go',
    'backend/internal/domain/harness.go',
    'backend/internal/domain/reviewerharness.go',
    'backend/go.mod', 'backend/go.sum',
  ]) {
    assert.ok(pickLanes(pr([path])).lanes.includes('docs'), `docs lane misses ${path}`);
    assert.ok(patterns.some(pattern => matchesGlob(path, pattern)), `deploy misses ${path}`);
  }
  assert.ok(!pickLanes(pr(['backend/internal/service/project.go'])).lanes.includes('docs'));
});

test('a push to main runs every lane in full', () => {
  assert.deepEqual(pickLanes({ event: 'push' }), { lanes: Object.keys(LANES), full: true, macos: true, vitest: 'all', ...fullGo });
});

test('drafts and stacked PRs run no lanes, even with ci:full', () => {
  const none = { lanes: [], full: false, macos: false, vitest: '', ...emptyGo };
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { draft: true, labels: ['ci:full'] })), none);
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { base: 'feat/parent' })), none);
});

test('a PR into stable runs every lane in full, whatever it changes', () => {
  const full = { lanes: Object.keys(LANES), full: true, macos: true, vitest: 'all', ...fullGo };
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { base: 'stable' })), full);
  assert.deepEqual(pickLanes(pr(['README.md'], { base: 'stable' })), full);
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { base: 'stable', fork: true })), full);
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { base: 'stable', draft: true })).lanes, []);
});

test('CI retarget re-runs a PR that moves to any tested base', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci-retarget.yml', import.meta.url), 'utf8');
  assert.deepEqual(TESTED_BASES, ['main', 'stable']);
  assert.ok(workflow.includes(`contains(fromJSON('${JSON.stringify(TESTED_BASES)}'), github.base_ref)`));
});

test('a docs-only PR runs no lanes', () => {
  assert.deepEqual(pickLanes(pr(['README.md', 'docs/ci.md', 'AGENTS.md'])).lanes, []);
});

test('a doc a frontend test reads runs that test, not the whole suite', () => {
  const pick = pickLanes(pr(['docs/telemetry.md']));
  assert.deepEqual(pick.lanes, ['frontend']);
  assert.equal(pick.vitest, 'src/renderer/lib/ui-usage-registry.test.ts');
});

test('a mapped doc does not narrow other frontend-lane changes', () => {
  const target = 'src/renderer/lib/ui-usage-registry.test.ts';
  assert.equal(pickLanes(pr(['docs/telemetry.md', 'packages/cloud-client/a.ts'])).vitest, 'all');
  assert.equal(pickLanes(pr(['docs/telemetry.md', { status: 'removed', filename: 'frontend/src/a.ts' }])).vitest, 'all');
  assert.equal(pickLanes(pr(['docs/telemetry.md', 'backend/a.go'])).vitest, target);
  assert.equal(pickLanes(pr(['docs/telemetry.md', 'frontend/src/a.ts'])).vitest, `${target} src/a.ts`);
  assert.equal(pickLanes(pr([{ status: 'removed', filename: 'docs/telemetry.md' }])).vitest, target);
  assert.equal(pickLanes(pr([{ status: 'renamed', filename: 'docs/x.md', previous_filename: 'docs/telemetry.md' }, 'frontend/src/a.ts'])).vitest, `${target} src/a.ts`);
});

test('drafts and stacked PRs from forks', () => {
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { draft: true, base: 'feat/parent', fork: true })).lanes, []);
  assert.throws(() => pickLanes(pr(['backend/a.go'], { base: 'feat/parent', fork: true })), /target main and push again/);
  assert.deepEqual(pickLanes(pr(['backend/a.go'], { fork: true })).lanes, ['go', 'cli-e2e']);
});

test('a renderer change runs the frontend lane, with related vitest files and the Electron boundary', () => {
  const pick = pickLanes(pr(['frontend/src/renderer/a.ts', 'frontend/src/renderer/a.test.ts']));
  assert.deepEqual(pick.lanes, ['frontend', 'boundary']);
  assert.equal(pick.vitest, 'src/renderer/a.ts src/renderer/a.test.ts');
  assert.equal(pick.macos, false);
});

test('an httpd change runs Go, CLI E2E and the Electron boundary', () => {
  assert.deepEqual(pickLanes(pr(['backend/internal/httpd/server.go'])).lanes, ['go', 'cli-e2e', 'boundary']);
});

test('files backend tests and Go CI read from outside backend/ run the Go lane', () => {
  assert.deepEqual(pickLanes(pr(['contracts/session-start-interface.json'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['go.work'])).lanes, ['go']);
  assert.deepEqual(pickLanes(pr(['.github/scripts/go-test-parallel.sh'])).lanes, ['go', 'config']);
  assert.ok(pickLanes(pr(['frontend/scripts/prepare-cloudflared.mjs'])).lanes.includes('go'));
  assert.ok(pickLanes(pr(['frontend/src/renderer/components/projectbots/orchestrator-objectives.ts'])).lanes.includes('go'));
});

test('a Grok Bot change runs this check: every published skill matches its manifest hash, or no installed bot can update', () => {
  assert.ok(pickLanes(pr(['integrations/grok-bot/manifest.json'])).lanes.includes('config'));
  const bot = new URL('../integrations/grok-bot/', import.meta.url);
  const { skills } = JSON.parse(readFileSync(new URL('manifest.json', bot), 'utf8'));
  assert.ok(skills.length > 0);
  for (const { id, path, sha256 } of skills) {
    assert.equal(path, `published/${id}/SKILL.md`);
    const actual = createHash('sha256').update(readFileSync(new URL(path, bot))).digest('hex');
    assert.equal(actual, sha256, `${path}: publish with make-manifest.py, never edit published/ by hand`);
  }
});

test('packages/shared reaches the frontend and mobile, with all vitest files', () => {
  const pick = pickLanes(pr(['packages/shared/theme/palette.ts']));
  assert.deepEqual(pick.lanes, ['frontend', 'boundary', 'mobile']);
  assert.equal(pick.vitest, 'all');
});

test('the apps\' notification kinds reach the daemon\'s parity test', () => {
  assert.ok(pickLanes(pr(['packages/shared/notifications/kinds.ts'])).lanes.includes('go'));
  assert.ok(!pickLanes(pr(['packages/shared/theme/palette.ts'])).lanes.includes('go'));
});

test('the desktop harness marks, the daemon harness list and its base page style reach the mobile parity tests', () => {
  assert.ok(pickLanes(pr(['frontend/src/renderer/assets/agents/codex.svg'])).lanes.includes('mobile'));
  assert.ok(pickLanes(pr(['frontend/src/renderer/components/AgentAvatar.tsx'])).lanes.includes('mobile'));
  assert.ok(pickLanes(pr(['backend/internal/domain/harness.go'])).lanes.includes('mobile'));
  assert.ok(pickLanes(pr(['backend/internal/renderpage/renderpage.go'])).lanes.includes('mobile'));
  assert.ok(!pickLanes(pr(['frontend/src/renderer/components/AgentAvatarStack.tsx'])).lanes.includes('mobile'));
  assert.ok(!pickLanes(pr(['backend/internal/domain/session.go'])).lanes.includes('mobile'));
});

test('the renderer typechecks against cloud-client types', () => {
  assert.deepEqual(pickLanes(pr(['packages/cloud-client/src/types.ts'])).lanes, ['frontend', 'boundary', 'cloud']);
  assert.deepEqual(pickLanes(pr(['contracts/cloud/openapi.yaml'])).lanes, ['cloud']);
});

test('a workflow edit runs every lane except native macOS', () => {
  const pick = pickLanes(pr(['.github/workflows/ci.yml']));
  assert.deepEqual(pick.lanes, everyLane);
  assert.equal(pick.vitest, 'all');
  assert.equal(pick.macos, false);
});

test('labels select native coverage', () => {
  assert.deepEqual(pickLanes(pr(['frontend/src/main/a.ts'], { labels: ['ci:macos'] })).lanes, ['frontend', 'boundary', 'mac-native']);
  const full = pickLanes(pr(['README.md'], { labels: ['ci:full'] }));
  assert.deepEqual(full.lanes, Object.keys(LANES));
  assert.equal(full.full, true);
});

test('native helper paths start the macOS jobs without a label', () => {
  const pick = pickLanes(pr(['frontend/native/wake-helper/WakePolicy.swift']));
  assert.deepEqual(pick.lanes, ['mac-native']);
  assert.equal(pick.macos, true);
  assert.ok(pickLanes(pr(['frontend/assets/dmg/background.png'])).lanes.includes('mac-native'));
});

test('a rename counts its old path', () => {
  assert.deepEqual(pickLanes(pr([{ status: 'renamed', filename: 'docs/a.go', previous_filename: 'backend/a.go' }])).lanes, ['go', 'cli-e2e']);
});

test('a truncated file list runs every lane', () => {
  const files = Array.from({ length: 3000 }, (_, i) => `docs/${i}.md`);
  assert.deepEqual(pickLanes(pr(files)).lanes, everyLane);
});

test('vitest runs all files when related selection cannot be trusted', () => {
  assert.equal(pickLanes(pr(['frontend/src/renderer/test/setup.ts'])).vitest, 'all');
  assert.equal(pickLanes(pr(['frontend/package.json'])).vitest, 'all');
  assert.equal(pickLanes(pr(['frontend/src/renderer/my file.ts'])).vitest, 'all');
  assert.equal(pickLanes(pr([{ status: 'removed', filename: 'frontend/src/renderer/a.ts' }])).vitest, 'all');
});

test('outputs are one GitHub output line each', () => {
  const text = outputs(pickLanes(pr(['frontend/src/docs/content/a.mdx'])));
  assert.equal(text, 'lanes=["docs"]\nfrontend=true\nfull=false\nvitest=\ngo_core=\ngo_core_shards=[0]\ngo_storage=[]\n');
});

test('every lane is used by a workflow', () => {
  const workflows = ['ci.yml', 'frontend.yml'].map(name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')).join('\n');
  for (const lane of Object.keys(LANES)) {
    assert.ok(workflows.includes(`'${lane}')`), `no workflow job runs lane ${lane}`);
  }
});

test('every file a frontend test reads exists and runs the frontend lane', () => {
  for (const [source, testFile] of Object.entries(OUTSIDE_FRONTEND_TEST_FILES)) {
    assert.doesNotThrow(() => readFileSync(new URL(`../${source}`, import.meta.url)), `missing ${source}`);
    assert.doesNotThrow(() => readFileSync(new URL(`../frontend/${testFile}`, import.meta.url)), `missing frontend/${testFile}`);
    assert.ok(pickLanes(pr([source])).lanes.includes('frontend'), `${source} does not run the frontend lane`);
  }
});

test('CI workflows avoid PR cache writes and split Go mod cache from per-job build caches', () => {
  const goAction = readFileSync(new URL('../.github/actions/setup-go-cached/action.yml', import.meta.url), 'utf8');
  assert.match(goAction, /key: go-mod-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('backend\/go\.sum'\) \}\}/);
  assert.match(goAction, /run: go mod download/);
  assert.match(goAction, /key: go-build-\$\{\{ inputs\.name \}\}-\$\{\{ runner\.os \}\}-/);
  assert.doesNotMatch(goAction, /~\/\.cache\/go-build\n\s+~\/go\/pkg\/mod/);

  for (const name of ['ci.yml', 'frontend.yml', 'go.yml', 'mobile.yml']) {
    const text = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /^\s+cache:\s*npm$/m, `${name} should use main-only npm cache saves`);
  }
  const fe = readFileSync(new URL('../.github/workflows/frontend.yml', import.meta.url), 'utf8');
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const unifiedKey = "npm-frontend-${{ runner.os }}-${{ runner.arch }}-node24-${{ hashFiles('frontend/package-lock.json', 'packages/product-ui/package-lock.json') }}";
  assert.ok(fe.includes(unifiedKey));
  assert.ok(ci.includes(unifiedKey));
});

test('every always-run vitest file exists', () => {
  const list = readFileSync(new URL('../frontend/scripts/ci-vitest-always-run.txt', import.meta.url), 'utf8').split('\n').filter(Boolean);
  assert.ok(list.length > 0);
  for (const path of list) {
    assert.doesNotThrow(() => readFileSync(new URL(`../frontend/${path}`, import.meta.url)), `missing ${path}`);
  }
});
