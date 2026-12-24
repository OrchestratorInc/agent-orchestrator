import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildGoGraph, DEDICATED_STORAGE_PACKAGES, GO_MODULE } from './ci-go-affected.mjs';
import {
  GO_CORE_DEFAULT_WEIGHT,
  GO_CORE_WEIGHTS,
  listRendererSmokeSpecs,
  playwrightExactFileFilter,
  selectGoCoreShard,
  selectStorageOtherPackages,
  selectVitestShard,
} from '../.github/scripts/ci-shard.mjs';

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const go = readFileSync(new URL('../.github/workflows/go.yml', import.meta.url), 'utf8');
const frontend = readFileSync(new URL('../.github/workflows/frontend.yml', import.meta.url), 'utf8');
const vitestConfig = readFileSync(new URL('../frontend/vitest.config.ts', import.meta.url), 'utf8');
const BACKEND_ROOT = fileURLToPath(new URL('../backend', import.meta.url));
const FRONTEND_ROOT = fileURLToPath(new URL('../frontend', import.meta.url));
const SHARD_SCRIPT = fileURLToPath(new URL('../.github/scripts/ci-shard.mjs', import.meta.url));

function job(workflow, id) {
  const block = workflow.split(`\n  ${id}:\n`)[1];
  assert.ok(block, `missing job ${id}`);
  return block.split(/\n  [\w-]+:\n/)[0];
}

function runStep(block, name) {
  const rest = block.split(`      - name: ${name}\n`)[1];
  assert.ok(rest, `missing step ${name}`);
  const step = rest.split(/\n      - /)[0];
  const run = step.match(/^        run: (.*)$/m);
  assert.ok(run, `missing command for ${name}`);
  if (run[1] !== '|') return run[1];
  return step.slice(run.index + run[0].length + 1)
    .split('\n').map(line => line.replace(/^          /, '')).join('\n').trim();
}

