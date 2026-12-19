package agentaccount

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// opencodeNow is the clock OpenCode limit readings stamp, replaced in tests.
var opencodeNow = time.Now

const (
	opencodeUsageTimeout = 30 * time.Second
	opencodeUsagePath    = "/api/experimental/usage/limits"
	opencodeStderrBytes  = 300
	opencodePlanName     = "OpenCode Go"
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

	runCtx, cancel := context.WithTimeout(ctx, opencodeUsageTimeout)
	defer cancel()
	stdout, stderr, runErr := runOpencodeUsage(runCtx, bin)
	if runErr != nil && runCtx.Err() != nil {
		return opencodeLimitsProblem(runCtx.Err())
	}
	if runErr != nil {
		if detail := opencodeStderrDetail(stderr); detail != "" {
			return opencodeLimitsProblem(errors.Errorf("opencode usage: %s", detail))
		}
		return opencodeLimitsProblem(errors.Errorf("opencode usage: %w", runErr))
	}

	var payload opencodeUsagePayload
	if err := json.Unmarshal(bytes.TrimSpace(stdout), &payload); err != nil {
		return opencodeLimitsProblem(errors.Errorf("read opencode usage: %w", err))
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

// opencodeLimitsProblem keeps the login signed in when a failure happens after
// the OpenCode 2 binary resolved, so an upstream fault keeps the last good
// limits instead of reading as signed out.
func opencodeLimitsProblem(err error) ports.AgentAccountProbe {
	return ports.AgentAccountProbe{
		Identity:  domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Plan: opencodePlanName},
		LimitsErr: err,
	}
}

func runOpencodeUsage(ctx context.Context, bin string) ([]byte, []byte, error) {
	cmd := aoprocess.CommandContext(ctx, bin, "api", "GET", opencodeUsagePath)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Dir = os.TempDir()
	cmd.Stdin = bytes.NewReader(nil)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.Bytes(), stderr.Bytes(), err
}

func opencodeStderrDetail(stderr []byte) string {
	lines := strings.Split(strings.TrimSpace(string(stderr)), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		detail := strings.TrimSpace(lines[i])
		if detail == "" {
			continue
		}
		if len(detail) > opencodeStderrBytes {
			detail = detail[:opencodeStderrBytes]
		}
		return detail
	}
	return ""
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
