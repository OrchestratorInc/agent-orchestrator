package agentaccount

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// opencodeEvidence is the answer a signed-in OpenCode 2 gives on this project's
// own machine, with the location object trimmed to what AO reads.
const opencodeEvidence = `{
	"location": {"country": "IN", "region": "KA"},
	"data": {
		"workspace": {"id": "wrk_01KDK3BHJ6ABF0RDJ5V09P1F5H", "name": "Default", "usageURL": "https://opencode.ai/workspace/wrk_01KDK3BHJ6ABF0RDJ5V09P1F5H/go"},
		"go": {
			"rolling": {"percent": 5, "limited": false, "resetsAt": 1797089006000},
			"weekly": {"percent": 67, "limited": false, "resetsAt": 1797206400000},
			"monthly": {"percent": 82, "limited": false, "resetsAt": 1798953589000}
		},
		"budgets": []
	}
}`

func TestOpencodeLimitsParsing(t *testing.T) {
	now := time.Date(2026, 12, 12, 9, 30, 0, 0, time.UTC)
	parse := func(t *testing.T, raw string) opencodeUsagePayload {
		t.Helper()
		var payload opencodeUsagePayload
		if err := json.Unmarshal([]byte(raw), &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		return payload
	}

	t.Run("plan windows map to rolling, weekly and monthly meters", func(t *testing.T) {
		payload := parse(t, opencodeEvidence)
		if payload.Data == nil {
			t.Fatal("Data = nil, want the signed-in payload")
		}
		limits := payload.Data.limits(now)
		if limits.Incomplete {
			t.Fatalf("Incomplete = true, want a complete reading: %+v", limits)
		}
		if len(limits.ReachedScopes) != 0 {
			t.Fatalf("ReachedScopes = %v, want none", limits.ReachedScopes)
		}
		if !limits.FetchedAt.Equal(now) {
			t.Fatalf("FetchedAt = %v, want %v", limits.FetchedAt, now)
		}
		if len(limits.Windows) != 3 {
			t.Fatalf("len(Windows) = %d, want 3: %+v", len(limits.Windows), limits.Windows)
		}
		want := []struct {
			id       string
			label    string
			percent  float64
			duration int
			resets   time.Time
		}{
			{id: "rolling", label: "Session (5h)", percent: 5, duration: 5 * 60, resets: time.UnixMilli(1797089006000).UTC()},
			{id: "weekly", label: "Weekly", percent: 67, duration: 7 * 24 * 60, resets: time.UnixMilli(1797206400000).UTC()},
			{id: "monthly", label: "Monthly", percent: 82, resets: time.UnixMilli(1798953589000).UTC()},
		}
		for i, expected := range want {
			got := limits.Windows[i]
			if got.ID != expected.id || got.Label != expected.label {
				t.Fatalf("window[%d] = %q/%q, want %q/%q", i, got.ID, got.Label, expected.id, expected.label)
			}
			if got.UsedPercent != expected.percent {
				t.Fatalf("window[%d] UsedPercent = %v, want %v", i, got.UsedPercent, expected.percent)
			}
			if got.ResetsAt == nil || !got.ResetsAt.Equal(expected.resets) {
				t.Fatalf("window[%d] ResetsAt = %v, want %v", i, got.ResetsAt, expected.resets)
			}
			if got.DurationMinutes != expected.duration {
				t.Fatalf("window[%d] DurationMinutes = %d, want %d", i, got.DurationMinutes, expected.duration)
			}
		}
	})

	t.Run("a limited window reports 100 percent and a reached scope", func(t *testing.T) {
		payload := parse(t, `{"data":{"workspace":{"id":"wrk_1","name":"Default"},"go":{"weekly":{"percent":67,"limited":true,"resetsAt":1797206400000},"rolling":{"percent":5}}}}`)
		limits := payload.Data.limits(now)
		if limits.Incomplete {
			t.Fatalf("Incomplete = true, want false for a fully described limited window: %+v", limits)
		}
		if limits.AutoResumeResetsAt == nil || !limits.AutoResumeResetsAt.Equal(time.UnixMilli(1797206400000).UTC()) {
			t.Fatalf("AutoResumeResetsAt = %v, want the weekly reset", limits.AutoResumeResetsAt)
		}
		if len(limits.ReachedScopes) != 1 || limits.ReachedScopes[0] != "" {
			t.Fatalf("ReachedScopes = %v, want one unnamed scope", limits.ReachedScopes)
		}
		weekly := limits.Windows[1]
		if weekly.ID != "weekly" || weekly.UsedPercent != 100 {
			t.Fatalf("weekly window = %+v, want 100 percent", weekly)
		}
		if rolling := limits.Windows[0]; rolling.ID != "rolling" || rolling.UsedPercent != 5 {
			t.Fatalf("rolling window = %+v, want an untouched 5 percent", rolling)
		}
	})

	t.Run("a limited window without a percent still reports exhausted", func(t *testing.T) {
		payload := parse(t, `{"data":{"go":{"monthly":{"limited":true}}}}`)
		limits := payload.Data.limits(now)
		if len(limits.Windows) != 1 || limits.Windows[0].UsedPercent != 100 {
			t.Fatalf("windows = %+v, want one exhausted window", limits.Windows)
		}
		if !limits.Incomplete || len(limits.ReachedScopes) != 1 {
			t.Fatalf("limits = %+v, want Incomplete and one reached scope", limits)
		}
		if limits.Windows[0].ResetsAt != nil {
			t.Fatalf("ResetsAt = %v, want nil without a resetsAt", limits.Windows[0].ResetsAt)
		}
	})

	t.Run("a limited window without a future reset stays incomplete", func(t *testing.T) {
		payload := parse(t, `{"data":{"go":{"weekly":{"percent":67,"limited":true}}}}`)
		limits := payload.Data.limits(now)
		if !limits.Incomplete || limits.AutoResumeResetsAt != nil {
			t.Fatalf("limits = %+v, want Incomplete with no auto-resume deadline", limits)
		}
		if len(limits.Windows) != 1 || limits.Windows[0].UsedPercent != 100 {
			t.Fatalf("windows = %+v, want one exhausted window", limits.Windows)
		}
	})

	t.Run("a missing percent leaves the reading incomplete", func(t *testing.T) {
		payload := parse(t, `{"data":{"go":{"rolling":{"resetsAt":1797089006000},"weekly":{"percent":67}}}}`)
		limits := payload.Data.limits(now)
		if !limits.Incomplete {
			t.Fatalf("Incomplete = false, want true without a percent: %+v", limits)
		}
		if len(limits.Windows) != 2 {
			t.Fatalf("len(Windows) = %d, want the reported windows only: %+v", len(limits.Windows), limits.Windows)
		}
		if limits.Windows[0].UsedPercent != 0 {
			t.Fatalf("window without a percent = %+v, want 0 so the gap shows as incomplete rather than used", limits.Windows[0])
		}
		if len(limits.ReachedScopes) != 0 {
			t.Fatalf("ReachedScopes = %v, want none for a missing percent", limits.ReachedScopes)
		}
	})

	t.Run("invalid and out-of-range percents", func(t *testing.T) {
		payload := parse(t, `{"data":{"go":{"rolling":{"percent":"n/a"},"weekly":{"percent":-4},"monthly":{"percent":140}}}}`)
		limits := payload.Data.limits(now)
		if !limits.Incomplete {
			t.Fatalf("Incomplete = false, want true for a non-numeric percent: %+v", limits)
		}
		if len(limits.ReachedScopes) != 0 {
			t.Fatalf("ReachedScopes = %v, want none: clamping is not exhausting", limits.ReachedScopes)
		}
		want := []float64{0, 0, 100}
		for i, expected := range want {
			if got := limits.Windows[i].UsedPercent; got != expected {
				t.Fatalf("window[%d] UsedPercent = %v, want %v", i, got, expected)
			}
		}
	})

	t.Run("a numeric string percent is read", func(t *testing.T) {
		payload := parse(t, `{"data":{"go":{"rolling":{"percent":"5"}}}}`)
		limits := payload.Data.limits(now)
		if limits.Incomplete || len(limits.Windows) != 1 || limits.Windows[0].UsedPercent != 5 {
			t.Fatalf("limits = %+v, want one complete 5 percent window", limits)
		}
	})

	t.Run("a null data object reports no plan", func(t *testing.T) {
		payload := parse(t, `{"location":{"country":"IN"},"data":null}`)
		if payload.Data != nil {
			t.Fatalf("Data = %+v, want nil", payload.Data)
		}
	})

	t.Run("a payload without go reports no windows and is not incomplete", func(t *testing.T) {
		payload := parse(t, `{"data":{"workspace":{"id":"wrk_1","name":"Default"}}}`)
		limits := payload.Data.limits(now)
		if len(limits.Windows) != 0 || limits.Incomplete || len(limits.ReachedScopes) != 0 {
			t.Fatalf("limits = %+v, want no windows and a complete reading", limits)
		}
		if limits.FetchedAt.IsZero() {
			t.Fatalf("FetchedAt = %v, want the read time", limits.FetchedAt)
		}
	})
}

func TestOpencodeReadAccountCLIExecution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub")
	}
	writeStub := func(t *testing.T, script string) string {
		t.Helper()
		bin := filepath.Join(t.TempDir(), "opencode")
		if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		return bin
	}
	now := time.Date(2026, 12, 12, 9, 30, 0, 0, time.UTC)
	previous := opencodeNow
	opencodeNow = func() time.Time { return now }
	t.Cleanup(func() { opencodeNow = previous })
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("OPENCODE_DB", "")

	t.Run("signed in returns the workspace, plan and three windows", func(t *testing.T) {
		bin := writeStub(t, `printf '%s\n' '`+opencodeEvidence+`'`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.LimitsErr != nil {
			t.Fatalf("probe = %+v", probe)
		}
		if !probe.Identity.SignedIn || !probe.Identity.LoggedIn {
			t.Fatalf("Identity = %+v, want signed in", probe.Identity)
		}
		if probe.Identity.Email != "" {
			t.Fatalf("Email = %q, want empty: the usage answer names a workspace, not a person", probe.Identity.Email)
		}
		if probe.Identity.Plan != "OpenCode Go" || probe.Identity.OrgName != "Default" {
			t.Fatalf("Plan/OrgName = %q/%q, want the OpenCode Go plan and the workspace name", probe.Identity.Plan, probe.Identity.OrgName)
		}
		if probe.Identity.OrgID != "wrk_01KDK3BHJ6ABF0RDJ5V09P1F5H" {
			t.Fatalf("OrgID = %q, want the workspace id", probe.Identity.OrgID)
		}
		if probe.Limits == nil {
			t.Fatal("Limits = nil, want the plan windows")
		}
		if probe.Limits.Incomplete || len(probe.Limits.Windows) != 3 {
			t.Fatalf("limits = %+v, want three complete windows", probe.Limits)
		}
		if !probe.Limits.FetchedAt.Equal(now) {
			t.Fatalf("FetchedAt = %v, want %v", probe.Limits.FetchedAt, now)
		}
	})

	t.Run("a null data object reports signed out without an error", func(t *testing.T) {
		bin := writeStub(t, `printf '%s\n' '{"location":{"country":"IN"},"data":null}'`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.LimitsErr != nil {
			t.Fatalf("probe = %+v, want no error for a signed-out location", probe)
		}
		if probe.Identity.SignedIn || probe.Identity.LoggedIn {
			t.Fatalf("Identity = %+v, want not signed in", probe.Identity)
		}
		if probe.Limits != nil {
			t.Fatalf("Limits = %+v, want nil", probe.Limits)
		}
	})

	t.Run("limits reports signed out for a null data object", func(t *testing.T) {
		bin := writeStub(t, `printf '%s\n' '{"data":null}'`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		if _, err := o.Limits(context.Background(), ""); !errors.Is(err, ports.ErrAgentAccountSignedOut) {
			t.Fatalf("Limits err = %v, want ErrAgentAccountSignedOut", err)
		}
	})

	t.Run("a missing OpenCode 2 explains what the limits need", func(t *testing.T) {
		o := &Opencode{Binary: func(context.Context) (string, error) {
			return "", errors.Errorf("opencode: %w", ports.ErrAgentBinaryNotFound)
		}}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !errors.Is(probe.IdentityErr, ports.ErrAgentBinaryNotFound) {
			t.Fatalf("IdentityErr = %v, want the binary-not-found error", probe.IdentityErr)
		}
		if !strings.Contains(probe.IdentityErr.Error(), "OpenCode 2") {
			t.Fatalf("IdentityErr = %q, want it to name OpenCode 2", probe.IdentityErr)
		}
	})

	t.Run("a missing binary resolver reports not found", func(t *testing.T) {
		o := &Opencode{}
		probe := o.ReadAccount(context.Background(), "")
		if !errors.Is(probe.IdentityErr, ports.ErrAgentBinaryNotFound) {
			t.Fatalf("IdentityErr = %v, want ErrAgentBinaryNotFound", probe.IdentityErr)
		}
	})

	t.Run("a CLI failure is an unknown account that quotes its stderr", func(t *testing.T) {
		bin := writeStub(t, `echo "error: not signed in to a Console workspace" >&2; exit 1`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "not signed in to a Console workspace") {
			t.Fatalf("IdentityErr = %v, want the CLI's error message", probe.IdentityErr)
		}
		if probe.LimitsErr != nil {
			t.Fatalf("LimitsErr = %v, want the failure reported as an unknown account", probe.LimitsErr)
		}
		if probe.Identity.SignedIn || probe.Identity.LoggedIn || probe.Identity.Plan != "" {
			t.Fatalf("Identity = %+v, want an unknown account, not a signed-in plan", probe.Identity)
		}
		if probe.Limits != nil {
			t.Fatalf("Limits = %+v, want nil after a failed read", probe.Limits)
		}
	})

	t.Run("a port-in-use stack trace quotes the CLI error, not a stack frame", func(t *testing.T) {
		bin := writeStub(t, `cat >&2 <<'EOF'
Error: Server process exited with code 1
Error: Managed service port 49374 on 127.0.0.1 is already in use by PID 30649 (/tmp/opencode serve --service). Configure another port with `+"`opencode service set port <port>`"+` and start the service again.
    at <anonymous> (/$bunfs/root/chunk-7c5wdenw.js:3:9418) {
  [cause]: ServeError: 
      at Q (/$bunfs/root/chunk-dvwwxs8h.js:2:16739)
      at applyHandlers (node:events:64:20)
      at emitError (node:events:44:27)
  }
}
    at map (native:1:11)
    at reap (/$bunfs/root/chunk-em6knhpz.js:2:1469)
    at service.ensure (/$bunfs/root/chunk-ezadqhb8.js:3:884)
    at cli.api (/$bunfs/root/chunk-fp2wxxdm.js:7:24446)
    at cli.api (definition) (/$bunfs/root/chunk-t2tzfdt8.js:2:1026)
EOF
exit 1`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil {
			t.Fatal("IdentityErr = nil, want the CLI error")
		}
		msg := probe.IdentityErr.Error()
		if !strings.Contains(msg, "Managed service port 49374 on 127.0.0.1 is already in use") {
			t.Fatalf("IdentityErr = %q, want the port-in-use message", msg)
		}
		if strings.Contains(msg, "at cli.api") || strings.Contains(msg, "at <anonymous>") || strings.Contains(msg, "$bunfs") {
			t.Fatalf("IdentityErr = %q, want JavaScript stack frames stripped", msg)
		}
		if probe.Identity.SignedIn || probe.Identity.LoggedIn || probe.Identity.Plan != "" {
			t.Fatalf("Identity = %+v, want an unknown account, not OpenCode Go", probe.Identity)
		}
		if probe.Limits != nil || probe.LimitsErr != nil {
			t.Fatalf("Limits/LimitsErr = %+v/%v, want nil and the identity error only", probe.Limits, probe.LimitsErr)
		}
	})

	t.Run("a CLI error followed by stack frames quotes its first message", func(t *testing.T) {
		bin := writeStub(t, `cat >&2 <<'EOF'
Error: Invalid header, expected name:value: bad
    at <anonymous> (/$bunfs/root/chunk-t2tzfdt8.js:2:1246)
    at cli.api (/$bunfs/root/chunk-fp2wxxdm.js:7:24446)
    at cli.api (definition) (/$bunfs/root/chunk-t2tzfdt8.js:2:1026)
EOF
exit 1`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || probe.IdentityErr.Error() != "opencode usage: Invalid header, expected name:value: bad" {
			t.Fatalf("IdentityErr = %v, want only the CLI message", probe.IdentityErr)
		}
	})

	t.Run("an ERROR line followed by its message is read", func(t *testing.T) {
		bin := writeStub(t, `printf 'ERROR\n  Missing required argument: operation | method path\n' >&2; exit 1`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "Missing required argument: operation | method path") {
			t.Fatalf("IdentityErr = %v, want the missing-argument message", probe.IdentityErr)
		}
	})

	t.Run("an upstream fault is an unknown account, not a signed-in plan", func(t *testing.T) {
		bin := writeStub(t, `echo "error: HTTP 503 Service Unavailable" >&2; exit 1`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "503") {
			t.Fatalf("IdentityErr = %v, want the upstream status", probe.IdentityErr)
		}
		if probe.Identity.SignedIn || probe.Identity.LoggedIn || probe.Identity.Plan != "" {
			t.Fatalf("Identity = %+v, want an unknown account without a claimed plan", probe.Identity)
		}
		if probe.LimitsErr != nil || probe.Limits != nil {
			t.Fatalf("Limits/LimitsErr = %+v/%v, want the failure on IdentityErr", probe.Limits, probe.LimitsErr)
		}
	})

	t.Run("unparseable output is an unknown account, not a signed-in Go plan", func(t *testing.T) {
		bin := writeStub(t, `printf '%s\n' 'not json'`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "read opencode usage") {
			t.Fatalf("IdentityErr = %v, want a parse error", probe.IdentityErr)
		}
		if probe.Identity.SignedIn || probe.Identity.LoggedIn || probe.Identity.Plan != "" {
			t.Fatalf("Identity = %+v, want an unknown account without a claimed plan", probe.Identity)
		}
		if probe.Limits != nil || probe.LimitsErr != nil {
			t.Fatalf("Limits/LimitsErr = %+v/%v, want nil", probe.Limits, probe.LimitsErr)
		}
	})

	t.Run("reads with the OpenCode 2 data home and a private standalone server", func(t *testing.T) {
		dir := t.TempDir()
		argsFile := filepath.Join(dir, "args")
		envFile := filepath.Join(dir, "env")
		bin := writeStub(t, "printf '%s\\n' \"$@\" > "+argsFile+"\nenv | grep -E '^(XDG_DATA_HOME|OPENCODE_DB)=' | sort > "+envFile+"\nprintf '%s\\n' '{\"data\":null}'")
		parent := filepath.Join(dir, "xdg")
		t.Setenv("XDG_DATA_HOME", parent)
		t.Setenv("OPENCODE_DB", "stale.db")
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.Identity.SignedIn {
			t.Fatalf("probe = %+v, want a signed-out answer", probe)
		}
		args, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := strings.Join(strings.Split(strings.TrimSpace(string(args)), "\n"), " "), "api --standalone GET /api/experimental/usage/limits"; got != want {
			t.Fatalf("args = %q, want %q", got, want)
		}
		env, err := os.ReadFile(envFile)
		if err != nil {
			t.Fatal(err)
		}
		wantHome := "XDG_DATA_HOME=" + filepath.Join(parent, "opencode-v2-home")
		if !strings.Contains(string(env), wantHome+"\n") || !strings.Contains(string(env), "OPENCODE_DB=opencode.db\n") {
			t.Fatalf("CLI env = %q, want %q and OPENCODE_DB=opencode.db", env, wantHome)
		}
	})

	t.Run("a timed out read is unknown and kills the CLI", func(t *testing.T) {
		bin := writeStub(t, `sleep 30`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		probe := o.ReadAccount(ctx, "")
		if !errors.Is(probe.IdentityErr, context.DeadlineExceeded) {
			t.Fatalf("IdentityErr = %v, want context.DeadlineExceeded", probe.IdentityErr)
		}
		if probe.Identity.SignedIn || probe.Identity.Plan != "" || probe.Limits != nil {
			t.Fatalf("probe = %+v, want an unknown account with no limits", probe)
		}
	})

	t.Run("a malformed percent does not turn a sign-in into a failure", func(t *testing.T) {
		bin := writeStub(t, `printf '%s\n' '{"data":{"workspace":{"id":"wrk_1","name":"Default"},"go":{"rolling":{"percent":null,"resetsAt":"soon"},"weekly":{"percent":12}}}}'`)
		o := &Opencode{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := o.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil {
			t.Fatalf("IdentityErr = %v, want the sign-in kept", probe.IdentityErr)
		}
		if !probe.Identity.SignedIn {
			t.Fatalf("Identity = %+v, want signed in", probe.Identity)
		}
		if probe.Limits == nil || !probe.Limits.Incomplete {
			t.Fatalf("Limits = %+v, want an incomplete reading", probe.Limits)
		}
		if probe.Limits.Windows[0].ResetsAt != nil {
			t.Fatalf("ResetsAt = %v, want nil for a non-numeric resetsAt", probe.Limits.Windows[0].ResetsAt)
		}
	})

	t.Run("an account folder is refused as another provider's", func(t *testing.T) {
		o := &Opencode{Binary: func(context.Context) (string, error) { return "/bin/false", nil }}
		probe := o.ReadAccount(context.Background(), "/tmp/opencode/opencode/some-account")
		if !errors.Is(probe.IdentityErr, ports.ErrAgentAccountProviderMismatch) {
			t.Fatalf("IdentityErr = %v, want ErrAgentAccountProviderMismatch", probe.IdentityErr)
		}
	})
}

// TestOpencodeIsDeviceOnly: OpenCode keeps one login in its own data folder, so
// its account adds no environment and never signs the computer's login out.
func TestOpencodeIsDeviceOnly(t *testing.T) {
	o := &Opencode{}
	if o.Provider() != domain.AgentAccountProviderOpencode {
		t.Fatalf("Provider() = %q, want %q", o.Provider(), domain.AgentAccountProviderOpencode)
	}
	if !o.OptionalCLI() || !o.HarnessScoped() {
		t.Fatalf("OptionalCLI/HarnessScoped = %v/%v, want true/true", o.OptionalCLI(), o.HarnessScoped())
	}
	if env := o.LaunchEnv("/tmp/any"); env != nil {
		t.Fatalf("LaunchEnv = %v, want nil", env)
	}
	if err := o.Prepare("/tmp/any"); err != nil {
		t.Fatalf("Prepare = %v, want nil", err)
	}
	if _, err := o.LoginArgv(context.Background()); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("LoginArgv err = %v, want ErrAgentAccountProviderMismatch", err)
	}
	if err := o.Logout(context.Background(), "/tmp/any"); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("Logout err = %v, want ErrAgentAccountProviderMismatch so the computer's login is never signed out", err)
	}
}
