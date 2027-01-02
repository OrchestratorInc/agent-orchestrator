package systeminstall

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestLayoutOfRecognisesPackageToolDirectories(t *testing.T) {
	for path, want := range map[string]string{
		"/Users/me/.local/bin/claude":                                         "",
		"/Users/me/.local/share/claude/versions/2.1.291":                      "",
		"/opt/homebrew/Cellar/opencode/1.18.34/bin/opencode":                  layoutHomebrew,
		"/opt/homebrew/Caskroom/codex/0.160.1/codex":                          layoutHomebrew,
		"/Users/me/.nvm/versions/node/v22.1.0/lib/node_modules/@openai/codex": layoutNPM,
		"/Users/me/.bun/install/global/node_modules/omp/bin/omp":              layoutBun,
		"/Users/me/.local/share/uv/tools/aider-chat/bin/aider":                layoutUV,
		"/Users/me/.local/pipx/venvs/mistral-vibe/bin/vibe":                   layoutPipx,
		"/Users/me/.local/share/mise/shims/codex":                             layoutVersionManager,
		"/Users/me/.asdf/shims/codex":                                         layoutVersionManager,
		"/Users/me/.volta/bin/codex":                                          layoutVersionManager,
		`C:\Users\me\AppData\Local\Microsoft\WinGet\Packages\copilot.exe`:     layoutWinget,
		`C:\Users\me\AppData\Roaming\npm\codex.cmd`:                           layoutNPM,
		"/usr/bin/opencode":                                                   layoutSystem,
		"/nix/store/abc123-opencode-1.18.34/bin/opencode":                     layoutSystem,
		"/snap/opencode/12/bin/opencode":                                      layoutSystem,
		"/Users/me/Library/pnpm/global/5/node_modules/@openai/codex":          layoutPNPM,
		"/Users/me/.config/yarn/global/node_modules/@openai/codex/bin/codex":  layoutYarn,
	} {
		if got := layoutOf(path).layout; got != want {
			t.Errorf("layoutOf(%q) = %q, want %q", path, got, want)
		}
	}
}

func TestOfficialChannelFitsOnlyMatchingLayouts(t *testing.T) {
	for _, tt := range []struct {
		kind   officialSourceKind
		layout string
		want   bool
	}{
		{officialText, "", true},
		{officialText, layoutNPM, false},
		{officialGitHub, layoutHomebrew, false},
		{officialNPM, layoutNPM, true},
		{officialPyPI, layoutUV, true},
		{officialPyPI, layoutPipx, true},
		{officialJSON, layoutVersionManager, false},
	} {
		if got := officialChannelFits(tt.kind, tt.layout); got != tt.want {
			t.Errorf("officialChannelFits(%d, %q) = %t, want %t", tt.kind, tt.layout, got, tt.want)
		}
	}
}

func TestUpdateAdvisoryIgnoresOfficialChannelForUnownedPackageLayout(t *testing.T) {
	s := newTestService("darwin", "npm")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/Users/me/.nvm/versions/node/v22.1.0/lib/node_modules/@openai/codex/bin/codex.js", Output: "codex-cli 0.150.0"}, nil
	})
	s.ownsInstallation = func(context.Context, string, string, string, bool) (bool, error) { return false, nil }
	s.managedVersion = fixedManagedVersion("0.160.1", nil)
	s.officialVersion = func(context.Context, Target) (string, error) {
		t.Fatal("official channel queried for a binary inside another npm installation")
		return "", nil
	}
	advisory, err := s.UpdateAdvisory(context.Background(), TargetCodex, false)
	if err != nil {
		t.Fatal(err)
	}
	if advisory.Status != UpdateStatusUnknown || advisory.Reason != "ownership_unconfirmed" {
		t.Fatalf("advisory = %+v", advisory)
	}
}

