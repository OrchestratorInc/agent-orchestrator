package agentaccount

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/providerkeys"
)

// opencodeNow is the clock OpenCode limit readings stamp, replaced in tests.
var opencodeNow = time.Now

const (
	opencodeUsageTimeout   = 30 * time.Second
	opencodeUsagePath      = "/api/experimental/usage/limits"
	opencodeStderrBytes    = 300
	opencodePlanName       = "OpenCode Go"
	opencodeUsageWaitDelay = time.Second
)

// Opencode reads the computer's own OpenCode Go or Go Plus subscription
// allowance through `opencode api GET /api/experimental/usage/limits`.
// OpenCode keeps one login in its own data folder, so this provider has only
// the computer's own login and never reads or stores a credential.
type Opencode struct {
	Binary func(context.Context) (string, error)
}

var _ ports.AgentAccountProviderCLI = (*Opencode)(nil)
var _ ports.AgentAccountCombinedReader = (*Opencode)(nil)

// Provider names OpenCode.
func (*Opencode) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderOpencode }

// OptionalCLI is true: many computers have no OpenCode 2, so its account is
// listed only once OpenCode 2 is installed.
func (*Opencode) OptionalCLI() bool { return true }

// HarnessScoped is true: only OpenCode launches run under an OpenCode account.
func (*Opencode) HarnessScoped() bool { return true }

// LaunchEnv returns nil: OpenCode always launches with the computer's own login.
func (*Opencode) LaunchEnv(string) map[string]string { return nil }

// Prepare is a no-op because OpenCode has no isolated account folders.
func (*Opencode) Prepare(string) error { return nil }

// LoginArgv refuses multi-account terminal sign-in for OpenCode.
func (*Opencode) LoginArgv(context.Context) ([]string, error) {
	return nil, ports.ErrAgentAccountProviderMismatch
}

// Logout refuses multi-account sign-out for OpenCode. The computer's own login
// is never signed out from here.
func (*Opencode) Logout(context.Context, string) error {
	return ports.ErrAgentAccountProviderMismatch
}

// Identity reports which OpenCode subscription the computer's login has; see ReadAccount.
func (o *Opencode) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	probe := o.ReadAccount(ctx, home)
	return probe.Identity, probe.IdentityErr
}

// Limits reads OpenCode Go or Go Plus plan usage windows.
func (o *Opencode) Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error) {
	probe := o.ReadAccount(ctx, home)
	if probe.IdentityErr != nil {
		return domain.AgentAccountLimits{}, probe.IdentityErr
	}
	if probe.LimitsErr != nil {
		return domain.AgentAccountLimits{}, probe.LimitsErr
	}
	if !probe.Identity.SignedIn {
		return domain.AgentAccountLimits{}, ports.ErrAgentAccountSignedOut
	}
	if probe.Limits == nil {
		return domain.AgentAccountLimits{}, errors.New("opencode did not return usage limits")
	}
	return *probe.Limits, nil
}

// ReadAccount asks OpenCode for the plan's usage limits once and derives both
// the sign-in state and the plan windows from the answer.
func (o *Opencode) ReadAccount(ctx context.Context, home string) ports.AgentAccountProbe {
	if strings.TrimSpace(home) != "" {
		return ports.AgentAccountProbe{IdentityErr: ports.ErrAgentAccountProviderMismatch}
	}
	if o.Binary == nil {
		return ports.AgentAccountProbe{IdentityErr: ports.ErrAgentBinaryNotFound}
	}
	bin, err := o.Binary(ctx)
	if err != nil {
		if errors.Is(err, ports.ErrAgentBinaryNotFound) {
			return ports.AgentAccountProbe{IdentityErr: errors.Errorf("OpenCode Go limits need OpenCode 2 installed: %w", err)}
		}
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	dataHome, err := opencodev2.DataHome(ctx)
	if err != nil {
		return opencodeReadProblem(errors.Errorf("opencode usage: resolve OpenCode 2 data home: %w", err))
	}

	runCtx, cancel := context.WithTimeout(ctx, opencodeUsageTimeout)
	defer cancel()
	stdout, stderr, runErr := runOpencodeUsage(runCtx, bin, dataHome)
	if runErr != nil && runCtx.Err() != nil {
		return opencodeReadProblem(runCtx.Err())
	}
	if runErr != nil {
		if detail := opencodeErrorDetail(stderr); detail != "" {
			return opencodeReadProblem(errors.Errorf("opencode usage: %s", detail))
		}
		return opencodeReadProblem(errors.Errorf("opencode usage: %w", runErr))
	}

	var payload opencodeUsagePayload
	if err := json.Unmarshal(bytes.TrimSpace(stdout), &payload); err != nil {
		if detail := opencodeErrorDetail(stderr); detail != "" {
			return opencodeReadProblem(errors.Errorf("read opencode usage: %s", detail))
		}
		return opencodeReadProblem(errors.Errorf("read opencode usage: %w", err))
	}
	if payload.Data == nil {
		return ports.AgentAccountProbe{Identity: domain.AgentAccountIdentityCheck{}}
	}
	identity := domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Plan: opencodePlanName}
	if workspace := payload.Data.Workspace; workspace != nil {
		identity.OrgID = strings.TrimSpace(workspace.ID)
		identity.OrgName = strings.TrimSpace(workspace.Name)
	}
	limits := payload.Data.limits(opencodeNow().UTC())
	return ports.AgentAccountProbe{Identity: identity, Limits: &limits}
}

