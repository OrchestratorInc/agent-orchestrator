import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function check(condition) {
  if (!condition) throw new Error('Invalid synthetic replay profile');
}

function fields(value, names) {
  check(value && Object.getPrototypeOf(value) === Object.prototype);
  check(Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}

function integer(value, min, max) {
  check(Number.isInteger(value) && value >= min && value <= max);
}

function lengths(counts, sizes, seed, minimum) {
  const buckets = ['short', 'medium', 'long'];
  fields(counts, buckets);
  for (const key of buckets) integer(counts[key], 0, 3000);
  integer(counts.short + counts.medium + counts.long, minimum, 3000);
  const result = buckets.flatMap((key, index) => Array(counts[key]).fill(sizes[index]));
  for (let i = result.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

const epoch = Date.UTC(2026, 0, 1);
const time = ms => new Date(epoch + ms).toISOString();
const label = (prefix, index) => prefix + String(index).padStart(4, '0');

function worker(index, project, size, ms) {
  const id = label('W', index);
  const timestamp = time(ms);
  const review = index % 3 === 0;
  return {
    id, projectId: project.id, hostId: project.hostId, hostName: project.hostName,
    mode: 'chat', kind: 'worker', harness: index % 2 ? 'codex' : 'claude-code',
    status: review ? 'pr_open' : 'working',
    displayName: (id + ' Check rows and badges on the board · Verify order · العربية · 中文 · Return to list.').slice(0, size),
    branch: 'fixture/' + id, unread: index % 5 === 0,
    userPrompt: null, summary: null, issueId: null, issueTitle: null,
    createdAt: timestamp, updatedAt: timestamp, lastEventAt: timestamp,
    lastActivityAt: timestamp, lastInteractionAt: timestamp,
    pr: review ? { number: 10000 + index, url: 'https://example.invalid/' + id, state: 'open', ciStatus: 'passing' } : null,
  };
}

export function replay(profile) {
  const keys = ['version', 'seed', 'projects', 'workers', 'cadence'];
  if (profile && Object.hasOwn(profile, 'history')) keys.push('history');
  fields(profile, keys);
  check(profile.version === 1);
  integer(profile.seed, 0, 65535);
  integer(profile.projects, 1, 200);
  check(Array.isArray(profile.cadence) && profile.cadence.length <= 32);
  const sizes = lengths(profile.workers, [16, 40, 88], profile.seed, 1);
  const messages = !Object.hasOwn(profile, 'history') ? [] : lengths(profile.history, [32, 256, 1024], profile.seed, 0);
  const projects = Array.from({ length: profile.projects }, (_, i) => ({
    id: 'P' + i, name: 'Workspace ' + i,
    hostId: i % 2 ? 'lab-local' : 'orchestrator-cloud',
    hostName: i % 2 ? 'Test machine' : 'Cloud',
  }));
  const history = messages.map((size, i) => {
    const id = label('C', i);
    return {
      id, role: i % 2 ? 'assistant' : 'user',
      markdown: (id + ' Check the scroll position.\n\n'.repeat(40)).slice(0, size),
    };
  });
  const row = (index, ms) => worker(index, projects[index % projects.length], sizes[index % sizes.length], ms);
  const workers = sizes.map((_, i) => row(i, -i * 60000));
  const events = [];
  let atMs = 0;
  let first = workers[0];
  let tail;
  for (const phase of profile.cadence) {
    fields(phase, ['everyMs', 'ticks']);
    integer(phase.everyMs, 1, 60000);
    integer(phase.ticks, 1, 1000 - events.length);
    for (let i = 0; i < phase.ticks; i++) {
      atMs += phase.everyMs;
      const cycle = Math.floor(events.length / 4);
      switch (events.length % 4) {
        case 0:
          tail = row(4000 + cycle, -(4000 + cycle) * 60000);
          events.push({ atMs, kind: 'append', worker: tail });
          break;
        case 1:
          events.push({ atMs, kind: 'prepend', worker: row(5000 + cycle, atMs) });
          break;
        case 2: {
          const updated = time(atMs);
          const worker = { ...tail, updatedAt: updated, lastActivityAt: updated, lastEventAt: updated, lastInteractionAt: updated };
          events.push({ atMs, kind: 'promote', worker });
          break;
        }
        case 3:
          first = { ...first, unread: !first.unread };
          events.push({ atMs, kind: 'toggleUnread', worker: first });
      }
    }
  }
  return { version: 1, seed: profile.seed, projects, workers, history, events };
}

export function* frames(profile) {
  const { workers, events } = replay(profile);
  let rows = workers;
  yield { atMs: 0, workers: rows };
  for (const { atMs, kind, worker } of events) {
    if (kind === 'append') rows = [...rows, worker];
    else if (kind === 'prepend') rows = [worker, ...rows];
    else rows = rows.map(row => row.id === worker.id ? worker : row);
    yield { atMs, workers: rows };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const fixture = replay(JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify(fixture) + '\n');
  } catch {
    process.stderr.write('Invalid synthetic replay profile\n');
    process.exitCode = 1;
  }
}
