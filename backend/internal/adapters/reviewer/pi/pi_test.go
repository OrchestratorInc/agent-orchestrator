package pi

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/reviewgateway"
)

func testReviewer(output string) *Reviewer {
	return &Reviewer{
		resolveBinary: func(context.Context) (string, error) { return "pi", nil },
		runProbe:      func(*exec.Cmd) ([]byte, error) { return []byte(output), nil },
	}
}

func testInvocation(t *testing.T, runID, prURL, targetSHA string) ports.ReviewInvocation {
	t.Helper()
	root := t.TempDir()
	promptRoot := filepath.Join(root, "prompts")
	if err := os.MkdirAll(promptRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	taskPath := filepath.Join(promptRoot, runID+"-task.md")
	if err := os.WriteFile(taskPath, []byte("review task"), 0o600); err != nil {
		t.Fatal(err)
	}
	return ports.ReviewInvocation{
		ReviewerID: "review-worker-1", RunID: runID, WorkerSessionID: "worker-1",
		PRURL: prURL, TargetSHA: targetSHA,
		WorkspacePath: filepath.Join(root, "worktree"), DataDir: filepath.Join(root, "ao-data"),
		Prompt: "Read and follow the AO review task.", TaskPromptFile: taskPath, TaskPromptRoot: promptRoot,
	}
}

func readActiveManifest(t *testing.T, pointerPath string) reviewgateway.Manifest {
	t.Helper()
	manifestPath, err := os.ReadFile(pointerPath)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(strings.TrimSpace(string(manifestPath)))
	if err != nil {
		t.Fatal(err)
	}
	var manifest reviewgateway.Manifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	return manifest
}

func TestExtensionRejectsCommandInjectionSurfaces(t *testing.T) {
	text := string(extensionSource)
	// The model never supplies a command line: the sole process helper receives
	// only fixed executable names, and every subprocess receives an argv array.
	runCall := regexp.MustCompile(`run\(pi,\s*([^,]+),`)
	for _, match := range runCall.FindAllStringSubmatch(text, -1) {
		if match[1] != `"git"` && match[1] != `"gh"` && match[1] != `"ao"` {
			t.Fatalf("extension has non-constant executable in %q", match[0])
		}
	}
	for _, want := range []string{
		`ref.startsWith("-")`,
		`!/^[A-Za-z0-9._/@{}~^+-]+$/.test(ref)`,
		`args.push("--", params.path)`,
		`normalized.split("/").includes("..")`,
		`authorizedTask(params.runId, params.prUrl, params.targetSha)`,
		`task.prUrl !== prUrl || task.targetSha !== targetSha`,
		`commit_id: task.targetSha`,
		`manifest.tasks.some((task) => task.runId === review.runId)`,
		`writeFile(input, JSON.stringify`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("extension missing injection guard %q", want)
		}
	}
	for _, unsafe := range []string{"shell: true", "sh -c", "bash -c", "execSync", "spawn("} {
		if strings.Contains(text, unsafe) {
			t.Fatalf("extension contains unsafe command surface %q", unsafe)
		}
	}
	for _, staleAuthority := range []string{"async function taskText", "tasks.includes(params.prUrl)", "tasks.includes(`run"} {
		if strings.Contains(text, staleAuthority) {
			t.Fatalf("extension retains historical prompt authorization %q", staleAuthority)
		}
	}
}