// opencodeReadProblem reports a failed read as an unknown account, never as a
// signed-in OpenCode Go plan: without a usage answer AO cannot tell whether
// the computer is signed in or which plan it has. The account service keeps a
// previous good reading across a failed check.
func opencodeReadProblem(err error) ports.AgentAccountProbe {
	return ports.AgentAccountProbe{IdentityErr: err}
}

func runOpencodeUsage(ctx context.Context, bin, dataHome string) ([]byte, []byte, error) {
	// --standalone runs a private server instead of starting or using the
	// user's managed `opencode serve --service`, which would outlive this read.
	cmd := aoprocess.CommandContext(ctx, bin, "api", "--standalone", "GET", opencodeUsagePath)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = opencodeUsageWaitDelay
	cmd.Dir = os.TempDir()
	cmd.Stdin = bytes.NewReader(nil)
	// Read the same isolated store AO's OpenCode 2 sign-in and sessions use.
	overrides := map[string]string{}
	opencodev2.SetDataHome(overrides, dataHome)
	cmd.Env = providerkeys.EnvList(os.Environ(), overrides)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	// The CLI may leave a helper behind in its process group even when it
	// exits successfully; kill whatever remains after the command returns.
	aoprocess.CleanupTree(cmd)
	if errors.Is(err, exec.ErrWaitDelay) && ctx.Err() == nil && cmd.ProcessState != nil && cmd.ProcessState.Success() {
		err = nil
	}
	return stdout.Bytes(), stderr.Bytes(), err
}

// opencodeErrorDetail extracts the CLI's own error message from stderr,
// skipping Bun/JavaScript stack frames and nested cause dumps. Taking the last
// non-frame line would return a frame such as
// "at cli.api (definition) (...)" instead of the error it belongs to.
func opencodeErrorDetail(stderr []byte) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(string(stderr)), "\r\n", "\n")
	if normalized == "" {
		return ""
	}
	lines := strings.Split(normalized, "\n")
	var detail string
	for i, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || opencodeStackLine(trimmed) {
			continue
		}
		indented := raw != "" && (raw[0] == ' ' || raw[0] == '\t')
		if strings.EqualFold(trimmed, "error") {
			if !indented {
				for _, next := range lines[i+1:] {
					next = strings.TrimSpace(next)
					if next != "" && !opencodeStackLine(next) && next != "{" && next != "}" {
						detail = next
						break
					}
				}
			}
			continue
		}
		if indented {
			continue
		}
		if rest, ok := cutErrorPrefix(trimmed); ok {
			if rest = strings.TrimSpace(rest); rest != "" {
				detail = rest
			}
			continue
		}
		if detail == "" && !strings.HasPrefix(trimmed, "[cause]:") && trimmed != "{" && trimmed != "}" && trimmed != "};" && trimmed != ")" && trimmed != ");" {
			detail = trimmed
		}
	}
	if detail == "" {
		for i := len(lines) - 1; i >= 0; i-- {
			trimmed := strings.TrimSpace(lines[i])
			if trimmed == "" || opencodeStackLine(trimmed) || trimmed == "{" || trimmed == "}" || trimmed == "};" || trimmed == ")" || trimmed == ");" || strings.HasPrefix(trimmed, "[cause]:") {
				continue
			}
			detail = trimmed
			break
		}
	}
	if detail == "" {
		return ""
	}
	if runes := []rune(detail); len(runes) > opencodeStderrBytes {
		detail = string(runes[:opencodeStderrBytes])
	}
	return detail
}

