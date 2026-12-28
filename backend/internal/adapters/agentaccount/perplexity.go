package agentaccount

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

var perplexityNow = time.Now

const (
	perplexityCommandTimeout = 20 * time.Second
	perplexityReadTimeout    = 30 * time.Second
	perplexityWaitDelay      = time.Second
	perplexityWeekMinutes    = 7 * 24 * 60
	perplexityDisableEnv     = "PERPLEXITY_CLI_DISABLE"
)

// Exit statuses documented in the Perplexity CLI command reference.
const (
	perplexityExitInvalid        = 2
	perplexityExitSignedOut      = 3
	perplexityExitRejected       = 4
	perplexityExitNotEnabled     = 6
	perplexityExitUpdateRequired = 8
)

var perplexityErrorCode = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

// Perplexity reads the computer's own Perplexity plan limits through the
// official CLI. It never reads, stores or changes the CLI's saved login.
type Perplexity struct {
	Binary func(context.Context) (string, error)
}

var _ ports.AgentAccountProviderCLI = (*Perplexity)(nil)
var _ ports.AgentAccountCombinedReader = (*Perplexity)(nil)

// Provider names Perplexity.
func (*Perplexity) Provider() domain.AgentAccountProvider {
	return domain.AgentAccountProviderPerplexity
}

// OptionalCLI is true: the account is listed only once the CLI is installed.
func (*Perplexity) OptionalCLI() bool { return true }

// HarnessScoped is true: no other harness's launch involves a Perplexity account.
func (*Perplexity) HarnessScoped() bool { return true }

// LaunchEnv returns nil: Perplexity always launches with the computer's own login.
func (*Perplexity) LaunchEnv(string) map[string]string { return nil }

// Prepare is a no-op because Perplexity has no account folders.
func (*Perplexity) Prepare(string) error { return nil }

// LoginArgv refuses: Perplexity signs in from its own harness page.
func (*Perplexity) LoginArgv(context.Context) ([]string, error) {
	return nil, ports.ErrAgentAccountProviderMismatch
}

// Logout refuses: the computer's own login is never signed out from here.
func (*Perplexity) Logout(context.Context, string) error {
	return ports.ErrAgentAccountProviderMismatch
}

// Identity reports who the computer's Perplexity CLI is signed in as.
func (p *Perplexity) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	bin, err := p.binary(ctx, home)
	if err != nil {
		return domain.AgentAccountIdentityCheck{}, err
	}
	return perplexityIdentity(ctx, bin)
}

// Limits reads the plan's included usage.
func (p *Perplexity) Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error) {
	bin, err := p.binary(ctx, home)
	if err != nil {
		return domain.AgentAccountLimits{}, err
	}
	return perplexityLimits(ctx, bin)
}

// ReadAccount reads the login and, when signed in, its plan limits.
func (p *Perplexity) ReadAccount(ctx context.Context, home string) ports.AgentAccountProbe {
	ctx, cancel := context.WithTimeout(ctx, perplexityReadTimeout)
	defer cancel()
	bin, err := p.binary(ctx, home)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	identity, err := perplexityIdentity(ctx, bin)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	if !identity.SignedIn {
		return ports.AgentAccountProbe{Identity: identity}
	}
	limits, err := perplexityLimits(ctx, bin)
	switch {
	case errors.Is(err, ports.ErrAgentAccountSignedOut):
		return ports.AgentAccountProbe{}
	case errors.Is(err, ports.ErrAgentAccountSignInExpired):
		return ports.AgentAccountProbe{IdentityErr: err}
	case err != nil:
		return ports.AgentAccountProbe{Identity: identity, LimitsErr: err}
	}
	// The usage answer names no account, so a sign-in changed in between shows only here.
	current, err := perplexityIdentity(ctx, bin)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	if !current.SignedIn {
		return ports.AgentAccountProbe{}
	}
	if !strings.EqualFold(current.Email, identity.Email) || current.OrgID != identity.OrgID {
		return ports.AgentAccountProbe{Identity: current, LimitsErr: ports.ErrAgentAccountChanged}
	}
	return ports.AgentAccountProbe{Identity: current, Limits: &limits}
}

