// Package agentaccounts manages the Claude Code, Codex and Antigravity accounts
// AO launches agents with: subscription sign-ins, and Claude Code API keys. An account is a
// config folder of the provider's own CLI; the computer's own folder is the
// "This computer" account. A session is pinned to one account per provider and
// moves by restarting its agent there.
package agentaccounts

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

// freshFor is how long a read of an account's identity and limits is reused.
const freshFor = 5 * time.Minute

// retryEmptyAfter is how long an answer with no limit windows is reused. A
// folder read just after its sign-in can answer before its limits are known.
const retryEmptyAfter = 30 * time.Second

// retryFailedAfter is how long a check that failed on its own (a slow CLI, an
// unknown error) is reused. A busy computer's next check usually works; each
// failure in a row doubles the wait, up to freshFor, so a CLI that stays slow
// is not started every minute.
const retryFailedAfter = time.Minute

// Terminals opens the embedded terminal a sign-in runs in.
type Terminals interface {
	OpenCommandTerminal(context.Context, shellterm.OpenCommandTerminalInput) (shellterm.ShellTerminal, error)
	CloseShellTerminal(context.Context, string) error
}

// resetCrediter is the Codex-only ability to spend a usage-limit reset.
type resetCrediter interface {
	ConsumeResetCredit(ctx context.Context, home, idempotencyKey string) (domain.CodexResetCreditOutcome, error)
}

// homeArger is a provider whose CLI reads its folder from its command line,
// not its environment, so a sign-in in the folder names it there.
type homeArger interface {
	HomeArgs(home string) []string
}

func homeArgs(provider ports.AgentAccountProviderCLI, home string) []string {
	if withHome, ok := provider.(homeArger); ok {
		return withHome.HomeArgs(home)
	}
	return nil
}

// harnessScoped is a provider whose accounts serve only its own harness's
// launches: another session's agent gets none of its environment, and no
// account of it is bound or set up for that session.
type harnessScoped interface{ HarnessScoped() bool }

// optionalCLI is a provider whose CLI many computers lack (agy): its "This
// computer" account is listed only once the CLI is installed.
type optionalCLI interface{ OptionalCLI() bool }

func listedOnlyWhenInstalled(provider ports.AgentAccountProviderCLI) bool {
	optional, ok := provider.(optionalCLI)
	return ok && optional.OptionalCLI()
}

// servesHarness reports whether p's account environment belongs in a launch
// of harness.
func servesHarness(provider ports.AgentAccountProviderCLI, p domain.AgentAccountProvider, harness domain.AgentHarness) bool {
	if scoped, ok := provider.(harnessScoped); !ok || !scoped.HarnessScoped() {
		return true
	}
	own, ok := domain.AgentAccountProviderFor(harness)
	return ok && own == p
}

// Service is the account catalog, its cached readings, and the per-session
// launch environment.
type Service struct {
	store             ports.AgentAccountStore
	providers         map[domain.AgentAccountProvider]ports.AgentAccountProviderCLI
	root              string // account folders live in root/<provider>/<id>
	claudeHistoryRoot string // isolated Claude history folders live in <root>/accounts/<id>
	terminals         Terminals
	// stopAgents stops every running agent on an account before it is removed.
	stopAgents func(context.Context, string) error
	limitLog   ports.AgentLimitReadingStore
	log        *slog.Logger
	now        func() time.Time

	mu                 sync.Mutex
	readings           map[string]*reading
	refreshes          map[string]*accountRefresh
	readSeq            uint64
	setupTokenReplaced map[string]uint64
	logins             map[string]*login

	backgroundWaiters map[string]bool
	// removing prevents launches and refreshes while removal is in progress.
	removing          map[string]bool
	removed           map[string]bool
	lastOrg           map[string]seenOrg
	defaultChanged    func(domain.AgentAccountProvider)
	loginConfirmed    func(domain.AgentAccount, time.Time)
	keyCheck          KeyCheck
	uiLogin           UILogin
	customEndpoint    func(domain.AgentAccountProvider) bool
	endpointPolicy    map[domain.AgentAccountProvider]bool
	defaultByProvider map[domain.AgentAccountProvider]string

	// keyMu serializes changes to an API key account's key with each other and
	// with removing an account, apart from mu so a key check never holds it.
	keyMu sync.Mutex

	historyMu sync.Mutex

	// identityMu serializes UpdateIdentity's read and write, so two partial
	// updates never write back a field the other just changed.
	identityMu sync.Mutex

	// deviceLabels caches the "This computer" accounts' names and colors, read
	// once: every account lookup needs them, and only saveIdentity changes them.
	deviceLabelsMu sync.Mutex
	deviceLabels   map[string]domain.AgentAccountLabel

	defaultRevision atomic.Uint64
}

// reading is the last identity and limits read for one account.
type reading struct {
	identity    domain.AgentAccountIdentityCheck
	identityErr string
	// identityProblem and limitsProblem say what kind of failure each error is.
	identityProblem domain.AgentAccountProblemKind
	// mismatch: the folder is signed in, but as another login than its own.
	mismatch       bool
	limits         *domain.AgentAccountLimits
	limitsErr      string
	limitsConflict error
	limitsProblem  domain.AgentAccountProblemKind
	// failures counts checks in a row that failed on their own.
	failures     int
	at           time.Time
	seq          uint64
	confirmed    *domain.AgentAccountIdentityCheck
	confirmedSeq uint64
	limitsSeq    uint64
	// renewalPending: the check was skipped for a login waiting on its token's
	// renewal (ports.ErrAgentAccountRenewalPending). It is still signed in.
	renewalPending     bool
	backgroundInterval time.Duration
}

func limitsConflict(err error) error {
	switch {
	case errors.Is(err, ports.ErrAgentAccountLimitsUnverified):
		return ports.ErrAgentAccountLimitsUnverified
	case errors.Is(err, ports.ErrAgentAccountChanged):
		return ports.ErrAgentAccountChanged
	default:
		return nil
	}
}

// failedOnItsOwn reports a reading whose check failed in a way the next check
// may not, such as a CLI too slow to answer.
func (r *reading) failedOnItsOwn() bool {
	transient := func(k domain.AgentAccountProblemKind) bool {
		return k.Transient() && k != domain.AgentAccountProblemRateLimited
	}
	return transient(r.identityProblem) || transient(r.limitsProblem)
}

// httpStatus429 matches an HTTP 429 named as a status, not any "429" digits
// (a port such as 127.0.0.1:42901 is not a rate limit).
var httpStatus429 = regexp.MustCompile(`\b(?:status|http|code)\W{0,3}429\b`)

// problemKind sorts a failed check by what failed, not by the error's text.
func problemKind(err error) domain.AgentAccountProblemKind {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return domain.AgentAccountProblemSlow
	case errors.Is(err, ports.ErrAgentBinaryNotFound), errors.Is(err, exec.ErrNotFound):
		return domain.AgentAccountProblemCLIMissing
	case errors.Is(err, ports.ErrAgentAccountSignInExpired):
		return domain.AgentAccountProblemSignInExpired
	case errors.Is(err, ports.ErrAgentAccountNoAccess):
		return domain.AgentAccountProblemNoAccess
	case errors.Is(err, ports.ErrAgentAccountCLIOutdated):
		return domain.AgentAccountProblemCLIOutdated
	}
	// Some CLI clients pass a timeout on as text only.
	text := strings.ToLower(err.Error())
	if strings.Contains(text, "deadline exceeded") || strings.Contains(text, "timed out") {
		return domain.AgentAccountProblemSlow
	}
	if strings.Contains(text, "rate limit") || strings.Contains(text, "rate_limit") || strings.Contains(text, "too many requests") || httpStatus429.MatchString(text) {
		return domain.AgentAccountProblemRateLimited
	}
	return domain.AgentAccountProblemUnavailable
}

// knownUnusable reports a reading that shows the folder cannot launch as its
// account: logged in by no method at all, or signed in as another login. An
// API key is not a subscription, but the CLI launches with it, so it passes. A
// failed probe shows nothing, and no reading yet is not known.
func (r *reading) knownUnusable() bool {
	return r != nil && (r.mismatch || (r.identityErr == "" && !r.identity.LoggedIn))
}

type login struct {
	id       string
	provider domain.AgentAccountProvider
	home     string
	terminal string
	// account is the saved account a sign-in again runs in; nil for a new one.
	account *domain.AgentAccount
	// method and authOp are a sign-in run through the CLI in the background
	// (the in-app sign-in) instead of a terminal; name labels the new account.
	method string
	authOp string
	name   string
}

// New builds the service. root must be absolute; the account folders' paths
// are stored exactly, because Claude keys each folder's login on the path text.
func New(store ports.AgentAccountStore, providers []ports.AgentAccountProviderCLI, root string, terminals Terminals, log *slog.Logger) *Service {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	byProvider := map[domain.AgentAccountProvider]ports.AgentAccountProviderCLI{}
	for _, p := range providers {
		byProvider[p.Provider()] = p
	}
	return &Service{
		store: store, providers: byProvider, root: filepath.Clean(root), terminals: terminals, log: log,
		backgroundWaiters: map[string]bool{},
		now:               func() time.Time { return time.Now().UTC() }, readings: map[string]*reading{}, logins: map[string]*login{}, removing: map[string]bool{}, lastOrg: map[string]seenOrg{},
	}
}

// SetTerminals late-binds the terminal sign-ins run in, which the daemon builds
// after Session Manager.
func (s *Service) SetTerminals(terminals Terminals) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.terminals = terminals
}

// SetAgentStopper late-binds what stops the agents on an account before it is
// removed, so none keeps running on a login AO deletes.
func (s *Service) SetAgentStopper(stop func(ctx context.Context, accountID string) error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopAgents = stop
}

// SetLimitLog late-binds where each limits read is kept.
func (s *Service) SetLimitLog(log ports.AgentLimitReadingStore) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.limitLog = log
}

// SetClaudeHistoryRoot late-binds the shared Claude isolated history root so
// removing a saved Claude account also deletes its sibling history folder.
func (s *Service) SetClaudeHistoryRoot(root string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if trimmed := strings.TrimSpace(root); trimmed != "" {
		s.claudeHistoryRoot = filepath.Clean(trimmed)
	} else {
		s.claudeHistoryRoot = ""
	}
}

// KeepReadingLimits records window history while no screen asks for limits.
func (s *Service) KeepReadingLimits(ctx context.Context, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !s.keepingLimits(ctx) {
				continue
			}
			if err := s.pollLimits(ctx); err != nil && ctx.Err() == nil {
				s.log.DebugContext(ctx, "background limits read failed", "error", err)
			}
		}
	}
}

