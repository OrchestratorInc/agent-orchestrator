import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path, { matchesGlob } from 'node:path';
import test from 'node:test';

import { DEDICATED_STORAGE_PACKAGES, GO_MODULE } from './ci-go-affected.mjs';
import { CI_FILE_LANES, LANES, TESTED_BASES, outputs, pickLanes } from './ci-lanes.mjs';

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

test('ci.yml, the lane rules and unmapped CI files run every lane except native macOS', () => {
  for (const path of ['.github/workflows/ci.yml', 'scripts/ci-lanes.mjs', 'scripts/ci-go-affected.mjs', '.github/workflows/new.yml', '.github/actions/new/action.yml']) {
    const pick = pickLanes(pr([path]));
    assert.deepEqual(pick.lanes, everyLane, path);
    assert.equal(pick.vitest, 'all');
    assert.equal(pick.goCore, 'all');
    assert.equal(pick.macos, false);
  }
});

test('a reusable workflow or action runs its own lanes in full, whatever else changed', () => {
  const goGraph = { packages: new Set([`${GO_MODULE}/internal/a`]), revProd: new Map(), revTest: new Map() };
  const pick = path => pickLanes(pr([path, 'backend/internal/a/a.go', 'frontend/src/renderer/a.ts'], { goGraph }));
  assert.equal(pick('.github/workflows/cli-e2e.yml').goCore, './internal/a');
  assert.equal(pick('.github/workflows/cli-e2e.yml').vitest, 'src/renderer/a.ts');
  assert.equal(pick('.github/workflows/go.yml').goCore, 'all');
  assert.equal(pick('.github/actions/setup-go-cached/action.yml').goCore, 'all');
  assert.equal(pick('.github/workflows/frontend.yml').vitest, 'all');
  assert.deepEqual(pickLanes(pr(['.github/workflows/go.yml'])).lanes, ['go', 'config']);
  assert.deepEqual(pickLanes(pr(['.github/workflows/mobile.yml'])).lanes, ['mobile', 'config']);
  assert.deepEqual(pickLanes(pr(['.github/workflows/deploy-docs.yml'])).lanes, ['config']);
  assert.ok(pickLanes(pr(['frontend/browser-engine/package-lock.json'])).lanes.includes('config'));
});