func opencodeStackLine(trimmed string) bool {
	return strings.HasPrefix(trimmed, "at ") || strings.HasPrefix(trimmed, "node:")
}

func cutErrorPrefix(line string) (string, bool) {
	for _, prefix := range []string{"Error:", "error:"} {
		if strings.HasPrefix(line, prefix) {
			return line[len(prefix):], true
		}
	}
	return "", false
}

type opencodeUsagePayload struct {
	Data *opencodeUsageData `json:"data"`
}

type opencodeUsageData struct {
	Workspace *opencodeUsageWorkspace `json:"workspace"`
	Go        *opencodeGoUsage        `json:"go"`
}

type opencodeUsageWorkspace struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type opencodeGoUsage struct {
	Rolling *opencodeGoWindow `json:"rolling"`
	Weekly  *opencodeGoWindow `json:"weekly"`
	Monthly *opencodeGoWindow `json:"monthly"`
}

// opencodeGoWindow keeps percent and resetsAt raw so one malformed number
// cannot turn a confirmed sign-in into a failed identity check.
type opencodeGoWindow struct {
	Percent  json.RawMessage `json:"percent"`
	Limited  bool            `json:"limited"`
	ResetsAt json.RawMessage `json:"resetsAt"`
}

func (d opencodeUsageData) limits(now time.Time) domain.AgentAccountLimits {
	out := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{}, FetchedAt: now}
	if d.Go == nil {
		return out
	}
	for _, meter := range []struct {
		id              string
		label           string
		durationMinutes int
		window          *opencodeGoWindow
	}{
		{id: "rolling", label: "Session (5h)", durationMinutes: 5 * 60, window: d.Go.Rolling},
		{id: "weekly", label: "Weekly", durationMinutes: 7 * 24 * 60, window: d.Go.Weekly},
		{id: "monthly", label: "Monthly", window: d.Go.Monthly},
	} {
		if meter.window == nil {
			continue
		}
		window := domain.AgentAccountLimitWindow{
			ID:              meter.id,
			Label:           meter.label,
			DurationMinutes: meter.durationMinutes,
			ResetsAt:        meter.window.resetsAt(),
		}
		used, ok := meter.window.percent()
		switch {
		case meter.window.Limited:
			window.UsedPercent = 100
			out.ReachedScopes = append(out.ReachedScopes, "")
			if !ok || window.ResetsAt == nil || !window.ResetsAt.After(now) {
				out.Incomplete = true
			}
		case !ok:
			out.Incomplete = true
		default:
			window.UsedPercent = used
		}
		out.Windows = append(out.Windows, window)
	}
	out.AutoResumeResetsAt = out.AutoResumeResetFor(domain.AgentAccountProviderOpencode, "", now)
	return out
}

func (w opencodeGoWindow) percent() (float64, bool) {
	raw := bytes.TrimSpace(w.Percent)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return 0, false
	}
	var used float64
	if err := json.Unmarshal(raw, &used); err != nil {
		var text string
		if json.Unmarshal(raw, &text) != nil {
			return 0, false
		}
		parsed, parseErr := strconv.ParseFloat(strings.TrimSpace(text), 64)
		if parseErr != nil {
			return 0, false
		}
		used = parsed
	}
	if math.IsNaN(used) || math.IsInf(used, 0) {
		return 0, false
	}
	return min(max(used, 0), 100), true
}

func (w opencodeGoWindow) resetsAt() *time.Time {
	raw := bytes.TrimSpace(w.ResetsAt)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil
	}
	var millis int64
	if err := json.Unmarshal(raw, &millis); err != nil || millis <= 0 {
		return nil
	}
	at := time.UnixMilli(millis).UTC()
	return &at
}