func TestConfirmInstalledOwnerRefusesMethodThatDidNotInstallBinary(t *testing.T) {
	s := newTestService("darwin", "npm")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/opt/homebrew/Caskroom/codex/0.150.0/codex", Output: "codex-cli 0.150.0"}, nil
	})
	s.ownsInstallation = func(context.Context, string, string, string, bool) (bool, error) { return false, nil }
	if _, err := s.confirmInstalledOwner(context.Background(), TargetCodex, Plan{Method: "npm", Package: "@openai/codex"}); !errors.Is(err, ErrInstallOwner) {
		t.Fatalf("npm err = %v, want ErrInstallOwner", err)
	}
	if _, err := s.confirmInstalledOwner(context.Background(), TargetCodex, Plan{Method: "official-installer"}); !errors.Is(err, ErrInstallOwner) {
		t.Fatalf("official installer err = %v, want ErrInstallOwner for a Homebrew-owned binary", err)
	}
}

func TestConfirmInstalledOwnerRecordsBaselineForOwnedBinary(t *testing.T) {
	s := newTestService("darwin", "npm")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/usr/local/bin/codex", Output: "codex-cli 0.150.0"}, nil
	})
	var gotPackage string
	s.ownsInstallation = func(_ context.Context, _ string, _ string, pkg string, _ bool) (bool, error) {
		gotPackage = pkg
		return true, nil
	}
	s.updateAdvisories = map[Target]UpdateAdvisory{TargetCodex: {Status: UpdateStatusBehindLatest, LatestVersion: "0.160.1", CheckedAt: time.Now()}}
	baseline, err := s.confirmInstalledOwner(context.Background(), TargetCodex, Plan{Method: "npm", Package: "@openai/codex@latest"})
	if err != nil {
		t.Fatal(err)
	}
	if gotPackage != "@openai/codex" || baseline == nil || baseline.path != "/usr/local/bin/codex" || baseline.version != "0.150.0" || baseline.latest != "0.160.1" {
		t.Fatalf("package = %q baseline = %+v", gotPackage, baseline)
	}
}

func TestConfirmInstalledOwnerTrustsAOInstallWhenBinaryCannotRun(t *testing.T) {
	s := newTestService("darwin", "npm")
	s.jobs[TargetCodex] = &Job{Target: TargetCodex, Status: StatusSucceeded, Method: "npm"}
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/Users/test/.npm/bin/codex"}, errors.New("exec format error")
	})
	s.ownsInstallation = func(_ context.Context, _ string, method, _ string, _ bool) (bool, error) { return method == "npm", nil }
	s.updateAdvisories = map[Target]UpdateAdvisory{TargetCodex: {Status: UpdateStatusBehindLatest, LatestVersion: "1.3.0"}}
	baseline, err := s.confirmInstalledOwner(context.Background(), TargetCodex, Plan{Method: "npm", Package: "@openai/codex"})
	if err != nil {
		t.Fatalf("recorded AO npm install should allow repair, got %v", err)
	}
	if baseline == nil || baseline.latest != "1.3.0" || baseline.path != "/Users/test/.npm/bin/codex" {
		t.Fatalf("recovery baseline = %+v", baseline)
	}
	for _, output := range []string{"development", "codex 1.2.3"} {
		if failure, _ := updateOutcome(baseline, VerifyResult{Output: output}); failure == "" {
			t.Fatalf("recovery accepted %q", output)
		}
	}
	if _, err := s.confirmInstalledOwner(context.Background(), TargetCodex, Plan{Method: "homebrew", Package: "codex", PackageCask: true}); !errors.Is(err, ErrInstallOwner) {
		t.Fatalf("other method err = %v, want ErrInstallOwner", err)
	}
}

