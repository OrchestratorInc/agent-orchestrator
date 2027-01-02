package agentaccount

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	agyagent "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/agyusage"
)

// agyNow is the clock Agy limit readings stamp, replaced in tests.
var agyNow = time.Now

const agyUsageTimeout = 30 * time.Second

// Agy runs the `agy` CLI as the computer's own login, which agy keeps in the OS
// keyring, or as a saved account: an agy folder passed as its --gemini_dir=
// that keeps its own sign-in in a file (see agy_folders.go). Both read their
// usage limits via `agy --print /usage --output-format json`.
type Agy struct {
	// Binary resolves the agy executable.
	Binary func(context.Context) (string, error)
	// Version reports the installed agy CLI version. Nil defaults to agy.CLIVersion.
	Version func(context.Context, string) (string, error)
	// DeviceHome is the computer's own agy folder (~/.gemini), which saved
	// accounts share their history with.
	DeviceHome string
}

var _ ports.AgentAccountProviderCLI = (*Agy)(nil)
var _ ports.AgentAccountCombinedReader = (*Agy)(nil)

// Provider names Agy.
func (*Agy) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderAgy }

// OptionalCLI is true: many computers have no agy, so its "This computer"
// account is listed only once agy is installed.
func (*Agy) OptionalCLI() bool { return true }

// Identity reports who home is signed in to; see ReadAccount.
func (a *Agy) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	probe := a.ReadAccount(ctx, home)
	return probe.Identity, probe.IdentityErr
}

// Limits reads Agy's quota windows through `agy --print /usage --output-format json`.
func (a *Agy) Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error) {
	probe := a.ReadAccount(ctx, home)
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
		return domain.AgentAccountLimits{}, errors.New("agy did not return usage limits")
	}
	return *probe.Limits, nil
}

// ReadAccount runs `agy --print /usage --output-format json` once and derives
// both sign-in state and quota windows without spending tokens or creating a
// conversation.
//
// A saved account's sign-in is the file in its folder, which also names its
// email. A folder without one is signed out and agy is not run: agy would wait
// for a browser sign-in until killed. A signed-in folder's limits come from
// /usage run in it; when that fails, the folder stays signed in and only its
// limits are unknown.
func (a *Agy) ReadAccount(ctx context.Context, home string) ports.AgentAccountProbe {
	if home == "" {
		return a.readUsage(ctx, "")
	}
	identity, _, err := readAgySignIn(home)
	if err != nil || !identity.SignedIn {
		return ports.AgentAccountProbe{Identity: identity, IdentityErr: err}
	}
	usage := a.readUsage(ctx, home)
	current, found, err := readAgySignIn(home)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	if !found || !current.SignedIn || !strings.EqualFold(current.Email, identity.Email) {
		return ports.AgentAccountProbe{Identity: current, LimitsErr: ports.ErrAgentAccountChanged}
	}
	if current.Email != "" && usage.Identity.Email != "" && !strings.EqualFold(usage.Identity.Email, current.Email) {
		return ports.AgentAccountProbe{Identity: current, LimitsErr: ports.ErrAgentAccountLimitsUnverified}
	}
	probe := ports.AgentAccountProbe{Identity: current, Limits: usage.Limits, LimitsErr: usage.LimitsErr}
	switch {
	case usage.IdentityErr != nil:
		probe.LimitsErr = usage.IdentityErr
	case !usage.Identity.SignedIn:
		probe.LimitsErr = ports.ErrAgentAccountSignedOut
	default:
		if probe.Identity.Email == "" {
			probe.Identity.Email = usage.Identity.Email
		}
		probe.Identity.Plan = usage.Identity.Plan
	}
	return probe
}

