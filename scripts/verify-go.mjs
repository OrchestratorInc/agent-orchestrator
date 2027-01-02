#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, homedir, loadavg, tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DEDICATED_STORAGE_PACKAGES, buildGoGraph } from './ci-go-affected.mjs';
import { pickLanes } from './ci-lanes.mjs';

const HELP = `Usage: node scripts/verify-go.mjs [options] [./internal/pkg ...]

  (default)     race tests, vet and lint for the packages with uncommitted changes
  --push        everything CI's Go lane runs for this branch, compared with --base
  --full        the whole module
  --full-race   also race-instrument modernc.org SQLite and libc (slow; CI does not)
  --base REF    branch point for --push (default: upstream/main, then origin/main)
  --jobs N      test processes at once (default: from idle CPU and free memory)
  --dry-run     print the plan and exit`;

const root = resolve(fileURLToPath(import.meta.url), '../..');
const backend = join(root, 'backend');
const stateDir = process.env.AO_VERIFY_GO_DIR ?? join(homedir(), '.ao/dev/verify-go');
const SQLITE = './internal/storage/sqlite';
const SPLIT_SECONDS = 15;
const PUSH_SPLIT_SECONDS = 90;
const MIN_SHARD_SECONDS = 8;
const DEFAULT_TEST_SECONDS = 0.3;
const CI_CORES = '4';

function ciSettings(workflow) {
  const flags = /^\s*GOFLAGS:\s*(\S.*?)\s*$/m.exec(workflow)?.[1];
  const lint = /^\s*version:\s*(v2\.\d+\.\d+)\s*$/m.exec(workflow)?.[1];
  if (!flags || !lint) throw new Error('go.yml no longer sets GOFLAGS or a golangci-lint version');
  return { flags, lint };
}

function balance(tests, seconds, shardCount) {
  const shards = Array.from({ length: Math.max(1, Math.min(shardCount, tests.length)) }, () => ({ tests: [], cost: 0 }));
  const cost = name => seconds?.[name] ?? DEFAULT_TEST_SECONDS;
  for (const name of [...tests].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b))) {
    const lightest = shards.reduce((best, shard) => (shard.cost < best.cost ? shard : best));
    lightest.tests.push(name);
    lightest.cost += cost(name);
  }
  return shards;
}

function pickJobs({ cpus, load, freeGB }) {
  const idle = cpus - Math.min(load, cpus / 2);
  return Math.max(2, Math.min(Math.round(idle), Math.floor(freeGB / 0.6)));
}

function unfinished(expected, results) {
  return expected.filter(name => !results.has(name));
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
const children = new Set();
const seconds = since => (performance.now() - since) / 1000;

function run(command, args, { cwd = backend, env, onLine } = {}) {
  return new Promise(done => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    children.add(child);
    const output = [];
    const take = line => { if (!onLine?.(line)) output.push(line); };
    createInterface({ input: child.stdout }).on('line', take);
    createInterface({ input: child.stderr }).on('line', line => output.push(line));
    child.on('error', error => output.push(String(error)));
    child.on('close', (code, signal) => {
      children.delete(child);
      if (code !== 0) output.push(`${basename(command)} stopped with ${signal ?? `exit ${code}`}`);
      done({ code: code ?? 1, output });
    });
  });
}

function changedFiles(base) {
  const uncommitted = [...git('diff', '--name-only', '--no-renames', 'HEAD'), ...git('ls-files', '--others', '--exclude-standard')];
  return base ? [...new Set([...git('diff', '--name-only', '--no-renames', `${base}...HEAD`), ...uncommitted])] : uncommitted;
}