func TestUpdateOutcomeRequiresKnownNewerReleaseToReachRunningBinary(t *testing.T) {
	baseline := &installedBaseline{path: "/usr/local/bin/codex", version: "0.150.0", latest: "0.160.1"}

	failure, note := updateOutcome(baseline, VerifyResult{ResolvedPath: "/usr/local/bin/codex", Output: "codex-cli 0.160.1"})
	if failure != "" || !strings.Contains(note, "Updated 0.150.0 to 0.160.1") {
		t.Fatalf("upgraded: failure=%q note=%q", failure, note)
	}

	failure, _ = updateOutcome(baseline, VerifyResult{ResolvedPath: "/usr/local/bin/codex", Output: "codex-cli 0.150.0"})
	if !strings.Contains(failure, "still reports 0.150.0") {
		t.Fatalf("unchanged behind latest: failure=%q", failure)
	}

	failure, note = updateOutcome(&installedBaseline{path: "/usr/local/bin/codex", version: "0.160.1"}, VerifyResult{ResolvedPath: "/usr/local/bin/codex", Output: "codex-cli 0.160.1"})
	if failure != "" || !strings.Contains(note, "Version unchanged at 0.160.1") {
		t.Fatalf("already current: failure=%q note=%q", failure, note)
	}

	_, note = updateOutcome(baseline, VerifyResult{ResolvedPath: "/opt/homebrew/bin/codex", Output: "codex-cli 0.160.1"})
	if !strings.Contains(note, "Orchestrator now runs /opt/homebrew/bin/codex (was /usr/local/bin/codex)") {
		t.Fatalf("path change note = %q", note)
	}

	if failure, note := updateOutcome(nil, VerifyResult{Output: "codex-cli 0.150.0"}); failure != "" || note != "" {
		t.Fatalf("no baseline: failure=%q note=%q", failure, note)
	}
}

func TestUpdateOutcomeRejectsUnverifiedOrPartialUpdates(t *testing.T) {
	for _, output := range []string{"codex 0.155.0", "codex development", "codex 0.149.0"} {
		failure, _ := updateOutcome(&installedBaseline{version: "0.150.0", latest: "0.160.1"}, VerifyResult{Output: output})
		if failure == "" {
			t.Errorf("output %q incorrectly accepted below known target or without a version", output)
		}
	}
	if failure, _ := updateOutcome(&installedBaseline{version: "unparseable", latest: "0.160.1"}, VerifyResult{Output: "codex 0.155.0"}); failure == "" {
		t.Fatal("unparseable baseline bypassed known latest")
	}
}

func TestUpdateOutcomeReadsBuildSuffixedVersions(t *testing.T) {
	baseline := &installedBaseline{path: "/Users/test/.amp/bin/amp", version: "0.0.1791033893-g28ae98", latest: "0.0.1791388870-g4d32fb", scheme: versionSchemeFor(TargetAmp)}
	failure, note := updateOutcome(baseline, VerifyResult{ResolvedPath: baseline.path, Output: "0.0.1791388870-g4d32fb (released 2026-10-07T10:00:00.000Z, 0d ago)"})
	if failure != "" || !strings.Contains(note, "Updated 0.0.1791033893-g28ae98 to 0.0.1791388870-g4d32fb") {
		t.Fatalf("failure=%q note=%q", failure, note)
	}
	failure, _ = updateOutcome(baseline, VerifyResult{ResolvedPath: baseline.path, Output: "0.0.1791033893-g28ae98"})
	if failure == "" {
		t.Fatal("an Amp update that left the old build running did not fail")
	}
}

func TestConfirmInstalledOwnerRefusesBinaryItCannotLocate(t *testing.T) {
	for name, verify := range map[string]func(context.Context, Target) (VerifyResult, error){
		"resolve failed": func(context.Context, Target) (VerifyResult, error) {
			return VerifyResult{}, errors.New("codex not found")
		},
		"empty path": func(context.Context, Target) (VerifyResult, error) {
			return VerifyResult{Output: "codex-cli 0.150.0"}, nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newTestService("darwin", "npm")
			// Even AO's own recorded install cannot say which copy an update
			// would change without the path sessions run.
			s.jobs[TargetCodex] = &Job{Target: TargetCodex, Status: StatusSucceeded, Method: "official-installer"}
			s.verifier = harnessVerifierFunc(verify)
			if _, err := s.confirmInstalledOwner(context.Background(), TargetCodex, Plan{Method: "official-installer"}); !errors.Is(err, ErrInstallOwner) {
				t.Fatalf("err = %v, want ErrInstallOwner", err)
			}
		})
	}
}

