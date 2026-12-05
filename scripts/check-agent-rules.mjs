// Mechanical checks for rules that used to live only as prose in AGENTS.md.
// Each check returns a list of human-readable failures; an empty list passes.
// Run: node scripts/check-agent-rules.mjs [--base <git ref>]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MODULE = 'github.com/aoagents/agent-orchestrator/backend/internal/';

// Agent-facing instruction files whose path references must keep resolving.
export const AGENT_DOCS = ['AGENTS.md', 'CLAUDE.md', 'DESIGN.md', 'ICONS.md', 'CONTEXT.md'];

function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);
}

function skillFiles(root, dir) {
  const base = join(root, dir);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(base, entry.name, 'SKILL.md')))
    .map(entry => posix.join(dir, entry.name, 'SKILL.md'));
}

const SOURCE_PATH = /\.(md|mdx|go|ts|tsx|mjs|cjs|js|sh|sql|yml|yaml|swift)$/;

// Paths written in backticks or as Markdown links. A reference resolves when it
// names a tracked file relative to the repo root or the doc, or is the unique
// tail of a tracked path (docs often write `main.ts` for `frontend/src/main.ts`).
export function pathReferences(text) {
  const refs = new Set();
  for (const match of text.matchAll(/`([^`\s]+)`|\]\(([^)#\s]+)/g)) {
    const ref = (match[1] ?? match[2]).replace(/^\.\//, '');
    if (/^(https?:|mailto:|~|\$|-|\/|<|@)/.test(ref) || /[*<>{}|]|\.\.\./.test(ref)) continue;
    if (SOURCE_PATH.test(ref)) refs.add(ref);
  }
  return [...refs];
}

export function checkDocPaths(root = ROOT) {
  const tracked = trackedFiles(root);
  const set = new Set(tracked);
  const docs = [...AGENT_DOCS, ...skillFiles(root, '.agents/skills'), ...skillFiles(root, '.claude/skills')].filter(doc => existsSync(join(root, doc)));
  const failures = [];
  for (const doc of docs) {
    for (const ref of pathReferences(readFileSync(join(root, doc), 'utf8'))) {
      const relative = posix.normalize(posix.join(posix.dirname(doc), ref));
      if (set.has(ref) || set.has(relative) || existsSync(join(root, ref)) || existsSync(join(root, relative))) continue;
      if (tracked.some(file => file.endsWith(`/${ref}`))) continue;
      failures.push(`${doc}: \`${ref}\` does not name a file in this repository`);
    }
  }
  return failures;
}

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---/.exec(text);
  const fields = {};
  for (const line of match?.[1].split('\n') ?? []) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2];
  }
  return fields;
}

// .claude/skills/<name> are discovery stubs for Claude Code; the canonical
// skill lives in .agents/skills/<name>. The stub must point there and must
// advertise the same name and description so both harnesses trigger alike.
export function checkSkillStubs(root = ROOT) {
  const failures = [];
  for (const stub of skillFiles(root, '.claude/skills')) {
    const name = stub.split('/')[2];
    const canonical = posix.join('.agents/skills', name, 'SKILL.md');
    if (!existsSync(join(root, canonical))) {
      failures.push(`${stub}: no canonical skill at ${canonical}`);
      continue;
    }
    const stubText = readFileSync(join(root, stub), 'utf8');
    if (!stubText.includes(`.agents/skills/${name}/SKILL.md`)) failures.push(`${stub}: must link to ${canonical}`);
    const a = frontmatter(stubText);
    const b = frontmatter(readFileSync(join(root, canonical), 'utf8'));
    for (const key of ['name', 'description']) {
      if (a[key] !== b[key]) failures.push(`${stub}: frontmatter ${key} differs from ${canonical}`);
    }
  }
  return failures;
}