func (p *Perplexity) binary(ctx context.Context, home string) (string, error) {
	if strings.TrimSpace(home) != "" {
		return "", ports.ErrAgentAccountProviderMismatch
	}
	if p.Binary == nil {
		return "", ports.ErrAgentBinaryNotFound
	}
	return p.Binary(ctx)
}

func perplexityIdentity(ctx context.Context, bin string) (domain.AgentAccountIdentityCheck, error) {
	out, err := runPerplexity(ctx, bin, "account", "status", "--json")
	if errors.Is(err, ports.ErrAgentAccountSignedOut) {
		return domain.AgentAccountIdentityCheck{}, nil
	}
	if err != nil {
		return domain.AgentAccountIdentityCheck{}, err
	}
	var account struct {
		SignedIn     *bool  `json:"signed_in"`
		Email        string `json:"email"`
		OrgID        string `json:"org_uuid"`
		Capabilities struct {
			Plan struct {
				Tier string `json:"tier"`
			} `json:"plan"`
		} `json:"capabilities"`
	}
	if json.Unmarshal(out, &account) != nil || account.SignedIn == nil {
		return domain.AgentAccountIdentityCheck{}, errPerplexityFormat("account status")
	}
	if !*account.SignedIn {
		return domain.AgentAccountIdentityCheck{}, nil
	}
	return domain.AgentAccountIdentityCheck{
		SignedIn: true, LoggedIn: true,
		Email: strings.TrimSpace(account.Email),
		Plan:  strings.TrimSpace(account.Capabilities.Plan.Tier),
		OrgID: strings.TrimSpace(account.OrgID),
	}, nil
}

func perplexityLimits(ctx context.Context, bin string) (domain.AgentAccountLimits, error) {
	out, err := runPerplexity(ctx, bin, "computer", "usage", "--json")
	if err != nil {
		return domain.AgentAccountLimits{}, err
	}
	return parsePerplexityUsage(out, perplexityNow().UTC())
}

func runPerplexity(ctx context.Context, bin string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, perplexityCommandTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, bin, args...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = perplexityWaitDelay
	cmd.Dir = os.TempDir()
	cmd.Env = providerkeys.EnvList(os.Environ(), perplexityEnv())
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	err := cmd.Run()
	aoprocess.CleanupTree(cmd)
	name := strings.Join(args[:2], " ")
	if ctx.Err() != nil {
		return nil, errors.Errorf("perplexity %s: %w", name, ctx.Err())
	}
	if err == nil || (errors.Is(err, exec.ErrWaitDelay) && cmd.ProcessState.Success()) {
		return stdout.Bytes(), nil
	}
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		return nil, errors.Errorf("perplexity %s: %w", name, err)
	}
	return nil, perplexityExitError(name, exit.ExitCode(), stdout.Bytes())
}

// perplexityEnv keeps a background read from rotating the user's CLI logs,
// updating the CLI, opening a browser or counting as the user's own use.
func perplexityEnv() map[string]string {
	disabled := "telemetry,update-check,browser"
	if current := strings.TrimSpace(os.Getenv(perplexityDisableEnv)); current != "" {
		disabled = current + "," + disabled
	}
	return map[string]string{
		"PERPLEXITY_CLI_LOG": "off",
		"DO_NOT_TRACK":       "1",
		perplexityDisableEnv: disabled,
	}
}

func perplexityExitError(name string, status int, out []byte) error {
	var failure struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(out, &failure)
	if !perplexityErrorCode.MatchString(failure.Code) {
		failure.Code = "no error code"
	}
	var cause error
	switch status {
	case perplexityExitSignedOut:
		cause = ports.ErrAgentAccountSignedOut
	case perplexityExitRejected:
		cause = ports.ErrAgentAccountSignInExpired
	case perplexityExitNotEnabled:
		cause = ports.ErrAgentAccountNoAccess
	case perplexityExitInvalid, perplexityExitUpdateRequired:
		cause = ports.ErrAgentAccountCLIOutdated
	default:
		return errors.Errorf("perplexity %s: exit status %d (%s)", name, status, failure.Code)
	}
	return errors.Errorf("perplexity %s: exit status %d (%s): %w", name, status, failure.Code, cause)
}

func errPerplexityFormat(name string) error {
	return errors.Errorf("perplexity %s: unrecognized answer", name)
}