func TestConfirmInstalledOwnerRefusesVendorUpdateOfSystemPackage(t *testing.T) {
	s := newTestService("linux", "bash")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/nix/store/abc123-opencode-1.18.34/bin/opencode", Output: "1.18.34"}, nil
	})
	if _, err := s.confirmInstalledOwner(context.Background(), TargetOpencode, Plan{Method: "official-installer", Target: TargetOpencode}); !errors.Is(err, ErrInstallOwner) {
		t.Fatalf("err = %v, want ErrInstallOwner for a Nix-managed binary", err)
	}
}

func TestUpdateWithoutMethodUsesTheMethodThatOwnsTheBinary(t *testing.T) {
	for name, advisory := range map[string]*UpdateAdvisory{
		"from the update advisory": {AgentID: string(TargetCodex), Status: UpdateStatusBehindLatest, CurrentVersion: "1.2.0", LatestVersion: "1.3.0", MaintenanceMethod: "npm", CheckedAt: time.Now()},
		"from the binary":          nil,
	} {
		t.Run(name, func(t *testing.T) {
			s := newTestService("darwin", "npm", "sh")
			if advisory != nil {
				s.updateAdvisories = map[Target]UpdateAdvisory{TargetCodex: *advisory}
			}
			version := "1.2.0"
			s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
				return VerifyResult{ResolvedPath: "/Users/test/.npm/lib/node_modules/@openai/codex/bin/codex.js", Output: "codex-cli " + version}, nil
			})
			s.ownsInstallation = func(_ context.Context, _ string, method, _ string, _ bool) (bool, error) {
				return method == "npm", nil
			}
			var ran []string
			s.commands = commandRunnerFunc(func(_ context.Context, argv []string, _, _ io.Writer) error {
				ran = argv
				version = "1.3.0"
				return nil
			})
			job, err := s.StartAgentOperation(context.Background(), TargetCodex, "", AgentOperationUpdate, "")
			if err != nil {
				t.Fatalf("method-less update refused: %v", err)
			}
			if job.Method != "npm" {
				t.Fatalf("method = %q, want npm", job.Method)
			}
			s.workers.Wait()
			waitForStatus(t, s, TargetCodex, StatusSucceeded)
			if len(ran) == 0 || ran[0] != "npm" {
				t.Fatalf("ran %v, want the npm update", ran)
			}
		})
	}
}

func TestUpdateWithoutMethodRefusesUnconfirmedOwner(t *testing.T) {
	s := newTestService("darwin", "npm", "sh")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/opt/homebrew/Caskroom/codex/0.150.0/codex", Output: "codex-cli 0.150.0"}, nil
	})
	s.ownsInstallation = func(context.Context, string, string, string, bool) (bool, error) { return false, nil }
	if _, err := s.StartAgentOperation(context.Background(), TargetCodex, "", AgentOperationUpdate, ""); !errors.Is(err, ErrInstallOwner) {
		t.Fatalf("err = %v, want ErrInstallOwner", err)
	}
}

func TestRefusedReinstallKeepsTheLastJobRecord(t *testing.T) {
	store := newInstallJobStoreFake()
	s := newTestService("darwin", "bash")
	s.jobStore = store
	finished := time.Now().UTC()
	last := Job{Target: TargetCursor, Status: StatusSucceeded, Method: "official-installer", StartedAt: &finished, FinishedAt: &finished, UpdatedAt: &finished}
	s.jobs[TargetCursor] = &last
	job, err := s.StartAgentOperation(context.Background(), TargetCursor, "", AgentOperationReinstall, "")
	if err != nil {
		t.Fatal(err)
	}
	if job.Status != StatusUnsupported || job.Error == "" {
		t.Fatalf("job = %+v, want an unsupported refusal", job)
	}
	current, err := s.Status(context.Background(), TargetCursor)
	if err != nil || current.Status != StatusSucceeded {
		t.Fatalf("status after refusal = %+v err=%v, want the last succeeded job", current, err)
	}
	if _, ok, _ := store.GetAgentInstallJob(context.Background(), string(TargetCursor)); ok {
		t.Fatal("the refusal was persisted")
	}
}

