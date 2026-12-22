"""Run offline checks against isolated fixtures and optional packaged Electron."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def check_sources():
    for name in ["packages/mobile/package.json", "packages/mobile/app/_layout.tsx",
                 "packages/mobile/eas.json", "packages/cloud-client/src/client.ts"]:
        if (ROOT / name).exists():
            raise SystemExit("Unexpected remote client entry point " + name)
    for path in ["frontend/package.json", "frontend/acp-runtime/package.json", "package.json"]:
        manifest = json.loads((ROOT / path).read_text())
        for field in ["dependencies", "devDependencies", "optionalDependencies"]:
            for dependency in manifest.get(field, {}):
                if dependency.startswith(("@sentry/", "posthog", "electron-updater", "@workos-inc/")):
                    raise SystemExit("Unexpected direct dependency " + dependency)
    for file in [ROOT / "scripts/install.sh", ROOT / ".github/workflows/build-artifacts.yml",
                 ROOT / "frontend/scripts/prepare-package.mjs"]:
        text = file.read_text().lower()
        for term in ["orchestrator.inc/", "aoagents.dev/", "ao_release_posthog", "sentry-cli",
                     "github.com/orchestratorinc/", "useao.com/"]:
            if term in text:
                raise SystemExit("External release configuration in " + str(file))
    print("Source checks passed", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-only", action="store_true")
    parser.add_argument("--binary", type=Path, help="packaged Electron executable")
    args = parser.parse_args()
    check_sources()
    if args.source_only:
        return
    if sys.platform not in ("darwin", "linux"):
        raise SystemExit("BLOCKED Unix fixture and network observer required")
    go = shutil.which("go")
    node = shutil.which("node")
    if not go or not node:
        raise SystemExit("BLOCKED Go and Node required")
    with tempfile.TemporaryDirectory(prefix="ao-security-") as name:
        home = Path(name).resolve()
        tools = home / "tools"
        tools.mkdir(mode=0o700)
        for exe, target in [("go", go), ("node", node)]:
            (tools / exe).symlink_to(target)
        env = dict(HOME=str(home), TMPDIR=str(home), PATH=str(tools) + ":/usr/bin:/bin:/usr/sbin:/sbin",
                   GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0",
                   GOPROXY="off", GOWORK="off", GOTELEMETRY="off", GOFLAGS="-trimpath -p=1",
                   LANG="en_US.UTF-8" if sys.platform == "darwin" else "C.UTF-8")
        for key in ("GOCACHE", "GOMODCACHE", "GOTOOLCHAIN", "GOMAXPROCS"):
            if key in os.environ:
                env[key] = os.environ[key]
        for key in ("GOCACHE", "GOMODCACHE"):
            if key not in env:
                env[key] = subprocess.check_output([go, "env", key], cwd=ROOT / "backend", text=True,
                    env={**env, "HOME": os.environ["HOME"]}).strip()

        def run(*cmd, cwd=ROOT):
            subprocess.run(cmd, check=True, cwd=cwd, env=env)

        out = home / "bin"
        out.mkdir(mode=0o700)
        backend = ROOT / "backend"
        run(go, "build", "-ldflags=-s -w", "-o", str(out) + "/", "./cmd/ao", "./cmd/ao-chat-host",
            "./cmd/ao-mcp", cwd=backend)
        env["AO_E2E_LOCAL_BIN_DIR"] = str(out)
        packages = ["cli", "daemon", "agentlaunch", "config", "caller", "runfile", "localonly",
                    "domain", "mcpserver", "adapters/agent/stakpak", "lifecyclelog", "process", "gitdefault", "session_manager", "ports",
                    "service/systemcheck", "service/chat", "service/session", "service/project",
                    "httpd", "httpd/apispec/...", "storage/sqlite", "adapters/workspace/gitworktree",
                    "adapters/agent/codex", "adapters/agent/claudecode", "adapters/chatdriver/acp"]
        selected = "^Test(Local|LoadDefaults$|WorkerGuard|SessionWithoutCredentialCannotUseOperatorToken|SideCreationFromOlderExcerptUsesLatestCompletedAnchor|GetLaunchCommandMapsApprovalModes|GetLaunchCommandMapsPermissionModes|MissingCapabilitiesForPermissions|PermissionModeCatalogMatchesPreflight|ExplicitModeApprovalRequiresProviderConfirmation|UnsafePermissionRejectedOnLaunchAndResume|PermissionPolicyForMode|PersistentACPDriverReplaysOnePermissionAndOriginalResponder|DestroyDiscardStillRefusesDirtyWorktree|BrowserBoundary|ScriptTrust|ResolveNeverContacts|ManagedGit|Build_MatchesEmbedded|Build_LocalOnly|RouteSpecParity|ServerLifecycle|ServerShutdownEndpoint|NewLoggerPersists|RotatingLogFile|PendingACPApprovalSurvivesDaemonSIGKILL|FirstTaskStartupRetryAfterDaemonSIGKILL|UsageLimitDaemonAutomaticallyResumesBothProviders)"
        tests = [go, "test", "-json", "-ldflags=-s -w", "-count=1", "-timeout=5m", "-run", selected,
                 *["./internal/" + name for name in packages], "./pkg/agentruntime", "./e2e"]
        results = Counter()
        with subprocess.Popen(tests, cwd=backend, env=env, stdout=subprocess.PIPE, text=True) as proc:
            for line in proc.stdout:
                event = json.loads(line)
                action, name = event["Action"], event.get("Test")
                if name and action in ("pass", "fail", "skip"):
                    results[action] += 1
                if action in ("fail", "build-fail", "build-output"):
                    print(event.get("Package", "build"), name or action, event.get("Output", ""), flush=True)
            status = proc.wait()
        print("Go including subtests", dict(results), flush=True)
        if status or results["fail"] or not results["pass"]:
            raise SystemExit("Go verification failed")
        run(node, "node_modules/vitest/vitest.mjs", "run", "--config", "vite.renderer.config.ts",
            "--maxWorkers=2", "src/main/local-security.test.ts", "src/main/main-error-capture.test.ts",
            "src/main/desktop-log.test.ts", "src/main/side-launch-recovery.test.ts",
            "src/preload.test.ts", cwd=ROOT / "frontend")
        observer = ROOT / "test/network/observe.py"
        run(sys.executable, observer, "--ao", out / "ao")
        if args.binary:
            run(sys.executable, observer, "--binary", args.binary.resolve(strict=True))
        else:
            print("Packaged Electron NOT RUN. Supply --binary to include it.")


if __name__ == "__main__":
    main()