func (s *Service) pollLimits(ctx context.Context) error {
	accounts, err := s.accounts(ctx)
	if err != nil {
		return err
	}
	running, err := s.store.RunningAgentAccounts(ctx)
	if err != nil {
		s.log.WarnContext(ctx, "list running accounts; reading limits as if all were idle", "error", err)
	}
	now := s.now()
	var wg sync.WaitGroup
	for _, account := range accounts {
		s.mu.Lock()
		prev := s.readings[account.ID]
		if !prev.hasWindows() {
			due := s.needsReadingLocked(account.ID, false)
			s.mu.Unlock()
			if due {
				wg.Go(func() { s.refreshReading(ctx, account, false) })
			}
			continue
		}
		reset := prev.resetBy(now)
		active := running[account.ID]
		if active || reset {
			prev.backgroundInterval = freshFor
		}
		interval := max(freshFor, prev.backgroundInterval)
		s.mu.Unlock()
		if !reset && !prev.endsUnread(now) && now.Sub(prev.at) < interval {
			continue
		}
		wg.Go(func() {
			r := s.refreshReading(ctx, account, true)
			if active || reset || !r.hasWindows() || prev.identity != r.identity {
				return
			}
			if reflect.DeepEqual(withoutTimes(*prev.limits), withoutTimes(*r.limits)) {
				s.mu.Lock()
				r.backgroundInterval = min(2*interval, 30*time.Minute)
				s.mu.Unlock()
			}
		})
	}
	wg.Wait()
	return nil
}

// withoutTimes drops the times that move between reads of an unused account.
func withoutTimes(l domain.AgentAccountLimits) domain.AgentAccountLimits {
	l.FetchedAt, l.AutoResumeResetsAt = time.Time{}, nil
	l.Windows = slices.Clone(l.Windows)
	for i := range l.Windows {
		l.Windows[i].ResetsAt = nil
	}
	return l
}

func (r *reading) hasWindows() bool {
	return r != nil && r.identityErr == "" && r.limitsErr == "" && r.limits != nil && len(r.limits.Windows) > 0
}

func (r *reading) resetBy(now time.Time) bool {
	for _, w := range r.limits.Windows {
		if w.ResetsAt != nil && w.ResetsAt.After(r.at) && !w.ResetsAt.After(now) {
			return true
		}
	}
	return false
}

// endsUnread reports a window in its last minutes with no recent reading, so the history keeps its final use.
func (r *reading) endsUnread(now time.Time) bool {
	for _, w := range r.limits.Windows {
		if w.ResetsAt != nil && w.ResetsAt.After(now) && w.ResetsAt.Sub(now) <= freshFor && w.ResetsAt.Sub(r.at) > freshFor {
			return true
		}
	}
	return false
}

func (s *Service) keepingLimits(ctx context.Context) bool {
	s.mu.Lock()
	log := s.limitLog
	s.mu.Unlock()
	return log != nil && log.LimitHistoryEnabled(ctx)
}

func (s *Service) recordLimits(ctx context.Context, account domain.AgentAccount, email, orgID, plan string, limits domain.AgentAccountLimits) {
	s.historyMu.Lock()
	defer s.historyMu.Unlock()
	if len(limits.Windows) == 0 || !s.keepingLimits(ctx) {
		return
	}
	s.mu.Lock()
	log := s.limitLog
	removed := s.removing[account.ID] || s.removed[account.ID]
	s.mu.Unlock()
	if removed {
		return
	}
	at := limits.FetchedAt
	if at.IsZero() {
		at = s.now()
	}
	readings := make([]domain.AgentLimitReading, 0, len(limits.Windows))
	for _, w := range limits.Windows {
		readings = append(readings, domain.AgentLimitReading{
			AccountID: account.ID, Provider: account.Provider, Email: email, OrgID: orgID, Plan: plan, WindowID: w.ID, Label: w.Label,
			DurationMinutes: w.DurationMinutes, UsedPercent: w.UsedPercent, ResetsAt: w.ResetsAt, ReadAt: at,
		})
	}
	if err := log.RecordAgentLimitReadings(context.WithoutCancel(ctx), readings); err != nil {
		s.log.WarnContext(ctx, "failed to record limit readings", "account", account.ID, "error", err)
	}
}

// AccountView is an account with its latest readings, as the app shows it.
type AccountView struct {
	Account  domain.AgentAccount
	Default  bool
	SignedIn bool
	// LoggedIn is any login the CLI launches with as this account, an API key
	// included; a folder signed in as another login is not.
	LoggedIn        bool
	IdentityErr     string
	IdentityProblem domain.AgentAccountProblemKind
	Limits          *domain.AgentAccountLimits
	LimitsErr       string
	LimitsProblem   domain.AgentAccountProblemKind
	SameLoginAs     string
	OrgID           string
	OrgName         string
	Refreshing      bool
}

type seenOrg struct{ id, name string }

type accountRefresh struct {
	account     domain.AgentAccount
	ctx         context.Context
	cancel      context.CancelFunc
	done        chan struct{}
	waiters     int
	result      *reading
	retry       bool
	published   bool
	replacement *accountRefresh
}

// List returns every account, the computer's own first per provider. refresh
// reads identity and limits again even when the last reading is fresh.
func (s *Service) List(ctx context.Context, refresh bool) ([]AccountView, error) {
	return s.list(ctx, refresh, false)
}

// ListDisplay reuses cached readings while stale accounts refresh in the background.
func (s *Service) ListDisplay(ctx context.Context, refresh bool) ([]AccountView, error) {
	return s.list(ctx, refresh, true)
}

func (s *Service) list(ctx context.Context, refresh, display bool) ([]AccountView, error) {
	accounts, err := s.coloredAccounts(ctx)
	if err != nil {
		return nil, err
	}
	return s.accountViews(ctx, accounts, refresh, display), nil
}

func (s *Service) accountViews(ctx context.Context, accounts []domain.AgentAccount, refresh, display bool) []AccountView {
	var wg sync.WaitGroup
	for _, account := range accounts {
		if s.needsReading(account.ID, refresh) {
			if display && !refresh && s.cachedReading(account.ID) != nil {
				s.mu.Lock()
				if !s.backgroundWaiters[account.ID] {
					s.backgroundWaiters[account.ID] = true
					go func() {
						s.refreshReading(context.WithoutCancel(ctx), account, false)
						s.mu.Lock()
						delete(s.backgroundWaiters, account.ID)
						s.mu.Unlock()
					}()
				}
				s.mu.Unlock()
				continue
			}
			wg.Go(func() { s.refreshReading(ctx, account, refresh) })
		}
	}
	wg.Wait()
	views := make([]AccountView, 0, len(accounts))
	for _, account := range accounts {
		def, _ := s.defaultID(ctx, account.Provider)
		_, launches := domain.AgentHarnessFor(account.Provider)
		s.mu.Lock()
		r := s.readings[account.ID]
		lastOrg := s.lastOrg[account.ID]
		refreshing := display && s.backgroundWaiters[account.ID]
		s.mu.Unlock()
		provider := s.providers[account.Provider]
		// The computer's own login of a provider many computers lack (agy) is
		// listed only once its CLI is installed, so they see no warning.
		if account.Device() && listedOnlyWhenInstalled(provider) && r != nil && r.identityProblem == domain.AgentAccountProblemCLIMissing {
			continue
		}
		view := AccountView{Account: account, Default: launches && def == account.ID, OrgID: lastOrg.id, OrgName: lastOrg.name, Refreshing: refreshing}
		if r != nil {
			view.SignedIn, view.IdentityErr, view.Limits, view.LimitsErr = r.identity.SignedIn, r.identityErr, r.limits, r.limitsErr
			view.IdentityProblem, view.LimitsProblem = r.identityProblem, r.limitsProblem
			view.LoggedIn = r.identity.LoggedIn && !r.mismatch
			if r.identity.SignedIn && r.identity.OrgID != "" {
				view.OrgID, view.OrgName = r.identity.OrgID, r.identity.OrgName
			}
			if account.Device() {
				view.Account.Email, view.Account.Plan = r.identity.Email, r.identity.Plan
			} else if r.identity.Plan != "" {
				view.Account.Plan = r.identity.Plan
			}
		}
		views = append(views, view)
	}
	markSameLogin(views)
	return views
}

func markSameLogin(views []AccountView) {
	for i := range views {
		device := &views[i]
		if !device.Account.Device() || !device.SignedIn || device.Account.Email == "" {
			continue
		}
		for _, saved := range views {
			if !saved.Account.Device() && saved.Account.Provider == device.Account.Provider && saved.SignedIn && sameAccountLogin(device.Account.Email, device.OrgID, saved.Account.Email, saved.OrgID) {
				if saved.OrgID == device.OrgID {
					device.SameLoginAs = saved.Account.ID
					break
				}
				if device.SameLoginAs == "" {
					device.SameLoginAs = saved.Account.ID
				}
			}
		}
	}
}

func sameAccountLogin(emailA, orgA, emailB, orgB string) bool {
	return emailA != "" && strings.EqualFold(emailA, emailB) && sameOrg(orgA, orgB)
}

func sameOrg(a, b string) bool {
	return a == "" || b == "" || a == b
}

func orgLabel(name, id string) string {
	if name != "" {
		return name
	}
	return id
}

func (s *Service) needsReading(id string, refresh bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.needsReadingLocked(id, refresh)
}

func (s *Service) needsReadingLocked(id string, refresh bool) bool {
	r := s.readings[id]
	if refresh || r == nil {
		return true
	}
	now := s.now()
	ttl := freshFor
	switch {
	case r.failedOnItsOwn():
		ttl = min(freshFor, retryFailedAfter<<min(max(r.failures-1, 0), 8))
	case r.hasWindows():
		if r.resetBy(now) {
			return true
		}
	case r.identityErr == "" && r.limitsErr == "" && r.limits != nil:
		ttl = retryEmptyAfter
	}
	return now.Sub(r.at) >= ttl
}