function execute(t, script, inventory, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ao-ci-shards-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capture = join(dir, 'calls.jsonl');
  const githubOutput = join(dir, 'github-output.txt');
  writeFileSync(capture, '');
  writeFileSync(githubOutput, '');
  const fakeGo = join(dir, 'go');
  writeFileSync(fakeGo, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'list' && args[1] === '-m') {
  process.stdout.write('example/backend\\n');
} else if (args[0] === 'list' || args.includes('-list')) {
  process.stdout.write(process.env.INVENTORY);
} else {
  fs.appendFileSync(process.env.CAPTURE, JSON.stringify(args) + '\\n');
}
`);
  chmodSync(fakeGo, 0o755);
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd: BACKEND_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      CAPTURE: capture,
      INVENTORY: inventory,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: githubOutput,
      ...extraEnv,
    },
  });
  const calls = readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { result, calls, outputs: readFileSync(githubOutput, 'utf8') };
}

function assertRace(args) {
  assert.ok(args.includes('-race'));
  assert.ok(args.includes('-count=1'));
  assert.ok(args.includes('-timeout=10m'));
}

function assertExactPartition(shards, fullList, label) {
  const seen = new Set();
  for (let i = 0; i < shards.length; i++) {
    for (const item of shards[i]) {
      assert.ok(!seen.has(item), `${label}: duplicate item ${item} in shard ${i}`);
      seen.add(item);
    }
  }
  assert.deepEqual([...seen].sort(), [...fullList].sort(), `${label}: union mismatch`);
}

function listVitestFiles(frontendRoot) {
  const excludedTop = new Set(['node_modules', 'dist', 'dist-electron', 'e2e']);
  const found = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(frontendRoot, full).replaceAll('\\', '/');
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || excludedTop.has(rel) || rel === 'src/docs') continue;
        walk(full);
      } else if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.endsWith('.node-test.mjs')) {
        found.push(rel);
      }
    }
  };
  walk(frontendRoot);
  return found.sort();
}

const DEDICATED = ['example/backend/internal/storage/sqlite', 'example/backend/internal/service/chat', 'example/backend/internal/session_manager', 'example/backend/internal/storage/sqlite/store'];

test('three core shards execute every non-dedicated package exactly once', t => {
  const block = job(go, 'backend-core');
  assert.match(block, /shard: \$\{\{ fromJSON\(inputs\.core_shards\) \}\}/);
  const core = Array.from({ length: 7 }, (_, i) => `example/backend/internal/pkg${i}`);
  const script = `${runStep(block, 'Select shard packages')}\n${runStep(block, 'Test')}`;
  const shards = [];
  for (const shard of [0, 1, 2]) {
    const { result, calls } = execute(t, script, [...core, ...DEDICATED].join('\n') + '\n', {
      CORE_PACKAGES: 'all',
      SHARD: String(shard),
      SHARD_COUNT: '3',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls.length, 1);
    assertRace(calls[0]);
    shards.push(calls[0].filter(arg => arg.startsWith('example/')));
  }
  assertExactPartition(shards, core, 'backend-core synthetic');
});

test('duration-balanced backend-core shards cover the real Go module exactly once and beat round-robin', () => {
  const graph = buildGoGraph(BACKEND_ROOT);
  const dedicated = new Set(DEDICATED_STORAGE_PACKAGES.map(rel => `${GO_MODULE}/${rel.slice(2)}`));
  const corePackages = [...graph.packages].filter(pkg => !dedicated.has(pkg)).sort();
  assert.ok(corePackages.length > 100);

  const shards = [0, 1, 2].map(shard => selectGoCoreShard(corePackages, shard, 3, GO_MODULE));
  assertExactPartition(shards, corePackages, 'backend-core real module');

  const weightOf = pkg => {
    const rel = pkg === GO_MODULE ? '.' : `./${pkg.slice(GO_MODULE.length + 1)}`;
    return GO_CORE_WEIGHTS[rel] ?? GO_CORE_DEFAULT_WEIGHT;
  };
  const balancedMax = Math.max(...shards.map(s => s.reduce((acc, pkg) => acc + weightOf(pkg), 0)));
  const rrLoads = [0, 0, 0];
  corePackages.forEach((pkg, idx) => { rrLoads[idx % 3] += weightOf(pkg); });
  assert.ok(balancedMax < Math.max(...rrLoads), `expected LPT max ${balancedMax} < round-robin max ${Math.max(...rrLoads)}`);
});

test('affected core selection runs only requested packages and sets shellterm flag', t => {
  const block = job(go, 'backend-core');
  const core = [
    'example/backend/internal/cli',
    'example/backend/internal/foo/backend',
    'example/backend/internal/service/shellterm',
    'example/backend/internal/unrelated',
  ];
  const script = `${runStep(block, 'Select shard packages')}\n${runStep(block, 'Test')}`;
  const { result, calls, outputs } = execute(t, script, [...core, ...DEDICATED].join('\n') + '\n', {
    CORE_PACKAGES: './internal/cli ./internal/foo/backend ./internal/service/shellterm',
    SHARD: '0',
    SHARD_COUNT: '1',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.length, 1);
  assertRace(calls[0]);
  assert.deepEqual(calls[0].filter(arg => arg.startsWith('example/')).sort(), [
    'example/backend/internal/cli',
    'example/backend/internal/foo/backend',
    'example/backend/internal/service/shellterm',
  ]);
  assert.match(outputs, /has_shellterm=true/);
});

test('an empty core selection fails rather than falsely passes on full runs', t => {
  const block = job(go, 'backend-core');
  const script = runStep(block, 'Select shard packages');
  const { result, calls } = execute(t, script, '', {
    CORE_PACKAGES: 'all',
    SHARD: '0',
    SHARD_COUNT: '3',
  });
  assert.notEqual(result.status, 0);
  assert.equal(calls.length, 0);
});

test('storage jobs cover every non-empty subset of dedicated storage packages with no overlap', () => {
  const excluded = [...runStep(job(go, 'backend-core'), 'Select shard packages').matchAll(/-e '\/(internal\/[\w\/]+)\$'/g)].map(match => `./${match[1]}`);
  const defaultMatch = go.match(/storage_packages:\n(?:.*\n){0,4}        default: '([^']+)'/);
  assert.ok(defaultMatch, 'missing storage_packages default');
  const storageDefault = defaultMatch[1].split(/\s+/);
  assert.equal(excluded.length, 4);
  assert.deepEqual([...storageDefault].sort(), [...excluded].sort());
  assert.deepEqual([...DEDICATED_STORAGE_PACKAGES].sort(), [...excluded].sort());

  const sqliteJob = job(go, 'storage-sqlite');
  const chatJob = job(go, 'storage-chat');
  const sessionStoreJob = job(go, 'storage-session-store');

  assert.match(sqliteJob, /contains\(format\(' \{0\} ', inputs\.storage_packages\), ' \.\/internal\/storage\/sqlite '\)/);
  assert.match(sqliteJob, /comm -23/);
  assert.match(sqliteJob, /go-test-parallel\.sh 4 \.\/internal\/storage\/sqlite/);
  assert.match(chatJob, /contains\(format\(' \{0\} ', inputs\.storage_packages\), ' \.\/internal\/service\/chat '\)/);
  assert.match(chatJob, /go-test-parallel\.sh 4 \.\/internal\/service\/chat/);
  assert.match(sessionStoreJob, /ci-shard\.mjs storage-other "\$STORAGE_PACKAGES"/);
  assert.match(sessionStoreJob, /go-test-parallel\.sh 4 "\$\{remaining\[@\]\}"/);

  const shouldRunSessionStore = input =>
    input !== '' &&
    input !== './internal/storage/sqlite' &&
    input !== './internal/service/chat' &&
    input !== './internal/storage/sqlite ./internal/service/chat' &&
    input !== './internal/service/chat ./internal/storage/sqlite';

  const universe = [...DEDICATED_STORAGE_PACKAGES, './internal/storage/extra'];
  for (let mask = 1; mask < (1 << universe.length); mask++) {
    const subset = universe.filter((_, idx) => (mask & (1 << idx)) !== 0);
    const input = subset.join(' ');
    const padded = ` ${input} `;
    const ranShards = [];
    if (padded.includes(' ./internal/storage/sqlite ')) ranShards.push(['./internal/storage/sqlite']);
    if (padded.includes(' ./internal/service/chat ')) ranShards.push(['./internal/service/chat']);
    if (shouldRunSessionStore(input)) {
      const rem = selectStorageOtherPackages(input);
      assert.ok(rem.length > 0, `expected non-empty remaining for ${input}`);
      ranShards.push(rem);
    }
    assertExactPartition(ranShards, subset, `storage subset ${input}`);
  }
  assert.throws(() => selectStorageOtherPackages('./internal/storage/sqlite\t./internal/session_manager'), /single spaces/);
});

test('go-test-parallel.sh runs every test of every package exactly once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-go-parallel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capture = join(dir, 'runs.jsonl');
  writeFileSync(capture, '');
  const tests = { sqlite: [...Array.from({ length: 9 }, (_, i) => `TestCase${i}`), 'ExampleStore', 'FuzzDecode'], chat: ['TestOnly'] };
  const fakeTest = join(dir, 'fake-test');
  writeFileSync(fakeTest, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(process.argv[1], '.test');
const args = process.argv.slice(2);
if (args[0] === '-test.list') {
  process.stdout.write([...JSON.parse(process.env.TESTS)[name], 'BenchmarkIgnored'].join('\\n') + '\\n');
} else {
  fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ name, run: args[args.indexOf('-test.run') + 1] }) + '\\n');
}
`);
  writeFileSync(join(dir, 'go'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'list') {
  process.stdout.write(process.env.PKGDIR + '\\n');
} else {
  if (!args.includes('-race')) process.exit(2);
  const out = args[args.indexOf('-o') + 1];
  for (const pkg of args.filter(arg => arg.startsWith('./'))) {
    const bin = path.join(out, path.basename(pkg) + '.test');
    fs.copyFileSync(${JSON.stringify(fakeTest)}, bin);
    fs.chmodSync(bin, 0o755);
  }
}
`);
  chmodSync(join(dir, 'go'), 0o755);
  const script = fileURLToPath(new URL('../.github/scripts/go-test-parallel.sh', import.meta.url));
  const result = spawnSync('bash', [script, '3', './internal/storage/sqlite', './internal/service/chat'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CAPTURE: capture, PKGDIR: dir, TESTS: JSON.stringify(tests) },
  });
  assert.equal(result.status, 0, result.stderr);
  const runs = readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const [name, names] of Object.entries(tests)) {
    const patterns = runs.filter(run => run.name === name).map(run => new RegExp(run.run));
    for (const testName of [...names, 'BenchmarkIgnored']) {
      assert.equal(patterns.filter(pattern => pattern.test(testName)).length, testName.startsWith('Benchmark') ? 0 : 1, `${name} ${testName}`);
    }
  }
});

test('vitest shards cover every real frontend test file once with duration balancing and always-run inputs', () => {
  const block = job(frontend, 'vitest');
  assert.match(block, /fail-fast: false/);
  assert.match(block, /shard: \[1, 2, 3, 4\]/);
  const script = runStep(block, 'Run vitest shard');
  assert.match(script, /mapfile -t always < scripts\/ci-vitest-always-run\.txt/);
  assert.match(script, /^ *npx vitest run --shard=\$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}$/m);
  assert.match(script, /^ *npx vitest related --run --passWithNoTests --shard=\$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\} "\$\{related\[@\]\}" "\$\{always\[@\]\}"$/m);
  assert.match(block, /timeout-minutes: 30/);
  assert.match(block, /'\.github\/scripts\/ci-shard\.mjs'/);
  assert.match(vitestConfig, /selectVitestShard/);
  assert.match(vitestConfig, /sequencer: DurationBalancedSequencer/);

  const realFiles = listVitestFiles(FRONTEND_ROOT);
  assert.ok(realFiles.length > 500);
  const shards = [0, 1, 2, 3].map(idx => selectVitestShard(realFiles, idx, 4));
  assertExactPartition(shards, realFiles, 'vitest real files');

  const always = readFileSync(new URL('../frontend/scripts/ci-vitest-always-run.txt', import.meta.url), 'utf8')
    .split('\n').filter(Boolean);
  const alwaysShards = [0, 1, 2, 3].map(idx => selectVitestShard(always, idx, 4));
  assertExactPartition(alwaysShards, always, 'vitest always-run');
});

test('renderer-smoke shards cover every real Playwright spec once with static build and unique artifacts', () => {
  const block = job(frontend, 'renderer-smoke');
  assert.match(block, /fail-fast: false/);
  assert.match(block, /shard: \[1, 2\]/);
  const script = runStep(block, 'Run renderer smoke suite');
  assert.match(script, /node \.\.\/\.github\/scripts\/ci-shard\.mjs renderer-smoke \$\{\{ matrix\.shard \}\} \$\{\{ strategy\.job-total \}\}/);
  assert.match(script, /CI=true AO_SMOKE_BUILT=1 npm run test:e2e:renderer -- --workers=4 "\$\{specs\[@\]\}"/);
  assert.match(block, /name: renderer-smoke-shard-\$\{\{ matrix\.shard \}\}-results-attempt-\$\{\{ github\.run_attempt \}\}/);

  const realSpecs = listRendererSmokeSpecs(FRONTEND_ROOT);
  assert.ok(realSpecs.length >= 60);
  const shardFilters = [1, 2].map(shard => {
    const res = spawnSync(process.execPath, [SHARD_SCRIPT, 'renderer-smoke', String(shard), '2', FRONTEND_ROOT], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim().split('\n').filter(Boolean);
  });

  const absPaths = realSpecs.map(rel => `/workspace/frontend/${rel}`);
  const matchedPerShard = shardFilters.map(filters => {
    const regexes = filters.map(f => new RegExp(f));
    const matched = [];
    for (const re of regexes) {
      const hits = absPaths.filter(p => re.test(p));
      assert.equal(hits.length, 1, `filter ${re} matched ${hits.length} files: ${hits.join(', ')}`);
      matched.push(hits[0]);
    }
    return matched;
  });
  assertExactPartition(matchedPerShard, absPaths, 'renderer-smoke real specs');

  const tricky = ['/repo/frontend/e2e/foo.spec.ts', '/repo/frontend/e2e/sub/foo.spec.ts', '/repo/frontend/e2e/bar-foo.spec.ts'];
  const re = new RegExp(playwrightExactFileFilter('e2e/foo.spec.ts'));
  assert.deepEqual(tricky.filter(p => re.test(p)), ['/repo/frontend/e2e/foo.spec.ts']);
});

test('ci-ok gate stays fail-closed across go and frontend workflows', () => {
  const ok = job(ci, 'ci-ok');
  assert.match(ok, /needs: \[changes, go, cli-e2e, frontend, mobile, hooks-lint, config, doc-links\]/);
  assert.match(ok, /all\(\.\[\]; \.result == "success" or \.result == "skipped"\)/);
  assert.match(job(go, 'backend-core'), /timeout-minutes: 20/);
  assert.match(job(go, 'storage-sqlite'), /timeout-minutes: 20/);
  assert.match(job(go, 'storage-chat'), /timeout-minutes: 20/);
  assert.match(job(go, 'storage-session-store'), /timeout-minutes: 20/);
});
