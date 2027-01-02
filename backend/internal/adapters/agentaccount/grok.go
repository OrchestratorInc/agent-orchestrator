package agentaccount

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	grokagent "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/grok"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

var grokNow = time.Now

const (
	// Under the 25 seconds a Grok session waits for the login lock this read holds.
	grokUsageTimeout  = 20 * time.Second
	grokExitGrace     = 2 * time.Second
	grokMaxUsageReply = 1 << 20

	grokACPMethodNotFound = -32601
	grokACPAuthRequired   = -32000
)

var (
	errGrokRenewalPending = errors.Errorf("%w or is about to; the next Grok session renews it", ports.ErrAgentAccountRenewalPending)
	errGrokFormat         = errors.New("grok returned usage limits in a format AO does not know")
	errGrokUsage          = errors.New("grok could not read its usage limits")
	errGrokRateLimited    = errors.New("grok usage limits: too many requests")
	errGrokSignedOut      = errors.New("grok is signed out")
)

// grokLoginEnv would make Grok answer for another login than the saved one.
var grokLoginEnv = []string{"XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "GROK_AUTH", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"}

// Grok reads the plan usage of the computer's own Grok login through the Grok CLI.
type Grok struct {
	Binary func(context.Context) (string, error)
}

var _ ports.AgentAccountProviderCLI = (*Grok)(nil)
var _ ports.AgentAccountCombinedReader = (*Grok)(nil)

// Provider names Grok.
func (*Grok) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderGrok }

// OptionalCLI is true: Grok is listed only once its CLI is installed.
func (*Grok) OptionalCLI() bool { return true }

// HarnessScoped is true: no other agent's launch gets a Grok account.
func (*Grok) HarnessScoped() bool { return true }

// LaunchEnv returns nil: Grok always launches with the computer's own login.
func (*Grok) LaunchEnv(string) map[string]string { return nil }

// Prepare is a no-op because Grok has no isolated account folders.
func (*Grok) Prepare(string) error { return nil }

// LoginArgv refuses a multi-account sign-in for Grok.
func (*Grok) LoginArgv(context.Context) ([]string, error) {
	return nil, ports.ErrAgentAccountProviderMismatch
}

// Logout refuses to sign out the computer's own login.
func (*Grok) Logout(context.Context, string) error { return ports.ErrAgentAccountProviderMismatch }

// Identity reports the computer's Grok login; see ReadAccount.
func (g *Grok) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	probe := g.ReadAccount(ctx, home)
	return probe.Identity, probe.IdentityErr
}

// Limits reads the plan usage of the computer's Grok login; see ReadAccount.
func (g *Grok) Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error) {
	probe := g.ReadAccount(ctx, home)
	switch {
	case probe.IdentityErr != nil:
		return domain.AgentAccountLimits{}, probe.IdentityErr
	case probe.LimitsErr != nil:
		return domain.AgentAccountLimits{}, probe.LimitsErr
	case !probe.Identity.SignedIn:
		return domain.AgentAccountLimits{}, ports.ErrAgentAccountSignedOut
	case probe.Limits == nil:
		return domain.AgentAccountLimits{}, errGrokUsage
	}
	return *probe.Limits, nil
}

// ReadAccount reads who the computer's Grok login is and its plan usage.
func (g *Grok) ReadAccount(ctx context.Context, home string) ports.AgentAccountProbe {
	if strings.TrimSpace(home) != "" {
		return ports.AgentAccountProbe{IdentityErr: ports.ErrAgentAccountProviderMismatch}
	}
	if g.Binary == nil {
		return ports.AgentAccountProbe{IdentityErr: ports.ErrAgentBinaryNotFound}
	}
	bin, err := g.Binary(ctx)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	ctx, cancel := context.WithTimeout(ctx, grokUsageTimeout)
	defer cancel()
	unified, err := grokIsUnified(ctx, bin)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	login, found, err := grokagent.ReadStoredLogin(unified)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	if !found || login.APIKey {
		key := login.APIKey || strings.TrimSpace(os.Getenv("XAI_API_KEY")) != "" || strings.TrimSpace(os.Getenv("GROK_CODE_XAI_API_KEY")) != ""
		return ports.AgentAccountProbe{Identity: domain.AgentAccountIdentityCheck{LoggedIn: key}}
	}
	limits, plan, login, err := readGrokUsage(ctx, bin, unified, login)
	if errors.Is(err, errGrokSignedOut) {
		return ports.AgentAccountProbe{}
	}
	probe := ports.AgentAccountProbe{Identity: domain.AgentAccountIdentityCheck{
		SignedIn: true, LoggedIn: true, Email: login.Email, Plan: plan,
	}}
	if err != nil {
		probe.LimitsErr = err
		return probe
	}
	probe.Limits = &limits
	return probe
}

