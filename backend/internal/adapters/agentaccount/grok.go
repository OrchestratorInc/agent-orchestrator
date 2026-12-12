package agentaccount

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// grokNow is the clock Grok limit readings stamp, replaced in tests.
var grokNow = time.Now

const (
	grokUsageTimeout = 30 * time.Second
	// grokBillingMethod is Grok Build's ACP extension that returns the plan's
	// credit usage. ACP carries extension methods with a leading underscore.
	grokBillingMethod = "_x.ai/billing"
	// grokMaxOutputBytes bounds what one probe reads from the CLI.
	grokMaxOutputBytes = 8 << 20
	// grokStderrKeep bounds the stderr a probe retains; grokStderrBytes bounds
	// the part of it an error message quotes.
	grokStderrKeep  = 4 << 10
	grokStderrBytes = 300
	// grokJSONRPCMethodNotFound is the answer of a Grok Build too old to have the billing extension.
	grokJSONRPCMethodNotFound = -32601
	// grokWaitDelay bounds how long closing the probe waits on the CLI's pipes.
	grokWaitDelay = time.Second
)

// Grok reads the computer's own Grok Build plan usage through the CLI's ACP
// billing extension (`grok agent stdio`, then `_x.ai/billing`). The call opens
// no session and spends no tokens. Grok keeps a single login in its own auth
// file, so only the computer's own login exists.
type Grok struct {
	// Binary resolves the grok executable.
	Binary func(context.Context) (string, error)
	// Email reports the address Grok recorded with its login, "" when unknown.
	Email func(context.Context) string
	// HasLogin reports whether Grok holds any credential, an API key included.
	// A key has no plan usage, so it reads as logged in without a subscription.
	HasLogin func(context.Context) bool
}

var _ ports.AgentAccountProviderCLI = (*Grok)(nil)
var _ ports.AgentAccountCombinedReader = (*Grok)(nil)

// Provider names Grok.
func (*Grok) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderGrok }

// OptionalCLI hides the device account until Grok Build is installed.
func (*Grok) OptionalCLI() bool { return true }

// LaunchEnv returns nil: Grok always launches with the computer's own login.
func (*Grok) LaunchEnv(string) map[string]string { return nil }

// Prepare is a no-op because Grok has no isolated account folders.
func (*Grok) Prepare(string) error { return nil }

// LoginArgv refuses multi-account terminal sign-in for Grok.
func (*Grok) LoginArgv(context.Context) ([]string, error) {
	return nil, ports.ErrAgentAccountProviderMismatch
}

// Logout refuses multi-account sign-out for Grok.
func (*Grok) Logout(context.Context, string) error {
	return ports.ErrAgentAccountProviderMismatch
}

// Identity reports whether the computer's Grok login has a plan.
func (g *Grok) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	probe := g.ReadAccount(ctx, home)
	return probe.Identity, probe.IdentityErr
}

// Limits reads Grok's plan usage window.
func (g *Grok) Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error) {
	probe := g.ReadAccount(ctx, home)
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
		return domain.AgentAccountLimits{}, errors.New("grok did not return usage limits")
	}
	return *probe.Limits, nil
}

// ReadAccount asks Grok's billing extension once and derives both the sign-in
// state and the usage window from the answer.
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

	runCtx, cancel := context.WithTimeout(ctx, grokUsageTimeout)
	defer cancel()
	billing, rpcErr, err := queryGrokBilling(runCtx, bin)
	if err != nil {
		if runCtx.Err() != nil {
			return ports.AgentAccountProbe{IdentityErr: runCtx.Err()}
		}
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	if rpcErr != nil {
		switch {
		case rpcErr.signedOut():
			// Grok answers the same way for no login and for an API key, which has no plan.
			loggedIn := g.HasLogin != nil && g.HasLogin(ctx)
			return ports.AgentAccountProbe{Identity: domain.AgentAccountIdentityCheck{SignedIn: false, LoggedIn: loggedIn}}
		case rpcErr.Code == grokJSONRPCMethodNotFound:
			return ports.AgentAccountProbe{IdentityErr: errors.New("this Grok Build version cannot report plan usage; update Grok Build")}
		default:
			return ports.AgentAccountProbe{IdentityErr: fmt.Errorf("grok billing: %s", rpcErr.describe())}
		}
	}

	email := ""
	if g.Email != nil {
		email = strings.TrimSpace(g.Email(ctx))
	}
	probe := ports.AgentAccountProbe{
		Identity: domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: email, Plan: billing.plan()},
	}
	limits, err := billing.limits(grokNow().UTC())
	if err != nil {
		probe.LimitsErr = err
		return probe
	}
	probe.Limits = &limits
	return probe
}

// grokRPCError is a JSON-RPC error answer.
type grokRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

