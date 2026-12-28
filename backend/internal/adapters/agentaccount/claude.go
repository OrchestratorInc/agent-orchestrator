package agentaccount

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

// claudeHistoryDirs hold conversation history and session state; claudeAssetDirs
// hold the user's own skills, plugins, and commands. Together they are linked
// into every account folder so `claude --resume` works across accounts.
var claudeHistoryDirs = []string{
	"projects", "sessions", "session-env", "file-history", "shell-snapshots", "todos",
	"paste-cache", "tasks", "plans", "transcripts",
}

var claudeAssetDirs = []string{
	"skills", "plugins", "agents", "commands", "output-styles", "hooks",
}

var claudeSharedDirs = slices.Concat(claudeHistoryDirs, claudeAssetDirs)

// claudeSettingsDropped are settings.json keys that pick a login or a key, so an
// account's copy of the user's settings never carries them.
var claudeSettingsDropped = []string{"apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "forceLoginMethod", "forceLoginOrgUUID"}

// claudeCredentialEnv are variables that make Claude Code use something other
// than the folder's own login.
var claudeCredentialEnv = []string{
	"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL",
	"CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
}

// Claude runs the `claude` CLI under an account folder (CLAUDE_CONFIG_DIR).
type Claude struct {
	// Binary resolves the claude executable.
	Binary func(context.Context) (string, error)
	// DeviceHome is the computer's own Claude folder (~/.claude).
	DeviceHome string
	// DeviceConfig is the computer's own global config (~/.claude.json).
	DeviceConfig string
	// DeviceEnv returns the credential AO adds to sessions that run on the
	// computer's own login (a setup token saved through AO's login menu), so
	// checks of that account see what its sessions use. Nil adds nothing.
	DeviceEnv func(context.Context) map[string]string
}

var _ ports.AgentAccountProviderCLI = (*Claude)(nil)
var _ ports.AgentAccountHistoryIsolator = (*Claude)(nil)

// Provider names Claude.
func (*Claude) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderClaude }

// claudeTokenFile holds a setup token account's `claude setup-token` token in
// its own folder, readable by the user only. It never leaves the folder except
// as the launch environment of that account's CLI.
const claudeTokenFile = ".ao-oauth-token" //nolint:gosec // a file name, not a credential

// claudeSetupToken matches a token from `claude setup-token`.
var claudeSetupToken = regexp.MustCompile(`^sk-ant-oat[0-9A-Za-z_-]{10,}$`)

// LaunchEnv points Claude Code at home. Claude keys the folder's Keychain login
// on the exact path text, so both variables carry the same string. A setup
// token account's CLI signs in with its saved token.
func (*Claude) LaunchEnv(home string) map[string]string {
	if home == "" {
		return nil
	}
	env := map[string]string{"CLAUDE_CONFIG_DIR": home, "CLAUDE_SECURESTORAGE_CONFIG_DIR": home}
	neutralize(env, claudeCredentialEnv...)
	if token, err := readSetupToken(home); err == nil {
		env["CLAUDE_CODE_OAUTH_TOKEN"] = token
	}
	return env
}

func isolatedHome(home, historyRoot string) string {
	return filepath.Join(filepath.Clean(historyRoot), "accounts", filepath.Base(filepath.Clean(home)))
}

// IsolatedLaunchEnv points CLAUDE_CONFIG_DIR at a sibling folder under
// historyRoot while keeping CLAUDE_SECURESTORAGE_CONFIG_DIR on home verbatim.
func (c *Claude) IsolatedLaunchEnv(home, historyRoot string) map[string]string {
	if home == "" || strings.TrimSpace(historyRoot) == "" {
		return c.LaunchEnv(home)
	}
	env := map[string]string{
		"CLAUDE_CONFIG_DIR":               isolatedHome(home, historyRoot),
		"CLAUDE_SECURESTORAGE_CONFIG_DIR": home,
	}
	neutralize(env, claudeCredentialEnv...)
	if token, err := readSetupToken(home); err == nil {
		env["CLAUDE_CODE_OAUTH_TOKEN"] = token
	}
	return env
}