func (s *Service) refreshReading(ctx context.Context, account domain.AgentAccount, refresh bool) *reading {
	var replacement *accountRefresh
	for ctx.Err() == nil {
		s.mu.Lock()
		if s.removing[account.ID] || s.removed[account.ID] {
			s.mu.Unlock()
			return nil
		}
		f := replacement
		if f == nil {
			if !s.needsReadingLocked(account.ID, refresh) {
				r := s.readings[account.ID]
				s.mu.Unlock()
				return r
			}
			f = s.refreshes[account.ID]
			if f != nil && f.ctx.Err() != nil {
				delete(s.refreshes, account.ID)
				f = nil
			}
			if f != nil && (f.account.Provider != account.Provider || f.account.Home != account.Home ||
				f.account.Email != account.Email || f.account.Plan != account.Plan || f.account.Kind != account.Kind) {
				s.cancelRefreshLocked(account.ID)
				f = nil
			}
			if f == nil {
				shared, cancel := context.WithCancel(context.WithoutCancel(ctx))
				f = &accountRefresh{account: account, ctx: shared, cancel: cancel, done: make(chan struct{})}
				if s.refreshes == nil {
					s.refreshes = make(map[string]*accountRefresh)
				}
				s.refreshes[account.ID] = f
				go func() {
					r := s.probe(shared, account)
					s.mu.Lock()
					f.result = r
					if s.refreshes[account.ID] == f {
						delete(s.refreshes, account.ID)
					}
					close(f.done)
					s.mu.Unlock()
				}()
			}
		}
		f.waiters++
		s.mu.Unlock()
		var result *reading
		select {
		case <-ctx.Done():
		case <-f.ctx.Done():
		case <-f.done:
			result = f.result
		}
		s.mu.Lock()
		if f.published {
			result = f.result
		}
		retry := f.retry && f.ctx.Err() != nil && !f.published
		replacement = f.replacement
		f.waiters--
		if f.waiters == 0 {
			f.cancel()
			if s.refreshes[account.ID] == f {
				delete(s.refreshes, account.ID)
			}
		}
		s.mu.Unlock()
		if replacement == nil && !retry {
			return result
		}
	}
	return nil
}

func (s *Service) cancelRefreshLocked(id string) {
	if f := s.refreshes[id]; f != nil {
		f.retry = false
		f.cancel()
		delete(s.refreshes, id)
	}
}

// read asks the provider's CLI for the account's identity and limits.
func (s *Service) read(ctx context.Context, account domain.AgentAccount) *reading {
	s.mu.Lock()
	if ctx.Err() != nil || s.removing[account.ID] || s.removed[account.ID] {
		r := s.readings[account.ID]
		s.mu.Unlock()
		return r
	}
	previous := s.refreshes[account.ID]
	if previous != nil {
		s.cancelRefreshLocked(account.ID)
	}
	waitCtx, cancel := context.WithCancel(ctx)
	f := &accountRefresh{account: account, ctx: waitCtx, cancel: cancel, done: make(chan struct{}), waiters: 1, retry: true}
	if previous != nil {
		previous.replacement = f
	}
	if s.refreshes == nil {
		s.refreshes = make(map[string]*accountRefresh)
	}
	s.refreshes[account.ID] = f
	s.mu.Unlock()
	r := s.probe(ctx, account)
	s.mu.Lock()
	f.result = r
	f.published = r != nil && s.readings[account.ID] == r && f.ctx.Err() == nil
	if s.refreshes[account.ID] == f {
		delete(s.refreshes, account.ID)
	}
	f.waiters--
	if f.waiters == 0 {
		f.cancel()
	}
	close(f.done)
	s.mu.Unlock()
	return r
}

func (s *Service) setupTokenSupersededLocked(account domain.AgentAccount, r *reading) bool {
	return r != nil && account.SetupToken() && r.seq <= s.setupTokenReplaced[account.ID]
}

func (s *Service) probe(ctx context.Context, account domain.AgentAccount) *reading {
	provider := s.providers[account.Provider]
	if provider == nil {
		return nil
	}
	if account.APIKey() {
		return s.readAPIKeyAccount(ctx, account)
	}
	caller := ctx
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	s.mu.Lock()
	s.readSeq++
	r := &reading{at: s.now(), seq: s.readSeq}
	s.mu.Unlock()
	var (
		identity   domain.AgentAccountIdentityCheck
		err        error
		combined   bool
		probeLimit *domain.AgentAccountLimits
		probeErr   error
	)
	if reader, ok := provider.(ports.AgentAccountCombinedReader); ok {
		var probe ports.AgentAccountProbe
		if checked, ok := reader.(ports.AgentAccountCheckedCombinedReader); ok {
			probe = checked.ReadAccountChecked(ctx, account.Home, func(identity domain.AgentAccountIdentityCheck) bool {
				s.mu.Lock()
				known := s.lastOrg[account.ID]
				s.mu.Unlock()
				return identity.SignedIn && !account.PerToken() && (account.Device() ||
					((account.Email == "" || strings.EqualFold(identity.Email, account.Email)) && sameOrg(known.id, identity.OrgID)))
			})
		} else {
			probe = reader.ReadAccount(ctx, account.Home)
		}
		identity, err = probe.Identity, probe.IdentityErr
		probeLimit, probeErr, combined = probe.Limits, probe.LimitsErr, true
		r.limitsConflict = limitsConflict(probeErr)
	} else {
		identity, err = provider.Identity(ctx, account.Home)
	}
	r.identity = identity
	if err != nil {
		r.identityErr = err.Error()
		r.identityProblem = problemKind(err)
		r.renewalPending = errors.Is(err, ports.ErrAgentAccountRenewalPending)
	}
	s.mu.Lock()
	known := s.lastOrg[account.ID]
	s.mu.Unlock()
	// A saved account stays in the organization it was found in: a check that
	// names none reads as that organization, both for the limits it records and
	// for the login it confirms, so the two never disagree (#8891).
	if err == nil && !account.Device() && identity.OrgID == "" && known.id != "" {
		identity.OrgID, identity.OrgName = known.id, known.name
		r.identity.OrgID, r.identity.OrgName = known.id, known.name
	}
	// A per-token sign-in is never a subscription, so it is checked for the
	// login and organization it was added with here, before it skips limits.
	perToken := account.PerToken() && identity.LoggedIn
	switch {
	case err != nil:
	case perToken && account.Email != "" && !strings.EqualFold(identity.Email, account.Email):
		r.mismatch = true
		r.identityProblem = domain.AgentAccountProblemOtherLogin
		r.identityErr = fmt.Sprintf("the folder is now signed in as %s, not %s", identity.Email, account.Email)
	case perToken && !sameOrg(known.id, identity.OrgID):
		r.mismatch = true
		r.identityProblem = domain.AgentAccountProblemOtherOrg
		r.identityErr = fmt.Sprintf("the folder is now signed in to %s, not %s", orgLabel(identity.OrgName, identity.OrgID), orgLabel(known.name, known.id))
	case perToken:
		// A metered sign-in bills per token: there are no limits to read.
	case !identity.SignedIn:
		r.limitsErr = "signed out"
	case !account.Device() && account.Email != "" && !strings.EqualFold(identity.Email, account.Email):
		// The right-account check: the folder must still hold the login it was added with.
		r.identity.SignedIn = false
		r.mismatch = true
		r.identityProblem = domain.AgentAccountProblemOtherLogin
		r.identityErr = fmt.Sprintf("the folder is now signed in as %s, not %s", identity.Email, account.Email)
	case !account.Device() && !sameOrg(known.id, identity.OrgID):
		r.identity.SignedIn = false
		r.mismatch = true
		r.identityProblem = domain.AgentAccountProblemOtherOrg
		r.identityErr = fmt.Sprintf("the folder is now signed in to %s, not %s", orgLabel(identity.OrgName, identity.OrgID), orgLabel(known.name, known.id))
	default:
		var (
			limits    domain.AgentAccountLimits
			limitsErr error
		)
		if combined {
			limitsErr = probeErr
			if limitsErr == nil && probeLimit != nil {
				limits = *probeLimit
			} else if limitsErr == nil {
				limitsErr = errors.New("account limits are unavailable")
			}
		} else {
			limits, limitsErr = provider.Limits(ctx, account.Home)
			r.limitsConflict = limitsConflict(limitsErr)
		}
		if limitsErr != nil {
			r.limitsErr = limitsErr.Error()
			r.limitsProblem = problemKind(limitsErr)
			if errors.Is(limitsErr, ports.ErrAgentAccountRenewalPending) {
				r.limitsProblem = domain.AgentAccountProblemRenewalPending
			}
		} else {
			r.limits = &limits
		}
	}
	if err == nil {
		confirmed := r.identity
		r.confirmed, r.confirmedSeq = &confirmed, r.seq
	}
	// A caller that went away (a closed request, a cancelled move) says nothing
	// about the account; caching its failure would refuse the account for the
	// rest of the cache window.
	if caller.Err() != nil {
		return r
	}
	s.mu.Lock()
	if caller.Err() != nil || s.removing[account.ID] || s.removed[account.ID] {
		s.mu.Unlock()
		return r
	}
	if s.setupTokenSupersededLocked(account, r) {
		s.mu.Unlock()
		return &reading{limitsConflict: ports.ErrAgentAccountChanged, identityErr: ports.ErrAgentAccountChanged.Error()}
	}
	if err == nil && r.limits != nil && r.limitsErr == "" {
		email, plan := identity.Email, identity.Plan
		if email == "" {
			email = account.Email
		}
		if plan == "" {
			plan = account.Plan
		}
		defer s.recordLimits(ctx, account, email, identity.OrgID, plan, *r.limits)
	}
	if r.limits != nil || r.limitsConflict != nil {
		r.limitsSeq = r.seq
	}
	prev := s.readings[account.ID]
	sameLogin := prev != nil && err == nil && prev.identity.SignedIn && r.identity.SignedIn &&
		prev.identity.OrgID == identity.OrgID && (identity.Email != "" || !account.Device()) &&
		strings.EqualFold(prev.identity.Email, identity.Email)
	if prev != nil && (prev.confirmedSeq > r.seq || (err != nil && prev.seq > r.seq)) {
		if !sameLogin {
			r.limitsSeq = max(r.limitsSeq, r.confirmedSeq)
		}
		if r.limitsSeq > prev.limitsSeq {
			updated := *prev
			updated.limitsSeq = r.limitsSeq
			if r.limitsConflict != nil || !sameLogin {
				if r.limitsConflict != nil {
					updated.limitsConflict = r.limitsConflict
				}
				updated.limits = nil
			} else {
				updated.limitsConflict = nil
				if prev.identityErr == "" && prev.limitsProblem != "" {
					updated.limits = r.limits
					if s.loginConfirmed != nil {
						defer s.loginConfirmed(account, r.at)
					}
				}
			}
			prev = &updated
			s.readings[account.ID] = prev
			s.bumpDefaultRevision()
		}
		s.mu.Unlock()
		return prev
	}
	if prev != nil && prev.limitsSeq > r.limitsSeq {
		r.limitsSeq, r.limitsConflict = prev.limitsSeq, prev.limitsConflict
	}
	if err != nil {
		if prev != nil {
			r.identity, r.limits = prev.identity, prev.limits
			r.confirmed, r.confirmedSeq = prev.confirmed, prev.confirmedSeq
		}
		switch {
		case prev != nil && prev.mismatch:
			r.identity.SignedIn, r.identity.LoggedIn = false, false
			r.mismatch = true
			r.identityProblem, r.identityErr = prev.identityProblem, prev.identityErr
		case r.renewalPending:
			r.identity.SignedIn, r.identity.LoggedIn = true, true
		}
	} else if prev != nil && !sameLogin {
		r.limitsSeq = max(r.limitsSeq, prev.confirmedSeq)
	} else if sameLogin && r.limitsConflict == nil && r.limitsProblem != "" && r.limitsProblem != domain.AgentAccountProblemNoAccess {
		r.limits = prev.limits
	}
	if r.failedOnItsOwn() {
		r.failures = 1
		if prev != nil && prev.failedOnItsOwn() {
			r.failures = prev.failures + 1
		}
	}
	s.readings[account.ID] = r
	s.bumpDefaultRevision()
	if err == nil && usable(account, r) && r.identity.OrgID != "" && !account.Device() {
		s.lastOrg[account.ID] = seenOrg{id: r.identity.OrgID, name: r.identity.OrgName}
	}
	confirmed := s.loginConfirmed
	s.mu.Unlock()
	// The limits come from the provider's API under this login, so a reading
	// that has them shows the login worked when the reading began.
	if confirmed != nil && err == nil && r.identity.SignedIn && r.limits != nil && r.limitsErr == "" {
		confirmed(account, r.at)
	}
	return r
}