// readGrokUsage holds Grok's login lock, so a refused renewal cannot empty the saved login.
func readGrokUsage(ctx context.Context, bin string, unified bool, login grokagent.StoredLogin) (domain.AgentAccountLimits, string, grokagent.StoredLogin, error) {
	if err := grokLoginReadable(login); err != nil {
		return domain.AgentAccountLimits{}, "", login, err
	}
	lock, err := grokagent.HoldLogin()
	if err != nil {
		return domain.AgentAccountLimits{}, "", login, err
	}
	defer lock.Release()
	current, found, err := grokagent.ReadStoredLogin(unified)
	if err != nil {
		return domain.AgentAccountLimits{}, "", login, err
	}
	if !found {
		return domain.AgentAccountLimits{}, "", login, errGrokSignedOut
	}
	if err := grokLoginReadable(current); err != nil {
		return domain.AgentAccountLimits{}, "", current, err
	}
	read := readGrokBilling
	if unified {
		read = readGrokUnifiedUsage
	}
	limits, plan, err := read(ctx, bin, lock)
	if err != nil && ctx.Err() != nil {
		err = ctx.Err()
	}
	return limits, plan, current, err
}

func grokLoginReadable(login grokagent.StoredLogin) error {
	switch now := grokNow(); {
	case !login.NearExpiry(now):
		return nil
	case !login.Renewable && !login.ExpiresAt.After(now):
		return ports.ErrAgentAccountSignInExpired
	}
	return errGrokRenewalPending
}

func grokIsUnified(ctx context.Context, bin string) (bool, error) {
	cmd := grokCommand(ctx, bin, "--version")
	out, err := cmd.Output()
	aoprocess.CleanupTree(cmd)
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	version := grokagent.BannerVersion(strings.TrimSpace(string(out)))
	switch {
	case strings.HasPrefix(version, "2."):
		return true, nil
	case version != "":
		return false, nil
	case err == nil && strings.HasPrefix(strings.TrimSpace(string(out)), "grok 0."):
		return false, ports.ErrAgentAccountCLIOutdated
	}
	return false, errors.New("the installed Grok did not report its version")
}

