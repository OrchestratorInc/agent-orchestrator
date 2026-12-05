import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  checkCliImports,
  checkDocPaths,
  checkMigrations,
  checkSkillStubs,
  goImports,
  migrationViolations,
  pathReferences,
  runAll,
} from './check-agent-rules.mjs';

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'agent-rules-'));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const MOD = 'github.com/aoagents/agent-orchestrator/backend/internal/';

test('the repository itself passes every agent rule', () => {
  assert.deepEqual(runAll(), []);
});

test('pathReferences keeps file-like references and skips URLs, globs and placeholders', () => {
  const refs = pathReferences('See `docs/a.md`, [x](./b.go), `https://x/y.md`, `src/*.ts`, `<name>.md`, `~/foo.md`, `npm run lint`.');
  assert.deepEqual(refs.sort(), ['b.go', 'docs/a.md']);
});

test('checkDocPaths resolves root, doc-relative, and unique-tail paths and flags the rest', () => {
  const { root, cleanup } = repo({
    'AGENTS.md': 'Read `docs/real.md`, `main.ts`, [skill](.agents/skills/x/SKILL.md) and `docs/gone.md`.',
    'docs/real.md': '',
    'frontend/src/main.ts': '',
    '.agents/skills/x/SKILL.md': '---\nname: x\n---\nSee [here](../../../docs/real.md) and `missing.go`.',
  });
  try {
    assert.deepEqual(checkDocPaths(root), [
      'AGENTS.md: `docs/gone.md` does not name a file in this repository',
      '.agents/skills/x/SKILL.md: `missing.go` does not name a file in this repository',
    ]);
  } finally {
    cleanup();
  }
});

test('checkSkillStubs requires a canonical skill, a link to it, and matching frontmatter', () => {
  const { root, cleanup } = repo({
    '.agents/skills/ok/SKILL.md': '---\nname: ok\ndescription: d\n---\n',
    '.claude/skills/ok/SKILL.md': '---\nname: ok\ndescription: d\n---\nRead .agents/skills/ok/SKILL.md',
    '.agents/skills/drift/SKILL.md': '---\nname: drift\ndescription: new\n---\n',
    '.claude/skills/drift/SKILL.md': '---\nname: drift\ndescription: old\n---\nRead .agents/skills/drift/SKILL.md',
    '.claude/skills/orphan/SKILL.md': '---\nname: orphan\n---\n',
  });
  try {
    assert.deepEqual(checkSkillStubs(root), [
      '.claude/skills/drift/SKILL.md: frontmatter description differs from .agents/skills/drift/SKILL.md',
      '.claude/skills/orphan/SKILL.md: no canonical skill at .agents/skills/orphan/SKILL.md',
    ]);
  } finally {
    cleanup();
  }
});

test('goImports reads grouped, aliased and single imports', () => {
  const src = `package cli\n\nimport "fmt"\nimport x "a/b"\n\nimport (\n\t"os"\n\tstore "${MOD}storage/sqlite"\n)\n`;
  assert.deepEqual(goImports(src).sort(), ['a/b', 'fmt', 'os', `${MOD}storage/sqlite`].sort());
});

test('checkCliImports flags new storage/adapter/service/controller imports outside the ratchet', () => {
  const { root, cleanup } = repo({
    'backend/internal/cli/ok.go': `package cli\nimport (\n\t"${MOD}domain"\n\t"${MOD}storage/sqlite"\n)\n`,
    'backend/internal/cli/bad.go': `package cli\nimport (\n\t"${MOD}service/session"\n\t"${MOD}httpd/controllers"\n\t"${MOD}httpd"\n)\n`,
    'backend/internal/cli/bad_test.go': `package cli\nimport "${MOD}storage/sqlite"\n`,
  });
  try {
    const failures = checkCliImports(root, { 'ok.go': ['storage/sqlite'] });
    assert.equal(failures.length, 2);
    assert.match(failures[0], /bad\.go: imports internal\/service\/session/);
    assert.match(failures[1], /bad\.go: imports internal\/httpd\/controllers/);
  } finally {
    cleanup();
  }
});

test('migrationViolations allows additions and rejects edits, deletes and renames', () => {
  const m = 'backend/internal/storage/sqlite/migrations/';
  const out = [`A\t${m}2026_new.sql`, `M\t${m}0001_init.sql`, `D\t${m}0002_x.sql`, `R100\t${m}0003_a.sql\t${m}0003_b.sql`, `M\tbackend/other.go`].join('\n');
  assert.deepEqual(
    migrationViolations(out).map(line => line.split(':')[0]),
    [`${m}0001_init.sql`, `${m}0002_x.sql`, `${m}0003_a.sql`],
  );
});

test('checkMigrations diffs against the base ref', () => {
  const m = 'backend/internal/storage/sqlite/migrations/';
  const { root, git, cleanup } = repo({ [`${m}0001_init.sql`]: 'create table a(x);\n' });
  try {
    assert.deepEqual(checkMigrations(root, undefined), []);
    writeFileSync(join(root, `${m}0002_new.sql`), 'create table b(x);\n');
    git('add', '-A');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'add');
    assert.deepEqual(checkMigrations(root, 'HEAD~1'), []);
    writeFileSync(join(root, `${m}0001_init.sql`), 'create table a(y);\n');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'edit');
    assert.equal(checkMigrations(root, 'HEAD~2').length, 1);
  } finally {
    cleanup();
  }
});