// ConfirmedLogins is, per account, the identity its last successful check
// found. A failed check keeps the one before it.
func (s *Service) ConfirmedLogins() map[string]domain.AgentAccountIdentityCheck {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]domain.AgentAccountIdentityCheck, len(s.readings))
	for id, r := range s.readings {
		if r.confirmed != nil {
			out[id] = *r.confirmed
		}
	}
	return out
}

// accounts is the computer's own account per provider, then the saved ones.
func (s *Service) accounts(ctx context.Context) ([]domain.AgentAccount, error) {
	saved, err := s.store.ListAgentAccounts(ctx)
	if err != nil {
		return nil, err
	}
	devices, err := s.deviceAccountLabels(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]domain.AgentAccount, 0, len(saved)+len(domain.AgentAccountProviders))
	for _, p := range domain.AgentAccountProviders {
		if s.providers[p] == nil {
			continue
		}
		id := domain.DeviceAgentAccountID(p)
		device := devices[id]
		out = append(out, domain.AgentAccount{ID: id, Provider: p, Name: device.Name, Color: device.Color})
		for _, account := range saved {
			if account.Provider == p {
				out = append(out, account)
			}
		}
	}
	return out, nil
}

func (s *Service) find(ctx context.Context, id string) (domain.AgentAccount, error) {
	accounts, err := s.accounts(ctx)
	if err != nil {
		return domain.AgentAccount{}, err
	}
	for _, account := range accounts {
		if account.ID == id {
			return account, nil
		}
	}
	return domain.AgentAccount{}, ports.ErrAgentAccountUnknown
}

// defaultID is the provider's account for new sessions; the computer's own
// when none was picked or the picked one was removed.
func (s *Service) defaultID(ctx context.Context, p domain.AgentAccountProvider) (string, error) {
	id, ok, err := s.store.GetAgentAccountDefault(ctx, p)
	if err != nil || !ok {
		return domain.DeviceAgentAccountID(p), err
	}
	switch _, err := s.find(ctx, id); {
	case errors.Is(err, ports.ErrAgentAccountUnknown) || s.beingRemoved(id):
		return domain.DeviceAgentAccountID(p), nil // the picked default was removed
	case err != nil:
		return "", err
	}
	return id, nil
}

func (s *Service) beingRemoved(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.removing[id]
}

// DefaultSignIn reports the sign-in of the saved account new sessions of
// harness start on, named by the email it was added with; handled is false when
// they start on the computer's own login, whose readiness the CLI reports
// itself. A reading older than the cache window is read again, so readiness
// polling costs one CLI call per window.
func (s *Service) DefaultSignIn(ctx context.Context, harness domain.AgentHarness) (identity domain.AgentAccountIdentityCheck, handled bool) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return identity, false
	}
	def, err := s.defaultID(ctx, p)
	if err != nil || def == domain.DeviceAgentAccountID(p) {
		return identity, false
	}
	account, err := s.find(ctx, def)
	if err != nil {
		return identity, false
	}
	s.mu.Lock()
	r := s.readings[account.ID]
	s.mu.Unlock()
	if r == nil || s.now().Sub(r.at) > freshFor {
		s.read(ctx, account)
		s.mu.Lock()
		r = s.readings[account.ID]
		s.mu.Unlock()
	}
	if r == nil || (r.identityErr != "" && !r.mismatch) {
		return identity, false // not known: leave it to the CLI's own readiness
	}
	if !usable(account, r) {
		// New sessions start on another signed-in account instead, if there is one.
		next, err := s.newSessionAccount(ctx, p)
		switch {
		case err == nil && next.Device():
			return identity, false
		case err == nil:
			account = next
			if r = s.cachedReading(next.ID); r == nil {
				return identity, false
			}
		}
	}
	identity = r.identity
	// A per-token account that is logged in is ready, though not a subscription.
	if account.PerToken() {
		identity.SignedIn = identity.LoggedIn
	}
	// A mismatched folder names another login; the account is still its own.
	if account.Email != "" {
		identity.Email = account.Email
	}
	return identity, true
}

// AccountHome is the home a session of harness runs its CLI under on
// accountID, or, when accountID is empty, on the account BindSession would
// start a new session on: the default, or another signed-in account when the
// default is known to be unusable. It binds nothing. "" is the computer's own
// login.
func (s *Service) AccountHome(ctx context.Context, harness domain.AgentHarness, accountID string) (string, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return "", nil
	}
	var account domain.AgentAccount
	var err error
	if id := strings.TrimSpace(accountID); id == "" {
		account, err = s.newSessionAccount(ctx, p)
	} else {
		account, err = s.find(ctx, id)
	}
	if err != nil {
		return "", err
	}
	if account.Device() {
		return "", nil
	}
	return account.Home, nil
}

// DefaultLaunchEnv gives discovery the account a new task would use, without binding a session.
func (s *Service) DefaultLaunchEnv(ctx context.Context, harness domain.AgentHarness) (map[string]string, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return nil, nil
	}
	account, err := s.newSessionAccount(ctx, p)
	if err != nil {
		return nil, err
	}
	return s.accountLaunchEnv(s.providers[p], account)
}

// DefaultKnownUnusable reports whether the last reading of harness's default
// account found it unusable, or the default cannot be told. DefaultLaunchEnv
// may then run the CLI to choose an account; this never does. A custom endpoint
// does not use the account's sign-in, so there it is never unusable.
func (s *Service) DefaultKnownUnusable(ctx context.Context, harness domain.AgentHarness) bool {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return false
	}
	if active, _ := s.observeEndpointPolicy(p); active {
		return false
	}
	def, err := s.defaultID(ctx, p)
	return err != nil || s.cachedReading(def).knownUnusable()
}

// DefaultAccountEnv is the environment of the account marked default for p's
// harness, signed in or not, with the computer's shared settings brought into
// its folder first.
func (s *Service) DefaultAccountEnv(ctx context.Context, harness domain.AgentHarness) (map[string]string, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return nil, nil
	}
	def, err := s.defaultID(ctx, p)
	if err != nil {
		return nil, err
	}
	account, err := s.find(ctx, def)
	if err != nil {
		return nil, err
	}
	if err := s.prepare(s.providers[p], account.Home); err != nil {
		return nil, err
	}
	return s.accountLaunchEnv(s.providers[p], account)
}

// SetDefaultChanged late-binds what must hear that the account new sessions of
// a provider start on, or its sign-in, may have changed (agent readiness).
func (s *Service) SetDefaultChanged(changed func(domain.AgentAccountProvider)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.defaultChanged = changed
}

// SetLoginConfirmed late-binds what must hear that a reading found an
// account's login working, with the time the reading began: chat sessions on
// it that were refused their credentials can stop asking for a sign-in, however
// the login came back (AO's sign-in, the CLI's own, or a renewed token).
func (s *Service) SetLoginConfirmed(confirmed func(domain.AgentAccount, time.Time)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loginConfirmed = confirmed
}

// DefaultAccountRevision returns a monotonic token that changes whenever the
// account selected for a new default-account session may change.
func (s *Service) DefaultAccountRevision(harness domain.AgentHarness) uint64 {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok {
		return s.defaultRevision.Load() + 1
	}
	active, rev := s.observeEndpointPolicy(p)
	if !active && s.defaultReadingExpired(p) {
		return 0
	}
	return rev
}

func (s *Service) defaultReadingExpired(p domain.AgentAccountProvider) bool {
	s.mu.Lock()
	def := s.defaultByProvider[p]
	r := s.readings[def]
	s.mu.Unlock()
	return r.knownUnusable() && s.now().Sub(r.at) > freshFor
}

func (s *Service) bumpDefaultRevision() {
	s.defaultRevision.Add(1)
}

func (s *Service) notifyDefaultChanged(p domain.AgentAccountProvider) {
	s.bumpDefaultRevision()
	s.mu.Lock()
	delete(s.defaultByProvider, p)
	changed := s.defaultChanged
	s.mu.Unlock()
	if changed != nil {
		changed(p)
	}
}

// RunsOnComputerLogin reports whether a new session of harness asking for
// accountID ("" for the default) would launch on the computer's own login.
// Harnesses without accounts always do.
func (s *Service) RunsOnComputerLogin(ctx context.Context, harness domain.AgentHarness, accountID string) bool {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return true
	}
	if accountID == "" {
		account, err := s.newSessionAccount(ctx, p)
		if err != nil {
			return true
		}
		accountID = account.ID
	}
	return accountID == domain.DeviceAgentAccountID(p)
}

// newSessionAccount is the account a new session of p starts on: the default,
// or, when the default is known to be signed out or to hold another login, the
// first other subscription account that is signed in. The session's account
// shows which.
// Only a bad default costs CLI calls; a good one is answered from the cache.
func (s *Service) newSessionAccount(ctx context.Context, p domain.AgentAccountProvider) (domain.AgentAccount, error) {
	account, _, err := s.newSessionAccountChecked(ctx, p)
	return account, err
}