func grokCommand(ctx context.Context, bin string, args ...string) *exec.Cmd {
	cmd := aoprocess.CommandContext(ctx, bin, args...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = time.Second
	cmd.Dir = os.TempDir()
	cmd.Env = slices.DeleteFunc(os.Environ(), func(entry string) bool {
		name, _, _ := strings.Cut(entry, "=")
		return slices.ContainsFunc(grokLoginEnv, func(login string) bool { return strings.EqualFold(login, name) })
	})
	cmd.Env = append(cmd.Env, "GROK_DISABLE_AUTOUPDATER=1")
	return cmd
}

// grokOutput keeps the first grokMaxUsageReply bytes and drops the rest.
type grokOutput struct{ data []byte }

func (o *grokOutput) Write(p []byte) (int, error) {
	o.data = append(o.data, p[:min(len(p), grokMaxUsageReply-len(o.data))]...)
	return len(p), nil
}

func readGrokUnifiedUsage(ctx context.Context, bin string, lock *grokagent.LoginLock) (domain.AgentAccountLimits, string, error) {
	cmd := grokCommand(ctx, bin, "usage", "--json")
	lock.ShareWith(cmd)
	var stdout, stderr grokOutput
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	aoprocess.CleanupTree(cmd)
	if errors.Is(err, exec.ErrWaitDelay) && ctx.Err() == nil && cmd.ProcessState != nil && cmd.ProcessState.Success() {
		err = nil
	}
	if ctx.Err() != nil {
		// Grok's helper outlives a killed Grok for a moment; keep the login held until it is gone.
		time.Sleep(time.Second)
		return domain.AgentAccountLimits{}, "", ctx.Err()
	}
	if err != nil {
		return domain.AgentAccountLimits{}, "", grokUsageError(string(stderr.data))
	}
	return parseGrokUnifiedUsage(stdout.data, grokNow().UTC())
}

// grokUsageError sorts Grok's message into AO's own errors, so none of its text is shown or logged.
func grokUsageError(message string) error {
	message = strings.ToLower(message)
	has := func(parts ...string) bool {
		return slices.ContainsFunc(parts, func(part string) bool { return strings.Contains(message, part) })
	}
	switch {
	case has("not signed in"):
		return errGrokSignedOut
	case has("rejected or has expired", "invalid or expired credentials", "http 401"):
		return ports.ErrAgentAccountSignInExpired
	case has("http 429", "too many requests", "rate limit"):
		return errGrokRateLimited
	case has("can't report usage yet", "can't show your plan's usage", "unrecognized subcommand", "unexpected argument"):
		return ports.ErrAgentAccountCLIOutdated
	case has("requires auth with grok.com"):
		return ports.ErrAgentAccountNoAccess
	}
	return errGrokUsage
}

func parseGrokUnifiedUsage(raw []byte, now time.Time) (domain.AgentAccountLimits, string, error) {
	raw = bytes.TrimSpace(raw)
	text := strings.ToLower(string(raw[:min(len(raw), 200)]))
	switch {
	case strings.HasPrefix(text, "usage limits are managed by your team"):
		return domain.AgentAccountLimits{}, "", ports.ErrAgentAccountNoAccess
	case strings.HasPrefix(text, "no billing data available"):
		return grokLimits(now), "", nil
	}
	var usage struct {
		Status         string          `json:"status"`
		Plan           string          `json:"plan"`
		Period         string          `json:"period"`
		UsedPercent    json.RawMessage `json:"usedPercent"`
		ResetsAt       string          `json:"resetsAt"`
		PartialFailure json.RawMessage `json:"partialFailure"`
	}
	if json.Unmarshal(raw, &usage) != nil {
		return domain.AgentAccountLimits{}, "", errGrokFormat
	}
	plan := strings.TrimSpace(usage.Plan)
	switch usage.Status {
	case "ok":
	case "noBillingData":
		return grokLimits(now), plan, nil
	case "managedByTeam", "modelEndpoint", "selfMetered", "apiKey":
		return domain.AgentAccountLimits{}, plan, ports.ErrAgentAccountNoAccess
	default:
		return domain.AgentAccountLimits{}, "", errGrokFormat
	}
	limits := grokLimits(now)
	limits.Incomplete = len(usage.PartialFailure) > 0 && string(usage.PartialFailure) != "null"
	if string(usage.UsedPercent) == "null" {
		return limits, plan, nil
	}
	var used *float64
	if json.Unmarshal(usage.UsedPercent, &used) != nil || used == nil || !grokPercent(*used) {
		return domain.AgentAccountLimits{}, plan, errGrokFormat
	}
	window, ok := grokWindow(strings.ToLower(usage.Period), *used, usage.ResetsAt)
	if !ok {
		return domain.AgentAccountLimits{}, plan, errGrokFormat
	}
	limits.Windows = append(limits.Windows, window)
	return limits, plan, nil
}

// readGrokBilling reads Grok 1's usage over ACP, the only way that CLI reports it.
func readGrokBilling(ctx context.Context, bin string, lock *grokagent.LoginLock) (domain.AgentAccountLimits, string, error) {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	cmd := grokCommand(ctx, bin, "--no-auto-update", "agent", "stdio")
	lock.ShareWith(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return domain.AgentAccountLimits{}, "", errGrokUsage
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return domain.AgentAccountLimits{}, "", errGrokUsage
	}
	if err := cmd.Start(); err != nil {
		return domain.AgentAccountLimits{}, "", errGrokUsage
	}
	defer func() {
		_ = stdin.Close()
		timer := time.AfterFunc(grokExitGrace, stop)
		_ = cmd.Wait()
		timer.Stop()
		aoprocess.CleanupTree(cmd)
	}()
	replies := bufio.NewReader(io.LimitReader(stdout, grokMaxUsageReply))
	if _, err := grokACPCall(stdin, replies, 1, "initialize", `{"protocolVersion":1,"clientCapabilities":{}}`); err != nil {
		return domain.AgentAccountLimits{}, "", err
	}
	raw, err := grokACPCall(stdin, replies, 2, "_x.ai/billing", `{}`)
	if err != nil {
		return domain.AgentAccountLimits{}, "", err
	}
	return parseGrokBilling(raw, grokNow().UTC())
}

func grokACPCall(stdin io.Writer, replies *bufio.Reader, id int, method, params string) (json.RawMessage, error) {
	request, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": json.RawMessage(params)})
	if err != nil {
		return nil, errGrokUsage
	}
	if _, err := stdin.Write(append(request, '\n')); err != nil {
		return nil, errGrokUsage
	}
	for {
		line, err := replies.ReadBytes('\n')
		if err != nil {
			return nil, errGrokUsage
		}
		var reply struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Code    int             `json:"code"`
				Message string          `json:"message"`
				Data    json.RawMessage `json:"data"`
			} `json:"error"`
		}
		var replyID int
		if json.Unmarshal(line, &reply) != nil || reply.Method != "" || json.Unmarshal(reply.ID, &replyID) != nil || replyID != id {
			continue
		}
		if reply.Error == nil {
			return reply.Result, nil
		}
		if reply.Error.Code == grokACPMethodNotFound {
			return nil, ports.ErrAgentAccountCLIOutdated
		}
		problem := grokUsageError(reply.Error.Message + " " + string(reply.Error.Data))
		if reply.Error.Code == grokACPAuthRequired && errors.Is(problem, errGrokUsage) {
			return nil, errGrokSignedOut
		}
		return nil, problem
	}
}

