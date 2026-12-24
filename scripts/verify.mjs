#!/usr/bin/env node
// Runs the fast CI checks for the files changed since origin/main: npm run verify [-- --tests] [-- --list]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGoGraph } from './ci-go-affected.mjs';
import { pickLanes } from './ci-lanes.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const readScripts = dir => JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).scripts;

// CI reports design lint without failing on it, so verify does the same.
const LINT_FLAGS = { 'lint:design': ['--warn-only'] };

function changedFiles(git, base) {
  const tracked = git('diff', '--name-status', '--no-renames', base).split('\n').filter(Boolean).map(line => {
    const [status, filename] = line.split('\t');
    return { filename, status: status === 'D' ? 'removed' : 'modified' };
  });
  const untracked = git('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean);
  return [...tracked, ...untracked.map(filename => ({ filename, status: 'added' }))];
}

function planSteps({ pick, files, golangci, configTests, lintScripts, alwaysVitest, tests }) {
  const steps = [];
  const add = (cwd, command, ...args) => steps.push({ cwd, command, args });
  const has = lane => pick.lanes.includes(lane);
  const live = files.filter(file => file.status !== 'removed').map(file => file.filename);

  if (has('config')) add('.', 'node', '--test', ...configTests);
  if (has('go')) {
    const goFiles = live.filter(path => path.startsWith('backend/') && path.endsWith('.go')).map(path => path.slice('backend/'.length));
    if (goFiles.length > 0) add('backend', 'gofmt', '-l', ...goFiles);
    add('backend', 'go', 'build', './...');
    add('backend', 'go', 'vet', './...');
    const everything = live.some(path => /^(backend\/(\.golangci\.yml|go\.(mod|sum))|go\.work(\.sum)?)$/.test(path));
    const packages = [...new Set(goFiles.filter(path => !path.includes('testdata/')).map(path => `./${path.split('/').slice(0, -1).join('/')}`))];
    if (everything || packages.length > 0) add('backend', 'go', 'run', golangci, 'run', '--path-mode=abs', ...(everything ? ['./...'] : packages));
    if (tests) {
      const selected = `${pick.goCore} ${pick.goStorage}`.split(' ').filter(Boolean);
      if (selected.length > 0) add('backend', 'go', 'test', '-count=1', ...(pick.goCore === 'all' ? ['./...'] : selected));
    }
  }
  if (has('frontend')) {
    add('frontend', 'npm', 'run', 'typecheck');
    add('frontend', 'npm', 'run', 'typecheck:e2e');
    for (const script of lintScripts) add('frontend', 'npm', 'run', script, ...(LINT_FLAGS[script] ? ['--', ...LINT_FLAGS[script]] : []));
    if (tests) {
      const related = pick.vitest === 'all' ? ['vitest', 'run'] : ['vitest', 'related', '--run', '--passWithNoTests', ...pick.vitest.split(' '), ...alwaysVitest];
      add('frontend', 'npx', ...related);
    }
  }
  for (const [lane, cwd] of [['mobile', 'packages/mobile'], ['product-ui', 'packages/product-ui'], ['cloud', 'packages/cloud-client']]) {
    if (!has(lane)) continue;
    add(cwd, 'npm', 'run', 'typecheck');
    if (tests) add(cwd, 'npm', 'test');
  }
  return steps;
}

function run(step) {
  const result = spawnSync(step.command, step.args, { cwd: join(root, step.cwd), stdio: step.command === 'gofmt' ? ['ignore', 'pipe', 'inherit'] : 'inherit', shell: process.platform === 'win32' && /^np[mx]$/.test(step.command) });
  if (result.error) {
    console.error(result.error.message);
    return false;
  }
  if (step.command !== 'gofmt') return result.status === 0;
  const unformatted = result.stdout.toString().trim();
  if (unformatted) console.error(`These files need gofmt:\n${unformatted}`);
  return result.status === 0 && !unformatted;
}

function main(argv) {
  const unknown = argv.filter(arg => !['--tests', '--list'].includes(arg));
  if (unknown.length > 0) {
    console.error(`Unknown option: ${unknown.join(' ')}\nUsage: npm run verify [-- --tests] [-- --list]`);
    return 2;
  }
  const git = (...args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 << 20 }).trim();
  const base = git('merge-base', 'origin/main', 'HEAD');
  const files = changedFiles(git, base);
  if (files.length === 0) {
    console.log('verify: nothing changed since origin/main.');
    return 0;
  }
  const alwaysVitest = readFileSync(join(root, 'frontend/scripts/ci-vitest-always-run.txt'), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
  const missing = alwaysVitest.filter(path => !statSync(join(root, 'frontend', path), { throwIfNoEntry: false })?.isFile());
  if (missing.length > 0) {
    console.error(`In frontend/scripts/ci-vitest-always-run.txt but not a file: ${missing.map(path => path || '(blank line)').join(', ')}`);
    return 1;
  }
  const pick = pickLanes({ event: 'pull_request', files, goGraph: buildGoGraph(join(root, 'backend')) });
  const steps = planSteps({
    pick,
    files,
    golangci: readScripts('.').lint.match(/github\.com\S+golangci-lint@\S+/)[0],
    configTests: readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8').match(/node --test (scripts\/ci-lanes\.test\.mjs.*)/)[1].trim().split(/\s+/),
    alwaysVitest,
    lintScripts: Object.keys(readScripts('frontend')).filter(name => name.startsWith('lint:')),
    tests: argv.includes('--tests'),
  });
  console.log(`verify: ${files.length} changed file(s), CI lanes: ${pick.lanes.join(', ') || 'none'}`);

  const failed = [];
  for (const step of steps) {
    const label = `(${step.cwd}) ${[step.command, ...step.args].join(' ')}`;
    console.log(`\n> ${label.length > 160 ? `${label.slice(0, 157)}...` : label}`);
    if (argv.includes('--list')) continue;
    if (['npm', 'npx'].includes(step.command) && !existsSync(join(root, step.cwd, 'node_modules'))) {
      console.error(`Run npm ci in ${step.cwd} first.`);
      failed.push(label);
      continue;
    }
    if (!run(step)) failed.push(label);
  }
  if (failed.length > 0) {
    console.error(`\nverify: ${failed.length} of ${steps.length} check(s) failed:\n${failed.map(label => `  ${label.slice(0, 160)}`).join('\n')}`);
    return 1;
  }
  if (!argv.includes('--list')) console.log(`\nverify: ${steps.length} check(s) passed.${argv.includes('--tests') ? '' : ' Tests were not run; add -- --tests.'}`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