// newSessionAccountChecked is newSessionAccount that also returns the reading of
// a default it passed over as unusable (nil when the default was used), so only
// a session start reports it.
func (s *Service) newSessionAccountChecked(ctx context.Context, p domain.AgentAccountProvider) (domain.AgentAccount, *reading, error) {
	def, err := s.defaultID(ctx, p)
	if err != nil {
		return domain.AgentAccount{}, nil, err
	}
	s.mu.Lock()
	if s.defaultByProvider == nil {
		s.defaultByProvider = map[domain.AgentAccountProvider]string{}
	}
	s.defaultByProvider[p] = def
	s.mu.Unlock()
	account, err := s.find(ctx, def)
	if err != nil {
		return domain.AgentAccount{}, nil, err
	}
	// A custom Codex model provider, or a custom endpoint set for the
	// provider's harness, does not use the account's sign-in.
	if active, _ := s.observeEndpointPolicy(p); active {
		return account, nil, nil
	}
	// OpenCode runs its free models without a Console login; the Go usage
	// reading names the subscription, not whether the CLI can launch.
	if p == domain.AgentAccountProviderOpencode {
		return account, nil, nil
	}
	r := s.cachedReading(account.ID)
	if !r.knownUnusable() {
		return account, nil, nil
	}
	// The user may have signed it in outside AO since an old reading.
	if s.now().Sub(r.at) > freshFor {
		if r = s.read(ctx, account); !r.knownUnusable() {
			return account, nil, nil
		}
	}
	unusable := r
	accounts, err := s.accounts(ctx)
	if err != nil {
		return domain.AgentAccount{}, nil, err
	}
	for _, other := range accounts {
		// An API key account bills per token, so it is used only when chosen.
		if other.Provider != p || other.ID == account.ID || other.PerToken() || s.beingRemoved(other.ID) {
			continue
		}
		r := s.cachedReading(other.ID)
		if r == nil || r.identityErr != "" || s.now().Sub(r.at) > freshFor {
			r = s.read(ctx, other)
		}
		if r != nil && r.identity.SignedIn {
			return other, unusable, nil
		}
	}
	return domain.AgentAccount{}, unusable, ports.ErrAgentAccountDefaultUnusable
}

// reportDefaultUnusable counts a default account a session start could not use,
// and sends it to Sentry at the same deduplicated rate: a default that stops
// working for many people may be AO losing their sign-in, not each of them
// signing out.
func (s *Service) reportDefaultUnusable(ctx context.Context, p domain.AgentAccountProvider, r *reading, fallback bool) {
	reason := "signed_out"
	if r != nil && r.mismatch {
		reason = "another_login"
	}
	harness, _ := domain.AgentHarnessFor(p)
	if failuretelemetry.DefaultAccount(harness, reason, fallback) {
		sentryobs.CaptureBackground(ctx, ports.ErrAgentAccountDefaultUnusable, "agent_accounts", "default_account",
			map[string]string{"agent": string(harness), "reason": reason})
	}
}

func (s *Service) cachedReading(id string) *reading {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.readings[id]
}

// RecheckSessionAccount reads the account a session runs on again, after its
// agent was refused for its credentials. Claude clears a folder's login when
// its refresh token is refused, so the account reads as signed out at once and
// new sessions stop starting on it, instead of after the cache window.
func (s *Service) RecheckSessionAccount(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return
	}
	account, _, err := s.SessionAccount(ctx, id, p)
	if err != nil {
		s.log.Debug("recheck session account", "session", id, "error", err)
		return
	}
	s.read(ctx, account)
}

// SetDefault makes accountID the account new sessions of its provider start on.
// Running sessions and the computer's own CLI are not touched.
func (s *Service) SetDefault(ctx context.Context, accountID string) error {
	account, err := s.find(ctx, accountID)
	if err != nil {
		return err
	}
	if _, launches := domain.AgentHarnessFor(account.Provider); !launches {
		return ports.ErrAgentAccountProviderMismatch
	}
	if err := s.store.SetAgentAccountDefault(ctx, account.Provider, account.ID); err != nil {
		return err
	}
	s.notifyDefaultChanged(account.Provider)
	return nil
}

// LoginStart is a sign-in running in an embedded terminal.
type LoginStart struct {
	OperationID string
	Provider    domain.AgentAccountProvider
	// Terminal is a sign-in run in a terminal; AuthOperationID one run through
	// the CLI in the background, which the app follows as a UI login. Account
	// is set when the sign-in finished at once (a setup token).
	Terminal        shellterm.ShellTerminal
	AuthOperationID string
	Account         *AccountView
}

// LoginRequest picks how a sign-in runs. An empty Method opens the CLI's own
// sign-in in a terminal. Secret is the credential of a method that takes one
// (a setup token, an OpenAI API key); Name labels a new account without an
// email of its own.
type LoginRequest struct {
	Method string
	Secret string
	Name   string
}

// StartLogin creates a new account folder and runs the provider's own sign-in
// for it.
func (s *Service) StartLogin(ctx context.Context, p domain.AgentAccountProvider, req LoginRequest) (LoginStart, error) {
	return s.startLogin(ctx, p, nil, req)
}

// StartSignInAgain runs the provider's sign-in in a saved account's own folder,
// so a signed-out account comes back with its sessions, history and settings.
// The method must sign in the same kind of account.
func (s *Service) StartSignInAgain(ctx context.Context, accountID string, req LoginRequest) (LoginStart, error) {
	account, err := s.find(ctx, accountID)
	if err != nil {
		return LoginStart{}, err
	}
	if account.Device() {
		return LoginStart{}, ports.ErrAgentAccountDeviceFixed
	}
	if account.APIKey() {
		return LoginStart{}, ports.ErrAgentAccountKindMismatch
	}
	// A terminal sign-in can pick any login, so its kind is unknown: a Console
	// account signed in there as a subscription would keep its metered kind.
	if req.Method == "" && (account.SetupToken() || account.Kind == domain.AgentAccountKindMetered) {
		return LoginStart{}, ports.ErrAgentAccountKindMismatch
	}
	if req.Method != "" {
		kind, ok := methodKind(account.Provider, req.Method)
		if !ok {
			return LoginStart{}, ports.ErrAgentAccountMethodInvalid
		}
		if kind != accountKind(account) {
			return LoginStart{}, ports.ErrAgentAccountKindMismatch
		}
	}
	return s.startLogin(ctx, account.Provider, &account, req)
}

func (s *Service) startLogin(ctx context.Context, p domain.AgentAccountProvider, account *domain.AgentAccount, req LoginRequest) (LoginStart, error) {
	if req.Method != "" {
		return s.startUILogin(ctx, p, account, req)
	}
	provider := s.providers[p]
	s.mu.Lock()
	terminals := s.terminals
	s.mu.Unlock()
	if provider == nil || terminals == nil {
		return LoginStart{}, ports.ErrAgentAccountProviderMismatch
	}
	id := uuid.NewString()
	home := filepath.Join(s.root, string(p), id)
	title := map[domain.AgentAccountProvider]string{
		domain.AgentAccountProviderClaude: "Add Claude account",
		domain.AgentAccountProviderCodex:  "Add Codex account",
		domain.AgentAccountProviderAgy:    "Add AGY account",
	}[p]
	if account != nil {
		home = account.Home
		title = map[domain.AgentAccountProvider]string{
			domain.AgentAccountProviderClaude: "Sign in to Claude account",
			domain.AgentAccountProviderCodex:  "Sign in to Codex account",
			domain.AgentAccountProviderAgy:    "Sign in to AGY account",
		}[p]
	}
	// A saved account's folder is never removed here; only a new one is.
	discard := func() {
		if account == nil {
			_ = os.RemoveAll(home)
		}
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return LoginStart{}, errors.Errorf("create account folder: %w", err)
	}
	// Linking first means the sign-in never creates a private copy of a shared folder.
	if err := s.prepare(provider, home); err != nil {
		discard()
		return LoginStart{}, err
	}
	argv, err := provider.LoginArgv(ctx)
	if err != nil {
		discard()
		return LoginStart{}, err
	}
	terminal, err := terminals.OpenCommandTerminal(ctx, shellterm.OpenCommandTerminalInput{
		Owner: "agentaccounts:" + string(p), Argv: append(argv, homeArgs(provider, home)...), Env: provider.LaunchEnv(home), WorkingDir: home, Title: title,
	})
	if err != nil {
		discard()
		return LoginStart{}, errors.Errorf("open sign-in terminal: %w", err)
	}
	s.mu.Lock()
	s.logins[id] = &login{id: id, provider: p, home: home, terminal: terminal.HandleID, account: account}
	s.mu.Unlock()
	return LoginStart{OperationID: id, Provider: p, Terminal: terminal}, nil
}

// LoginStatus is how a sign-in stands.
type LoginStatus string

// Sign-in states.
const (
	LoginWaiting   LoginStatus = "waiting"
	LoginComplete  LoginStatus = "complete"
	LoginDuplicate LoginStatus = "duplicate"
	// LoginMismatch is a sign-in again with another login than the account's.
	LoginMismatch        LoginStatus = "mismatch"
	LoginNotSubscription LoginStatus = "not_subscription"
)