// readUsage runs /usage as the computer's own login, or in home's folder with
// its file sign-in.
func (a *Agy) readUsage(ctx context.Context, home string) ports.AgentAccountProbe {
	if a.Binary == nil {
		return ports.AgentAccountProbe{IdentityErr: ports.ErrAgentBinaryNotFound}
	}
	bin, err := a.Binary(ctx)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	versionFn := a.Version
	if versionFn == nil {
		versionFn = agyagent.CLIVersion
	}
	version, err := versionFn(ctx, bin)
	if err != nil {
		return ports.AgentAccountProbe{IdentityErr: err}
	}
	if !agyagent.SupportsPrintUsage(version) {
		return ports.AgentAccountProbe{
			IdentityErr: errors.Errorf("agy %s cannot report usage limits non-interactively (requires 1.1.11 or newer)", version),
		}
	}

	runCtx, cancel := context.WithTimeout(ctx, agyUsageTimeout)
	defer cancel()

	var logPath string
	if tmp, err := os.CreateTemp("", "ao-agy-usage-*.log"); err == nil {
		logPath = tmp.Name()
		_ = tmp.Close()
		defer func(path string) { _ = os.Remove(path) }(logPath)
	}

	useVModule := logPath != ""
	stdout, stderr, runErr := runAgyPrintUsage(runCtx, bin, home, logPath, useVModule)
	if runErr != nil && runCtx.Err() == nil && useVModule && isAgyUnknownFlag(string(stderr), "vmodule") {
		stdout, stderr, runErr = runAgyPrintUsage(runCtx, bin, home, logPath, false)
	}
	if runErr != nil && runCtx.Err() == nil && logPath != "" && isAgyUnknownFlag(string(stderr), "log-file") {
		logPath = ""
		stdout, stderr, runErr = runAgyPrintUsage(runCtx, bin, home, "", false)
	}
	if runErr != nil && runCtx.Err() != nil {
		return ports.AgentAccountProbe{IdentityErr: runCtx.Err()}
	}

	resp, parsed := agyusage.Decode(stdout)
	stderrText := strings.TrimSpace(string(stderr))
	errDetail := firstNonEmpty(strings.TrimSpace(resp.Error), stderrText)

	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) && exitErr.ExitCode() == 2 {
		// Agy 1.5.11+ exits 2 for `/usage` under GEMINI_API_KEY (per-token API
		// key billing with no account quota).
		return ports.AgentAccountProbe{Identity: domain.AgentAccountIdentityCheck{SignedIn: false, LoggedIn: true}}
	}
	if (runErr != nil || !parsed || !strings.EqualFold(resp.Status, "SUCCESS")) && isAgyMeteredUsageError(errDetail) {
		return ports.AgentAccountProbe{Identity: domain.AgentAccountIdentityCheck{SignedIn: false, LoggedIn: true}}
	}
	if (runErr != nil || (parsed && strings.EqualFold(resp.Status, "ERROR"))) && isAgySignedOutError(errDetail, stderrText) {
		// agy also reports an expired token it could not renew offline as
		// unauthenticated; that login is still there, so the check failed.
		if cause := agyTokenRefreshNetworkError(logPath, stderrText); cause != "" {
			return ports.AgentAccountProbe{IdentityErr: errors.Errorf("agy could not reach Google to renew its sign-in: %s", cause)}
		}
		return ports.AgentAccountProbe{Identity: domain.AgentAccountIdentityCheck{SignedIn: false, LoggedIn: false}}
	}
	if runErr != nil {
		if errDetail != "" {
			return ports.AgentAccountProbe{IdentityErr: errors.Errorf("agy /usage: %s", errDetail)}
		}
		return ports.AgentAccountProbe{IdentityErr: errors.Errorf("agy /usage: %w", runErr)}
	}
	if !parsed {
		return ports.AgentAccountProbe{IdentityErr: errors.New("read agy /usage: invalid JSON response")}
	}
	if !strings.EqualFold(resp.Status, "SUCCESS") {
		if errDetail != "" {
			return ports.AgentAccountProbe{IdentityErr: errors.Errorf("agy /usage: %s", errDetail)}
		}
		return ports.AgentAccountProbe{IdentityErr: errors.Errorf("agy /usage returned status %q", resp.Status)}
	}
	if resp.Command == nil || (!strings.EqualFold(resp.Command.Name, "usage") && !strings.EqualFold(resp.Command.Name, "quota")) {
		return ports.AgentAccountProbe{IdentityErr: errors.New("agy did not return structured usage limits")}
	}
	email, plan := readAgyAuthMetadata(logPath)
	limits := agyLimits(resp.Command.Data, agyNow().UTC())
	return ports.AgentAccountProbe{
		Identity: domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: email, Plan: plan},
		Limits:   &limits,
	}
}

const agyPlanVModule = "http_helpers=2"