// The CLI is a thin client over daemon HTTP: it must not open SQLite, build
// HTTP controllers, call services, or drive adapters in-process. These
// existing imports are the offline/bootstrap exceptions (daemon startup,
// hooks run by agents, doctor/triage with the daemon down, legacy import).
// The list is a ratchet: remove entries as they go away, never add one
// without a reviewer agreeing the command cannot go through the daemon.
export const CLI_IMPORT_ALLOWLIST = {
  'chat_host.go': ['adapters/chatdriver/persistenthost'],
  'doctor.go': ['adapters/agent/codex', 'adapters/agent/registry', 'adapters/agent/tau'],
  'hooks.go': ['adapters/agent/activitydispatch', 'adapters/agent/claudecode', 'adapters/agent/copilot', 'adapters/agent/cursor', 'adapters/agent/memcode', 'adapters/agent/openinterpreter'],
  'import.go': ['storage/sqlite'],
  'ptyhost.go': ['adapters/runtime/conpty'],
  'root.go': ['adapters/agent/claudecode', 'adapters/agent/codex', 'storage/sqlite'],
  'send.go': ['adapters/agent/registry'],
  'serve.go': ['adapters/telemetry'],
  'setup.go': ['adapters/agent/registry'],
  'triage.go': ['adapters/agent/binaryutil'],
  'unreal_provider.go': ['adapters/chatdriver/unrealagent'],
};

const CLI_FORBIDDEN = /^(storage\/sqlite(\/|$)|adapters\/|httpd\/controllers(\/|$)|service\/)/;

export function goImports(source) {
  const imports = [];
  for (const block of source.matchAll(/^import\s*\(([\s\S]*?)^\)/gm)) {
    for (const m of block[1].matchAll(/"([^"]+)"/g)) imports.push(m[1]);
  }
  for (const m of source.matchAll(/^import\s+(?:[\w.]+\s+)?"([^"]+)"/gm)) imports.push(m[1]);
  return imports;
}

export function checkCliImports(root = ROOT, allowlist = CLI_IMPORT_ALLOWLIST) {
  const dir = join(root, 'backend/internal/cli');
  const failures = [];
  for (const file of readdirSync(dir).filter(name => name.endsWith('.go') && !name.endsWith('_test.go')).sort()) {
    const allowed = new Set(allowlist[file] ?? []);
    for (const path of goImports(readFileSync(join(dir, file), 'utf8'))) {
      if (!path.startsWith(MODULE)) continue;
      const internal = path.slice(MODULE.length);
      if (CLI_FORBIDDEN.test(internal) && !allowed.has(internal)) {
        failures.push(`backend/internal/cli/${file}: imports internal/${internal}; CLI commands must call the daemon over HTTP (see CLI_IMPORT_ALLOWLIST in scripts/check-agent-rules.mjs)`);
      }
    }
  }
  return failures;
}

const MIGRATIONS = 'backend/internal/storage/sqlite/migrations/';

// Shipped migrations are append-only: a user's goose_db_version already
// recorded them, so edits never run and renames/deletes break startup.
export function migrationViolations(nameStatus) {
  return nameStatus
    .split('\n')
    .filter(Boolean)
    .map(line => line.split('\t'))
    .filter(([status, path]) => /^[MDR]/.test(status) && path.startsWith(MIGRATIONS))
    .map(([status, path]) => `${path}: shipped migrations are append-only (${status[0] === 'M' ? 'modified' : status[0] === 'D' ? 'deleted' : 'renamed'}); add a new migration with npm run migration:create`);
}

export function checkMigrations(root = ROOT, base) {
  if (!base) return [];
  const out = execFileSync('git', ['diff', '--name-status', '-M', base, 'HEAD', '--', MIGRATIONS], { cwd: root, encoding: 'utf8' });
  return migrationViolations(out);
}

export function runAll({ root = ROOT, base } = {}) {
  return [...checkDocPaths(root), ...checkSkillStubs(root), ...checkCliImports(root), ...checkMigrations(root, base)];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const i = process.argv.indexOf('--base');
  const failures = runAll({ base: i > 0 ? process.argv[i + 1] : undefined });
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
  else console.log('agent rules: ok');
}