// VerifyLogin checks whether the sign-in finished, and saves the account when
// it did. A login that is already an account, the computer's own included, is
// refused so one login never sits in two folders, each renewing its own token.
func (s *Service) VerifyLogin(ctx context.Context, operationID string) (LoginStatus, *AccountView, error) {
	s.mu.Lock()
	op := s.logins[operationID]
	s.mu.Unlock()
	if op == nil {
		return "", nil, ports.ErrAgentAccountLoginUnknown
	}
	provider := s.providers[op.provider]
	identity, err := provider.Identity(ctx, op.home)
	if err != nil {
		return "", nil, errors.Errorf("check sign-in: %w", err)
	}
	// A per-token method (Anthropic Console, an OpenAI API key) makes a
	// metered account; any other sign-in must be a subscription. A metered
	// sign-in that turned out to be a subscription is kept as one.
	kind := loginKind(op)
	switch {
	case identity.SignedIn:
		if kind == domain.AgentAccountKindMetered {
			kind = domain.AgentAccountKindSubscription
		}
	case identity.LoggedIn && kind == domain.AgentAccountKindMetered:
	case identity.LoggedIn:
		return LoginNotSubscription, nil, nil
	default:
		return LoginWaiting, nil, nil
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	s.read(ctx, domain.AgentAccount{ID: domain.DeviceAgentAccountID(op.provider), Provider: op.provider})
	accounts, err := s.coloredAccounts(ctx)
	if err != nil {
		return "", nil, err
	}
	conflict, view := s.loginConflict(ctx, op, identity, kind, accounts)
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	// Claim the sign-in before acting on it. A cancel, or a second check, that
	// ran during the CLI calls above has already ended it, and saving now would
	// keep an account whose folder is gone.
	if !s.claimLogin(op) {
		return "", nil, ports.ErrAgentAccountLoginUnknown
	}
	if conflict != "" {
		s.endLogin(ctx, op, true)
		return conflict, view, nil
	}
	if op.account != nil {
		return s.completeLogin(ctx, op, *op.account)
	}
	account := domain.AgentAccount{ID: op.id, Provider: op.provider, Home: op.home, Email: identity.Email, Plan: identity.Plan, Kind: kind, Name: op.name, CreatedAt: s.now()}
	if err := s.createColored(ctx, &account, ""); err != nil {
		s.releaseLogin(op) // still pending: a later check can save it
		return "", nil, err
	}
	if err := provider.Prepare(op.home); err != nil {
		s.log.Warn("prepare account folder", "account", op.id, "error", err)
	}
	return s.completeLogin(ctx, op, account)
}

func (s *Service) loginConflict(ctx context.Context, op *login, identity domain.AgentAccountIdentityCheck, kind domain.AgentAccountKind, accounts []domain.AgentAccount) (LoginStatus, *AccountView) {
	var saved *domain.AgentAccount
	var candidates []domain.AgentAccount
	for i, account := range accounts {
		if op.account != nil && account.ID == op.account.ID {
			saved = &accounts[i]
			continue
		}
		if account.Provider != op.provider || accountKind(account) != kind {
			continue
		}
		if account.Device() {
			if op.account != nil {
				continue
			}
		} else if !strings.EqualFold(account.Email, identity.Email) {
			continue
		}
		candidates = append(candidates, account)
	}
	views := s.accountViews(ctx, candidates, false, false)
	for i := range views {
		view := &views[i]
		heldBy := view.SignedIn || (op.account == nil && !view.Account.Device() && view.Account.Email != "")
		if heldBy && strings.EqualFold(view.Account.Email, identity.Email) && sameOrg(view.OrgID, identity.OrgID) {
			return LoginDuplicate, view
		}
	}
	if op.account != nil {
		s.mu.Lock()
		known := s.lastOrg[op.account.ID]
		s.mu.Unlock()
		if (op.account.Email != "" && !strings.EqualFold(op.account.Email, identity.Email)) || !sameOrg(known.id, identity.OrgID) {
			return LoginMismatch, s.savedAccountView(ctx, saved)
		}
	}
	return "", nil
}

func (s *Service) completeLogin(ctx context.Context, op *login, account domain.AgentAccount) (LoginStatus, *AccountView, error) {
	s.endLogin(ctx, op, false)
	s.read(ctx, account)
	s.notifyDefaultChanged(account.Provider)
	current, err := s.find(ctx, account.ID)
	if errors.Is(err, ports.ErrAgentAccountUnknown) {
		return LoginComplete, nil, nil
	}
	if err != nil {
		return "", nil, err
	}
	return LoginComplete, s.savedAccountView(ctx, &current), nil
}

func (s *Service) savedAccountView(ctx context.Context, account *domain.AgentAccount) *AccountView {
	if account == nil {
		return nil
	}
	views := s.accountViews(ctx, []domain.AgentAccount{*account}, false, false)
	return &views[0]
}

// claimLogin takes op out of the pending sign-ins if it is still there, so
// exactly one caller goes on to save, refuse or cancel it.
func (s *Service) claimLogin(op *login) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.logins[op.id] != op {
		return false
	}
	delete(s.logins, op.id)
	return true
}

// releaseLogin puts a claimed sign-in back after a failure that left it intact.
func (s *Service) releaseLogin(op *login) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.logins[op.id] = op
}

// CancelLogin stops a sign-in and removes its unsaved folder. A saved
// account's folder stays as it is.
func (s *Service) CancelLogin(ctx context.Context, operationID string) error {
	s.mu.Lock()
	op := s.logins[operationID]
	s.mu.Unlock()
	if op == nil || !s.claimLogin(op) {
		return ports.ErrAgentAccountLoginUnknown
	}
	// A saved account's folder stays, but its background sign-in still stops:
	// left running, it holds the harness's sign-in and a late approval would
	// still write into the folder. endLogin stops a new folder's itself.
	if op.account != nil {
		s.stopUILogin(ctx, op)
	}
	s.endLogin(ctx, op, op.account == nil)
	return nil
}

// stopUILogin cancels op's sign-in running in the background, if any.
func (s *Service) stopUILogin(ctx context.Context, op *login) {
	s.mu.Lock()
	ui := s.uiLogin
	s.mu.Unlock()
	if op.authOp != "" && ui != nil {
		_ = ui.CancelAccountLogin(context.WithoutCancel(ctx), harnessOf(op.provider), op.authOp)
	}
}

// endLogin closes a sign-in. discard signs its folder out, so a refused login's
// token does not outlive the attempt, and removes the folder unless it belongs
// to a saved account.
func (s *Service) endLogin(ctx context.Context, op *login, discard bool) {
	s.mu.Lock()
	delete(s.logins, op.id)
	s.mu.Unlock()
	s.mu.Lock()
	terminals := s.terminals
	s.mu.Unlock()
	if op.terminal != "" && terminals != nil {
		_ = terminals.CloseShellTerminal(context.WithoutCancel(ctx), op.terminal)
	}
	// A sign-in still running in the background stops with its folder.
	if discard {
		s.stopUILogin(ctx, op)
	}
	if discard {
		// A refused duplicate is signed in; signing out first keeps its token
		// from outliving the folder in the Keychain.
		logoutCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
		defer cancel()
		if err := s.providers[op.provider].Logout(logoutCtx, op.home); err != nil {
			s.log.Debug("sign out refused account folder", "provider", op.provider, "error", err)
		}
		if op.account == nil {
			s.removeFolder(op.home)
		}
	}
}

// removeFolder deletes an account folder AO made. Links inside it are removed,
// never followed, so the computer's own history is untouched.
func (s *Service) removeFolder(home string) {
	// The root may now be reached through another spelling (a symlinked data
	// directory) than when the account was made; compare where both resolve.
	root, home2 := s.root, home
	if r, err := filepath.EvalSymlinks(root); err == nil {
		root = r
	}
	if h, err := filepath.EvalSymlinks(home); err == nil {
		home2 = h
	}
	rel, err := filepath.Rel(root, home2)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return
	}
	_ = os.RemoveAll(home)
}

func (s *Service) removeIsolatedFolder(home string) {
	s.mu.Lock()
	historyRoot := s.claudeHistoryRoot
	s.mu.Unlock()
	if historyRoot == "" || strings.TrimSpace(home) == "" {
		return
	}
	base := filepath.Base(filepath.Clean(home))
	if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
		return
	}
	accountsRoot := filepath.Join(historyRoot, "accounts")
	iso := filepath.Join(accountsRoot, base)
	if _, err := os.Lstat(iso); err != nil {
		return
	}
	resolvedHistory, err := filepath.EvalSymlinks(historyRoot)
	if err != nil {
		return
	}
	resolvedAccounts, err := filepath.EvalSymlinks(accountsRoot)
	if err != nil {
		return
	}
	if rel, err := filepath.Rel(resolvedHistory, resolvedAccounts); err != nil || rel != "accounts" {
		return
	}
	_ = os.RemoveAll(filepath.Join(resolvedAccounts, base))
}

// Remove signs an account out through its CLI and deletes its folder. Sessions
// on it start on the provider's default at their next launch.
func (s *Service) Remove(ctx context.Context, accountID string) error {
	account, err := s.find(ctx, accountID)
	if err != nil {
		return err
	}
	if account.Device() {
		return ports.ErrAgentAccountDeviceFixed
	}
	// From here no launch resolves to the account; then its agents stop, so
	// none runs on a login AO deletes. An agent that cannot be stopped keeps the
	// account, usable again.
	s.mu.Lock()
	s.removing[accountID] = true
	s.bumpDefaultRevision()
	stop := s.stopAgents
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.removing, accountID)
		s.bumpDefaultRevision()
		s.mu.Unlock()
	}()
	if stop != nil {
		if err := stop(ctx, accountID); err != nil {
			return errors.Errorf("%w: %w", ports.ErrAgentAccountInUse, err)
		}
	}
	// A key change under way finishes first; any later one sees the removal.
	s.keyMu.Lock()
	defer s.keyMu.Unlock()
	// An API key account has no sign-in; removing its folder removes its key.
	if !account.APIKey() {
		if err := s.providers[account.Provider].Logout(ctx, account.Home); err != nil {
			s.log.Warn("sign out removed account", "account", accountID, "error", err)
		}
	}
	s.historyMu.Lock()
	if err := s.store.DeleteAgentAccount(ctx, accountID); err != nil {
		s.historyMu.Unlock()
		return err
	}
	s.mu.Lock()
	if s.removed == nil {
		s.removed = make(map[string]bool)
	}
	s.removed[accountID] = true
	s.cancelRefreshLocked(accountID)
	delete(s.readings, accountID)
	delete(s.setupTokenReplaced, accountID)
	delete(s.lastOrg, accountID)
	s.mu.Unlock()
	s.historyMu.Unlock()
	s.removeFolder(account.Home)
	if account.Provider == domain.AgentAccountProviderClaude {
		s.removeIsolatedFolder(account.Home)
	}
	s.notifyDefaultChanged(account.Provider)
	return nil
}

// ConsumeResetCredit spends one Codex usage-limit reset of the account.
func (s *Service) ConsumeResetCredit(ctx context.Context, accountID, idempotencyKey string) (domain.CodexResetCreditOutcome, error) {
	account, err := s.find(ctx, accountID)
	if err != nil {
		return "", err
	}
	crediter, ok := s.providers[account.Provider].(resetCrediter)
	if !ok {
		return "", ports.ErrAgentAccountProviderMismatch
	}
	outcome, err := crediter.ConsumeResetCredit(ctx, account.Home, idempotencyKey)
	if err == nil {
		s.read(ctx, account)
	}
	return outcome, err
}

