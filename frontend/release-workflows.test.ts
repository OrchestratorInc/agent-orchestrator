import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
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

type WorkflowSource = { name: string; contents: string };

function findReleaseMutationViolations(workflows: WorkflowSource[]) {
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
function expectAbiCheckFromWorkflowCommit(workflow: string) {
  expect(workflow).toMatch(
    /ref: \$\{\{ github\.workflow_sha \}\}\n\s+path: abi-tools\n\s+sparse-checkout: frontend\/scripts\/check-linux-abi\.mjs/,
  );
  expect(workflow).toContain("node ../abi-tools/frontend/scripts/check-linux-abi.mjs");
  expect(workflow).not.toMatch(/-f (?:\.\/)?scripts\/check-linux-abi\.mjs/);
}

// The Node 26 packaging bug (electron/forge#4277) is extract-zip@2 -> yauzl@2
// stopping partway through the Electron zip while forge still exits 0 with an
// empty out/. The package.json override swaps in Electron's own extractor; the
// tests below keep that pin from silently regenerating away.
const EXTRACTOR_OVERRIDE = "npm:@electron-internal/extract-zip@1.0.5";

function buildStoredZip(entries: Record<string, string>): Buffer {
  const name = (text: string) => Buffer.from(text, "utf8");
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [entryName, contents] of Object.entries(entries)) {
    const data = Buffer.from(contents, "utf8");
    const header = name(entryName);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30 + header.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(24576, 10);
    local.writeUInt16LE(23937, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(header.length, 26);
    header.copy(local, 30);
    parts.push(local, data);
    const centralEntry = Buffer.alloc(46 + header.length);
    centralEntry.writeUInt32LE(0x02014b50, 0);
    centralEntry.writeUInt16LE(20, 4);
    centralEntry.writeUInt16LE(20, 6);
    centralEntry.writeUInt16LE(24576, 12);
    centralEntry.writeUInt16LE(23937, 14);
    centralEntry.writeUInt32LE(crc, 16);
    centralEntry.writeUInt32LE(data.length, 20);
    centralEntry.writeUInt32LE(data.length, 24);
    centralEntry.writeUInt16LE(header.length, 28);
    centralEntry.writeUInt32LE(offset, 42);
    header.copy(centralEntry, 46);
    central.push(centralEntry);
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

describe("desktop release workflows", () => {
  const workflowsDirectory = path.join(repositoryRoot, ".github", "workflows");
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

  it("removes obsolete public release mutation workflows", async () => {
    for (const name of [
      "frontend-release.yml",
      "feature-release-cleanup.yml",
    ]) {
      await expect(
        stat(path.join(workflowsDirectory, name)),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("prevents a public desktop tag publisher from returning", async () => {
    const workflows = await readWorkflows();

    expect(workflows.map(({ contents }) => contents).join("\n")).not.toContain(
      "desktop-v*",
    );
  });

  it("prevents public workflows from mutating releases or release tags", async () => {
    const workflows = await readWorkflows();

    expect(findReleaseMutationViolations(workflows)).toEqual([]);
  });

  it("recognizes multiline mutations without rejecting allowed workflows", () => {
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
      expect(findReleaseMutationViolations([workflow])).not.toEqual([]);
    }
    expect(findReleaseMutationViolations(allowed)).toEqual([]);
  });

  it("keeps the conductor artifact builder dispatchable and read-only", async () => {
    const contents = await readFile(artifactBuilder, "utf8");

    expect(contents).toContain("workflow_dispatch:");
    expect(contents).toMatch(/permissions:\s*\n\s*contents:\s*read/);
    expect(contents).not.toContain("contents: write");
    expect(contents).not.toContain("${{ secrets.");
    expect(contents).not.toMatch(
      /(?:gh release|electron-forge publish|npm run publish)/,
    );
  });

  it("requires the WorkOS client ID for unsigned artifacts", async () => {
    const contents = await readFile(artifactBuilder, "utf8");

    expect(contents).toContain(
      "VITE_WORKOS_CLIENT_ID: ${{ vars.VITE_WORKOS_CLIENT_ID }}",
    );
    expect(contents).toContain(
      "Repository variable VITE_WORKOS_CLIENT_ID is required",
    );
  });

  it("marks artifacts as published builds and hands Sentry source maps to the conductor", async () => {
    const contents = await readFile(artifactBuilder, "utf8");

    expect(contents).toContain('AO_PUBLISHED_BUILD: "1"');
    expect(contents).toContain("name: sentry-sourcemaps-${{ matrix.platform }}");
    expect(contents).toContain("frontend/.vite/renderer/main_window/assets/*.js.map");
  });

  it("builds the Linux arm64 host package natively in every release build", async () => {
    const builder = await readFile(artifactBuilder, "utf8");
    const host = await readFile(path.join(workflowsDirectory, "linux-arm64-host.yml"), "utf8");

    expect(builder).toContain("uses: ./.github/workflows/linux-arm64-host.yml");
    expect(builder).toContain("needs: [build, host-linux-arm64, host-packages]");
    expect(host).toContain("workflow_call:");
    expect(host).toContain("runs-on: ubuntu-24.04-arm");
    expect(host).toContain("FROM ubuntu:22.04@sha256:");
    expectAbiCheckFromWorkflowCommit(host);
    expect(host).toMatch(/permissions:\s*\n\s*contents:\s*read/);
    expect(host).not.toContain("${{ secrets.");
    // setup-self-hosted.sh downloads this exact asset name.
    expect(host).toContain("name: linux-arm64-host\n          path: frontend/dist-artifact/ao-host-linux-arm64.tar.gz");
    expect(host).toContain("name: digest-linux-arm64-host");
    expect(host).toContain("github.event.pull_request.number || github.run_id");
  });

  it("builds the macOS and Linux x64 host packages install.sh downloads in every release build", async () => {
    const builder = await readFile(artifactBuilder, "utf8");
    const host = await readFile(path.join(workflowsDirectory, "host-packages.yml"), "utf8");
    const arm64 = await readFile(path.join(workflowsDirectory, "linux-arm64-host.yml"), "utf8");

    expect(builder).toContain("uses: ./.github/workflows/host-packages.yml");
    expect(host).toContain("workflow_call:");
    expect(host).toMatch(/permissions:\s*\n\s*contents:\s*read/);
    // Unsigned here, like the app: the release conductor signs the macOS ones.
    expect(host).not.toContain("${{ secrets.");
    for (const [target, format] of [["darwin-arm64", "tar.gz"], ["darwin-x64", "tar.gz"], ["linux-x64", "tar.gz"], ["windows-x64", "zip"], ["windows-arm64", "zip"]]) {
      expect(host).toContain(`"target":"${target}","format":"${format}"`);
    }
    expect(host).toContain("FROM ubuntu:22.04@sha256:");
    expectAbiCheckFromWorkflowCommit(host);
    // The conductor stages artifacts/<target>-host/ao-host-<target>.<format> and merges digest-* fragments.
    expect(host).toContain("name: ${{ matrix.target }}-host\n          path: frontend/dist-artifact/ao-host-${{ matrix.target }}.${{ matrix.format }}");
    expect(host).toContain("name: digest-${{ matrix.target }}-host");
    // Every host package, linux-arm64 included, is installed with scripts/install.sh in CI.
    expect(host).toContain('bash scripts/install.test.sh "frontend/dist-host/ao-host-$TARGET.tar.gz"');
    expect(host).toContain('pwsh -NoProfile -File scripts/install.test.ps1 "frontend/dist-host/ao-host-$env:TARGET.zip"');
    expect(arm64).toContain("bash scripts/install.test.sh frontend/dist-host/ao-host-linux-arm64.tar.gz");
    expect(host).toContain("github.event.pull_request.number || github.run_id");
  });

  it("takes Teams for stable builds only from the VITE_AO_TEAMS repository variable", async () => {
    const contents = await readFile(artifactBuilder, "utf8");

    expect(contents).toContain("VITE_AO_TEAMS: ${{ vars.VITE_AO_TEAMS }}");
    // Never forced on in the workflow itself: stable gets Teams only when
    // someone sets the variable.
    expect(contents).not.toMatch(/VITE_AO_TEAMS:\s*["']?on\b/);
  });

  it("installs the pinned private browser engine via ephemeral github.token and verifies the bundle", async () => {
    const contents = await readFile(artifactBuilder, "utf8");

    expect(contents).toMatch(/permissions:\s*\n\s*contents:\s*read\s*\n\s*packages:\s*read/);
    expect(contents).not.toContain("${{ secrets.");
    expect(contents).toContain("NODE_AUTH_TOKEN: ${{ github.token }}");
    // Stages into an isolated temp prefix with --ignore-scripts so npm never mutates
    // frontend's node_modules tree or trips on electron/node-gyp git deps.
    expect(contents).toContain('cp browser-engine/package.json browser-engine/package-lock.json "$TMP_ENGINE/"');
    expect(contents).toContain(
      '(cd "$TMP_ENGINE" && NPM_CONFIG_USERCONFIG="$USERCONFIG_PATH" npm ci --ignore-scripts)',
    );
    expect(contents).not.toMatch(/npm install[^\n]*browser-engine/);
    // Uses a temporary .npmrc + staging dir with literal token env reference and Windows cygpath support.
    expect(contents).toContain('NPMRC_FILE="$(mktemp "${RUNNER_TEMP}/ao-engine-XXXXXX.npmrc")"');
    expect(contents).toContain('TMP_ENGINE="$(mktemp -d "${RUNNER_TEMP}/ao-engine-stage-XXXXXX")"');
    expect(contents).toContain("trap 'rm -rf \"$NPMRC_FILE\" \"$TMP_ENGINE\"' EXIT");
    expect(contents).toContain('chmod 600 "$NPMRC_FILE"');
    expect(contents).toContain("//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}");
    expect(contents).toContain('cygpath -w "$NPMRC_FILE"');
    expect(contents).toContain('cygpath -w "$TMP_ENGINE"');
    expect(contents).toContain('STAGED_DIR="$PREFIX_PATH" node -e');
    expect(contents).toContain("if [ ! -d node_modules/@orchestratorinc/browser-engine ]; then");
    // Fails closed on official OrchestratorInc releases, falls back with warning on forks.
    expect(contents).toContain('if [ "${GITHUB_REPOSITORY:-}" = "OrchestratorInc/agent-orchestrator" ]; then');
    expect(contents).toContain("::error::Failed to install @orchestratorinc/browser-engine for official release build.");
    expect(contents).toContain("::warning::Could not install @orchestratorinc/browser-engine;");
    expect(contents).toContain('echo "AO_REQUIRE_PRIVATE_BROWSER_ENGINE=1" >> "$GITHUB_ENV"');
    // Post-make verification step asserts hoisted runtime and non-stub worker.
    expect(contents).toContain("name: Verify private browser engine bundle");
    // A renamed script would silently skip the engine in official builds.
    expect(contents).toContain("if: hashFiles('frontend/scripts/resolve-browser-engine.mjs') != ''");
    await expect(stat(path.join(repositoryRoot, "frontend/scripts/resolve-browser-engine.mjs"))).resolves.toBeTruthy();
    expect(contents).toContain("if: env.AO_REQUIRE_PRIVATE_BROWSER_ENGINE == '1'");
    expect(contents).toContain("node_modules/quickjs-emscripten");
    expect(contents).toContain(
      "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm",
    );
    expect(contents).toContain('.vite/build/browser-repl-worker.js');
    expect(contents).toContain("20000");
    expect(contents).toContain("BROWSER_ENGINE_UNAVAILABLE");
    expect(contents).toContain("sourcesContent");
  });

  it("locks the private browser engine and every package it pulls in", async () => {
    const engineDir = path.join(repositoryRoot, "frontend/browser-engine");
    const manifest = JSON.parse(await readFile(path.join(engineDir, "package.json"), "utf8"));
    const lock = JSON.parse(await readFile(path.join(engineDir, "package-lock.json"), "utf8"));
    const pinned = manifest.dependencies["@orchestratorinc/browser-engine"];
    const { "": root, ...packages } = lock.packages as Record<string, Record<string, unknown>>;

    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(root!.dependencies).toEqual(manifest.dependencies);
    expect(packages["node_modules/@orchestratorinc/browser-engine"]?.version).toBe(pinned);
    for (const [name, entry] of Object.entries(packages)) {
      expect(entry.integrity, name).toMatch(/^sha512-/);
      expect(entry.resolved, name).toMatch(/^https:\/\/(registry\.npmjs\.org|npm\.pkg\.github\.com)\//);
    }
  });

  it("only runs maker-zip on macOS in the unsigned artifact builder", async () => {
    const contents = await readFile(artifactBuilder, "utf8");

    expect(contents).toContain("npm run make -- --targets @electron-forge/maker-zip");
  });

  it("keeps Linux release and benchmark runners off retired ubuntu-22.04 while holding the 22.04 build container and ABI check", async () => {
    const workflows = await readWorkflows();
    for (const { name, contents } of workflows) {
      expect(contents, `${name} names the retired ubuntu-22.04 runner (comments count too)`).not.toMatch(/(?<![\w-])ubuntu-22\.04(?:-arm)?(?![\w-])/);
    }

    const builder = await readFile(artifactBuilder, "utf8");
    expect(builder).toContain('{"os":"ubuntu-24.04","platform":"linux-x64","artifact":"linux"}');
    expect(builder).toContain("FROM ubuntu:22.04@sha256:");
    expectAbiCheckFromWorkflowCommit(builder);
  });

  it("keeps every locked extract-zip on the Electron-internal extractor", async () => {
    const manifest = JSON.parse(
      await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
    ) as { overrides: Record<string, string> };
    const lock = JSON.parse(
      await readFile(path.join(repositoryRoot, "package-lock.json"), "utf8"),
    ) as { packages: Record<string, { version?: string; resolved?: string }> };

    expect(manifest.overrides["extract-zip"]).toBe(EXTRACTOR_OVERRIDE);

    const entries = Object.entries(lock.packages).filter(
      ([name]) => name === "node_modules/extract-zip" || name.endsWith("/node_modules/extract-zip"),
    );
    expect(entries.length).toBeGreaterThan(0);
    for (const [name, entry] of entries) {
      expect(entry.version, name).toBe("1.0.5");
      expect(entry.resolved, name).toMatch(/@electron-internal\/extract-zip\/-\/extract-zip-1\.0\.5\.tgz$/);
    }
  });

  it("extracts every zip entry with the extractor the packager resolves (exit-0 canary)", async (ctx) => {
    type Extractor = (zipPath: string, options: { dir: string }) => Promise<void>;
    const require = createRequire(
      path.join(repositoryRoot, "node_modules", "@electron", "packager", "package.json"),
    );
    let extractZip: Extractor;
    try {
      // The extractor is ESM-only; the packager reaches it through .default.
      const mod: { default?: Extractor } = require("extract-zip");
      extractZip = mod.default ?? (mod as unknown as Extractor);
    } catch {
      // Fresh checkouts and the mac-native node --test lane have no node_modules.
      ctx.skip();
      return;
    }

    const entries = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [
        `pkg/dir-${index % 4}/entry-${index}.txt`,
        `payload ${index}\n`.repeat(index + 1),
      ]),
    );
    const workdir = await mkdtemp(path.join(os.tmpdir(), "ao-extract-zip-canary-"));
    try {
      const zipPath = path.join(workdir, "fixture.zip");
      await writeFile(zipPath, buildStoredZip(entries));
      const out = path.join(workdir, "out");
      await mkdir(out, { recursive: true });
      await extractZip(zipPath, { dir: out });
      for (const [name, contents] of Object.entries(entries)) {
        expect(await readFile(path.join(out, name), "utf8"), name).toBe(contents);
      }
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });
});