func (e *grokRPCError) describe() string {
	text := strings.TrimSpace(e.Message)
	var data string
	if json.Unmarshal(e.Data, &data) == nil && strings.TrimSpace(data) != "" && !strings.Contains(text, strings.TrimSpace(data)) {
		text = strings.TrimSpace(text + ": " + data)
	}
	if text == "" {
		return "error " + strconv.Itoa(e.Code)
	}
	return text
}

// signedOut reports Grok's answer when it holds no usable subscription login.
func (e *grokRPCError) signedOut() bool {
	text := strings.ToLower(e.describe())
	for _, marker := range []string{"authentication required", "not authenticated", "unauthenticated", "not signed in", "login required", "unauthorized"} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return false
}

type grokRPCMessage struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
	Error  *grokRPCError   `json:"error"`
}

func (m grokRPCMessage) answers(id int) bool {
	return m.Method == "" && bytes.Equal(bytes.TrimSpace(m.ID), []byte(strconv.Itoa(id)))
}

// queryGrokBilling starts `grok agent stdio`, completes the ACP handshake, and
// requests the plan's billing data. It returns the billing result, or the
// JSON-RPC error Grok answered with.
func queryGrokBilling(ctx context.Context, bin string) (grokBillingResult, *grokRPCError, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	cmd := aoprocess.CommandContext(ctx, bin, "agent", "stdio")
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = grokWaitDelay
	cmd.Dir = os.TempDir()
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return grokBillingResult{}, nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return grokBillingResult{}, nil, err
	}
	stderr := &grokStderr{limit: grokStderrKeep}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return grokBillingResult{}, nil, err
	}

	messages := make(chan grokRPCMessage, 8)
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		defer close(messages)
		reader := bufio.NewReader(io.LimitReader(stdout, grokMaxOutputBytes))
		for {
			line, readErr := reader.ReadBytes('\n')
			var message grokRPCMessage
			if json.Unmarshal(bytes.TrimSpace(line), &message) == nil {
				select {
				case messages <- message:
				case <-ctx.Done():
					return
				}
			}
			if readErr != nil {
				return
			}
		}
	}()
	// stop ends the CLI and waits for it once. Wait finishes copying stderr and
	// closes the stdout pipe, so the reader ends and stderr is safe to read.
	var waitOnce sync.Once
	stop := func() {
		_ = stdin.Close()
		cancel()
		waitOnce.Do(func() { _ = cmd.Wait() })
	}
	defer func() {
		stop()
		<-readerDone
	}()

	exited := func() error {
		stop()
		detail := strings.TrimSpace(stderr.String())
		if len(detail) > grokStderrBytes {
			detail = detail[:grokStderrBytes]
		}
		if detail != "" {
			return fmt.Errorf("grok exited before answering: %s", detail)
		}
		return errors.New("grok exited before answering")
	}
	request := func(id int, method string, params any) (grokRPCMessage, error) {
		payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		if err != nil {
			return grokRPCMessage{}, err
		}
		if _, err := stdin.Write(append(payload, '\n')); err != nil {
			return grokRPCMessage{}, exited()
		}
		for {
			select {
			case <-ctx.Done():
				return grokRPCMessage{}, ctx.Err()
			case message, ok := <-messages:
				if !ok {
					return grokRPCMessage{}, exited()
				}
				if message.answers(id) {
					return message, nil
				}
				// Anything else is a notification or a request this probe does not serve.
			}
		}
	}

	handshake, err := request(1, "initialize", map[string]any{"protocolVersion": 1, "clientCapabilities": map[string]any{}})
	if err != nil {
		return grokBillingResult{}, nil, err
	}
	if handshake.Error != nil {
		return grokBillingResult{}, nil, fmt.Errorf("grok initialize: %s", handshake.Error.describe())
	}
	answer, err := request(2, grokBillingMethod, map[string]any{})
	if err != nil {
		return grokBillingResult{}, nil, err
	}
	if answer.Error != nil {
		return grokBillingResult{}, answer.Error, nil
	}
	var billing grokBillingResult
	if err := json.Unmarshal(answer.Result, &billing); err != nil {
		return grokBillingResult{}, nil, fmt.Errorf("read grok billing: %w", err)
	}
	return billing, nil, nil
}

// grokStderr keeps the first limit bytes of the CLI's stderr and discards the
// rest. It still consumes everything, so a chatty CLI never blocks on a full pipe.
type grokStderr struct {
	buf   bytes.Buffer
	limit int
}