func TestConfirmInstalledOwnerRefusesABrokenCopyAnotherMethodInstalled(t *testing.T) {
	s := newTestService("darwin", "uv", "pipx")
	// AO last updated Vibe through uv; the copy sessions now resolve is a
	// broken pipx install the user added since.
	s.jobs[TargetVibe] = &Job{Target: TargetVibe, Status: StatusSucceeded, Method: "uv"}
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/Users/test/.local/pipx/venvs/mistral-vibe/bin/vibe"}, errors.New("exec format error")
	})
	s.ownsInstallation = func(_ context.Context, _ string, method, _ string, _ bool) (bool, error) {
		return method == "pipx", nil
	}
	if _, err := s.confirmInstalledOwner(context.Background(), TargetVibe, Plan{Target: TargetVibe, Method: "uv", Package: "mistral-vibe"}); !errors.Is(err, ErrInstallOwner) {
		t.Fatalf("err = %v, want ErrInstallOwner for a copy uv does not own", err)
	}
}

func TestUpdateOutcomeReadsHermesReleaseFromItsBanner(t *testing.T) {
	baseline := &installedBaseline{target: TargetHermes, version: "0.21.6", latest: "0.22.2", scheme: versionSchemeFor(TargetHermes)}
	output := "Hermes Agent v0.22.2 (2026.10.14) · upstream d923a5eb\nInstall directory: /x\nPython: 3.14.8\nOpenAI SDK: 2.24.0\n"
	if failure, _ := updateOutcome(baseline, VerifyResult{ResolvedPath: "/missing/hermes", Output: output}); failure != "" {
		t.Fatalf("Hermes update not verified: %s", failure)
	}
}

func TestHermesUpdateMarksSessionsFromItsBanner(t *testing.T) {
	s := newTestService("darwin", "bash")
	observer := &updateObserverStub{}
	s.SetHarnessUpdateObserver(observer)
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/nonexistent/hermes", Output: "Hermes Agent v0.22.2 (2026.10.14)\nPython: 3.14.8\nOpenAI SDK: 2.24.0\n"}, nil
	})
	job := &Job{Target: TargetHermes, Status: StatusVerifying}
	s.jobs[TargetHermes] = job
	baseline := &installedBaseline{target: TargetHermes, version: "0.21.6", latest: "0.22.2"}
	s.runAgentVerification(t.Context(), job, baseline, "")
	if job.Status != StatusSucceeded || len(observer.marked) != 1 {
		t.Fatalf("status=%s marked=%v", job.Status, observer.marked)
	}
}