// BindSession pins a session to accountID for its harness's provider, or to the
// provider's default when accountID is empty. Other harnesses have no accounts.
func (s *Service) BindSession(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) error {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		if accountID != "" {
			return ports.ErrAgentAccountProviderMismatch
		}
		return nil
	}
	if accountID == "" {
		// A default known to be signed out would start the task signed out, or as
		// someone else: it starts on another signed-in account instead, and is
		// refused only when there is none.
		account, unusable, err := s.newSessionAccountChecked(ctx, p)
		if unusable != nil {
			s.reportDefaultUnusable(ctx, p, unusable, err == nil)
		}
		if err != nil {
			return err
		}
		if existing, bound, getErr := s.store.GetSessionAgentAccount(ctx, id, p); getErr == nil && bound && existing == account.ID {
			return nil
		}
		if err := s.prepare(s.providers[p], account.Home); err != nil {
			return err
		}
		return s.store.BindSessionAgentAccount(ctx, id, p, account.ID, s.now())
	}
	account, err := s.pick(ctx, harness, accountID)
	if err != nil {
		return err
	}
	if existing, bound, getErr := s.store.GetSessionAgentAccount(ctx, id, p); getErr == nil && bound && existing == account.ID {
		return nil
	}
	return s.store.BindSessionAgentAccount(ctx, id, p, account.ID, s.now())
}

// CommitSession records that the session now uses accountID, once its agent
// already runs there. The account was validated before the move; probing its
// CLI again here could only turn a live agent into a rollback.
func (s *Service) CommitSession(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) error {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return ports.ErrAgentAccountProviderMismatch
	}
	account, err := s.find(ctx, accountID)
	if err != nil {
		return err
	}
	if account.Provider != p {
		return ports.ErrAgentAccountProviderMismatch
	}
	return s.store.BindSessionAgentAccount(ctx, id, p, account.ID, s.now())
}

// ValidateAccount checks that accountID can run harness now.
func (s *Service) ValidateAccount(ctx context.Context, harness domain.AgentHarness, accountID string) error {
	_, err := s.pick(ctx, harness, accountID)
	return err
}

// pick resolves an account chosen for harness. It must be of the harness's
// provider and signed in as itself, or the agent would start signed out or as
// someone else.
func (s *Service) pick(ctx context.Context, harness domain.AgentHarness, accountID string) (domain.AgentAccount, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return domain.AgentAccount{}, ports.ErrAgentAccountProviderMismatch
	}
	account, err := s.find(ctx, accountID)
	if err != nil {
		return domain.AgentAccount{}, err
	}
	if s.beingRemoved(account.ID) {
		return domain.AgentAccount{}, ports.ErrAgentAccountUnknown
	}
	if account.Provider != p {
		return domain.AgentAccount{}, ports.ErrAgentAccountProviderMismatch
	}
	if p == domain.AgentAccountProviderOpencode && account.Device() {
		if err := s.prepare(s.providers[p], account.Home); err != nil {
			return domain.AgentAccount{}, err
		}
		return account, nil
	}
	s.mu.Lock()
	r := s.readings[account.ID]
	s.mu.Unlock()
	// A failed reading may be transient (a timeout under load); read again
	// rather than refuse the account on it for the rest of the cache window.
	if r == nil || r.identityErr != "" || s.now().Sub(r.at) > freshFor {
		s.read(ctx, account)
		s.mu.Lock()
		r = s.readings[account.ID]
		s.mu.Unlock()
	}
	if !usable(account, r) {
		return domain.AgentAccount{}, ports.ErrAgentAccountSignedOut
	}
	if err := s.prepare(s.providers[p], account.Home); err != nil {
		return domain.AgentAccount{}, err
	}
	return account, nil
}

// prepare sets up an account folder for a launch. A folder that cannot link
// to the computer's history is refused: a session there would keep history of
// its own, and a move could not resume it. Other trouble is only logged.
func (s *Service) prepare(provider ports.AgentAccountProviderCLI, home string) error {
	if home == "" {
		return nil
	}
	err := provider.Prepare(home)
	if errors.Is(err, ports.ErrAgentAccountUnshared) {
		return err
	}
	if err != nil {
		s.log.Warn("prepare account folder", "home", home, "error", err)
	}
	return nil
}

// SessionAccountID is the account a session uses for harness's provider, or
// "" when the harness has no accounts.
func (s *Service) SessionAccountID(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) (string, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return "", nil
	}
	account, _, err := s.SessionAccount(ctx, id, p)
	return account.ID, err
}

// SessionLimits reads only the session's pinned account. A refresh bypasses the
// display cache; a binding or identity change never falls back to the default.
func (s *Service) SessionLimits(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, refresh bool) (string, domain.AgentAccountLimits, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return "", domain.AgentAccountLimits{}, ports.ErrAgentAccountProviderMismatch
	}
	account, err := s.boundAccount(ctx, id, p)
	if err != nil {
		return "", domain.AgentAccountLimits{}, err
	}
	if account.PerToken() {
		return account.ID, domain.AgentAccountLimits{}, ports.ErrAgentAccountNoLimits
	}
	s.mu.Lock()
	r := s.readings[account.ID]
	due := s.needsReadingLocked(account.ID, refresh)
	s.mu.Unlock()
	if due {
		r = s.read(ctx, account)
	}
	if err := ctx.Err(); err != nil {
		return account.ID, domain.AgentAccountLimits{}, err
	}
	current, err := s.boundAccount(ctx, id, p)
	if err != nil {
		return account.ID, domain.AgentAccountLimits{}, err
	}
	if current.ID != account.ID || current.Home != account.Home || !strings.EqualFold(current.Email, account.Email) {
		return account.ID, domain.AgentAccountLimits{}, ports.ErrAgentAccountChanged
	}
	s.mu.Lock()
	superseded := s.setupTokenSupersededLocked(account, r)
	s.mu.Unlock()
	if superseded || (r != nil && r.mismatch) {
		return account.ID, domain.AgentAccountLimits{}, ports.ErrAgentAccountChanged
	}
	if r == nil {
		return account.ID, domain.AgentAccountLimits{}, errors.New("account limits are unavailable")
	}
	if r.limitsConflict != nil {
		if !r.identity.SignedIn || (current.Email != "" && !strings.EqualFold(current.Email, r.identity.Email)) {
			return account.ID, domain.AgentAccountLimits{}, ports.ErrAgentAccountChanged
		}
		return account.ID, domain.AgentAccountLimits{}, r.limitsConflict
	}
	if r.identityErr != "" {
		return account.ID, domain.AgentAccountLimits{}, errors.Errorf("read account identity: %s", r.identityErr)
	}
	if !r.identity.SignedIn {
		return account.ID, domain.AgentAccountLimits{}, ports.ErrAgentAccountSignedOut
	}
	if r.limitsErr != "" {
		return account.ID, domain.AgentAccountLimits{}, errors.Errorf("read account limits: %s", r.limitsErr)
	}
	if r.limits == nil {
		return account.ID, domain.AgentAccountLimits{}, errors.New("account limits are unavailable")
	}
	return account.ID, *r.limits, nil
}