func (w *grokStderr) Write(p []byte) (int, error) {
	if room := w.limit - w.buf.Len(); room > 0 {
		w.buf.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}

func (w *grokStderr) String() string { return w.buf.String() }

// grokBillingResult is the part of Grok's billing answer AO shows.
type grokBillingResult struct {
	Config *struct {
		CreditUsagePercent json.RawMessage    `json:"creditUsagePercent"`
		CurrentPeriod      *grokBillingPeriod `json:"currentPeriod"`
		BillingPeriodStart string             `json:"billingPeriodStart"`
		BillingPeriodEnd   string             `json:"billingPeriodEnd"`
	} `json:"config"`
	SubscriptionTier      string `json:"subscription_tier"`
	SubscriptionTierCamel string `json:"subscriptionTier"`
}

type grokBillingPeriod struct {
	Type  string `json:"type"`
	Start string `json:"start"`
	End   string `json:"end"`
}

const grokPeriodTypePrefix = "USAGE_PERIOD_TYPE_"

// limits turns the plan's credit usage into one usage window. The window's
// length comes from the period's own start and end, so a period type AO has not
// seen still paces correctly.
func (r grokBillingResult) limits(now time.Time) (domain.AgentAccountLimits, error) {
	if r.Config == nil || len(r.Config.CreditUsagePercent) == 0 || bytes.Equal(bytes.TrimSpace(r.Config.CreditUsagePercent), []byte("null")) {
		return domain.AgentAccountLimits{}, errors.New("grok billing did not report credit usage percent")
	}
	// Decode utilization separately from identity so a malformed number does not
	// turn a confirmed subscription login into a failed identity check.
	var used float64
	if err := json.Unmarshal(r.Config.CreditUsagePercent, &used); err != nil || math.IsNaN(used) || math.IsInf(used, 0) || used < 0 || used > 100 {
		return domain.AgentAccountLimits{}, errors.New("grok billing reported invalid credit usage percent")
	}
	out := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{}, FetchedAt: now}

	period := grokBillingPeriod{Start: r.Config.BillingPeriodStart, End: r.Config.BillingPeriodEnd}
	if current := r.Config.CurrentPeriod; current != nil {
		period.Type = current.Type
		// billingPeriodStart/End are the deprecated forms of currentPeriod's
		// bounds, so fall back to them per field when currentPeriod omits one.
		if strings.TrimSpace(current.Start) != "" {
			period.Start = current.Start
		}
		if strings.TrimSpace(current.End) != "" {
			period.End = current.End
		}
	}
	start, startOK := parseGrokTime(period.Start)
	end, endOK := parseGrokTime(period.End)
	duration := 0
	if startOK && endOK && end.After(start) {
		duration = int(end.Sub(start).Round(time.Minute) / time.Minute)
	}
	id, label, typeMinutes := grokPeriodInfo(period.Type, duration)
	if duration == 0 {
		duration = typeMinutes
	}
	window := domain.AgentAccountLimitWindow{ID: id, Label: label, UsedPercent: used, DurationMinutes: duration}
	if endOK {
		window.ResetsAt = &end
	}
	out.Windows = append(out.Windows, window)
	return out, nil
}

func parseGrokTime(raw string) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil || at.Unix() <= 0 {
		return time.Time{}, false
	}
	return at.UTC(), true
}

// grokPeriodInfo names a usage period and gives the length its type implies when
// its dates do not.
func grokPeriodInfo(periodType string, durationMinutes int) (id, label string, typeMinutes int) {
	name := strings.ToUpper(strings.TrimSpace(periodType))
	name = strings.TrimPrefix(name, grokPeriodTypePrefix)
	switch name {
	case "WEEKLY":
		return "weekly", "Weekly", 7 * 24 * 60
	case "DAILY":
		return "daily", "Daily", 24 * 60
	case "MONTHLY":
		return "monthly", "Monthly", 0
	case "", "UNSPECIFIED", "UNKNOWN", "INVALID":
		if durationMinutes == 7*24*60 {
			return "weekly", "Weekly", 0
		}
		return "billing_period", "Billing period", 0
	}
	words := strings.Fields(strings.ToLower(strings.ReplaceAll(name, "_", " ")))
	label = strings.Join(words, " ")
	if label != "" {
		label = strings.ToUpper(label[:1]) + label[1:]
	}
	return strings.ToLower(strings.ReplaceAll(name, " ", "_")), label, 0
}

// plan names the subscription tier Grok reports, such as SuperGrok.
func (r grokBillingResult) plan() string {
	tier := strings.TrimSpace(r.SubscriptionTier)
	if tier == "" {
		tier = strings.TrimSpace(r.SubscriptionTierCamel)
	}
	tier = strings.TrimPrefix(tier, "SUBSCRIPTION_TIER_")
	if tier == "" || strings.ToLower(tier) != tier && strings.ToUpper(tier) != tier {
		return tier
	}
	// An enum name such as SUPER_GROK_HEAVY reads as words.
	words := strings.Fields(strings.ToLower(strings.ReplaceAll(tier, "_", " ")))
	for i, word := range words {
		words[i] = strings.ToUpper(word[:1]) + word[1:]
	}
	return strings.Join(words, " ")
}