func accountScriptFixture(t *testing.T, cli, realPath string) (script, link string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Omarchy account scripts exist only on Linux")
	}
	home := t.TempDir()
	scripts := filepath.Join(home, ".local", "state", "omarchy", "agent-accounts", "bin")
	otherScripts := filepath.Join(t.TempDir(), "omarchy", "agent-accounts", "bin")
	links := filepath.Join(home, "links")
	for _, dir := range []string{scripts, otherScripts, links} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	script = filepath.Join(scripts, cli)
	for _, path := range []string{script, filepath.Join(otherScripts, cli)} {
		if err := os.WriteFile(path, []byte("#!/bin/bash\nexit 99\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if realPath != "" {
		if !filepath.IsAbs(realPath) {
			realPath = filepath.Join(home, filepath.FromSlash(realPath))
			if err := os.MkdirAll(filepath.Dir(realPath), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(realPath, nil, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if before, pkg, ok := strings.Cut(realPath, "/lib/node_modules/"); ok {
			pkg = strings.TrimSuffix(pkg, "/bin/"+cli)
			manifest := filepath.Join(before, "lib", "node_modules", pkg, "package.json")
			if err := os.WriteFile(manifest, []byte(`{"name":"`+pkg+`"}`), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		link = filepath.Join(links, cli)
		if err := os.Symlink(realPath, link); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", strings.Join([]string{scripts, otherScripts, links}, string(os.PathListSeparator)))
	return script, link
}

func TestOwnershipFollowsOmarchyAccountScripts(t *testing.T) {
	clis := map[Target]struct{ name, pkg string }{
		TargetClaudeCode: {"claude", "@anthropic-ai/claude-code"},
		TargetCodex:      {"codex", "@openai/codex"},
		TargetGrok:       {"grok", "@xai-official/grok"},
	}
	for target, cli := range clis {
		for _, tt := range []struct {
			name, real, method string
			status             UpdateStatus
			direct             bool
		}{
			{name: "system package", real: "/bin/sh", status: UpdateStatusUnknown},
			{name: "official install", real: "vendor/" + cli.name, method: "official-installer", status: UpdateStatusBehindLatest},
			{name: "npm install", real: "npm/lib/node_modules/" + cli.pkg + "/bin/" + cli.name, method: "npm", status: UpdateStatusBehindLatest},
			{name: "nothing behind it", status: UpdateStatusUnknown},
			{name: "no script", real: "vendor/" + cli.name, method: "official-installer", status: UpdateStatusBehindLatest, direct: true},
		} {
			t.Run(cli.name+"/"+tt.name, func(t *testing.T) {
				path, link := accountScriptFixture(t, cli.name, tt.real)
				if tt.direct {
					path = link
				}
				s := newTestService("linux", "npm", "bash", "sh")
				s.executables = executableFinderFunc(func(file string) (string, error) {
					if file == cli.name {
						return path, nil
					}
					return "/usr/bin/" + file, nil
				})
				s.managedRoot = t.TempDir()
				s.installScripts = installScriptRunnerFunc(func(context.Context, ports.InstallScriptCommand, io.Writer, io.Writer) (ports.InstallScriptResult, error) {
					t.Error("update ran the vendor's installer instead of the installed CLI")
					return ports.InstallScriptResult{}, nil
				})
				version := "1.2.0"
				s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
					return VerifyResult{ResolvedPath: path, Output: cli.name + " " + version}, nil
				})
				s.ownsInstallation = func(_ context.Context, binary, method, pkg string, _ bool) (bool, error) {
					resolved, _ := filepath.EvalSymlinks(binary)
					return method == "npm" && strings.Contains(resolved, "/node_modules/"+pkg+"/"), nil
				}
				s.managedVersion = fixedManagedVersion("1.3.0", nil)
				s.officialVersion = func(context.Context, Target) (string, error) { return "1.3.0", nil }
				var ran []string
				s.installCommands = installCommandRunnerFunc(func(_ context.Context, command ports.InstallCommand, _, _ io.Writer) error {
					ran, version = command.Argv, "1.3.0"
					return nil
				})

				advisory, err := s.UpdateAdvisory(context.Background(), target, true)
				if err != nil || advisory.Status != tt.status || advisory.MaintenanceMethod != tt.method {
					t.Fatalf("advisory = %+v, %v; want %s with method %q", advisory, err, tt.status, tt.method)
				}
				if tt.method == "" && advisory.Reason != UpdateReasonOwnershipUnconfirmed {
					t.Fatalf("reason = %q, want ownership_unconfirmed", advisory.Reason)
				}
				if tt.direct {
					return
				}
				if tt.method == "" {
					for _, method := range []string{"", "official-installer"} {
						if _, err := s.StartAgentOperation(context.Background(), target, method, AgentOperationUpdate, ""); !errors.Is(err, ErrInstallOwner) {
							t.Fatalf("update with method %q: err = %v, want ErrInstallOwner", method, err)
						}
					}
					return
				}
				if _, err := s.StartAgentOperation(context.Background(), target, "", AgentOperationUpdate, "1.3.0"); err != nil {
					t.Fatal(err)
				}
				s.workers.Wait()
				if job, _ := s.Status(context.Background(), target); job.Status != StatusSucceeded {
					t.Fatalf("update = %+v", job)
				}
				if _, managed := s.readManagedRecord(target); managed {
					t.Fatal("update installed a managed copy, which sessions would launch instead of the account script")
				}
				if tt.method == "official-installer" && !slices.Equal(ran, []string{link, "update"}) {
					t.Fatalf("ran %v, want the CLI behind the script to update itself", ran)
				}
				if prefix := strings.TrimSuffix(tt.real, "/lib/node_modules/"+cli.pkg+"/bin/"+cli.name); tt.method == "npm" && !slices.ContainsFunc(ran, func(arg string) bool { return strings.HasPrefix(arg, "/") && strings.HasSuffix(arg, "/"+prefix) }) {
					t.Fatalf("ran %v, want npm to update the prefix behind the script", ran)
				}
			})
		}
	}
}

type changingInstallCoordinator struct {
	*idleCoordinatorStub
	change func()
}

func (c changingInstallCoordinator) BusyHarnessSessions(ctx context.Context, harness domain.AgentHarness) ([]domain.SessionWait, error) {
	c.change()
	return c.idleCoordinatorStub.BusyHarnessSessions(ctx, harness)
}

func TestIdleUpdateRefusesAnInstallChangedBehindTheAccountScript(t *testing.T) {
	const installPath = "/lib/node_modules/@openai/codex/bin/codex"
	for _, tt := range []struct {
		name, replacement string
		broken, updated   bool
		unreadable, grok  bool
		direct            bool
		want              Status
		note              string
	}{
		{name: "unchanged", want: StatusSucceeded, note: "Updated 1.2.0 to 1.3.0."},
		{name: "unchanged but broken", broken: true, want: StatusSucceeded, note: "Verified version 1.3.0."},
		{name: "unchanged but unreadable", unreadable: true, want: StatusSucceeded, note: "Verified version 1.3.0."},
		{name: "already updated while waiting", updated: true, want: StatusSucceeded, note: "Version unchanged at 1.3.0."},
		{name: "npm Grok already updated while waiting", grok: true, updated: true, want: StatusSucceeded, note: "Version unchanged at 1.3.0."},
		{name: "no script and a failed owner probe", direct: true, want: StatusSucceeded, note: "Updated 1.2.0 to 1.3.0."},
		{name: "another npm prefix", replacement: "other" + installPath, want: StatusFailed},
		{name: "broken in another npm prefix", replacement: "other" + installPath, broken: true, want: StatusFailed},
		{name: "another installer", replacement: "vendor/codex", want: StatusFailed},
	} {
		t.Run(tt.name, func(t *testing.T) {
			target, realPath := TargetCodex, "npm"+installPath
			if tt.grok {
				target, realPath = TargetGrok, "npm/lib/node_modules/@xai-official/grok/bin/grok"
			}
			script, link := accountScriptFixture(t, string(target), realPath)
			s := newTestService("linux", "npm")
			s.managedRoot = t.TempDir()
			if tt.direct {
				script, s.managedRoot = link, ""
			}
			s.executables = executableFinderFunc(func(string) (string, error) { return script, nil })
			s.updateWhenIdle = true
			sessions := []domain.SessionRecord{{ID: "session-1", Harness: domain.AgentHarness(target), Activity: domain.Activity{State: domain.ActivityIdle}}}
			coordinator := &idleCoordinatorStub{sessions: &sessions}
			version, installs, probeFails := "1.2.0", 0, false
			s.sessions = mutableSessionLister{mu: &coordinator.mu, sessions: &sessions}
			s.SetIdleUpdateCoordinator(changingInstallCoordinator{idleCoordinatorStub: coordinator, change: func() {
				probeFails = tt.direct
				if tt.updated {
					version = "1.3.0"
				}
				if tt.unreadable {
					version = "unknown"
				}
				if tt.replacement == "" {
					return
				}
				resolved := filepath.Join(filepath.Dir(filepath.Dir(link)), "replacement", filepath.FromSlash(tt.replacement))
				pkgRoot := filepath.Dir(filepath.Dir(resolved))
				if err := errors.Join(
					os.MkdirAll(filepath.Dir(resolved), 0o755),
					os.WriteFile(resolved, nil, 0o755),
					os.WriteFile(filepath.Join(pkgRoot, "package.json"), []byte(`{"name":"@openai/codex"}`), 0o600),
					os.Remove(link), os.Symlink(resolved, link),
				); err != nil {
					t.Error(err)
				}
			}})
			s.ownsInstallation = func(_ context.Context, binary, method, pkg string, _ bool) (bool, error) {
				if probeFails {
					return false, context.DeadlineExceeded
				}
				_, owned := npmPrefixOwningBinary(binary, pkg)
				return method == "npm" && owned, nil
			}
			started := time.Now()
			installed := Job{Target: target, Status: StatusSucceeded, Method: "npm", Output: string(target) + " 1.2.0", StartedAt: &started}
			s.jobs[target] = &installed
			s.jobStore = newInstallJobStoreFake()
			if err := s.persistJob(context.Background(), installed); err != nil {
				t.Fatal(err)
			}
			if tt.grok {
				owner, _ := deriveOwnerFromPath(link)
				s.setDerivedOwner(target, &owner)
			}
			original, err := os.Readlink(link)
			if err != nil {
				t.Fatal(err)
			}
			s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
				if tt.broken && installs == 0 {
					return VerifyResult{ResolvedPath: script}, errors.New("codex does not start")
				}
				return VerifyResult{ResolvedPath: script, Output: string(target) + " " + version}, nil
			})
			s.installCommands = installCommandRunnerFunc(func(context.Context, ports.InstallCommand, io.Writer, io.Writer) error {
				installs, version = installs+1, "1.3.0"
				return nil
			})
			job, err := s.StartAgentOperation(context.Background(), target, "npm", AgentOperationUpdate, "")
			if err != nil || job.Status != StatusWaitingForIdle {
				t.Fatalf("update = %+v, %v; want waiting_for_idle", job, err)
			}
			s.workers.Wait()
			job, _ = s.Status(context.Background(), target)
			changed := tt.replacement != ""
			if job.Status != tt.want || !strings.Contains(job.Output, tt.note) || (installs == 0) != changed || (coordinator.stops == 0) != changed {
				t.Fatalf("job = %+v, installs = %d, stops = %d", job, installs, coordinator.stops)
			}
			if !tt.broken || !changed {
				return
			}
			tt.replacement = ""
			if err := errors.Join(os.Remove(link), os.Symlink(original, link)); err != nil {
				t.Fatal(err)
			}
			if _, err := s.StartAgentOperation(context.Background(), target, "npm", AgentOperationUpdate, ""); err != nil {
				t.Fatalf("repair after restoring the install: %v", err)
			}
			s.workers.Wait()
			if job, _ = s.Status(context.Background(), target); job.Status != StatusSucceeded || installs != 1 {
				t.Fatalf("repair job = %+v, installs = %d", job, installs)
			}
		})
	}
}

func TestReplacedCLIBehindTheAccountScriptDropsItsAdvisory(t *testing.T) {
	script, link := accountScriptFixture(t, "claude", "vendor/claude")
	s := newTestService("linux")
	s.updateAdvisories = map[Target]UpdateAdvisory{TargetClaudeCode: {binaryIdentity: identifyBinary(script)}}
	s.forgetReplacedBinary(TargetClaudeCode)
	if _, ok := s.updateAdvisories[TargetClaudeCode]; !ok {
		t.Fatal("dropped the advisory of an unchanged CLI")
	}
	if err := os.WriteFile(link, []byte("new release"), 0o600); err != nil {
		t.Fatal(err)
	}
	s.forgetReplacedBinary(TargetClaudeCode)
	if _, ok := s.updateAdvisories[TargetClaudeCode]; ok {
		t.Fatal("kept the advisory of a CLI replaced behind the script")
	}
}