// SaveSetupToken saves a `claude setup-token` token as home's sign-in.
func (*Claude) SaveSetupToken(home, token string) error {
	token = strings.TrimSpace(token)
	if strings.TrimSpace(home) == "" || !claudeSetupToken.MatchString(token) {
		return ports.ErrAgentAccountKeyRejected
	}
	// CreateTemp makes the file readable by the user only (0600).
	tmp, err := os.CreateTemp(home, claudeTokenFile+".*")
	if err != nil {
		return errors.Errorf("save setup token: %w", err)
	}
	// Gone after the rename; removed here only when saving failed.
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := tmp.WriteString(token); err != nil {
		_ = tmp.Close()
		return errors.Errorf("save setup token: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return errors.Errorf("save setup token: %w", err)
	}
	if err := os.Rename(tmp.Name(), filepath.Join(home, claudeTokenFile)); err != nil {
		return errors.Errorf("save setup token: %w", err)
	}
	return nil
}

// SetupTokenOf is the setup token home signs in with, if it has one.
func (*Claude) SetupTokenOf(home string) (string, error) { return readSetupToken(home) }

func readSetupToken(home string) (string, error) {
	data, err := os.ReadFile(filepath.Join(home, claudeTokenFile))
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(data))
	if !claudeSetupToken.MatchString(token) {
		return "", errors.New("the saved setup token is invalid")
	}
	return token, nil
}

// LoginArgv is Claude Code's own sign-in.
func (c *Claude) LoginArgv(ctx context.Context) ([]string, error) {
	bin, err := c.Binary(ctx)
	if err != nil {
		return nil, err
	}
	return []string{bin, "auth", "login"}, nil
}

// Logout signs home out through Claude Code.
func (c *Claude) Logout(ctx context.Context, home string) error {
	bin, err := c.Binary(ctx)
	if err != nil {
		return err
	}
	_, err = c.run(ctx, bin, home, nil, "auth", "logout")
	return err
}

// errClaudeRenewalPending skips a check of a stored login whose access token
// expired. The service keeps the last reading it had, so the account does not
// read as signed out while its next session renews the token.
var errClaudeRenewalPending = errors.Errorf("%w; Claude Code renews it the next time it runs", ports.ErrAgentAccountRenewalPending)

// claudeNow is the clock renewal checks read, replaced in tests.
var claudeNow = time.Now

// renewalPending reports whether home's stored login has an expired access
// token that Claude Code can still renew. Any Claude Code process that finds it
// so tries the renewal, and a refused one wipes the login. The refresh token is
// single-use, so a check that races the account's sessions can sign it out
// about eight hours after sign-in (#8724). Checks therefore leave such a login
// to the next session, which renews it once.
func (c *Claude) renewalPending(ctx context.Context, home string) bool {
	env := map[string]string{}
	for _, entry := range os.Environ() {
		if key, value, ok := strings.Cut(entry, "="); ok {
			env[key] = value
		}
	}
	for key, value := range c.LaunchEnv(home) {
		env[key] = value
	}
	if home == "" && c.DeviceEnv != nil {
		for key, value := range c.DeviceEnv(ctx) {
			env[key] = value
		}
	}
	credential, found := agentcreds.ResolveLocal(ctx, agentcreds.ProviderFirstParty, agentcreds.ResolveOptions{
		ConfigDir: home, AllowKeychain: true, Env: func(key string) string { return env[key] },
	})
	return found && credential.ExpiredButRenewable(claudeNow())
}