func parseGrokBilling(raw json.RawMessage, now time.Time) (domain.AgentAccountLimits, string, error) {
	type cents struct {
		Val float64 `json:"val"`
	}
	var billing struct {
		Config *struct {
			UsedPercent   *float64 `json:"creditUsagePercent"`
			CurrentPeriod *struct {
				Type string `json:"type"`
				End  string `json:"end"`
			} `json:"currentPeriod"`
			MonthlyLimit     *cents `json:"monthlyLimit"`
			Used             *cents `json:"used"`
			BillingPeriodEnd string `json:"billingPeriodEnd"`
		} `json:"config"`
		Plan string `json:"subscription_tier"`
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields["config"] == nil || json.Unmarshal(raw, &billing) != nil {
		return domain.AgentAccountLimits{}, "", errGrokFormat
	}
	limits, plan := grokLimits(now), strings.TrimSpace(billing.Plan)
	config := billing.Config
	if config == nil {
		return limits, plan, nil
	}
	if config.UsedPercent == nil && grokNamesAnotherPercent(fields["config"]) {
		return domain.AgentAccountLimits{}, plan, errGrokFormat
	}
	period, end, used := "", config.BillingPeriodEnd, 0.0
	if config.CurrentPeriod != nil {
		period = strings.ToLower(strings.TrimPrefix(config.CurrentPeriod.Type, "USAGE_PERIOD_TYPE_"))
		end = config.CurrentPeriod.End
	}
	switch {
	case config.UsedPercent != nil:
		used = *config.UsedPercent
	case config.MonthlyLimit != nil && config.MonthlyLimit.Val > 0:
		if period == "" {
			period = "monthly"
		}
		if config.Used != nil {
			used = config.Used.Val / config.MonthlyLimit.Val * 100
		}
	case period != "":
		// The provider leaves a zero percent out of its answer.
	default:
		return limits, plan, nil
	}
	if !grokPercent(used) {
		return domain.AgentAccountLimits{}, plan, errGrokFormat
	}
	window, ok := grokWindow(period, used, end)
	if !ok {
		return domain.AgentAccountLimits{}, plan, errGrokFormat
	}
	limits.Windows = append(limits.Windows, window)
	return limits, plan, nil
}

// grokNamesAnotherPercent keeps a renamed field from reading as the zero percent the provider leaves out.
func grokNamesAnotherPercent(config json.RawMessage) bool {
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(config, &fields)
	for name := range fields {
		if name != "creditUsagePercent" && strings.Contains(strings.ToLower(name), "percent") {
			return true
		}
	}
	return false
}

func grokLimits(now time.Time) domain.AgentAccountLimits {
	return domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{}, FetchedAt: now}
}

func grokPercent(used float64) bool { return used >= 0 && !math.IsInf(used, 0) }

func grokWindow(period string, used float64, resetsAt string) (domain.AgentAccountLimitWindow, bool) {
	window := domain.AgentAccountLimitWindow{ID: period, UsedPercent: min(used, 100)}
	switch period {
	case "weekly":
		window.Label, window.DurationMinutes = "Weekly", 7*24*60
	case "monthly":
		window.Label = "Monthly"
	case "", "unspecified":
		window.ID, window.Label = "plan", "Plan"
	default:
		return domain.AgentAccountLimitWindow{}, false
	}
	if resetsAt != "" {
		at, err := time.Parse(time.RFC3339, resetsAt)
		if err != nil {
			return domain.AgentAccountLimitWindow{}, false
		}
		at = at.UTC()
		window.ResetsAt = &at
	}
	return window, true
}