// runAgyPrintUsage runs /usage. A non-empty home runs it in that account
// folder with the folder's file sign-in, as the account's launches do.
func runAgyPrintUsage(ctx context.Context, bin, home, logPath string, useVModule bool) ([]byte, []byte, error) {
	args := make([]string, 0, 8)
	if home != "" {
		args = append(args, agyagent.GeminiDirFlag(home))
	}
	if logPath != "" {
		args = append(args, "--log-file", logPath)
		if useVModule {
			args = append(args, "--vmodule="+agyPlanVModule)
		}
	}
	args = append(args, "--print", "/usage", "--output-format", "json")
	cmd := aoprocess.CommandContext(ctx, bin, args...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Dir = os.TempDir()
	cmd.Stdin = bytes.NewReader(nil)
	if home != "" {
		cmd.Env = append(os.Environ(), agyagent.FileTokenEnv+"=true")
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.Bytes(), stderr.Bytes(), err
}

func isAgyUnknownFlag(stderr, flagName string) bool {
	flagLower := strings.ToLower(flagName)
	for _, line := range strings.Split(strings.ToLower(stderr), "\n") {
		if !strings.Contains(line, flagLower) {
			continue
		}
		if strings.Contains(line, "not defined") ||
			strings.Contains(line, "unknown flag") ||
			strings.Contains(line, "no such flag") ||
			strings.Contains(line, "unrecognized") ||
			strings.Contains(line, "unexpected") {
			return true
		}
	}
	return false
}

const maxAgyLogBytes = 2 << 20

func readAgyAuthMetadata(logPath string) (string, string) {
	if logPath == "" {
		return "", ""
	}
	f, err := os.Open(logPath) //nolint:gosec // logPath is a private temp file created by ReadAccount.
	if err != nil {
		return "", ""
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxAgyLogBytes))
	if err != nil {
		return "", ""
	}
	return parseAgyAuthEmail(data), agyusage.ParsePlan(data)
}

func parseAgyAuthEmail(logData []byte) string {
	var email string
	for _, line := range strings.Split(string(logData), "\n") {
		if _, rest, ok := strings.Cut(line, "applyAuthResult: email="); ok {
			candidate, _, _ := strings.Cut(rest, ",")
			if candidate = cleanAgyEmail(candidate); candidate != "" {
				email = candidate
			}
			continue
		}
		if _, rest, ok := strings.Cut(line, "authenticated successfully as "); ok {
			if candidate := cleanAgyEmail(rest); candidate != "" {
				email = candidate
			}
		}
	}
	return email
}

func cleanAgyEmail(raw string) string {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return ""
	}
	candidate := strings.TrimRight(fields[0], ",.;)")
	at := strings.IndexByte(candidate, '@')
	if at <= 0 || at != strings.LastIndexByte(candidate, '@') {
		return ""
	}
	domainPart := candidate[at+1:]
	if len(domainPart) < 3 || !strings.Contains(domainPart, ".") || strings.HasPrefix(domainPart, ".") || strings.HasSuffix(domainPart, ".") {
		return ""
	}
	return candidate
}

func isAgySignedOutError(texts ...string) bool {
	for _, text := range texts {
		lower := strings.ToLower(text)
		if strings.Contains(lower, "authentication required") ||
			strings.Contains(lower, "run 'agy' to log in") ||
			strings.Contains(lower, "not authenticated") ||
			strings.Contains(lower, "unauthenticated") {
			return true
		}
	}
	return false
}

// agyTokenRefreshNetworkError returns the line of agy's log or stderr showing
// that renewing its sign-in token failed because Google's token server could
// not be reached, or "" when there is none. A login with no token never tries
// to renew one, so a real sign-out is not mistaken for a network failure.
func agyTokenRefreshNetworkError(logPath, stderr string) string {
	text := stderr
	if logPath != "" {
		if f, err := os.Open(logPath); err == nil { //nolint:gosec // logPath is a private temp file created by readUsage.
			data, _ := io.ReadAll(io.LimitReader(f, maxAgyLogBytes))
			_ = f.Close()
			text = string(data) + "\n" + stderr
		}
	}
	for _, line := range strings.Split(text, "\n") {
		lower := strings.ToLower(line)
		refresh := strings.Contains(lower, "token refresh failed due to network error") ||
			strings.Contains(lower, "oauth2.googleapis.com")
		if refresh && isNetworkFailure(lower) {
			if _, cause, ok := strings.Cut(line, "] "); ok {
				return strings.TrimSpace(cause)
			}
			return strings.TrimSpace(line)
		}
	}
	return ""
}

func isNetworkFailure(lower string) bool {
	for _, marker := range []string{
		"network error", "no such host", "network is unreachable", "connection refused",
		"connection reset", "i/o timeout", "tls handshake timeout", "no route to host",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func isAgyMeteredUsageError(text string) bool {
	lower := strings.ToLower(text)
	return strings.Contains(lower, "gemini_api_key") ||
		(strings.Contains(lower, "api key") && strings.Contains(lower, "quota"))
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func agyLimits(data agyusage.Data, now time.Time) domain.AgentAccountLimits {
	usage := data.Limits()
	out := domain.AgentAccountLimits{Windows: make([]domain.AgentAccountLimitWindow, 0, len(usage.Windows)), FetchedAt: now, Incomplete: usage.Incomplete}
	for _, window := range usage.Windows {
		out.Windows = append(out.Windows, domain.AgentAccountLimitWindow(window))
	}
	out.AutoResumeResetsAt = out.AutoResumeResetFor(domain.AgentAccountProviderAgy, "", now)
	return out
}