test('every workflow and action is mapped to exactly the lanes whose ci.yml jobs use it', () => {
  const github = new URL('../.github/', import.meta.url);
  const read = file => readFileSync(new URL(file.startsWith('actions/') ? `${file}/action.yml` : file, github), 'utf8');
  const files = ['workflows', 'actions'].flatMap(dir => readdirSync(new URL(dir, github)).map(name => `${dir}/${name}`)).filter(file => file !== 'workflows/ci.yml');
  const expected = Object.fromEntries(files.map(file => [file, new Set()]));
  const visit = (file, inherited) => {
    for (const job of read(file).split(/\n(?=  [\w-]+:\n)/)) {
      const own = [...job.matchAll(/contains\(fromJSON\((?:inputs|needs\.changes\.outputs)\.lanes\), '([\w-]+)'\)/g)].map(match => match[1]);
      const lanes = own.length > 0 ? own : inherited;
      if (file !== 'workflows/ci.yml') for (const lane of lanes) expected[file].add(lane);
      for (const [, used] of job.matchAll(/uses: +\.\/\.github\/((?:workflows|actions)\/[^\s/]+)/g)) visit(used, lanes);
    }
  };
  visit('workflows/ci.yml', []);
  // The mac-native lane needs its label or a native path, so no workflow edit starts it.
  const lanes = file => [...expected[file]].filter(lane => lane !== 'mac-native').sort();
  assert.ok(expected['workflows/frontend.yml'].has('mac-native'));
  assert.deepEqual(lanes('actions/setup-go-cached'), ['docs', 'go']);
  assert.deepEqual(files.filter(file => !CI_FILE_LANES[file]), [], 'add these to CI_FILE_LANES in scripts/ci-lanes.mjs');
  for (const file of files) assert.deepEqual([...CI_FILE_LANES[file]].sort(), lanes(file), file);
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

const releaseMutationPatterns = [
  /gh release (?:create|delete|edit|publish|upload)\b/,
  /gh api(?=[^\n]*(?:releases|git\/refs\/tags))(?=[^\n]*(?:(?:--method|-X)\s+(?:DELETE|PATCH|POST|PUT)))[^\n]*/,
  /curl(?=[^\n]*(?:releases|git\/refs\/tags))(?=[^\n]*(?:(?:--request|-X)\s*(?:DELETE|PATCH|POST|PUT)))[^\n]*/,
  /github\.rest\.repos\.(?:createRelease|deleteRelease|updateRelease|uploadReleaseAsset)\b/,
  /uses:\s*(?:actions\/create-release|ncipollo\/release-action|softprops\/action-gh-release)@/,
  /git tag\b(?![^\n]*(?:--list\b|-l\b|--contains\b|--no-contains\b|--points-at\b|--merged\b|--no-merged\b|--sort\b|--column\b|--ignore-case\b|--verify\b|-v\b|-n\d*\b))[^\n]*\S/,
  /git push\b[^\n]*(?:--tags\b|--follow-tags\b|refs\/tags\/|\btag\s+\S+|\bv?\d+\.\d+\.\d+(?:[-+][^\s]+)?\b)/,
  /electron-forge publish/,
  /npm run publish/,
];

function findReleaseMutationViolations(workflows) {
  return workflows.flatMap(({ name, contents }) => {
    const logicalCommands = contents.replace(/\\\r?\n[ \t]*/g, " ");
    const violations = releaseMutationPatterns
      .filter((pattern) => pattern.test(logicalCommands))
      .map((pattern) => `${name}: ${pattern.source}`);

    if (
      /contents:\s*write/.test(contents) &&
      /(?:\brelease\b|git\/refs\/tags)/i.test(contents)
    ) {
      violations.push(`${name}: write-enabled release workflow`);
    }

    return violations;
  });
}

// A release built from an older ref must not skip the check because that ref lacks the script.
function assertAbiCheckFromWorkflowCommit(workflow) {
  assert.match(
    workflow,
    /ref: \$\{\{ github\.workflow_sha \}\}\n\s+path: abi-tools\n\s+sparse-checkout: frontend\/scripts\/check-linux-abi\.mjs/,
  );
  has(workflow, "node ../abi-tools/frontend/scripts/check-linux-abi.mjs");
  assert.doesNotMatch(workflow, /-f (?:\.\/)?scripts\/check-linux-abi\.mjs/);
}

const has = (text, part) => assert.ok(text.includes(part), `missing: ${part}`);
const lacks = (text, part) => assert.ok(!text.includes(part), `unexpected: ${part}`);
const workflowsDirectory = path.join(import.meta.dirname, "..", ".github", "workflows");
const artifactBuilder = path.join(workflowsDirectory, "build-artifacts.yml");

async function readWorkflows() {
  const names = (await readdir(workflowsDirectory)).filter((name) =>
    /\.ya?ml$/.test(name),
  );
  return Promise.all(
    names.map(async (name) => ({
      name,
      contents: await readFile(path.join(workflowsDirectory, name), "utf8"),
    })),
  );
}

test("release workflows: removes obsolete public release mutation workflows", async () => {
  for (const name of [
    "frontend-release.yml",
    "feature-release-cleanup.yml",
  ]) {
    await assert.rejects(stat(path.join(workflowsDirectory, name)), { code: "ENOENT" });
  }
});

test("release workflows: prevents a public desktop tag publisher from returning", async () => {
  const workflows = await readWorkflows();

  lacks(workflows.map(({ contents }) => contents).join("\n"), "desktop-v*");
});

test("release workflows: prevents public workflows from mutating releases or release tags", async () => {
  const workflows = await readWorkflows();

  assert.deepEqual(findReleaseMutationViolations(workflows), []);
});

test("release workflows: recognizes multiline mutations without rejecting allowed workflows", () => {
  const forbidden = [
    {
      name: "multiline-gh-api.yml",
      contents: String.raw`gh api \
          --method DELETE \
          repos/o/r/releases/123`,
    },
    {
      name: "multiline-curl.yml",
      contents: String.raw`curl \
          -X POST \
          https://api.github.com/repos/o/r/releases`,
    },
    {
      name: "write-enabled-release.yml",
      contents: "name: Release publisher\npermissions:\n  contents: write\n",
    },
    {
      name: "direct-tag-publisher.yml",
      contents:
        "permissions: { contents: write }\nrun: git tag v1.2.3 && git push origin v1.2.3\n",
    },
    {
      name: "tag-ref-publisher.yml",
      contents:
        "permissions: { contents: write }\nrun: git push origin HEAD:refs/tags/v1.2.3\n",
    },
    {
      name: "annotated-tag-publisher.yml",
      contents:
        'permissions: { contents: write }\nrun: git tag -m "release" v1.2.3 && git push origin --follow-tags\n',
    },
    {
      name: "combined-annotated-tag-publisher.yml",
      contents:
        'permissions: { contents: write }\nrun: git tag -am "release" v1.2.3 && git push origin --follow-tags\n',
    },
    {
      name: "flow-write-release.yml",
      contents: "name: Release publisher\npermissions: { contents: write }\n",
    },
  ];
  const allowed = [
    {
      name: "release-monitor.yml",
      contents: String.raw`permissions:
  contents: read
run: |
  gh api \
    repos/o/r/releases/latest
  curl \
    -X GET \
    https://api.github.com/repos/o/r/releases/latest
  gh release view v1.2.3`,
    },
    {
      name: "unrelated-write.yml",
      contents:
        "name: Label issue\npermissions:\n  contents: write\nrun: gh api -X POST repos/o/r/issues/1/labels\n",
    },
    {
      name: "unrelated-git-push.yml",
      contents:
        "permissions: { contents: write }\nrun: |\n  git tag --list\n  git push origin HEAD:automation-results\n",
    },
  ];

  for (const workflow of forbidden) {
    assert.notDeepEqual(findReleaseMutationViolations([workflow]), []);
  }
  assert.deepEqual(findReleaseMutationViolations(allowed), []);
});

test("release workflows: keeps the conductor artifact builder dispatchable and read-only", async () => {
  const contents = await readFile(artifactBuilder, "utf8");

  has(contents, "workflow_dispatch:");
  assert.match(contents, /permissions:\s*\n\s*contents:\s*read/);
  lacks(contents, "contents: write");
  lacks(contents, "${{ secrets.");
  assert.doesNotMatch(contents, /(?:gh release|electron-forge publish|npm run publish)/);
});

test("release workflows: requires the WorkOS client ID for unsigned artifacts", async () => {
  const contents = await readFile(artifactBuilder, "utf8");

  has(contents, "VITE_WORKOS_CLIENT_ID: ${{ vars.VITE_WORKOS_CLIENT_ID }}");
  has(contents, "Repository variable VITE_WORKOS_CLIENT_ID is required");
});

test("release workflows: marks artifacts as published builds and hands Sentry source maps to the conductor", async () => {
  const contents = await readFile(artifactBuilder, "utf8");

  has(contents, 'AO_PUBLISHED_BUILD: "1"');
  has(contents, "name: sentry-sourcemaps-${{ matrix.platform }}");
  has(contents, "frontend/.vite/renderer/main_window/assets/*.js.map");
});

test("release workflows: builds the Linux arm64 host package natively in every release build", async () => {
  const builder = await readFile(artifactBuilder, "utf8");
  const host = await readFile(path.join(workflowsDirectory, "linux-arm64-host.yml"), "utf8");

  has(builder, "uses: ./.github/workflows/linux-arm64-host.yml");
  has(builder, "needs: [build, host-linux-arm64, host-packages]");
  has(host, "workflow_call:");
  has(host, "runs-on: ubuntu-24.04-arm");
  has(host, "FROM ubuntu:22.04@sha256:");
  assertAbiCheckFromWorkflowCommit(host);
  assert.match(host, /permissions:\s*\n\s*contents:\s*read/);
  lacks(host, "${{ secrets.");
  // setup-self-hosted.sh downloads this exact asset name.
  has(host, "name: linux-arm64-host\n          path: frontend/dist-artifact/ao-host-linux-arm64.tar.gz");
  has(host, "name: digest-linux-arm64-host");
  has(host, "github.event.pull_request.number || github.run_id");
});

test("release workflows: builds the macOS and Linux x64 host packages install.sh downloads in every release build", async () => {
  const builder = await readFile(artifactBuilder, "utf8");
  const host = await readFile(path.join(workflowsDirectory, "host-packages.yml"), "utf8");
  const arm64 = await readFile(path.join(workflowsDirectory, "linux-arm64-host.yml"), "utf8");

  has(builder, "uses: ./.github/workflows/host-packages.yml");
  has(host, "workflow_call:");
  assert.match(host, /permissions:\s*\n\s*contents:\s*read/);
  // Unsigned here, like the app: the release conductor signs the macOS ones.
  lacks(host, "${{ secrets.");
  for (const [target, format] of [["darwin-arm64", "tar.gz"], ["darwin-x64", "tar.gz"], ["linux-x64", "tar.gz"], ["windows-x64", "zip"], ["windows-arm64", "zip"]]) {
    has(host, `"target":"${target}","format":"${format}"`);
  }
  has(host, "FROM ubuntu:22.04@sha256:");
  assertAbiCheckFromWorkflowCommit(host);
  // The conductor stages artifacts/<target>-host/ao-host-<target>.<format> and merges digest-* fragments.
  has(host, "name: ${{ matrix.target }}-host\n          path: frontend/dist-artifact/ao-host-${{ matrix.target }}.${{ matrix.format }}");
  has(host, "name: digest-${{ matrix.target }}-host");
  // Every host package, linux-arm64 included, is installed with scripts/install.sh in CI.
  has(host, 'bash scripts/install.test.sh "frontend/dist-host/ao-host-$TARGET.tar.gz"');
  has(host, 'pwsh -NoProfile -File scripts/install.test.ps1 "frontend/dist-host/ao-host-$env:TARGET.zip"');
  has(arm64, "bash scripts/install.test.sh frontend/dist-host/ao-host-linux-arm64.tar.gz");
  has(host, "github.event.pull_request.number || github.run_id");
});

test("release workflows: takes Teams for stable builds only from the VITE_AO_TEAMS repository variable", async () => {
  const contents = await readFile(artifactBuilder, "utf8");

  has(contents, "VITE_AO_TEAMS: ${{ vars.VITE_AO_TEAMS }}");
  // Never forced on in the workflow itself: stable gets Teams only when
  // someone sets the variable.
  assert.doesNotMatch(contents, /VITE_AO_TEAMS:\s*["']?on\b/);
});

test("release workflows: installs the pinned private browser engine via ephemeral github.token and verifies the bundle", async () => {
  const contents = await readFile(artifactBuilder, "utf8");

  assert.match(contents, /permissions:\s*\n\s*contents:\s*read\s*\n\s*packages:\s*read/);
  lacks(contents, "${{ secrets.");
  has(contents, "NODE_AUTH_TOKEN: ${{ github.token }}");
  // Stages into an isolated temp prefix with --ignore-scripts so npm never mutates
  // frontend's node_modules tree or trips on electron/node-gyp git deps.
  has(contents, 'cp browser-engine/package.json browser-engine/package-lock.json "$TMP_ENGINE/"');
  has(contents, '(cd "$TMP_ENGINE" && NPM_CONFIG_USERCONFIG="$USERCONFIG_PATH" npm ci --ignore-scripts)');
  assert.doesNotMatch(contents, /npm install[^\n]*browser-engine/);
  // Uses a temporary .npmrc + staging dir with literal token env reference and Windows cygpath support.
  has(contents, 'NPMRC_FILE="$(mktemp "${RUNNER_TEMP}/ao-engine-XXXXXX.npmrc")"');
  has(contents, 'TMP_ENGINE="$(mktemp -d "${RUNNER_TEMP}/ao-engine-stage-XXXXXX")"');
  has(contents, "trap 'rm -rf \"$NPMRC_FILE\" \"$TMP_ENGINE\"' EXIT");
  has(contents, 'chmod 600 "$NPMRC_FILE"');
  has(contents, "//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}");
  has(contents, 'cygpath -w "$NPMRC_FILE"');
  has(contents, 'cygpath -w "$TMP_ENGINE"');
  has(contents, 'STAGED_DIR="$PREFIX_PATH" node -e');
  has(contents, "if [ ! -d node_modules/@orchestratorinc/browser-engine ]; then");
  // Fails closed on official OrchestratorInc releases, falls back with warning on forks.
  has(contents, 'if [ "${GITHUB_REPOSITORY:-}" = "OrchestratorInc/agent-orchestrator" ]; then');
  has(contents, "::error::Failed to install @orchestratorinc/browser-engine for official release build.");
  has(contents, "::warning::Could not install @orchestratorinc/browser-engine;");
  has(contents, 'echo "AO_REQUIRE_PRIVATE_BROWSER_ENGINE=1" >> "$GITHUB_ENV"');
  // Post-make verification step asserts hoisted runtime and non-stub worker.
  has(contents, "name: Verify private browser engine bundle");
  // A renamed script would silently skip the engine in official builds.
  has(contents, "if: hashFiles('frontend/scripts/resolve-browser-engine.mjs') != ''");
  assert.ok(await stat(path.join(import.meta.dirname, "..", "frontend/scripts/resolve-browser-engine.mjs")));
  has(contents, "if: env.AO_REQUIRE_PRIVATE_BROWSER_ENGINE == '1'");
  has(contents, "node_modules/quickjs-emscripten");
  has(contents, "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm");
  has(contents, '.vite/build/browser-repl-worker.js');
  has(contents, "20000");
  has(contents, "BROWSER_ENGINE_UNAVAILABLE");
  has(contents, "sourcesContent");
});

test("release workflows: locks the private browser engine and every package it pulls in", async () => {
  const engineDir = path.join(import.meta.dirname, "..", "frontend/browser-engine");
  const manifest = JSON.parse(await readFile(path.join(engineDir, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(engineDir, "package-lock.json"), "utf8"));
  const pinned = manifest.dependencies["@orchestratorinc/browser-engine"];
  const { "": root, ...packages } = lock.packages;

  assert.match(pinned, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(root.dependencies, manifest.dependencies);
  assert.equal(packages["node_modules/@orchestratorinc/browser-engine"]?.version, pinned);
  for (const [name, entry] of Object.entries(packages)) {
    assert.match(entry.integrity, /^sha512-/, name);
    assert.match(entry.resolved, /^https:\/\/(registry\.npmjs\.org|npm\.pkg\.github\.com)\//, name);
  }
});

test("release workflows: only runs maker-zip on macOS in the unsigned artifact builder", async () => {
  const contents = await readFile(artifactBuilder, "utf8");

  has(contents, "npm run make -- --targets @electron-forge/maker-zip");
});

test("release workflows: keeps Linux release and benchmark runners off retired ubuntu-22.04 while holding the 22.04 build container and ABI check", async () => {
  const workflows = await readWorkflows();
  for (const { name, contents } of workflows) {
    assert.doesNotMatch(contents, /(?<![\w-])ubuntu-22\.04(?:-arm)?(?![\w-])/, `${name} names the retired ubuntu-22.04 runner (comments count too)`);
  }

  const builder = await readFile(artifactBuilder, "utf8");
  has(builder, '{"os":"ubuntu-24.04","platform":"linux-x64","artifact":"linux"}');
  has(builder, "FROM ubuntu:22.04@sha256:");
  assertAbiCheckFromWorkflowCommit(builder);
});