// Identity asks `claude auth status --json` who home is signed in to.
func (c *Claude) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	if c.renewalPending(ctx, home) {
		return domain.AgentAccountIdentityCheck{}, errClaudeRenewalPending
	}
	bin, err := c.Binary(ctx)
	if err != nil {
		return domain.AgentAccountIdentityCheck{}, err
	}
	// The command exits 1 when signed out and still prints its report.
	out, runErr := c.run(ctx, bin, home, nil, "auth", "status", "--json")
	var report struct {
		LoggedIn         bool   `json:"loggedIn"`
		AuthMethod       string `json:"authMethod"`
		Email            string `json:"email"`
		SubscriptionType string `json:"subscriptionType"`
		OrgID            string `json:"orgId"`
		OrgName          string `json:"orgName"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &report); err != nil {
		if runErr != nil {
			return domain.AgentAccountIdentityCheck{}, runErr
		}
		return domain.AgentAccountIdentityCheck{}, errors.Errorf("read claude auth status: %w", err)
	}
	// A subscription sign-in: claude.ai in the keychain, or the long-lived
	// token from `claude setup-token` exported as CLAUDE_CODE_OAUTH_TOKEN (a
	// CLI login started from such a shell). The token reports no email.
	subscription := report.AuthMethod == "claude.ai" || report.AuthMethod == "oauth_token"
	return domain.AgentAccountIdentityCheck{
		SignedIn: report.LoggedIn && subscription,
		LoggedIn: report.LoggedIn,
		Email:    report.Email,
		Plan:     report.SubscriptionType,
		OrgID:    report.OrgID,
		OrgName:  report.OrgName,
	}, nil
}

// Limits sends Claude Code's own `get_usage` control request over stream-json.
// The CLI reads the limits with its own login; AO only sees the answer.
func (c *Claude) Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error) {
	if c.renewalPending(ctx, home) {
		return domain.AgentAccountLimits{}, errClaudeRenewalPending
	}
	bin, err := c.Binary(ctx)
	if err != nil {
		return domain.AgentAccountLimits{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	limits, err := c.readLimits(ctx, bin, home, leanUsageArgs...)
	if errors.Is(err, errClaudeNoUsageAnswer) && ctx.Err() == nil {
		return c.readLimits(ctx, bin, home)
	}
	return limits, err
}

// The CLI exits on leanUsageArgs when managed-mcp.json is installed, or when it is too old to know one.
var leanUsageArgs = []string{
	"--mcp-config", `{"mcpServers":{}}`, "--strict-mcp-config", "--settings", `{"disableAllHooks":true}`,
	"--no-session-persistence", "--tools", "",
}

var errClaudeNoUsageAnswer = errors.New("claude ended without answering get_usage")

func (c *Claude) readLimits(ctx context.Context, bin, home string, extra ...string) (domain.AgentAccountLimits, error) {
	request := `{"type":"control_request","request_id":"ao-usage","request":{"subtype":"get_usage","skip_behaviors":true}}` + "\n"
	args := append([]string{"--output-format", "stream-json", "--verbose", "--input-format", "stream-json"}, extra...)
	cmd := c.command(ctx, bin, home, args...)
	cmd.Env = append(cmd.Env, "ENABLE_CLAUDEAI_MCP_SERVERS=false", "CLAUDE_CODE_AUTO_CONNECT_IDE=0")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return domain.AgentAccountLimits{}, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return domain.AgentAccountLimits{}, err
	}
	if err := cmd.Start(); err != nil {
		return domain.AgentAccountLimits{}, errors.Errorf("start claude: %w", err)
	}
	defer func() {
		_ = stdin.Close()
		// The whole group: whatever the CLI started for the probe goes with it.
		_ = cmd.Cancel()
		_ = cmd.Wait()
	}()
	// A CLI that already exited ends stdout too, which is reported below.
	_, _ = stdin.Write([]byte(request))
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 64<<10), 4<<20)
	for scanner.Scan() {
		var line struct {
			Type     string `json:"type"`
			Response struct {
				Subtype   string          `json:"subtype"`
				RequestID string          `json:"request_id"`
				Error     string          `json:"error"`
				Response  claudeUsageBody `json:"response"`
			} `json:"response"`
		}
		if json.Unmarshal(scanner.Bytes(), &line) != nil || line.Type != "control_response" || line.Response.RequestID != "ao-usage" {
			continue
		}
		if line.Response.Subtype != "success" {
			return domain.AgentAccountLimits{}, errors.Errorf("claude get_usage: %s", strings.TrimSpace(line.Response.Error))
		}
		body := line.Response.Response
		if body.RateLimits == nil && (body.RateLimitsAvailable == nil || *body.RateLimitsAvailable) {
			return domain.AgentAccountLimits{}, errors.New("claude could not fetch its usage limits")
		}
		return body.limits(time.Now().UTC()), nil
	}
	if err := ctx.Err(); err != nil {
		return domain.AgentAccountLimits{}, err
	}
	return domain.AgentAccountLimits{}, errClaudeNoUsageAnswer
}

type claudeUsageWindow struct {
	Utilization *float64 `json:"utilization"`
	ResetsAt    *string  `json:"resets_at"`
}

type claudeUsageBody struct {
	RateLimitsAvailable *bool `json:"rate_limits_available"`
	RateLimits          *struct {
		FiveHour    *claudeUsageWindow `json:"five_hour"`
		SevenDay    *claudeUsageWindow `json:"seven_day"`
		Opus        *claudeUsageWindow `json:"seven_day_opus"`
		Sonnet      *claudeUsageWindow `json:"seven_day_sonnet"`
		ModelScoped []struct {
			DisplayName string `json:"display_name"`
			claudeUsageWindow
		} `json:"model_scoped"`
		// Spend is paid usage beyond the plan, in minor units of its currency.
		Spend *struct {
			Enabled bool         `json:"enabled"`
			Used    *claudeMoney `json:"used"`
			Limit   *claudeMoney `json:"limit"`
		} `json:"spend"`
	} `json:"rate_limits"`
}

type claudeMoney struct {
	AmountMinor float64 `json:"amount_minor"`
	Currency    string  `json:"currency"`
	Exponent    int     `json:"exponent"`
}

func (m *claudeMoney) major() *float64 {
	if m == nil {
		return nil
	}
	v := m.AmountMinor / math.Pow10(m.Exponent)
	return &v
}

func (b claudeUsageBody) limits(now time.Time) domain.AgentAccountLimits {
	out := domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{}, FetchedAt: now}
	r := b.RateLimits
	if r == nil {
		return out
	}
	add := func(id, label, scope string, w *claudeUsageWindow) {
		if w == nil {
			return
		}
		if w.Utilization == nil {
			out.Incomplete = true
			return
		}
		if *w.Utilization < 0 || *w.Utilization > 100 {
			out.Incomplete = true
		}
		window := domain.AgentAccountLimitWindow{ID: id, Label: label, UsedPercent: min(max(*w.Utilization, 0), 100), DurationMinutes: 7 * 24 * 60, Scope: scope}
		if id == "five_hour" {
			window.DurationMinutes = 5 * 60
		}
		if w.ResetsAt != nil {
			if at, err := time.Parse(time.RFC3339, *w.ResetsAt); err == nil {
				window.ResetsAt = &at
			}
		}
		out.Windows = append(out.Windows, window)
	}
	add("five_hour", "Session (5h)", "", r.FiveHour)
	add("seven_day", "Weekly", "", r.SevenDay)
	add("seven_day_opus", "Weekly · Opus", "opus", r.Opus)
	add("seven_day_sonnet", "Weekly · Sonnet", "sonnet", r.Sonnet)
	for _, scoped := range r.ModelScoped {
		w := scoped.claudeUsageWindow
		add("model:"+scoped.DisplayName, "Weekly · "+scoped.DisplayName, scoped.DisplayName, &w)
	}
	out.AutoResumeResetsAt = b.autoResumeResetAt(now)
	if e := r.Spend; e != nil {
		out.ExtraUsage = &domain.AgentAccountExtraUsage{Enabled: e.Enabled, UsedCredits: e.Used.major(), MonthlyLimit: e.Limit.major()}
		if e.Used != nil {
			out.ExtraUsage.Currency = e.Used.Currency
		}
	}
	return out
}

func (b claudeUsageBody) autoResumeResetAt(now time.Time) *time.Time {
	r := b.RateLimits
	if r == nil || (r.Spend != nil && r.Spend.Enabled) {
		return nil
	}
	valid := func(w *claudeUsageWindow) bool {
		return w != nil && w.Utilization != nil && !math.IsNaN(*w.Utilization) &&
			!math.IsInf(*w.Utilization, 0) && *w.Utilization >= 0 && *w.Utilization <= 100
	}
	// Without a model-specific failure identity, a saturated model meter cannot
	// establish that the global rolling deadline releases this refusal.
	models := []*claudeUsageWindow{r.Opus, r.Sonnet}
	for i := range r.ModelScoped {
		models = append(models, &r.ModelScoped[i].claudeUsageWindow)
	}
	for _, w := range models {
		if w != nil && (!valid(w) || *w.Utilization >= 100) {
			return nil
		}
	}
	var latest time.Time
	for _, w := range []*claudeUsageWindow{r.FiveHour, r.SevenDay} {
		if w == nil {
			continue
		}
		if !valid(w) {
			return nil
		}
		if *w.Utilization < 100 {
			continue
		}
		if w.ResetsAt == nil {
			return nil
		}
		reset, err := time.Parse(time.RFC3339, *w.ResetsAt)
		if err != nil || !reset.After(now) {
			return nil
		}
		if reset.After(latest) {
			latest = reset.UTC()
		}
	}
	if latest.IsZero() {
		return nil
	}
	return &latest
}

// Prepare links home's history and the user's own config to the computer's
// Claude folder, and shares the user's settings and MCP servers into it.
func (c *Claude) Prepare(home string) error {
	if home == "" {
		return nil
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return err
	}
	keep := map[string]bool{"history.jsonl": true}
	for _, dir := range claudeSharedDirs {
		keep[dir] = true
	}
	pruneDangling(home, c.DeviceHome, keep)
	var errs []error
	for _, dir := range claudeSharedDirs {
		errs = append(errs, linkShared(home, c.DeviceHome, dir, false, false))
	}
	errs = append(errs, linkShared(home, c.DeviceHome, "history.jsonl", true, false))
	// CLAUDE.md and the files it imports with @NAME.md.
	if matches, err := filepath.Glob(filepath.Join(c.DeviceHome, "*.md")); err == nil {
		for _, match := range matches {
			errs = append(errs, linkShared(home, c.DeviceHome, filepath.Base(match), true, false))
		}
	}
	l := readLedger(home)
	errs = append(errs, c.shareSettings(home, l), c.shareGlobalConfig(home, l), l.save())
	return errors.Join(errs...)
}

// PrepareIsolated links history entries to historyRoot and user assets/config
// to DeviceHome inside a sibling folder so existing account links stay intact.
func (c *Claude) PrepareIsolated(home, historyRoot string) error {
	if home == "" || strings.TrimSpace(historyRoot) == "" {
		return c.Prepare(home)
	}
	historyRoot = filepath.Clean(historyRoot)
	iso := isolatedHome(home, historyRoot)
	if err := os.MkdirAll(historyRoot, 0o700); err != nil {
		return errors.Errorf("%w: create history root: %w", ports.ErrAgentAccountUnshared, err)
	}
	if err := os.MkdirAll(iso, 0o700); err != nil {
		return errors.Errorf("%w: create isolated account folder: %w", ports.ErrAgentAccountUnshared, err)
	}
	keepHistory := map[string]bool{"history.jsonl": true}
	for _, dir := range claudeHistoryDirs {
		keepHistory[dir] = true
	}
	keepAssets := map[string]bool{}
	for _, dir := range claudeAssetDirs {
		keepAssets[dir] = true
	}
	pruneDangling(iso, historyRoot, keepHistory)
	pruneDangling(iso, c.DeviceHome, keepAssets)
	var errs []error
	for _, dir := range claudeHistoryDirs {
		errs = append(errs, linkShared(iso, historyRoot, dir, false, false))
	}
	errs = append(errs, linkShared(iso, historyRoot, "history.jsonl", true, false))
	for _, dir := range claudeAssetDirs {
		errs = append(errs, linkShared(iso, c.DeviceHome, dir, false, false))
	}
	if matches, err := filepath.Glob(filepath.Join(c.DeviceHome, "*.md")); err == nil {
		for _, match := range matches {
			errs = append(errs, linkShared(iso, c.DeviceHome, filepath.Base(match), true, false))
		}
	}
	l := readLedger(iso)
	errs = append(errs, seedIsolatedSettings(iso, home, l), c.shareSettings(iso, l), c.shareGlobalConfigFrom(iso, home, l), l.save())
	return errors.Join(errs...)
}

func seedIsolatedSettings(iso, home string, l *ledger) error {
	isoPath := filepath.Join(iso, "settings.json")
	if _, err := os.Lstat(isoPath); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	originData, err := os.ReadFile(filepath.Join(home, "settings.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := writeIfChanged(isoPath, originData); err != nil {
		return err
	}
	if l.fresh {
		originLedger := readLedger(home)
		if wrote := originLedger.files["settings.json"]; wrote != nil {
			l.files["settings.json"] = wrote
		} else {
			l.files["settings.json"] = map[string]json.RawMessage{}
		}
		l.fresh = false
	}
	return nil
}

// shareSettings shares the user's settings.json into home, key by key and
// env entry by env entry, without the keys that would pick another login.
func (c *Claude) shareSettings(home string, l *ledger) error {
	source, err := readObject(filepath.Join(c.DeviceHome, "settings.json"))
	if err != nil {
		return err
	}
	path := filepath.Join(home, "settings.json")
	account, err := readObject(path)
	if err != nil {
		return err // Claude's to repair; never overwrite it
	}
	dropLoginKeys(source)
	changed := shareKeys(account, source, l.keys("settings.json", account, source), map[string]bool{"env": true})
	if dropLoginKeys(account) {
		changed = true
	}
	if !changed {
		return nil
	}
	return writeObject(path, account)
}

// dropLoginKeys removes the settings that pick a login or a key.
func dropLoginKeys(settings map[string]json.RawMessage) bool {
	dropped := false
	for _, key := range claudeSettingsDropped {
		if _, ok := settings[key]; ok {
			delete(settings, key)
			dropped = true
		}
	}
	if raw, ok := settings["env"]; ok {
		env := object(raw)
		for _, key := range claudeCredentialEnv {
			if _, ok := env[key]; ok {
				delete(env, key)
				dropped = true
			}
		}
		settings["env"] = encode(env)
	}
	return dropped
}

// claudeConfigMu serializes AO's read-modify-write of an account's .claude.json,
// so a launch sharing the user's config never writes back a copy read before a
// key approval and drops it.
var claudeConfigMu sync.Mutex

// shareGlobalConfig shares the user's MCP servers, one by one, and theme into
// home's .claude.json, the file that also holds the account's own sign-in, so
// no other key is touched.
func (c *Claude) shareGlobalConfig(home string, l *ledger) error {
	return c.shareGlobalConfigFrom(home, "", l)
}

func (c *Claude) shareGlobalConfigFrom(home, accountHome string, l *ledger) error {
	claudeConfigMu.Lock()
	defer claudeConfigMu.Unlock()
	path := filepath.Join(home, ".claude.json")
	account, err := readObject(path)
	if err != nil {
		return err // Claude's to repair; never overwrite it
	}
	changed := false
	// An unreadable ~/.claude.json (Claude rewrites it often, and can leave it
	// empty for a moment) is not one with no MCP servers: sharing it would
	// remove every shared server from the account. Share again next launch.
	if device, err := readObject(c.DeviceConfig); err == nil {
		source := map[string]json.RawMessage{}
		for _, key := range []string{"mcpServers", "theme"} {
			if value, ok := device[key]; ok {
				source[key] = value
			}
		}
		changed = shareKeys(account, source, l.keys(".claude.json", account, source), map[string]bool{"mcpServers": true})
	}
	if accountHome != "" {
		if origin, err := readObject(filepath.Join(accountHome, ".claude.json")); err == nil {
			if _, exists := account["oauthAccount"]; !exists {
				if value, ok := origin["oauthAccount"]; ok {
					account["oauthAccount"], changed = value, true
				}
			}
			if originResp, ok := origin["customApiKeyResponses"]; ok {
				if merged, didChange := mergeApprovedAPIKeys(account["customApiKeyResponses"], originResp); didChange {
					account["customApiKeyResponses"], changed = merged, true
				}
			}
		}
	}
	if _, ok := account["hasCompletedOnboarding"]; !ok {
		account["hasCompletedOnboarding"], changed = json.RawMessage("true"), true
	}
	if !changed {
		return nil
	}
	return writeObject(path, account)
}

func mergeApprovedAPIKeys(current, origin json.RawMessage) (json.RawMessage, bool) {
	if len(current) == 0 {
		return origin, true
	}
	var dst, src struct {
		Approved []string `json:"approved"`
		Rejected []string `json:"rejected"`
	}
	if json.Unmarshal(origin, &src) != nil {
		return nil, false
	}
	_ = json.Unmarshal(current, &dst)
	changed := false
	for _, key := range src.Approved {
		if slices.Contains(dst.Rejected, key) {
			dst.Rejected = slices.DeleteFunc(dst.Rejected, func(s string) bool { return s == key })
			changed = true
		}
		if !slices.Contains(dst.Approved, key) {
			dst.Approved = append(dst.Approved, key)
			changed = true
		}
	}
	if !changed {
		return nil, false
	}
	if dst.Rejected == nil {
		dst.Rejected = []string{}
	}
	raw, err := json.Marshal(dst)
	if err != nil {
		return nil, false
	}
	return raw, true
}

// claudeApprovedKeyChars is how much of a key Claude Code keeps to remember
// that the user accepted it: the last 20 characters.
const claudeApprovedKeyChars = 20

// ApproveAPIKey records in home's .claude.json that the user accepted key, the
// way Claude Code does when asked about a key in its environment, so a session
// of an API key account starts without stopping at that question. Only the
// key's last characters are written, as Claude Code itself writes them.
func (c *Claude) ApproveAPIKey(home, key string) error {
	if strings.TrimSpace(home) == "" || key == "" {
		return errors.New("approve api key: no account folder or key")
	}
	suffix := key
	if len(suffix) > claudeApprovedKeyChars {
		suffix = suffix[len(suffix)-claudeApprovedKeyChars:]
	}
	path := filepath.Join(home, ".claude.json")
	claudeConfigMu.Lock()
	defer claudeConfigMu.Unlock()
	account, err := readObject(path)
	if err != nil {
		return err // Claude's to repair; never overwrite it
	}
	var responses struct {
		Approved []string `json:"approved"`
		Rejected []string `json:"rejected"`
	}
	_ = json.Unmarshal(account["customApiKeyResponses"], &responses)
	responses.Rejected = slices.DeleteFunc(responses.Rejected, func(s string) bool { return s == suffix })
	if !slices.Contains(responses.Approved, suffix) {
		responses.Approved = append(responses.Approved, suffix)
	}
	if responses.Rejected == nil {
		responses.Rejected = []string{}
	}
	raw, err := json.Marshal(responses)
	if err != nil {
		return err
	}
	account["customApiKeyResponses"] = raw
	return writeObject(path, account)
}

func (c *Claude) command(ctx context.Context, bin, home string, args ...string) *exec.Cmd {
	cmd := aoprocess.CommandContext(ctx, bin, args...)
	// A timeout or kill stops the CLI's whole process tree, not only its leader.
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Env = os.Environ()
	for key, value := range c.LaunchEnv(home) {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	if home == "" && c.DeviceEnv != nil {
		for key, value := range c.DeviceEnv(ctx) {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	// A throwaway cwd keeps a project's own Claude settings out of the probe.
	cmd.Dir = os.TempDir()
	return cmd
}

func (c *Claude) run(ctx context.Context, bin, home string, stdin []byte, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := c.command(ctx, bin, home, args...)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	out, err := cmd.Output()
	if err != nil && ctx.Err() != nil {
		// A killed CLI reports "signal: killed"; the reason is the deadline.
		return out, ctx.Err()
	}
	return out, err
}