function pickPackages(options, graph) {
  const all = [...graph.packages].map(pkg => `./${pkg.split('/backend/')[1] ?? ''}`).filter(pkg => pkg !== './');
  if (options.packages.length) return options.packages.map(pkg => `./${pkg.replace(/^(\.\/)?(backend\/)?/, '').replace(/\/$/, '')}`);
  if (options.full) return all;
  if (options.push) {
    const files = changedFiles(options.base).map(filename => ({ filename }));
    const { goCore, goStorage } = pickLanes({ event: 'pull_request', files, goGraph: graph });
    const core = goCore === 'all' ? all.filter(pkg => !DEDICATED_STORAGE_PACKAGES.includes(pkg)) : goCore.split(' ');
    return [...core, ...goStorage.split(' ')].filter(Boolean);
  }
  const known = new Set(all);
  const picked = new Set();
  for (const file of changedFiles()) {
    let dir = file.startsWith('backend/') ? `./${file.slice('backend/'.length).split('/').slice(0, -1).join('/')}` : '';
    while (dir.length > 2 && !known.has(dir)) dir = dir.slice(0, dir.lastIndexOf('/'));
    if (known.has(dir)) picked.add(dir);
  }
  return [...picked];
}

function hashTree(dir) {
  const hash = createHash('sha256');
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }).sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))) {
    if (entry.isFile()) hash.update(entry.name).update(readFileSync(join(entry.parentPath, entry.name)));
  }
  return hash.digest('hex').slice(0, 16);
}

