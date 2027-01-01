import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const NOT_DOCS = /^(backend\/(?!(AGENTS|CLAUDE)\.md$)|\.agents\/skills\/bug-triage\/|integrations\/grok-bot\/published\/)/;
const HISTORY = /^docs\/(plans|research|superpowers)\/|^docs\/adr\//;
const PATH_BASES = ['', 'backend', 'frontend'];
// Broken before this check existed. Only ever remove entries.
const KNOWN = new Set(['docs/design/decisions.md assets/devices-empty-iphone.webp']);

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
const files = new Set([...git('ls-files', '-z'), ...git('ls-files', '-z', '--others', '--exclude-standard')]);
for (const file of git('ls-files', '-z', '--deleted')) files.delete(file);
const dirs = new Set(['.']);
for (const file of files) {
  for (let dir = posix.dirname(file); !dirs.has(dir); dir = posix.dirname(dir)) dirs.add(dir);
}
const exists = path => files.has(path) || dirs.has(path);
const read = path => readFileSync(path, 'utf8');
const packageScripts = new Map([...files].filter(file => posix.basename(file) === 'package.json').map(file => [posix.dirname(file), Object.keys(JSON.parse(read(file)).scripts ?? {})]));
const allScripts = [...packageScripts.values()].flat();
// A Markdown link's destination, in angle brackets or with balanced parentheses, and its optional title.
const LINK = /\]\(\s*(?:<([^>]+)>|((?:[^\s()<>]|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;

function isIgnored(path) {
  return spawnSync('git', ['check-ignore', '-q', '--no-index', '--', path]).status === 0;
}

function prose(text) {
  let fence = '';
  return text.split('\n').map(line => {
    const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = '';
    return { line, code: Boolean(mark || fence) };
  });
}

const anchorCache = new Map();
function anchors(file) {
  if (anchorCache.has(file)) return anchorCache.get(file);
  const found = new Set();
  const seen = new Map();
  for (const { line, code } of prose(read(file))) {
    if (code) continue;
    for (const [, id] of line.matchAll(/\b(?:id|name)="([^"]+)"/g)) found.add(id);
    const heading = line.match(/^#{1,6}\s+(.*?)\s*#*$/)?.[1];
    if (heading === undefined) continue;
    const slug = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, '').replaceAll(' ', '-');
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    found.add(count ? `${slug}-${count}` : slug);
  }
  anchorCache.set(file, found);
  return found;
}

function linkProblem(file, target) {
  if (/^([a-z][a-z\d+.-]*:|\/)/i.test(target)) return '';
  const [path, anchor] = decodeURI(target).split('#');
  const resolved = path ? posix.normalize(posix.join(posix.dirname(file), path.split('?')[0])).replace(/\/$/, '') : file;
  if (resolved.startsWith('..')) return '';
  if (!exists(resolved)) return `link to missing file ${target}`;
  if (anchor && resolved.endsWith('.md') && !anchors(resolved).has(anchor)) return `link to missing heading ${target}`;
  return '';
}

function pathProblem(file, token) {
  const path = token.replace(/^\.\//, '').replace(/:\d[\d,:-]*$/, '').replace(/[#?].*$/, '').replace(/[.,;/]+$/, '');
  if (!/^[\w@.-]+(\/[\w@.+()[\]-]+)+$/.test(path) || path.includes('..')) return '';
  const bases = [...PATH_BASES, posix.dirname(file)].map(base => posix.join(base, path));
  if (!bases.some(candidate => dirs.has(posix.join(candidate.slice(0, -path.length) || '.', path.split('/')[0]))) || bases.some(exists) || isIgnored(path)) return '';
  return `path does not exist: ${token}`;
}

const problems = [];
const known = new Set(KNOWN);
for (const file of [...files].filter(path => path.endsWith('.md') && !NOT_DOCS.test(path)).sort()) {
  const report = (index, target, problem) => {
    if (!problem) return;
    if (KNOWN.has(`${file} ${target}`)) known.delete(`${file} ${target}`);
    else problems.push(`${file}:${index + 1}: ${problem}`);
  };
  prose(read(file)).forEach(({ line, code }, index) => {
    if (!code) {
      const text = line.replace(/`[^`]*`/g, '');
      const targets = [
        ...[...text.matchAll(LINK)].map(([link, angled, plain]) => [link, angled ?? plain]),
        ...text.matchAll(/\b(?:src|href)="([^"]+)"/g),
        ...text.matchAll(/^\[[^\]]+\]:\s+(\S+)/g),
      ];
      for (const [, target] of targets) report(index, target, linkProblem(file, target));
    }
    if (HISTORY.test(file)) return;
    if (!code) for (const [, token] of line.matchAll(/`([^`\s]+)`/g)) report(index, token, pathProblem(file, token));
    for (const [, prefix, name] of line.matchAll(/\bnpm (?:--prefix[ =](\S+) )?run ([a-z][\w:-]*)/g)) {
      const fromRoot = prefix && !prefix.startsWith('.') && !/\bcd\s/.test(line);
      const scripts = fromRoot && packageScripts.get(posix.normalize(prefix).replace(/\/$/, ''));
      if (!(scripts || allScripts).includes(name)) report(index, name, `npm script does not exist: ${name}${scripts ? ` in ${prefix}` : ''}`);
    }
  });
}

for (const entry of known) problems.push(`scripts/check-doc-links.mjs: "${entry}" is fixed; remove it from KNOWN`);

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} broken reference${problems.length === 1 ? '' : 's'} in Markdown files. Fix the text, or the path it names.`);
  process.exit(1);
}
console.log('Doc links, repo paths and npm scripts resolve.');