// HandoffTarget picks the account with the most verified room for a
// usage-limited session, or "" when none has room. Per-token accounts have no
// usage limits: a session never moves to one, nor away from one.
func (s *Service) HandoffTarget(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, model string) (string, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	if !ok || s.providers[p] == nil {
		return "", ports.ErrAgentAccountProviderMismatch
	}
	current, err := s.boundAccount(ctx, id, p)
	if err != nil {
		return "", err
	}
	if current.PerToken() {
		s.log.Info("account handoff: session is on an API key account", "session", id)
		return "", nil
	}
	accounts, err := s.accounts(ctx)
	if err != nil {
		return "", err
	}
	readings := make([]*reading, len(accounts))
	headroom := make([]float64, len(accounts))
	var currentReading *reading
	var wg sync.WaitGroup
	hasCandidate := false
	for i, account := range accounts {
		if account.Provider != p || account.ID == current.ID || account.Device() || account.PerToken() || s.beingRemoved(account.ID) {
			continue
		}
		hasCandidate = true
		wg.Go(func() {
			if r := s.read(ctx, account); r != nil && r.identityErr == "" && r.identity.SignedIn && r.limitsErr == "" && r.limits != nil {
				readings[i] = r
				headroom[i], _ = r.limits.HandoffHeadroom(p, model)
			}
		})
	}
	if hasCandidate {
		wg.Go(func() {
			currentReading = s.read(ctx, current)
		})
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if after, err := s.boundAccount(ctx, id, p); err != nil {
		return "", err
	} else if after.ID != current.ID {
		return "", ports.ErrAgentAccountChanged
	}
	currentEmail, currentOrg := s.accountIdentity(current, currentReading)
	best := -1
	for i, room := range headroom {
		if room <= 0 {
			continue
		}
		candidateEmail, candidateOrg := s.accountIdentity(accounts[i], readings[i])
		if sameAccountLogin(currentEmail, currentOrg, candidateEmail, candidateOrg) {
			continue
		}
		if best < 0 || room > headroom[best] {
			best = i
		}
	}
	if best < 0 {
		s.log.Info("account handoff: no target", "session", id, "model", model)
		return "", nil
	}
	s.log.Info("account handoff: target", "session", id, "model", model, "target", accounts[best].ID)
	return accounts[best].ID, nil
}

func (s *Service) accountIdentity(account domain.AgentAccount, r *reading) (email, orgID string) {
	email = account.Email
	s.mu.Lock()
	orgID = s.lastOrg[account.ID].id
	cached := s.readings[account.ID]
	s.mu.Unlock()
	if cached != nil && cached.identity.SignedIn {
		if email == "" {
			email = cached.identity.Email
		}
		if orgID == "" {
			orgID = cached.identity.OrgID
		}
	}
	if r != nil && r.identity.SignedIn {
		if r.identity.Email != "" {
			email = r.identity.Email
		}
		if r.identity.OrgID != "" {
			orgID = r.identity.OrgID
		}
	}
	return email, orgID
}

func (s *Service) boundAccount(ctx context.Context, id domain.SessionID, p domain.AgentAccountProvider) (domain.AgentAccount, error) {
	accountID, bound, err := s.store.GetSessionAgentAccount(ctx, id, p)
	if err != nil {
		return domain.AgentAccount{}, err
	}
	if !bound || s.beingRemoved(accountID) {
		return domain.AgentAccount{}, ports.ErrAgentAccountChanged
	}
	account, err := s.find(ctx, accountID)
	if errors.Is(err, ports.ErrAgentAccountUnknown) || (err == nil && account.Provider != p) {
		return domain.AgentAccount{}, ports.ErrAgentAccountChanged
	}
	return account, err
}

// SessionAccount is the account a session uses for the provider now: its
// binding, or the provider's default when it has none or its account is gone.
func (s *Service) SessionAccount(ctx context.Context, id domain.SessionID, p domain.AgentAccountProvider) (domain.AgentAccount, bool, error) {
	return s.sessionAccount(ctx, id, p, false)
}

func (s *Service) sessionAccount(ctx context.Context, id domain.SessionID, p domain.AgentAccountProvider, strict bool) (domain.AgentAccount, bool, error) {
	accountID, bound, err := s.store.GetSessionAgentAccount(ctx, id, p)
	if err != nil {
		return domain.AgentAccount{}, false, err
	}
	if bound {
		if account, err := s.find(ctx, accountID); err == nil {
			return account, true, nil
		} else if strict && !errors.Is(err, ports.ErrAgentAccountUnknown) {
			return domain.AgentAccount{}, false, err
		}
	}
	def, err := s.defaultID(ctx, p)
	if err != nil {
		return domain.AgentAccount{}, false, err
	}
	account, err := s.find(ctx, def)
	return account, false, err
}

// SessionAccounts is the account a session uses for each provider.
func (s *Service) SessionAccounts(ctx context.Context, id domain.SessionID) (map[domain.AgentAccountProvider]string, error) {
	out := map[domain.AgentAccountProvider]string{}
	for _, p := range domain.AgentAccountProviders {
		if s.providers[p] == nil {
			continue
		}
		account, _, err := s.SessionAccount(ctx, id, p)
		if err != nil {
			return nil, err
		}
		out[p] = account.ID
	}
	return out, nil
}

// ReviewerLaunchEnv returns the launch environment for a worker's reviewer
// under the session's bound account.
func (s *Service) ReviewerLaunchEnv(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) (map[string]string, error) {
	return s.ReviewerLaunchEnvForHistory(ctx, id, harness, "")
}

// ReviewerLaunchEnvForHistory returns the reviewer launch environment using
// historyDir for saved Claude accounts when non-empty.
func (s *Service) ReviewerLaunchEnvForHistory(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, historyDir string) (map[string]string, error) {
	p, ok := domain.AgentAccountProviderFor(harness)
	provider := s.providers[p]
	if !ok || provider == nil {
		return nil, nil
	}
	account, _, err := s.sessionAccount(ctx, id, p, true)
	if err != nil {
		return nil, err
	}
	if account.Device() {
		if p == domain.AgentAccountProviderClaude && historyDir != "" {
			return nil, errors.Errorf("%w: %w", ports.ErrAgentAccountUnshared, ports.ErrAgentAccountSavedRequired)
		}
		return nil, nil
	}
	if s.beingRemoved(account.ID) || account.Provider != p {
		return nil, ports.ErrAgentAccountChanged
	}
	history := ""
	if p == domain.AgentAccountProviderClaude {
		history = historyDir
	}
	accountEnv, err := s.accountLaunchEnvForHistory(provider, account, history)
	if prepErr := s.prepareForHistory(provider, account.Home, history, account.APIKey()); prepErr != nil {
		return nil, prepErr
	}
	return accountEnv, err
}

// SessionLaunchEnv is the environment that runs each provider's CLI under the
// session's account. A session with no account for a provider yet is bound to
// that provider's default here, so a later default change does not move it.
func (s *Service) SessionLaunchEnv(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) (map[string]string, error) {
	return s.launchEnv(ctx, id, harness, domain.AgentAccount{}, "")
}

// SessionLaunchEnvForHistory is SessionLaunchEnv using historyDir for saved
// Claude accounts when non-empty.
func (s *Service) SessionLaunchEnvForHistory(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, historyDir string) (map[string]string, error) {
	return s.launchEnv(ctx, id, harness, domain.AgentAccount{}, historyDir)
}

// SessionLaunchEnvWith is SessionLaunchEnv with accountID in place of the
// session's account for its provider, for starting an agent on an account the
// session moves to. The session's binding is not changed.
func (s *Service) SessionLaunchEnvWith(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) (map[string]string, error) {
	return s.SessionLaunchEnvWithForHistory(ctx, id, harness, accountID, "")
}

// SessionLaunchEnvWithForHistory is SessionLaunchEnvWith using historyDir for
// saved Claude accounts when non-empty.
func (s *Service) SessionLaunchEnvWithForHistory(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID, historyDir string) (map[string]string, error) {
	account, err := s.find(ctx, accountID)
	if err != nil {
		return nil, err
	}
	if s.beingRemoved(account.ID) {
		return nil, ports.ErrAgentAccountUnknown
	}
	return s.launchEnv(ctx, id, harness, account, historyDir)
}

// IsSavedClaudeAccount reports whether id is bound to a saved Claude account
// rather than the computer's own login.
func (s *Service) IsSavedClaudeAccount(ctx context.Context, id domain.SessionID) (bool, error) {
	account, _, err := s.SessionAccount(ctx, id, domain.AgentAccountProviderClaude)
	if err != nil {
		return false, err
	}
	return !account.Device(), nil
}

// PrepareClaudeHistory prepares the isolated history folder for id's saved
// Claude account when historyDir is non-empty.
func (s *Service) PrepareClaudeHistory(ctx context.Context, id domain.SessionID, historyDir string) error {
	provider := s.providers[domain.AgentAccountProviderClaude]
	if provider == nil || strings.TrimSpace(historyDir) == "" {
		return nil
	}
	account, _, err := s.SessionAccount(ctx, id, domain.AgentAccountProviderClaude)
	if err != nil || account.Device() {
		return err
	}
	return s.prepareForHistory(provider, account.Home, historyDir, account.APIKey())
}

func (s *Service) prepareForHistory(provider ports.AgentAccountProviderCLI, home, historyDir string, requireIsolatedConfig bool) error {
	if home == "" {
		return nil
	}
	if historyDir != "" {
		if isolator, ok := provider.(ports.AgentAccountHistoryIsolator); ok {
			err := isolator.PrepareIsolated(home, historyDir)
			if errors.Is(err, ports.ErrAgentAccountUnshared) {
				return err
			}
			if err != nil {
				if requireIsolatedConfig {
					return errors.Errorf("%w: %w", ports.ErrAgentAccountUnshared, err)
				}
				s.log.Warn("prepare isolated account folder", "home", home, "historyDir", historyDir, "error", err)
			}
			return nil
		}
	}
	return s.prepare(provider, home)
}

func (s *Service) launchEnv(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, override domain.AgentAccount, historyDir string) (map[string]string, error) {
	env := map[string]string{}
	var errs []error
	for _, p := range domain.AgentAccountProviders {
		provider := s.providers[p]
		if provider == nil || !servesHarness(provider, p, harness) {
			continue
		}
		account := override
		if override.Provider != p {
			var bound bool
			var err error
			account, bound, err = s.SessionAccount(ctx, id, p)
			if err == nil && bound && s.beingRemoved(account.ID) {
				// Its account is going away: start on the default, and say so.
				var def string
				if def, err = s.defaultID(ctx, p); err == nil {
					account, err = s.find(ctx, def)
					bound = false
				}
			}
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if p == domain.AgentAccountProviderClaude && historyDir != "" && account.Device() {
				errs = append(errs, errors.Errorf("%w: %w", ports.ErrAgentAccountUnshared, ports.ErrAgentAccountSavedRequired))
				continue
			}
			if !bound {
				if err := s.store.BindSessionAgentAccount(ctx, id, p, account.ID, s.now()); err != nil {
					errs = append(errs, err)
				}
			}
		}
		if account.Device() {
			if p == domain.AgentAccountProviderClaude && historyDir != "" {
				errs = append(errs, errors.Errorf("%w: %w", ports.ErrAgentAccountUnshared, ports.ErrAgentAccountSavedRequired))
			}
			continue
		}
		// ponytail: a later link failure is only logged here, as this path cannot
		// refuse the launch; binding and moves already refused it.
		history := ""
		if p == domain.AgentAccountProviderClaude {
			history = historyDir
		}
		accountEnv, err := s.accountLaunchEnvForHistory(provider, account, history)
		if err != nil {
			errs = append(errs, err)
		}
		if err := s.prepareForHistory(provider, account.Home, history, account.APIKey()); err != nil {
			errs = append(errs, err)
		}
		for key, value := range accountEnv {
			env[key] = value
		}
	}
	return env, errors.Join(errs...)
}

// AccountUsage is one account's model usage in AO over a period.
type AccountUsage struct {
	AccountID    string
	Days         []DayUsage
	Models       []ModelUsage
	InputTokens  int64
	OutputTokens int64
	CostNanos    int64
}

// DayUsage is one UTC day of an account's usage.
type DayUsage struct {
	Day       string
	Tokens    int64
	CostNanos int64
}

// ModelUsage is one model's share of an account's usage.
type ModelUsage struct {
	Model     string
	Tokens    int64
	CostNanos int64
}

// Usage sums each account's usage in AO sessions over the last days, from AO's
// own reading of the session logs.
func (s *Service) Usage(ctx context.Context, days int) ([]AccountUsage, error) {
	if days <= 0 || days > 90 {
		days = 30
	}
	since := s.now().AddDate(0, 0, -days+1).Truncate(24 * time.Hour)
	rows, err := s.store.AgentAccountUsageSince(ctx, since)
	if err != nil {
		return nil, err
	}
	byAccount := map[string]*AccountUsage{}
	dayIndex := map[string]map[string]int{}
	modelIndex := map[string]map[string]int{}
	for _, row := range rows {
		u := byAccount[row.AccountID]
		if u == nil {
			u = &AccountUsage{AccountID: row.AccountID}
			byAccount[row.AccountID] = u
			dayIndex[row.AccountID], modelIndex[row.AccountID] = map[string]int{}, map[string]int{}
		}
		tokens := row.InputTokens + row.OutputTokens
		u.InputTokens += row.InputTokens
		u.OutputTokens += row.OutputTokens
		u.CostNanos += row.CostNanos
		if i, ok := dayIndex[row.AccountID][row.Day]; ok {
			u.Days[i].Tokens += tokens
			u.Days[i].CostNanos += row.CostNanos
		} else {
			dayIndex[row.AccountID][row.Day] = len(u.Days)
			u.Days = append(u.Days, DayUsage{Day: row.Day, Tokens: tokens, CostNanos: row.CostNanos})
		}
		if i, ok := modelIndex[row.AccountID][row.Model]; ok {
			u.Models[i].Tokens += tokens
			u.Models[i].CostNanos += row.CostNanos
		} else {
			modelIndex[row.AccountID][row.Model] = len(u.Models)
			u.Models = append(u.Models, ModelUsage{Model: row.Model, Tokens: tokens, CostNanos: row.CostNanos})
		}
	}
	out := make([]AccountUsage, 0, len(byAccount))
	for _, u := range byAccount {
		sort.Slice(u.Models, func(i, j int) bool { return u.Models[i].Tokens > u.Models[j].Tokens })
		out = append(out, *u)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].AccountID < out[j].AccountID })
	return out, nil
}