func TestReviewCommandIsInteractiveAndIsolated(t *testing.T) {
	inv := testInvocation(t, "run-1", "https://github.com/acme/widgets/pull/42", "0123456789abcdef")
	inv.Config = ports.AgentConfig{Model: "  provider-b/vendor/model-b  ", Effort: " high "}
	r := testReviewer("provider  model  context  max-out  thinking  images\nprovider-b  vendor/model-b  128K  16K  yes  no")
	inv.Prompt = "Read and follow the AO review task in `/ao/task.md`."
	inv.SystemPromptFile = filepath.Join(inv.TaskPromptRoot, "system.md")
	spec, err := r.ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}
	joined := strings.Join(spec.Argv, "\n")
	for _, forbidden := range []string{"--print", "-p", "--mode", "json", "rpc"} {
		if slices.Contains(spec.Argv, forbidden) {
			t.Fatalf("interactive reviewer argv contains forbidden %q: %#v", forbidden, spec.Argv)
		}
	}
	for _, required := range append(requiredFlags, "--append-system-prompt") {
		if !strings.Contains(joined, required) {
			t.Fatalf("argv missing %q: %#v", required, spec.Argv)
		}
	}
	if !strings.Contains(joined, "ao_read,ao_search,git_inspect,github_post_review,ao_review_submit") {
		t.Fatalf("argv missing exact tool allowlist: %#v", spec.Argv)
	}
	want := []string{"--model", "provider-b/vendor/model-b", "--thinking", "high", inv.Prompt}
	if len(spec.Argv) < len(want) || !slices.Equal(spec.Argv[len(spec.Argv)-len(want):], want) {
		t.Fatalf("expected reviewer model and effort before prompt, got %#v", spec.Argv)
	}
	if spec.Env["AO_PI_REVIEW_SESSION"] != "worker-1" || spec.Env["AO_PI_REVIEW_PROMPT_ROOT"] != inv.TaskPromptRoot || spec.Env["AO_PI_REVIEW_MANIFEST_POINTER"] == "" {
		t.Fatalf("env = %#v", spec.Env)
	}
	wantProfileRoot := filepath.Join(inv.DataDir, "reviewer-runtime", inv.ReviewerID)
	if spec.Env["HOME"] != filepath.Join(wantProfileRoot, "config") ||
		spec.Env["XDG_CONFIG_HOME"] != filepath.Join(wantProfileRoot, "config") ||
		spec.Env["XDG_STATE_HOME"] != filepath.Join(wantProfileRoot, "state") ||
		spec.Env["XDG_CACHE_HOME"] != filepath.Join(wantProfileRoot, "cache") ||
		spec.Env["TMPDIR"] != filepath.Join(wantProfileRoot, "tmp") {
		t.Fatalf("Pi reviewer must use AO-owned profile roots, env = %#v", spec.Env)
	}
	manifest := readActiveManifest(t, spec.Env["AO_PI_REVIEW_MANIFEST_POINTER"])
	if len(manifest.Tasks) != 1 || manifest.Tasks[0].RunID != inv.RunID || manifest.Tasks[0].PRURL != inv.PRURL || manifest.Tasks[0].TargetSHA != inv.TargetSHA {
		t.Fatalf("active manifest = %+v", manifest)
	}
	extensionPath := filepath.Join(inv.TaskPromptRoot, extensionFilename)
	data, err := os.ReadFile(extensionPath)
	if err != nil {
		t.Fatalf("read materialized extension: %v", err)
	}
	text := string(data)
	for _, want := range []string{"--no-pager", "--no-ext-diff", "github_post_review", "ao_review_submit"} {
		if !strings.Contains(text, want) {
			t.Fatalf("extension missing %q", want)
		}
	}
	for _, forbidden := range []string{"createBashTool", `name: "bash"`, "git commit", "git push"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("extension contains forbidden unrestricted surface %q", forbidden)
		}
	}
}

