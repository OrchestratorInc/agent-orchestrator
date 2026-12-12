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
	// opencodeUsageTimeout bounds one usage probe, which makes a single request
	// and returns in well under a second on a signed-in machine.
	opencodeUsageTimeout = 30 * time.Second
	// opencodeUsagePath is OpenCode's own CLI route that reports the signed-in
	// Console workspace and its rolling, weekly and monthly plan usage.
	opencodeUsagePath = "/api/experimental/usage/limits"
	// opencodeStderrBytes bounds the stderr an error message quotes.
	opencodeStderrBytes = 300
)

// Opencode reads the computer's own OpenCode Go subscription usage through
// `opencode api GET /api/experimental/usage/limits`. The request creates no
// session, spends no tokens and reads no credential: OpenCode answers it from
// its own login. OpenCode keeps a single login in its data folder, so only the
// computer's own login exists and it has no account folders to prepare.
type Opencode struct {
	// Binary resolves the OpenCode 2 executable.
	Binary func(context.Context) (string, error)
}

var _ ports.AgentAccountProviderCLI = (*Opencode)(nil)
var _ ports.AgentAccountCombinedReader = (*Opencode)(nil)

// Provider names OpenCode.
func (*Opencode) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderOpencode }

// OptionalCLI is true: many computers have no OpenCode 2, so its "This
// computer" account is listed only once OpenCode 2 is installed.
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

// Identity reports which Console workspace the computer's OpenCode login is
// signed in to; see ReadAccount.
func (o *Opencode) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	probe := o.ReadAccount(ctx, home)
	return probe.Identity, probe.IdentityErr
}

// Limits reads OpenCode Go's plan usage windows.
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
// the sign-in state and the plan windows from the answer. A null data object
// means the login is not signed in to a Console workspace, so there is no plan
// to report rather than a failed check.
//
// One answer gives both the login and its limits, so a failure leaves the login
// unread. Only a missing or mismatched OpenCode 2 is an identity problem: once
// the binary resolved, the CLI answered for this computer's login, and its
// failure is a limits problem, so a transient upstream fault (an HTTP 503 from
// the usage route) keeps the last good limits and problem text instead of
// reading as signed out.
func (o *Opencode) ReadAccount(ctx context.Context, home string) ports.AgentAccountProbe {
	if strings.TrimSpace(home) != "" {
		return ports.AgentAccountProbe{IdentityErr: ports.ErrAgentAccountProviderMismatch}
	}
	if o.Binary == nil {
		return ports.AgentAccountProbe{IdentityErr: ports.ErrAgentBinaryNotFound}
	}
	bin, err := o.Binary(ctx)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: opencodeBinaryProblem(err)}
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
	identity := domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true}
	if workspace := payload.Data.Workspace; workspace != nil {
		identity.Plan = strings.TrimSpace(workspace.Name)
		identity.OrgID = strings.TrimSpace(workspace.ID)
		identity.OrgName = strings.TrimSpace(workspace.Name)
	}
	limits := payload.Data.limits(opencodeNow().UTC())
	return ports.AgentAccountProbe{Identity: identity, Limits: &limits}
}

// opencodeLimitsProblem classifies a failure OpenCode hit after its binary
// resolved: the plan's limits are unknown, but the login is still the one the
// harness launches with. Reporting it as an identity problem would drop the
// sign-in on a first reading and hide the limits problem behind an account one,
// so it stays a limits problem on a signed-in identity.
func opencodeLimitsProblem(err error) ports.AgentAccountProbe {
	return ports.AgentAccountProbe{
		Identity:  domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true},
		LimitsErr: err,
	}
}

// opencodeBinaryProblem explains a missing OpenCode 2. A version mismatch is
// passed through: its own text already says which OpenCode the harness needs.
func opencodeBinaryProblem(err error) error {
	if errors.Is(err, ports.ErrAgentBinaryNotFound) {
		return errors.Errorf("OpenCode Go limits need OpenCode 2 installed: %w", err)
	}
	return err
}

// runOpencodeUsage runs the CLI's own API call and returns its answer.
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

// opencodeStderrDetail quotes the CLI's last stderr line, which names the
// failure where the exit status does not.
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

// opencodeUsagePayload is the part of OpenCode's usage answer AO reads.
type opencodeUsagePayload struct {
	Data *opencodeUsageData `json:"data"`
}

type opencodeUsageData struct {
	Workspace *opencodeUsageWorkspace `json:"workspace"`
	// Go holds the OpenCode Go plan's windows; budgets (pay-as-you-go spend)
	// are not plan limits and are ignored.
	Go *opencodeGoUsage `json:"go"`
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

// opencodeGoWindow is one plan window. Percent and resetsAt are decoded
// separately from the window's state so a malformed number cannot turn a
// confirmed sign-in into a failed identity check.
type opencodeGoWindow struct {
	Percent  json.RawMessage `json:"percent"`
	Limited  bool            `json:"limited"`
	ResetsAt json.RawMessage `json:"resetsAt"`
}

// limits turns the plan's three windows into usage meters. A limited window is
// exhausted even when its percent is missing, and a window without a usable
// percent leaves the reading incomplete rather than looking unused.
func (d opencodeUsageData) limits(now time.Time) domain.AgentAccountLimits {
	out := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{}, FetchedAt: now}
	if d.Go == nil {
		return out
	}
	for _, meter := range []struct {
		id     string
		label  string
		window *opencodeGoWindow
	}{
		{id: "rolling", label: "Rolling", window: d.Go.Rolling},
		{id: "weekly", label: "Weekly", window: d.Go.Weekly},
		{id: "monthly", label: "Monthly", window: d.Go.Monthly},
	} {
		if meter.window == nil {
			continue
		}
		window := domain.AgentAccountLimitWindow{
			ID:       meter.id,
			Label:    meter.label,
			ResetsAt: meter.window.resetsAt(),
		}
		used, ok := meter.window.percent()
		switch {
		case meter.window.Limited:
			window.UsedPercent = 100
			out.ReachedScopes = append(out.ReachedScopes, "")
			out.Incomplete = true
		case !ok:
			out.Incomplete = true
		default:
			window.UsedPercent = used
		}
		out.Windows = append(out.Windows, window)
	}
	return out
}

// percent reads the window's used percentage, clamped to the meter's range.
// It reports false when the answer has no usable number, which a raw JSON
// number cannot express.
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

// resetsAt reads the window's reset as epoch milliseconds.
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
