import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildGoGraph, pickGoTargets } from './ci-go-affected.mjs';

const FRONTEND = /^(frontend\/(?!src\/docs\/|native\/)|packages\/(product-ui|shared|cloud-client)\/)/;
const DOCS_REFERENCE = /^backend\/(cmd\/docsref\/|internal\/(cli\/|skillassets\/|adapters\/(agent\/|chatdriver\/|reviewer\/|registry\.go$)|domain\/(harness|reviewerharness)\.go$)|go\.(mod|sum)$)/;

// Files outside frontend/ that a frontend test reads directly. No frontend/ path
// matches them, so without this map a change to one of them picks no lane and the
// test it can break never ran. docs/telemetry.md is read by
// frontend/src/renderer/lib/ui-usage-registry.test.ts, which fails when the doc
// stops naming a UI event, surface, control or shortcut id.
export const OUTSIDE_FRONTEND_TEST_FILES = {
  'docs/telemetry.md': 'src/renderer/lib/ui-usage-registry.test.ts',
};

export const LANES = {
  // The daemon's notification kinds have a parity test that reads the apps' list.
  go: [/^backend\//, /^packages\/shared\/notifications\//, /^go\.work(\.sum)?$/, /^contracts\/session-start-interface\.json$/, /^frontend\/scripts\/prepare-cloudflared\.mjs$/, /^frontend\/src\/api\/schema\.ts$/, /^package(-lock)?\.json$/, /^\.github\/scripts\/go-test-parallel\.sh$/, /^frontend\/src\/renderer\/components\/projectbots\/orchestrator-objectives\.ts$/],
  'cli-e2e': [/^backend\//, /^test\/cli\//],
  frontend: [FRONTEND, /^docs\/telemetry\.md$/],
  docs: [/^frontend\/src\/docs\//, DOCS_REFERENCE],
  boundary: [FRONTEND, /^backend\/internal\/httpd\//],
  cloud: [/^packages\/cloud-client\//, /^contracts\/cloud\//],
  'product-ui': [/^packages\/product-ui\//],
  // The app copies the desktop's harness marks; its parity tests read them, the daemon's harness list and its base page style.
  mobile: [/^packages\/(mobile|shared)\//, /^frontend\/src\/renderer\/(assets\/agents\/|components\/AgentAvatar\.tsx$)/, /^backend\/internal\/(domain\/harness|renderpage\/renderpage)\.go$/],
  'mac-native': [/^frontend\/native\//, /^frontend\/scripts\/build-(mac|update|wake|dictation)/, /^frontend\/assets\/(icon\.icns$|dmg\/)/],
  config: [/^\.github\//, /^scripts\//, /^integrations\/grok-bot\//],
};

export const FRONTEND_WORKFLOW_LANES = ['frontend', 'docs', 'boundary', 'cloud', 'product-ui', 'mac-native'];

const EVERY_LANE = /^(\.github\/(workflows|actions)\/|scripts\/ci-(lanes|go-affected)\.mjs$)/;
const ALL_VITEST = /^(frontend\/(package(-lock)?\.json|vite[^/]*\.ts|vitest[^/]*\.ts|tsconfig[^/]*\.json|src\/renderer\/test\/|scripts\/)|packages\/(product-ui|shared)\/)/;
const FILE_LIMIT = 3000;

// A PR into any other branch is stacked: it is tested when it moves to one of these.
export const TESTED_BASES = ['main', 'stable'];

export function pickLanes({ event, draft = false, base = 'main', fork = false, labels = [], files = [], goGraph }) {
  const stacked = event === 'pull_request' && !TESTED_BASES.includes(base);
  if (stacked && !draft && fork) {
    throw new Error(`This fork PR targets ${base}. CI cannot re-run it when it moves to main, so ci-ok stays red: target main and push again.`);
  }
  if (event === 'pull_request' && (draft || stacked)) {
    return { lanes: [], full: false, macos: false, vitest: '', goCore: '', goCoreShards: [0], goStorage: '' };
  }
  // Nothing re-tests stable after a merge, so its release and hotfix PRs get what a push to main gets.
  const full = event !== 'pull_request' || base === 'stable' || labels.includes('ci:full');
  const paths = files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  const every = full || files.length >= FILE_LIMIT || paths.some(path => EVERY_LANE.test(path));
  const hit = lane => paths.some(path => LANES[lane].some(rule => rule.test(path)));
  const macos = full || labels.includes('ci:macos') || hit('mac-native');
  const lanes = Object.keys(LANES).filter(lane => (lane === 'mac-native' ? macos : every || hit(lane)));
  const go = pickGoTargets({ full: every, lanes, files, graph: goGraph, goLaneRules: LANES.go });
  return {
    lanes,
    full,
    macos,
    vitest: vitestTarget(lanes, every || paths.some(path => ALL_VITEST.test(path)), files),
    goCore: go.corePackages,
    goCoreShards: go.coreShards,
    goStorage: go.storagePackages,
  };
}

function vitestTarget(lanes, all, files) {
  if (!lanes.includes('frontend')) return '';
  const paths = files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  // A renamed or removed mapped file still runs its test: the test fails without it.
  const required = paths.filter(path => Object.hasOwn(OUTSIDE_FRONTEND_TEST_FILES, path)).map(path => OUTSIDE_FRONTEND_TEST_FILES[path]);
  const related = files
    .filter(file => file.status !== 'removed' && file.filename.startsWith('frontend/'))
    .map(file => file.filename.slice('frontend/'.length));
  // Only a mapped file narrows the run to its test. Any other frontend-lane change
  // with no frontend/ file left to relate runs the whole suite, as without the map.
  const unrelated = related.length === 0 && paths.some(path => FRONTEND.test(path));
  const targets = [...new Set([...required, ...related])];
  if (all || unrelated || targets.length === 0 || targets.some(path => /\s/.test(path))) return 'all';
  return targets.join(' ');
}

export function storageGroups(packages = '') {
  const alone = ['./internal/storage/sqlite', './internal/service/chat'];
  const selected = packages.split(' ').filter(Boolean);
  const rest = selected.filter(pkg => !alone.includes(pkg)).join(' ');
  return [...alone.filter(pkg => selected.includes(pkg)), ...(rest ? [rest] : [])];
}

export function outputs(pick) {
  return [
    `lanes=${JSON.stringify(pick.lanes)}`,
    `frontend=${pick.lanes.some(lane => FRONTEND_WORKFLOW_LANES.includes(lane))}`,
    `full=${pick.full}`,
    `vitest=${pick.vitest}`,
    `go_core=${pick.goCore ?? ''}`,
    `go_core_shards=${JSON.stringify(pick.goCoreShards ?? [0])}`,
    `go_storage=${JSON.stringify(storageGroups(pick.goStorage))}`,
  ].join('\n') + '\n';
}

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function readPullRequest(repo, number) {
  const pr = JSON.parse(gh('api', `repos/${repo}/pulls/${number}`));
  const files = gh('api', '--paginate', `repos/${repo}/pulls/${number}/files`, '--jq', '.[] | [.status, .filename, .previous_filename // ""] | @tsv')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [status, filename, previous] = line.split('\t');
      return { status, filename, previous_filename: previous || undefined };
    });
  const fork = pr.head.repo?.full_name !== pr.base.repo.full_name;
  return { draft: pr.draft, base: pr.base.ref, fork, labels: pr.labels.map(label => label.name), files };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = process.env.GITHUB_EVENT_NAME;
  const input = event === 'pull_request' ? { event, ...readPullRequest(process.env.GITHUB_REPOSITORY, process.env.PR) } : { event };
  const goGraph = event === 'pull_request' ? buildGoGraph(fileURLToPath(new URL('../backend', import.meta.url))) : undefined;
  const pick = pickLanes({ ...input, goGraph });
  console.error(JSON.stringify({ ...input, files: input.files?.length, ...pick }));
  process.stdout.write(outputs(pick));
}