func TestReviewCommandRejectsUnavailableModelBeforeReplacingManifest(t *testing.T) {
	t.Setenv("PI_CODING_AGENT_DIR", piHost(t, map[string]string{
		authFile:     `{"old":{}}`,
		modelsFile:   `{"providers":{"old":{}}}`,
		settingsFile: `{"defaultModel":"old"}`,
	}))
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	r := testReviewer("")
	spec, err := r.ReviewCommand(t.Context(), inv)
	if err != nil {
		t.Fatal(err)
	}
	inv.RunID = "run-2"
	inv.Config.Model = "provider-b/unknown"
	live := spec.Env["PI_CODING_AGENT_DIR"]
	signIns := spec.Env["AO_PI_REVIEW_SIGN_INS"]
	if err := os.WriteFile(signIns, []byte(`{"signed-out":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	before := map[string]string{}
	for _, path := range []string{
		filepath.Join(live, authFile), filepath.Join(live, modelsFile), filepath.Join(live, settingsFile),
		filepath.Join(filepath.Dir(live), seedMarkerFilename), signIns,
	} {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		before[path] = contentHash(data)
	}
	host := piHost(t, map[string]string{
		authFile:     `{"new":{}}`,
		modelsFile:   `{"providers":{"new":{}}}`,
		settingsFile: `{"defaultModel":"new"}`,
	})
	inv.ProjectEnv = map[string]string{"PI_CODING_AGENT_DIR": host, "PROJECT_SETTING": "example"}
	for _, diagnostic := range []string{
		`Warning: No models match pattern "provider-b/unknown"`,
		`Error: Model "provider-b/unknown" not found. Use --list-models to see available models.`,
		`Warning: Model "unknown" not found for provider "provider-b". Using custom model id.`,
	} {
		var probeHome string
		r.runProbe = func(cmd *exec.Cmd) ([]byte, error) {
			want := []string{"--models", inv.Config.Model, "--model", inv.Config.Model, "--list-models"}
			if len(cmd.Args) < len(want) || !slices.Equal(cmd.Args[len(cmd.Args)-len(want):], want) || !slices.Contains(cmd.Args, "--offline") {
				t.Fatalf("unexpected Pi model probe: %q", cmd.Args)
			}
			for _, entry := range cmd.Env {
				if home, ok := strings.CutPrefix(entry, "HOME="); ok {
					probeHome = home
				}
			}
			candidate := filepath.Join(probeHome, ".pi", "agent")
			if probeHome == "" || candidate == live || candidate == host ||
				!slices.Contains(cmd.Env, "PI_CODING_AGENT_DIR="+candidate) || !slices.Contains(cmd.Env, "PROJECT_SETTING=example") {
				t.Fatal("expected an isolated Pi profile with the project environment")
			}
			if data, err := os.ReadFile(filepath.Join(candidate, settingsFile)); err != nil || string(data) != `{"defaultModel":"new"}` {
				t.Fatal("probe did not see the proposed default")
			}
			return []byte(diagnostic + "\nprovider  model  context\nprovider-a  other  128K\n"), nil
		}
		if _, err := r.ReviewCommand(t.Context(), inv); err == nil || !strings.Contains(err.Error(), inv.Config.Model) {
			t.Fatalf("expected unavailable model error for %q, got %v", diagnostic, err)
		}
		if _, err := os.Stat(probeHome); !os.IsNotExist(err) {
			t.Fatal("probe profile not removed")
		}
		for path, hash := range before {
			if data, err := os.ReadFile(path); err != nil || contentHash(data) != hash {
				t.Errorf("rejection changed %s", filepath.Base(path))
			}
		}
	}
	if got := readActiveManifest(t, spec.Env["AO_PI_REVIEW_MANIFEST_POINTER"]).Tasks; len(got) != 1 || got[0].RunID != "run-1" {
		t.Fatalf("rejected launch replaced the current review: %+v", got)
	}
}

func TestReviewCommandPreservesChangesDuringModelProbe(t *testing.T) {
	t.Setenv("PI_CODING_AGENT_DIR", piHost(t, map[string]string{settingsFile: `{"defaultModel":"old"}`}))
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	r := testReviewer("")
	spec, err := r.ReviewCommand(t.Context(), inv)
	if err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], settingsFile)
	inv.RunID = "run-2"
	inv.Config.Model = "test/new"
	inv.ProjectEnv = map[string]string{"PI_CODING_AGENT_DIR": piHost(t, map[string]string{settingsFile: `{"defaultModel":"new"}`})}
	const catalog = "provider  model  context\ntest  new  128K\n"
	const edited = `{"defaultModel":"old","theme":"local"}`
	r.runProbe = func(*exec.Cmd) ([]byte, error) {
		if err := os.WriteFile(settings, []byte(edited), 0o600); err != nil {
			t.Fatal(err)
		}
		return []byte(catalog), nil
	}
	if _, _, err := r.ReviewRestoreCommand(t.Context(), inv); err == nil || !strings.Contains(err.Error(), "profile changed") {
		t.Fatalf("expected a profile conflict, got %v", err)
	}
	if got := readActiveManifest(t, spec.Env["AO_PI_REVIEW_MANIFEST_POINTER"]).Tasks; len(got) != 1 || got[0].RunID != "run-1" {
		t.Fatalf("stale probe replaced the current review: %+v", got)
	}
	if data, err := os.ReadFile(settings); err != nil || string(data) != edited {
		t.Fatal("overwrote the reviewer's edit")
	}
	if _, err := testReviewer(catalog).ReviewCommand(t.Context(), inv); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(settings); err != nil || string(data) != `{"defaultModel":"new","theme":"local"}` {
		t.Fatal("retry did not merge the new default with the local setting")
	}
}

func TestModelCheckBindsSeedToValidatedProfile(t *testing.T) {
	files := map[string]string{
		authFile:     `{"checked":{}}`,
		modelsFile:   `{"providers":{"checked":{}}}`,
		settingsFile: `{"defaultModel":"checked"}`,
	}
	host := piHost(t, files)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	live, err := prepareManifest(inv)
	if err != nil {
		t.Fatal(err)
	}
	r := testReviewer("provider  model  context\nchecked  checked  128K\n")
	plan, err := r.checkModel(t.Context(), inv, live, "pi", host, "checked/checked")
	if err != nil {
		t.Fatal(err)
	}
	for name := range files {
		if err := os.WriteFile(filepath.Join(host, name), []byte(`{}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	signIns := filepath.Join(live.ConfigRoot, ".pi", signInsFilename)
	if err := os.MkdirAll(filepath.Dir(signIns), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(signIns, []byte(`{"new":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := plan.apply(t.Context(), live.ConfigRoot, hookutil.AtomicWriteFile); err == nil {
		t.Fatal("accepted a reviewer's stale sign-in snapshot")
	}
	if err := os.Remove(signIns); err != nil {
		t.Fatal(err)
	}
	if err := plan.apply(t.Context(), live.ConfigRoot, hookutil.AtomicWriteFile); err != nil {
		t.Fatal(err)
	}
	for name, want := range files {
		if got, err := os.ReadFile(filepath.Join(live.ConfigRoot, ".pi", "agent", name)); err != nil || string(got) != want {
			t.Errorf("late host edit changed the validated %s", name)
		}
	}
}

func TestReviewCommandReclaimsOnlyAbandonedProbes(t *testing.T) {
	t.Setenv("PI_CODING_AGENT_DIR", piHost(t, nil))
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	live, err := prepareManifest(inv)
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(live.TempRoot, probePrefix)
	if err != nil {
		t.Fatal(err)
	}
	probe, err := reviewgateway.PrepareHostTrustedEnvironment(dir, inv.ReviewerID)
	if err != nil {
		t.Fatal(err)
	}
	agent := filepath.Join(probe.ConfigRoot, ".pi", "agent")
	if err := os.MkdirAll(agent, 0o700); err != nil {
		t.Fatal(err)
	}
	auth := filepath.Join(agent, authFile)
	if err := os.WriteFile(auth, []byte(`{"old":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	unrelated, err := os.MkdirTemp(live.TempRoot, probePrefix)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := datadirlock.AcquireNamed(t.Context(), live.Root, profileLockFilename, 0)
	if err != nil {
		t.Fatal(err)
	}
	r := testReviewer("")
	_, busy := r.ReviewCommand(t.Context(), inv)
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(auth); err != nil || !errors.Is(busy, datadirlock.ErrLocked) {
		t.Fatalf("active probe was not protected: %v, %v", err, busy)
	}
	if _, err := r.ReviewCommand(t.Context(), inv); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("abandoned probe survived the next launch")
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Fatal("removed an unrelated temporary directory")
	}
}

func TestSequentialReviewMessagesReplaceRatherThanAccumulateAuthority(t *testing.T) {
	r := testReviewer("")
	first := testInvocation(t, "run-1", "https://github.com/acme/widgets/pull/41", "1111111111111111")
	spec, err := r.ReviewCommand(context.Background(), first)
	if err != nil {
		t.Fatal(err)
	}
	pointer := spec.Env["AO_PI_REVIEW_MANIFEST_POINTER"]
	if got := readActiveManifest(t, pointer).Tasks; len(got) != 1 || got[0].RunID != "run-1" {
		t.Fatalf("first active tasks = %+v", got)
	}

	second := first
	second.RunID = "run-2"
	second.PRURL = "https://github.com/acme/widgets/pull/42"
	second.TargetSHA = "2222222222222222"
	second.TaskPromptFile = filepath.Join(second.TaskPromptRoot, "run-2-task.md")
	if err := os.WriteFile(second.TaskPromptFile, []byte("second review task"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := r.ReviewMessage(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	manifest := readActiveManifest(t, pointer)
	if len(manifest.Tasks) != 1 || manifest.Tasks[0].RunID != "run-2" || manifest.Tasks[0].PRURL != second.PRURL || manifest.Tasks[0].TargetSHA != second.TargetSHA {
		t.Fatalf("second active manifest retained stale authority: %+v", manifest)
	}
}

func TestReviewCommandPreflightShapeNeedsNoPromptRoot(t *testing.T) {
	spec, err := testReviewer("").ReviewCommand(context.Background(), ports.ReviewInvocation{WorkspacePath: "/ws"})
	if err != nil {
		t.Fatalf("ReviewCommand: %v", err)
	}
	if !slices.Equal(spec.Argv, []string{"pi"}) {
		t.Fatalf("argv = %#v", spec.Argv)
	}
}

func TestReviewPreflightRequiresIsolationFlags(t *testing.T) {
	help := strings.Join(requiredFlags, "\n")
	if err := testReviewer(help).ReviewPreflight(context.Background(), "/ws"); err != nil {
		t.Fatalf("ReviewPreflight: %v", err)
	}
	missing := testReviewer(strings.Replace(help, "--no-builtin-tools", "", 1))
	if err := missing.ReviewPreflight(context.Background(), "/ws"); err == nil || !strings.Contains(err.Error(), "--no-builtin-tools") {
		t.Fatalf("missing flag error = %v", err)
	}
}

func TestReviewMessageAndEscapeCancel(t *testing.T) {
	r := testReviewer("")
	inv := testInvocation(t, "run-next", "https://github.com/acme/widgets/pull/43", "3333333333333333")
	inv.Prompt = "next task"
	message, err := r.ReviewMessage(context.Background(), inv)
	if err != nil || message != "next task" {
		t.Fatalf("ReviewMessage = %q, %v", message, err)
	}
	cancel, err := r.ReviewCancel(context.Background())
	if err != nil || cancel.Mode != ports.ReviewCancelInput || cancel.Input != "\x1b" {
		t.Fatalf("ReviewCancel = %+v, %v", cancel, err)
	}
}

func TestErrorOriginStack(t *testing.T) {
	err := testReviewer("").ReviewPreflight(context.Background(), "/ws")
	errorstest.RequireOriginStack(t, err, "adapters/reviewer/pi")
}

func TestReviewCommandSeedsHostPiConfigWithoutMutatingIt(t *testing.T) {
	host := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", host)
	files := map[string]string{
		"auth.json":     `{"anthropic":{"type":"api_key","key":"sk-test"}}`,
		"models.json":   `{"providers":{"easycliproxy":{}}}`,
		"settings.json": `{"defaultProvider":"easycliproxy","defaultModel":"gpt-6.2-sol","theme":"x"}`,
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(host, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	agentDir := filepath.Join(spec.Env["HOME"], ".pi", "agent")
	if spec.Env["PI_CODING_AGENT_DIR"] != agentDir {
		t.Fatalf("child PI_CODING_AGENT_DIR = %q, want seeded %q", spec.Env["PI_CODING_AGENT_DIR"], agentDir)
	}
	for _, name := range []string{"auth.json", "models.json"} {
		got, err := os.ReadFile(filepath.Join(agentDir, name))
		if err != nil || string(got) != files[name] {
			t.Fatalf("%s not seeded: %q err=%v", name, got, err)
		}
		if fi, _ := os.Lstat(filepath.Join(agentDir, name)); fi.Mode()&os.ModeSymlink != 0 {
			t.Fatalf("%s must be a copy, not a symlink", name)
		}
	}
	var settings map[string]any
	raw, err := os.ReadFile(filepath.Join(agentDir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &settings); err != nil {
		t.Fatal(err)
	}
	if settings["defaultProvider"] != "easycliproxy" || settings["defaultModel"] != "gpt-6.2-sol" {
		t.Fatalf("defaults not seeded: %v", settings)
	}
	if _, leaked := settings["theme"]; leaked {
		t.Fatalf("unrelated host settings leaked: %v", settings)
	}
	// Mutating the reviewer copy must not touch the host original.
	if err := os.WriteFile(filepath.Join(agentDir, "auth.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(host, "auth.json")); string(got) != files["auth.json"] {
		t.Fatalf("host auth.json mutated: %s", got)
	}
}

func TestReviewCommandWithoutHostPiConfigStillLaunches(t *testing.T) {
	t.Setenv("PI_CODING_AGENT_DIR", filepath.Join(t.TempDir(), "missing"))
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(spec.Argv, "--model") || slices.Contains(spec.Argv, "--thinking") {
		t.Fatalf("unexpected override of Pi defaults: %#v", spec.Argv)
	}
}

func TestReviewCommandExpandsTildeHostPiDir(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PI_CODING_AGENT_DIR", "~/custom-pi")
	if err := os.MkdirAll(filepath.Join(home, "custom-pi"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "custom-pi", "auth.json"), []byte(`{"a":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")); err != nil {
		t.Fatalf("tilde host dir not seeded: %v", err)
	}
}

func TestReviewCommandDropsDefaultsRemovedFromHostSettings(t *testing.T) {
	host := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", host)
	settings := filepath.Join(host, "settings.json")
	if err := os.WriteFile(settings, []byte(`{"defaultProvider":"p","defaultModel":"m"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(settings, []byte(`{"defaultProvider":"p"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "defaultModel") || !strings.Contains(string(raw), "defaultProvider") {
		t.Fatalf("stale default not removed: %s", raw)
	}
}

func TestReviewCommandRemovesCopiesWhenHostFilesDisappear(t *testing.T) {
	host := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", host)
	auth := filepath.Join(host, "auth.json")
	if err := os.WriteFile(auth, []byte(`{"a":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(auth); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")); !os.IsNotExist(err) {
		t.Fatalf("stale auth.json copy remains: %v", err)
	}
}

func piHost(t *testing.T, files map[string]string) string {
	t.Helper()
	host := t.TempDir()
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(host, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return host
}

func TestReviewCommandSeedsFromProjectPiDir(t *testing.T) {
	t.Setenv("PI_CODING_AGENT_DIR", piHost(t, map[string]string{"auth.json": `{"daemon":{}}`}))
	project := piHost(t, map[string]string{"auth.json": `{"project":{}}`})
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	inv.ProjectEnv = map[string]string{"PI_CODING_AGENT_DIR": project}
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json"))
	if string(got) != `{"project":{}}` {
		t.Fatalf("seeded from wrong profile: %s", got)
	}
}

func TestReviewCommandRejectsLinkedPiDirs(t *testing.T) {
	hostProfile := piHost(t, map[string]string{"auth.json": `{"a":{}}`})
	t.Setenv("PI_CODING_AGENT_DIR", hostProfile)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	env, err := reviewgateway.PrepareEnvironment(inv.DataDir, reviewgateway.Manifest{
		ReviewerID: inv.ReviewerID, WorkerSessionID: inv.WorkerSessionID, WorkspacePath: inv.WorkspacePath,
		TaskPromptRoot: inv.TaskPromptRoot, Tasks: []reviewgateway.Task{{RunID: "run-1", PRURL: inv.PRURL, TargetSHA: inv.TargetSHA, TaskPromptFile: inv.TaskPromptFile}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(env.ConfigRoot, ".pi")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err == nil {
		t.Fatal("linked .pi accepted")
	}
}

func TestReviewCommandKeepsReviewerLocalLogin(t *testing.T) {
	host := piHost(t, nil)
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")
	if err := os.WriteFile(local, []byte(`{"local":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(local); string(got) != `{"local":{}}` {
		t.Fatalf("reviewer-local login removed: %s", got)
	}
}

func TestReviewCommandClearsSeededDefaultsWhenHostSettingsUnusable(t *testing.T) {
	for name, after := range map[string]string{"missing": "", "malformed": "{nope", "wrong-types": `{"defaultModel":["x"],"defaultProvider":{"a":1}}`} {
		t.Run(name, func(t *testing.T) {
			host := piHost(t, map[string]string{"settings.json": `{"defaultProvider":"p","defaultModel":"m"}`})
			t.Setenv("PI_CODING_AGENT_DIR", host)
			inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
			spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
			if err != nil {
				t.Fatal(err)
			}
			settings := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "settings.json")
			if err := os.WriteFile(settings, []byte(`{"defaultProvider":"p","defaultModel":"m","keep":1}`), 0o600); err != nil {
				t.Fatal(err)
			}
			if after == "" {
				_ = os.Remove(filepath.Join(host, "settings.json"))
			} else if err := os.WriteFile(filepath.Join(host, "settings.json"), []byte(after), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
				t.Fatal(err)
			}
			raw, _ := os.ReadFile(settings)
			if strings.Contains(string(raw), "default") || !strings.Contains(string(raw), "keep") {
				t.Fatalf("settings = %s", raw)
			}
		})
	}
}

func TestReviewCommandToleratesNullReviewerSettings(t *testing.T) {
	host := piHost(t, map[string]string{"settings.json": `{"defaultProvider":"p"}`})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "settings.json"), []byte("null"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
}

func TestReviewCommandKeepsReplacedLocalLoginWhenHostFileDisappears(t *testing.T) {
	host := piHost(t, map[string]string{
		"auth.json":     `{"host":{}}`,
		"settings.json": `{"defaultModel":"hostm"}`,
	})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	dir := spec.Env["PI_CODING_AGENT_DIR"]
	if err := os.WriteFile(filepath.Join(dir, "auth.json"), []byte(`{"local":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"defaultModel":"localm"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(filepath.Join(host, "auth.json"))
	_ = os.Remove(filepath.Join(host, "settings.json"))
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "auth.json")); string(got) != `{"local":{}}` {
		t.Fatalf("local login removed: %s", got)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "settings.json")); !strings.Contains(string(got), "localm") {
		t.Fatalf("local default removed: %s", got)
	}
}

func TestReviewCommandRecoversProvenanceAfterPartialSeedFailure(t *testing.T) {
	host := piHost(t, map[string]string{"auth.json": `{"host":{}}`})
	if err := os.Mkdir(filepath.Join(host, "models.json"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err == nil {
		t.Fatal("expected seeding to fail on unreadable models.json")
	}
	_ = os.Remove(filepath.Join(host, "models.json"))
	_ = os.Remove(filepath.Join(host, "auth.json"))
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")); !os.IsNotExist(err) {
		t.Fatalf("inherited copy survived host deletion: %v", err)
	}
}

func TestReviewCommandRestoreKeepsReviewerLocalProviderWhenHostFileExists(t *testing.T) {
	host := piHost(t, map[string]string{"auth.json": `{"a":{"key":"host"}}`})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")
	if err := os.WriteFile(dst, []byte(`{"a":{"key":"host"},"b":{"key":"local"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := testReviewer("").ReviewRestoreCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	var got map[string]map[string]string
	raw, _ := os.ReadFile(dst)
	if err := json.Unmarshal(raw, &got); err != nil || got["a"]["key"] != "host" || got["b"]["key"] != "local" {
		t.Fatalf("auth.json = %s", raw)
	}
	// Host drops A: the unchanged inherited A goes, local B stays.
	if err := os.WriteFile(filepath.Join(host, "auth.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := testReviewer("").ReviewRestoreCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(dst)
	if strings.Contains(string(raw), `"a"`) || !strings.Contains(string(raw), `"b"`) {
		t.Fatalf("auth.json after host drop = %s", raw)
	}
}

func TestReviewCommandKeepsProvenanceWhenInheritedModelsUnreadable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("permission checks do not apply to root")
	}
	host := piHost(t, map[string]string{"models.json": `{"providers":{}}`})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "models.json")
	_ = os.Remove(filepath.Join(host, "models.json"))
	if err := os.Chmod(dst, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err == nil {
		t.Fatal("expected unreadable inherited copy to surface an error")
	}
	if err := os.Chmod(dst, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatalf("stale inherited models.json survived: %v", err)
	}
}

func TestReviewCommandDoesNotReplaceUnreadableReviewerSettings(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("permission checks do not apply to root")
	}
	host := piHost(t, map[string]string{"settings.json": `{"defaultModel":"m"}`})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "settings.json")
	if err := os.WriteFile(dst, []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dst, 0); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(host, "settings.json"), []byte(`{"defaultModel":"n"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err == nil {
		t.Fatal("expected unreadable reviewer settings to surface an error")
	}
	if err := os.Chmod(dst, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(dst); string(got) != `{"theme":"dark"}` {
		t.Fatalf("reviewer settings replaced: %s", got)
	}
}

func TestReviewCommandKeepsMarkerWhenItCannotBeRead(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("permission checks do not apply to root")
	}
	host := piHost(t, map[string]string{"auth.json": `{"a":{}}`})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(filepath.Dir(spec.Env["PI_CODING_AGENT_DIR"]), seedMarkerFilename)
	_ = os.Remove(filepath.Join(host, "auth.json"))
	if err := os.Chmod(marker, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err == nil {
		t.Fatal("expected unreadable marker to surface an error")
	}
	if err := os.Chmod(marker, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")); !os.IsNotExist(err) {
		t.Fatalf("inherited auth survived after marker recovered: %v", err)
	}
}

func TestReviewCommandChangesNothingWhenMarkerCannotBeWritten(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("permission checks do not apply to root")
	}
	host := piHost(t, map[string]string{
		"auth.json": `{"a":{}}`, "models.json": `{}`, "settings.json": `{"defaultModel":"m"}`,
	})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	env, err := reviewgateway.PrepareEnvironment(inv.DataDir, reviewgateway.Manifest{
		ReviewerID: inv.ReviewerID, WorkerSessionID: inv.WorkerSessionID, WorkspacePath: inv.WorkspacePath,
		TaskPromptRoot: inv.TaskPromptRoot, Tasks: []reviewgateway.Task{{RunID: "run-1", PRURL: inv.PRURL, TargetSHA: inv.TargetSHA, TaskPromptFile: inv.TaskPromptFile}},
	})
	if err != nil {
		t.Fatal(err)
	}
	agent := filepath.Join(env.ConfigRoot, ".pi", "agent")
	if err := os.MkdirAll(agent, 0o700); err != nil {
		t.Fatal(err)
	}
	piDir := filepath.Join(env.ConfigRoot, ".pi")
	if err := os.Chmod(piDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(piDir, 0o700) })
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err == nil {
		t.Fatal("expected failure when the provenance marker cannot be written")
	}
	for _, name := range []string{"auth.json", "models.json", "settings.json"} {
		if _, err := os.Stat(filepath.Join(agent, name)); !os.IsNotExist(err) {
			t.Fatalf("%s was written without provenance: %v", name, err)
		}
	}
}

func TestReviewCommandKeepsRefreshedOAuthAndDropsItOnHostLogout(t *testing.T) {
	host := piHost(t, map[string]string{"auth.json": `{"p":{"type":"oauth","access":"a1","refresh":"r1"}}`})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")
	refreshed := `{"p":{"type":"oauth","access":"a2","refresh":"r2"}}`
	if err := os.WriteFile(dst, []byte(refreshed), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(dst); string(got) != refreshed {
		t.Fatalf("refreshed credential replaced by stale host copy: %s", got)
	}
	if err := os.WriteFile(filepath.Join(host, "auth.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatalf("refreshed inherited login survived host logout: %v", err)
	}
}

func TestReviewCommandCleansInheritedCredentialWithEscapedCharacters(t *testing.T) {
	host := piHost(t, map[string]string{"auth.json": `{"p":{"type":"api_key","key":"a&b<c>"}}`})
	t.Setenv("PI_CODING_AGENT_DIR", host)
	inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
	spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(host, "auth.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")); !os.IsNotExist(err) {
		t.Fatalf("inherited credential with escaped characters survived host logout: %v", err)
	}
}

func TestReviewCommandKeepsReviewerSignInOverInheritedProvider(t *testing.T) {
	const oauth = `{"p":{"type":"oauth","access":"own","refresh":"own"}}`
	for name, tc := range map[string]struct {
		seeded, hostRotated string
		recorded            bool
	}{
		"API key, unrecorded": {seeded: `{"p":{"type":"api_key","key":"k"}}`},
		"API key, recorded":   {seeded: `{"p":{"type":"api_key","key":"k"}}`, hostRotated: `{"p":{"type":"api_key","key":"k2"}}`, recorded: true},
		"OAuth, recorded": {
			seeded:      `{"p":{"type":"oauth","access":"a1","refresh":"r1"}}`,
			hostRotated: `{"p":{"type":"oauth","access":"a2","refresh":"r2"}}`, recorded: true,
		},
	} {
		t.Run(name, func(t *testing.T) {
			host := piHost(t, map[string]string{"auth.json": tc.seeded})
			t.Setenv("PI_CODING_AGENT_DIR", host)
			inv := testInvocation(t, "run-1", "https://github.com/o/r/pull/1", "abcdef1")
			spec, err := testReviewer("").ReviewCommand(context.Background(), inv)
			if err != nil {
				t.Fatal(err)
			}
			dst := filepath.Join(spec.Env["PI_CODING_AGENT_DIR"], "auth.json")
			reseed := func(hostAuth string) string {
				t.Helper()
				if err := os.WriteFile(filepath.Join(host, "auth.json"), []byte(hostAuth), 0o600); err != nil {
					t.Fatal(err)
				}
				if _, err := testReviewer("").ReviewCommand(context.Background(), inv); err != nil {
					t.Fatal(err)
				}
				got, _ := os.ReadFile(dst)
				return string(got)
			}
			if err := os.WriteFile(dst, []byte(oauth), 0o600); err != nil {
				t.Fatal(err)
			}
			if tc.recorded {
				if err := os.WriteFile(spec.Env["AO_PI_REVIEW_SIGN_INS"], []byte(`{"p":true}`), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			for _, hostAuth := range []string{tc.seeded, tc.hostRotated, `{}`} {
				if hostAuth == "" {
					continue
				}
				if got := reseed(hostAuth); got != oauth {
					t.Fatalf("host %s replaced the reviewer's own login: %s", hostAuth, got)
				}
			}
			if err := os.WriteFile(dst, []byte(`{}`), 0o600); err != nil {
				t.Fatal(err)
			}
			if got := reseed(tc.seeded); got != tc.seeded {
				t.Fatalf("host login not inherited after reviewer sign-out: %s", got)
			}
			if got := reseed(`{}`); got != "" {
				t.Fatalf("inherited login survived host logout: %s", got)
			}
		})
	}
}

func TestSeedHostConfigKeepsProvenanceWhenAnyWriteFails(t *testing.T) {
	seedHostConfig := func(ctx context.Context, root, host string, write func(string, []byte, os.FileMode) error) error {
		plan, err := planHostConfig(ctx, root, host)
		if err != nil {
			return err
		}
		return plan.apply(ctx, root, write)
	}
	seededHost := map[string]string{
		"auth.json":     `{"p":{"type":"oauth","access":"a2","refresh":"r2"},"k":{"type":"api_key","key":"new"}}`,
		"models.json":   `{"providers":{"new":{}}}`,
		"settings.json": `{"defaultModel":"new"}`,
	}
	const writes = 5
	for failAt := 1; failAt <= writes+1; failAt++ {
		root := t.TempDir()
		agent := filepath.Join(root, ".pi", "agent")
		old := piHost(t, map[string]string{
			"auth.json":     `{"p":{"type":"oauth","access":"a1","refresh":"r1"},"k":{"type":"api_key","key":"old"}}`,
			"models.json":   `{"providers":{"old":{}}}`,
			"settings.json": `{"defaultModel":"old"}`,
		})
		if err := seedHostConfig(context.Background(), root, old, hookutil.AtomicWriteFile); err != nil {
			t.Fatal(err)
		}
		calls := 0
		err := seedHostConfig(context.Background(), root, piHost(t, seededHost), func(path string, data []byte, perm os.FileMode) error {
			if calls++; calls == failAt {
				return errors.New("disk full")
			}
			return hookutil.AtomicWriteFile(path, data, perm)
		})
		if (err != nil) != (failAt <= writes) {
			t.Fatalf("write %d of %d: err = %v", failAt, calls, err)
		}
		if err := seedHostConfig(context.Background(), root, piHost(t, nil), hookutil.AtomicWriteFile); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"auth.json", "models.json"} {
			if got, err := os.ReadFile(filepath.Join(agent, name)); !os.IsNotExist(err) {
				t.Fatalf("write %d failed: inherited %s survived host logout: %s", failAt, name, got)
			}
		}
		if got, _ := os.ReadFile(filepath.Join(agent, "settings.json")); string(got) != `{}` {
			t.Fatalf("write %d failed: inherited default survived: %s", failAt, got)
		}
	}
}