type perplexityAllowance struct {
	Kind        string          `json:"kind"`
	PercentUsed *float64        `json:"percent_used"`
	PercentLeft *float64        `json:"percent_left"`
	ResetsAt    *string         `json:"resets_at"`
	Instant     json.RawMessage `json:"instant"`
	HigherModes json.RawMessage `json:"higher_modes"`
}

func parsePerplexityUsage(out []byte, now time.Time) (domain.AgentAccountLimits, error) {
	limits := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{}, FetchedAt: now}
	var usage map[string]json.RawMessage
	if json.Unmarshal(out, &usage) != nil {
		return limits, errPerplexityFormat("computer usage")
	}
	if perplexityPresent(usage["included_error"]) {
		return limits, errors.New("perplexity computer usage: the included usage could not be read")
	}
	included, reported := usage["included"]
	if !reported {
		if perplexityPresent(usage["balance"]) {
			return limits, errors.Errorf("perplexity computer usage: no included usage field: %w", ports.ErrAgentAccountCLIOutdated)
		}
		return limits, errPerplexityFormat("computer usage")
	}

	var base perplexityAllowance
	if perplexityPresent(included) && json.Unmarshal(included, &base) != nil {
		return limits, errPerplexityFormat("computer usage")
	}
	answered := false
	add := func(id, prefix string, allowance perplexityAllowance) error {
		answered = true
		window, err := allowance.window(id, prefix, now)
		if err == nil {
			limits.Windows = append(limits.Windows, window)
		}
		return err
	}
	if base.PercentUsed != nil || base.PercentLeft != nil {
		if err := add("included", "", base); err != nil {
			return limits, err
		}
	}
	// The CLI's maintainers describe both mode objects without saying whether
	// they sit in or beside `included`, so either place is read.
	for _, mode := range []struct {
		id, prefix    string
		inside, aside json.RawMessage
	}{
		{"instant", "Instant · ", base.Instant, usage["instant"]},
		{"higher_modes", "Higher modes · ", base.HigherModes, usage["higher_modes"]},
	} {
		raw := mode.inside
		if !perplexityPresent(raw) {
			raw = mode.aside
		}
		if !perplexityPresent(raw) {
			continue
		}
		var allowance perplexityAllowance
		if json.Unmarshal(raw, &allowance) != nil {
			return limits, errPerplexityFormat("computer usage")
		}
		if err := add(mode.id, mode.prefix, allowance); err != nil {
			return limits, err
		}
	}
	if !answered {
		if perplexityPresent(included) {
			return limits, errPerplexityFormat("computer usage")
		}
		limits.NoPlanLimits = true
	}
	return limits, nil
}

func (a perplexityAllowance) window(id, prefix string, now time.Time) (domain.AgentAccountLimitWindow, error) {
	var used float64
	switch {
	case a.PercentUsed != nil:
		used = *a.PercentUsed
	case a.PercentLeft != nil:
		used = 100 - *a.PercentLeft
	default:
		return domain.AgentAccountLimitWindow{}, errPerplexityFormat("computer usage")
	}
	if math.IsNaN(used) || used < 0 || used > 100 {
		return domain.AgentAccountLimitWindow{}, errPerplexityFormat("computer usage")
	}
	window := domain.AgentAccountLimitWindow{ID: id, Label: prefix + "Included usage", UsedPercent: used}
	if a.Kind == "weekly" {
		window.ID, window.Label, window.DurationMinutes = id+"-weekly", prefix+"Weekly", perplexityWeekMinutes
	}
	if a.ResetsAt == nil {
		return window, nil
	}
	reset, err := time.Parse(time.RFC3339, *a.ResetsAt)
	if err != nil {
		return domain.AgentAccountLimitWindow{}, errPerplexityFormat("computer usage")
	}
	// The use of a window that already ended says nothing about the next one.
	if !reset.After(now) {
		return domain.AgentAccountLimitWindow{}, errors.New("perplexity computer usage: the reported window has already reset")
	}
	reset = reset.UTC()
	window.ResetsAt = &reset
	return window, nil
}

func perplexityPresent(raw json.RawMessage) bool {
	raw = bytes.TrimSpace(raw)
	return len(raw) > 0 && !bytes.Equal(raw, []byte("null"))
}
