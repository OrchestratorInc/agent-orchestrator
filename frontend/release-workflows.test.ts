import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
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

  it("builds release artifacts without restoring a shared cache", async () => {
    for (const name of ["build-artifacts.yml", "host-packages.yml", "linux-arm64-host.yml"]) {
      const contents = await readFile(path.join(workflowsDirectory, name), "utf8");
      const steps = contents.split(/\n {6}- /);
      const goSetups = steps.filter((step) => /uses:\s*actions\/setup-go@/.test(step));

      expect(goSetups.length, `${name} sets up Go`).toBeGreaterThan(0);
      for (const step of goSetups) {
        expect(step, `${name} setup-go`).toMatch(/^\s+cache:\s*false\s*$/m);
      }
      for (const step of steps.filter((step) => /uses:\s*actions\/setup-node@/.test(step))) {
        expect(step, `${name} setup-node`).not.toMatch(/^\s+cache:/m);
      }
      expect(contents, name).not.toMatch(/uses:\s*(?:actions\/cache(?:\/restore)?@|\.\/\.github\/actions\/setup-go-cached)/);
      expect(contents, name).not.toMatch(/type=gha|--cache-from/);
    }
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
    for (const [os, target] of [["macos-latest", "darwin-arm64"], ["macos-15-intel", "darwin-x64"], ["ubuntu-24.04", "linux-x64"]]) {
      expect(host).toContain(`- os: ${os}\n            target: ${target}`);
    }
    expect(host).toContain("FROM ubuntu:22.04@sha256:");
    expectAbiCheckFromWorkflowCommit(host);
    // The conductor stages artifacts/<target>-host/ao-host-<target>.tar.gz and merges digest-* fragments.
    expect(host).toContain("name: ${{ matrix.target }}-host\n          path: frontend/dist-artifact/ao-host-${{ matrix.target }}.tar.gz");
    expect(host).toContain("name: digest-${{ matrix.target }}-host");
    // Every host package, linux-arm64 included, is installed with scripts/install.sh in CI.
    expect(host).toContain('bash scripts/install.test.sh "frontend/dist-host/ao-host-$TARGET.tar.gz"');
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
});