function parseArgs(argv) {
  const options = { packages: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--push') options.push = true;
    else if (arg === '--full') options.full = true;
    else if (arg === '--full-race') options.fullRace = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--base') {
      options.base = argv[++i];
      if (!options.base || options.base.startsWith('-')) throw new Error('--base needs a git ref');
    }
    else if (arg === '--jobs') options.jobs = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}\n\n${HELP}`);
    else options.packages.push(arg);
  }
  if (options.jobs !== undefined && !(options.jobs >= 1)) throw new Error('--jobs needs a number of 1 or more');
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) return console.log(HELP);
  const started = performance.now();
  if (options.push && !options.base) {
    options.base = ['upstream/main', 'origin/main'].find(ref => { try { return git('rev-parse', '--verify', '-q', ref).length; } catch { return false; } });
    if (!options.base) throw new Error('--push needs --base REF: no upstream/main or origin/main here');
  }
  const { flags, lint } = ciSettings(readFileSync(join(root, '.github/workflows/go.yml'), 'utf8'));
  const graph = buildGoGraph(backend);
  const packages = [...new Set(pickPackages(options, graph))].sort();
  if (!packages.length) return console.log('No changed Go packages.');

  const cpus = availableParallelism();
  const freeGB = process.availableMemory() / 2 ** 30;
  const jobs = options.jobs ?? pickJobs({ cpus, load: loadavg()[0], freeGB });
  const timingsPath = join(stateDir, options.fullRace ? 'timings-full-race.json' : 'timings.json');
  const readTimings = () => { try { return JSON.parse(readFileSync(timingsPath, 'utf8')); } catch { return {}; } };
  const timings = readTimings();
  const cost = pkg => Object.values(timings[pkg] ?? {}).reduce((sum, value) => sum + value, 0);
  const isHeavy = pkg => (timings[pkg] ? cost(pkg) > (options.push ? PUSH_SPLIT_SECONDS : SPLIT_SECONDS) : DEDICATED_STORAGE_PACKAGES.includes(pkg));
  const heavy = packages.filter(isHeavy).sort((a, b) => cost(b) - cost(a));
  const light = packages.filter(pkg => !isHeavy(pkg));
  console.log(`${packages.length} package(s), ${jobs} test processes (${cpus} CPUs, load ${loadavg()[0].toFixed(1)}, ${freeGB.toFixed(1)} GB available)`);
  if (heavy.length) console.log(`split by past timings: ${heavy.map(pkg => `${pkg} ${cost(pkg).toFixed(0)}s`).join(', ')}`);
  if (options.dryRun) return console.log(packages.join('\n'));

  mkdirSync(join(stateDir, 'sqlite'), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AO_/i.test(key)));
  delete env.GOFLAGS;
  if (!options.fullRace) env.GOFLAGS = flags;
  Object.assign(env, { AO_TEST_SQLITE_CACHE_DIR: join(stateDir, 'sqlite'), skip_global_compinit: '1' });
  const goroot = execFileSync('go', ['env', 'GOROOT'], { cwd: backend, encoding: 'utf8' }).trim();
  const buildWidth = Math.max(1, Math.ceil(jobs / 3));
  const checkWidth = Math.max(1, Math.floor(jobs / 3));
  const testWidth = Math.max(1, jobs - checkWidth);
  const buildEnv = width => ({ ...env, GOMAXPROCS: String(width) });
  const testEnv = { ...env, GOMAXPROCS: CI_CORES, PATH: `${join(goroot, 'bin')}${delimiter}${env.PATH}` };
  const bindir = mkdtempSync(join(tmpdir(), 'verify-go-'));
  const cleanup = () => { for (const child of children) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } } rmSync(bindir, { recursive: true, force: true }); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanup(); process.exit(130); });

  const failures = [];
  const stages = [];
  const fresh = {};
  let reused = 0;
  const stage = async (name, work) => {
    const since = performance.now();
    const failed = await work();
    stages.push([name, seconds(since)]);
    console.log(`${failed?.length ? 'FAIL' : 'ok  '} ${name} ${seconds(since).toFixed(1)}s`);
    if (failed?.length) {
      failures.push(name);
      console.log(`${failed.join('\n')}\n--- end of ${name}\n`);
    }
  };
  const command = (name, bin, args, commandEnv = buildEnv(checkWidth)) => stage(name, async () => {
    const { code, output } = await run(bin, args, { env: commandEnv });
    return code ? output : null;
  });

  let testSlots = testWidth;
  let active = 0;
  const waiting = [];
  const slot = async (priority, weight, work) => {
    if (active + weight > testSlots && active > 0) {
      await new Promise(ready => { waiting.push({ priority, weight, ready }); waiting.sort((a, b) => b.priority - a.priority); });
    } else active += weight;
    try { return await work(); } finally {
      active -= weight;
      wake();
    }
  };
  const wake = () => {
    while (waiting.length && (active + waiting[0].weight <= testSlots || active === 0)) {
      const next = waiting.shift();
      active += next.weight;
      next.ready();
    }
  };
  let lastBuild = Promise.resolve();
  const oneAtATime = work => (lastBuild = lastBuild.then(work, work));

  const collector = () => {
    const results = new Map();
    const logs = new Map();
    const loose = [];
    const silent = new Set();
    const empty = new Set();
    const onLine = line => {
      let event;
      try { event = JSON.parse(line); } catch { return false; }
      if (!event?.Action) return false;
      const pkg = event.Package?.split('/backend/')[1];
      const key = `${pkg ?? ''} ${event.Test?.split('/')[0] ?? ''}`;
      if (event.Action === 'pass' && !event.Test && ![...results.values()].some(result => result.pkg === `./${pkg}`)) silent.add(pkg);
      if (event.Action === 'output') {
        if (event.Output.includes('no tests to run')) empty.add(pkg);
        if (event.Test) logs.set(key, [...(logs.get(key) ?? []), event.Output.trimEnd()]);
        else loose.push(event.Output.trimEnd());
      } else if (event.Action === 'build-output') loose.push(event.Output.trimEnd());
      else if (['pass', 'fail', 'skip'].includes(event.Action) && event.Test && !event.Test.includes('/')) {
        results.set(key, { action: event.Action, pkg: pkg && `./${pkg}`, name: event.Test, elapsed: event.Elapsed ?? 0 });
        if (event.Action !== 'fail') logs.delete(key);
      }
      return true;
    };
    const failed = () => [...results.values()].filter(result => result.action === 'fail').map(result => result.name);
    const untested = () => [...silent].filter(pkg => !empty.has(pkg)).map(pkg => `./${pkg}: passed without running any test`);
    return { results, logs, loose, failed, untested, onLine };
  };
  const record = (pkg, name, elapsed) => { (fresh[pkg] ??= {})[name] = Math.max(0.01, elapsed); };

  const warm = async () => {
    const marker = join(stateDir, 'sqlite', `.warm-${hashTree(join(backend, SQLITE))}-${packages.includes(SQLITE)}`);
    if (existsSync(marker)) return;
    await stage('SQLite template', async () => {
      const targets = [['TestOpenReturnsCurrentIsolatedStores', `${SQLITE}/sqlitetest`]];
      if (packages.includes(SQLITE)) targets.push(['TestMigrationSnapshotsMatchTheRequestedVersion', SQLITE]);
      const runs = await Promise.all(targets.map(([test, pkg]) => run('go', ['test', '-count=1', '-vet=off', '-run', `^${test}$`, pkg], { env: buildEnv(buildWidth) })));
      if (runs.every(result => result.code === 0)) return writeFileSync(marker, '');
      return runs.flatMap(result => result.output);
    });
  };

  const runShard = (label, pkg, bin, shard, all) => slot(shard.cost, 1, async () => {
    const seen = collector();
    const pattern = all ? [] : [`-test.run=^(${shard.tests.join('|')})$`];
    const { code, output } = await run('go', ['tool', 'test2json', '-t', bin, '-test.v=test2json', '-test.paniconexit0', '-test.timeout=10m', ...pattern], { cwd: join(backend, pkg), env: testEnv, onLine: seen.onLine });
    const byName = new Map([...seen.results.values()].map(result => [result.name, result]));
    for (const { name, elapsed } of byName.values()) record(pkg, name, elapsed);
    const missing = unfinished(shard.tests, byName);
    const failed = seen.failed();
    if (code === 0 && !missing.length && !failed.length) return { failed, log: [] };
    const log = [...seen.logs.values()].flat().concat(output, seen.loose);
    if (missing.length) log.push(`${label}: ${missing.length} test(s) never finished: ${missing.slice(0, 5).join(', ')}`);
    return { failed, log: log.concat(`${label}: exit ${code}`) };
  });

  const listTests = async bin => {
    const { code, output } = await run(bin, ['-test.list', '.*'], { cwd: bindir, env: testEnv });
    if (code) throw new Error(`${basename(bin)} -test.list failed:\n${output.join('\n')}`);
    return output.filter(line => /^(Test|Example|Fuzz)/.test(line));
  };

  const diagnose = async (pkg, bin, failed) => {
    if (!failed.length || failed.length > 10) return [];
    const { code } = await slot(Infinity, 1, () => run(bin, [`-test.run=^(${failed.join('|')})$`, '-test.timeout=10m'], { cwd: join(backend, pkg), env: testEnv }));
    return [`${pkg}: ${failed.join(', ')} ${code ? 'also failed' : 'passed'} when rerun alone${code ? '' : ' (still a failure: depends on load or on other tests)'}`];
  };

  const testHeavy = (pkg, race = true, only) => stage(`${pkg}${race ? '' : ' (tests CI runs without -race)'}`, async () => {
    const bin = join(bindir, `${pkg.slice(2).replaceAll('/', '_')}${race ? '-race' : ''}.test`);
    const build = await oneAtATime(() => slot(Infinity, buildWidth, () => run('go', ['test', ...(race ? ['-race'] : []), '-c', '-vet=off', '-o', bin, pkg], { env: buildEnv(buildWidth) })));
    if (build.code) return build.output;
    if (!existsSync(bin)) return null;
    const tests = only ? await only(bin) : await listTests(bin);
    if (!tests.length) return [`${pkg}: no tests listed`];
    const total = tests.reduce((sum, name) => sum + (timings[pkg]?.[name] ?? DEFAULT_TEST_SECONDS), 0);
    const shards = balance(tests, timings[pkg], timings[pkg] ? Math.min(jobs * 2, Math.ceil(total / MIN_SHARD_SECONDS)) : jobs);
    const ran = await Promise.all(shards.map((shard, i) => runShard(`${pkg}#${i + 1}`, pkg, bin, shard, shards.length === 1 && !only)));
    const log = ran.flatMap(result => result.log);
    return log.length ? log.concat(await diagnose(pkg, bin, ran.flatMap(result => result.failed))) : null;
  });

  const testMigrations = () => testHeavy(SQLITE, false, async bin => {
    const raceBin = join(bindir, 'sqlite-list-race.test');
    const build = await oneAtATime(() => run('go', ['test', '-race', '-c', '-vet=off', '-o', raceBin, SQLITE], { env: buildEnv(buildWidth) }));
    if (build.code) throw new Error(build.output.join('\n'));
    const inRace = new Set(await listTests(raceBin));
    return (await listTests(bin)).filter(name => !inRace.has(name));
  });

  const testLight = () => stage(`${light.length} smaller package(s)`, async () => {
    const costs = Object.fromEntries(light.map(pkg => [pkg, cost(pkg) + 1]));
    const groups = balance(light, costs, light.length > 20 ? jobs * 4 : jobs);
    const ran = await Promise.all(groups.map(group => slot(group.cost, 1, async () => {
      const seen = collector();
      const { code, output } = await run('go', ['test', '-race', '-json', ...(options.push ? [] : ['-count=1']), '-vet=off', '-timeout=10m', '-p=1', ...group.tests], { env: { ...env, GOMAXPROCS: CI_CORES }, onLine: seen.onLine });
      for (const { pkg, name, elapsed } of seen.results.values()) if (pkg) record(pkg, name, elapsed);
      reused += seen.loose.filter(line => /^ok .*\(cached\)$/.test(line)).length;
      const untested = seen.untested();
      if (code === 0 && !seen.failed().length) return untested;
      return [...seen.logs.values()].flat().concat(output, untested, seen.loose.filter(line => /^(FAIL|panic|#)|\.go:\d+/.test(line)));
    })));
    return ran.flat();
  });

  const lintPackages = async () => {
    const bin = join(stateDir, 'bin', `golangci-lint-${lint}`);
    if (!existsSync(bin)) {
      const installDir = join(bindir, 'install');
      const { code, output } = await run('go', ['install', `github.com/golangci/golangci-lint/v2/cmd/golangci-lint@${lint}`], { env: { ...buildEnv(checkWidth), GOFLAGS: '', GOBIN: installDir } });
      if (code) throw new Error(`installing golangci-lint ${lint}:\n${output.join('\n')}`);
      mkdirSync(join(stateDir, 'bin'), { recursive: true });
      copyFileSync(join(installDir, 'golangci-lint'), `${bin}.${process.pid}`);
      renameSync(`${bin}.${process.pid}`, bin);
    }
    await command('lint', bin, ['run', '--path-mode=abs', '--allow-parallel-runners', `--concurrency=${checkWidth}`, '--timeout=30m', ...(packages.length > 80 ? ['./...'] : packages)], { ...buildEnv(checkWidth), ...(options.push || options.full ? { GOOS: 'linux', CGO_ENABLED: '0' } : {}) });
  };
  const format = () => stage('gofmt', async () => {
    const { code, output } = await run('gofmt', ['-l', ...packages], { env });
    return code || output.length ? ['These files need gofmt:', ...output] : null;
  });

  try {
    await Promise.all([
      format(),
      command('vet', 'go', ['vet', ...(options.push || options.full ? ['./...'] : packages)]).then(lintPackages).then(() => { testSlots = jobs; wake(); }),
      warm().then(() => Promise.all([
        ...heavy.map(pkg => testHeavy(pkg)),
        ...(packages.includes(SQLITE) ? [testMigrations()] : []),
        ...(light.length ? [testLight()] : []),
      ])),
    ]);
  } finally {
    cleanup();
    const merged = readTimings();
    for (const [pkg, tests] of Object.entries(fresh)) merged[pkg] = { ...merged[pkg], ...tests };
    writeFileSync(`${timingsPath}.${process.pid}`, JSON.stringify(merged));
    renameSync(`${timingsPath}.${process.pid}`, timingsPath);
  }

  const slowest = Object.entries(fresh).flatMap(([pkg, tests]) => Object.entries(tests).map(([name, value]) => [value, `${pkg} ${name}`])).sort((a, b) => b[0] - a[0]);
  if (failures.length) console.log(`\nfailed: ${failures.join(', ')}`);
  console.log(`\n${failures.length ? 'FAIL' : 'PASS'}: ${slowest.length} tests, ${seconds(started).toFixed(1)}s wall clock`);
  if (reused) console.log(`${reused} package(s) unchanged since they last passed, result reused by go test (--full reruns them)`);
  console.log(`slowest stages: ${stages.sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, value]) => `${name} ${value.toFixed(0)}s`).join(', ')}`);
  console.log(`slowest tests: ${slowest.slice(0, 3).map(([value, name]) => `${name} ${value.toFixed(1)}s`).join(', ')}`);
  if (failures.length) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exit(1); });
