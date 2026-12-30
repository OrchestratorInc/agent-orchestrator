package store

import (
	"context"
	"database/sql"
	"fmt"
	"iter"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

var _ ports.AgentAccountStore = (*Store)(nil)

// ListAgentAccounts returns the saved accounts; the device accounts are implicit.
func (s *Store) ListAgentAccounts(ctx context.Context) ([]domain.AgentAccount, error) {
	rows, err := s.qr.ListAgentAccounts(ctx)
	if err != nil {
		return nil, errors.Errorf("list agent accounts: %w", err)
	}
	out := make([]domain.AgentAccount, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.AgentAccount{
			ID: row.ID, Provider: domain.AgentAccountProvider(row.Provider), Home: row.Home,
			Email: row.Email, Plan: row.Plan, Kind: domain.AgentAccountKind(row.Kind), Name: row.Name, KeyHint: row.KeyHint,
			Color: row.Color.String, CreatedAt: row.CreatedAt,
		})
	}
	return out, nil
}

// CreateAgentAccount saves a signed-in account folder, or an API key account.
func (s *Store) CreateAgentAccount(ctx context.Context, a domain.AgentAccount) error {
	kind := a.Kind
	if kind == "" {
		kind = domain.AgentAccountKindSubscription
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.CreateAgentAccount(ctx, gen.CreateAgentAccountParams{
		ID: a.ID, Provider: string(a.Provider), Home: a.Home, Email: a.Email, Plan: a.Plan,
		Kind: string(kind), Name: a.Name, KeyHint: a.KeyHint, Color: nullColor(a.Color), CreatedAt: a.CreatedAt.UTC(),
	}); err != nil {
		return errors.Errorf("create agent account %s: %w", a.ID, err)
	}
	return nil
}

func nullColor(color string) sql.NullString {
	return sql.NullString{String: color, Valid: color != ""}
}

// UpdateAgentAccountIdentity sets an account's name and color; an empty color
// stores NULL.
func (s *Store) UpdateAgentAccountIdentity(ctx context.Context, id, name, color string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateAgentAccountIdentity(ctx, gen.UpdateAgentAccountIdentityParams{Name: name, Color: nullColor(color), ID: id})
	if err != nil {
		return errors.Errorf("update agent account %s identity: %w", id, err)
	}
	if n == 0 {
		return ports.ErrAgentAccountUnknown
	}
	return nil
}

// ListDeviceAgentAccountIdentities returns the saved name and color of each
// "This computer" account, by account id.
func (s *Store) ListDeviceAgentAccountIdentities(ctx context.Context) (map[string]domain.AgentAccountLabel, error) {
	rows, err := s.qr.ListDeviceAgentAccountIdentities(ctx)
	if err != nil {
		return nil, errors.Errorf("list device agent account identities: %w", err)
	}
	out := make(map[string]domain.AgentAccountLabel, len(rows))
	for _, row := range rows {
		out[row.AccountID] = domain.AgentAccountLabel{Name: row.Name, Color: row.Color.String}
	}
	return out, nil
}

// SetDeviceAgentAccountIdentity saves a "This computer" account's name and
// color; an empty color stores NULL.
func (s *Store) SetDeviceAgentAccountIdentity(ctx context.Context, id, name, color string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetDeviceAgentAccountIdentity(ctx, gen.SetDeviceAgentAccountIdentityParams{AccountID: id, Name: name, Color: nullColor(color)}); err != nil {
		return errors.Errorf("set device agent account %s identity: %w", id, err)
	}
	return nil
}

// UpdateAgentAccountKeyHint records the last characters of an API key.
func (s *Store) UpdateAgentAccountKeyHint(ctx context.Context, id, hint string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateAgentAccountKeyHint(ctx, gen.UpdateAgentAccountKeyHintParams{KeyHint: hint, ID: id})
	if err != nil {
		return errors.Errorf("update agent account %s key hint: %w", id, err)
	}
	if n == 0 {
		return ports.ErrAgentAccountUnknown
	}
	return nil
}

// DeleteAgentAccount removes an account and any default that named it. Session
// bindings stay for usage history; a session bound to a removed account falls
// back to the provider's default at its next launch.
func (s *Store) DeleteAgentAccount(ctx context.Context, id string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "delete agent account", func(q *gen.Queries) error {
		if err := q.DeleteAgentAccountDefaultFor(ctx, id); err != nil {
			return err
		}
		if err := q.CancelRemovedAccountRuns(ctx, gen.CancelRemovedAccountRunsParams{AccountID: id, Now: sql.NullTime{Time: time.Now().UTC(), Valid: true}}); err != nil {
			return err
		}
		return q.DeleteAgentAccount(ctx, id)
	})
}

// GetAgentAccountDefault returns the account new sessions of the provider use.
func (s *Store) GetAgentAccountDefault(ctx context.Context, p domain.AgentAccountProvider) (string, bool, error) {
	id, err := s.qr.GetAgentAccountDefault(ctx, string(p))
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errors.Errorf("read %s account default: %w", p, err)
	}
	return id, true, nil
}

// SetAgentAccountDefault makes accountID the provider's account for new sessions.
func (s *Store) SetAgentAccountDefault(ctx context.Context, p domain.AgentAccountProvider, accountID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetAgentAccountDefault(ctx, gen.SetAgentAccountDefaultParams{Provider: string(p), AccountID: accountID}); err != nil {
		return errors.Errorf("set %s account default: %w", p, err)
	}
	return nil
}

// BindSessionAgentAccount records the account a session uses from at on.
func (s *Store) BindSessionAgentAccount(ctx context.Context, id domain.SessionID, p domain.AgentAccountProvider, accountID string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, fmt.Sprintf("bind session %s to %s account", id, p), func(q *gen.Queries) error {
		binding := gen.GetSessionAgentAccountParams{SessionID: string(id), Provider: string(p)}
		previous, previousErr := q.GetSessionAgentAccount(ctx, binding)
		if previousErr != nil && !errors.Is(previousErr, sql.ErrNoRows) {
			return previousErr
		}
		if err := q.BindSessionAgentAccount(ctx, gen.BindSessionAgentAccountParams{
			SessionID: string(id), Provider: string(p), AccountID: accountID, BoundAt: at.UTC(),
		}); err != nil {
			return err
		}
		if errors.Is(previousErr, sql.ErrNoRows) {
			return nil
		}
		current, err := q.GetSessionAgentAccount(ctx, binding)
		if err != nil {
			return err
		}
		if current == previous {
			return nil
		}
		harness, ok := domain.AgentHarnessFor(p)
		if !ok {
			return nil
		}
		return q.CancelSessionTurnAutoResume(ctx, gen.CancelSessionTurnAutoResumeParams{
			SessionID: id, Harness: harness,
		})
	})
}

// RunningAgentAccounts returns the accounts that sessions with a live agent run on.
func (s *Store) RunningAgentAccounts(ctx context.Context) (map[string]bool, error) {
	running := make(map[string]bool)
	for p, harness := range accountProviderHarnesses() {
		ids, err := s.qr.RunningAgentAccounts(ctx, gen.RunningAgentAccountsParams{
			Provider: string(p), Harness: harness, DeviceID: domain.DeviceAgentAccountID(p),
		})
		if err != nil {
			return nil, errors.Errorf("read running %s accounts: %w", p, err)
		}
		for _, id := range ids {
			running[id] = true
		}
	}
	return running, nil
}

// GetSessionAgentAccount returns the account the session uses now for the provider.
func (s *Store) GetSessionAgentAccount(ctx context.Context, id domain.SessionID, p domain.AgentAccountProvider) (string, bool, error) {
	accountID, err := s.qr.GetSessionAgentAccount(ctx, gen.GetSessionAgentAccountParams{SessionID: string(id), Provider: string(p)})
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errors.Errorf("read session %s %s account: %w", id, p, err)
	}
	return accountID, true, nil
}

// AgentAccountUsageSince sums model usage per account, UTC day and model,
// including the spend of sessions deleted since. Callers pass the start of a
// UTC day, so the deleted sessions' day totals line up with the live events.
// An account, day and model may appear twice (live and deleted); callers sum.
func (s *Store) AgentAccountUsageSince(ctx context.Context, since time.Time) ([]domain.AgentAccountUsage, error) {
	since = since.UTC()
	var rows []gen.AgentAccountUsageSinceRow
	for p, harness := range accountProviderHarnesses() {
		providerRows, err := s.qr.AgentAccountUsageSince(ctx, gen.AgentAccountUsageSinceParams{
			Provider: string(p), Harness: harness, Since: sql.NullTime{Time: since, Valid: true},
		})
		if err != nil {
			return nil, errors.Errorf("read %s account usage: %w", p, err)
		}
		rows = append(rows, providerRows...)
	}
	deleted, err := s.qr.DeletedSessionAccountUsageSince(ctx, since.Format(time.DateOnly))
	if err != nil {
		return nil, errors.Errorf("read deleted sessions' agent account usage: %w", err)
	}
	out := make([]domain.AgentAccountUsage, 0, len(rows)+len(deleted))
	for _, row := range rows {
		out = append(out, domain.AgentAccountUsage{
			AccountID: row.AccountID, Day: row.Day, Model: row.ModelID,
			InputTokens: row.InputTokens, CachedInputTokens: row.CachedInputTokens, OutputTokens: row.OutputTokens,
			CostNanos: row.EstimatedCostNanos,
		})
	}
	for _, row := range deleted {
		out = append(out, domain.AgentAccountUsage{
			AccountID: row.AccountID, Day: row.Day, Model: row.ModelID,
			InputTokens: row.InputTokens, CachedInputTokens: row.CachedInputTokens, OutputTokens: row.OutputTokens,
			CostNanos: row.EstimatedCostNanos,
		})
	}
	return out, nil
}

// foldDeletedSessionAccountUsage adds a session's usage, attributed to its
// accounts exactly as AgentAccountUsageSince does, to the deleted-session
// totals. It runs inside the delete's transaction, before the session row (and
// with it the usage events and account bindings) cascades away.
func foldDeletedSessionAccountUsage(ctx context.Context, q *gen.Queries, id domain.SessionID) error {
	for p, harness := range accountProviderHarnesses() {
		rows, err := q.SessionAgentAccountUsageSince(ctx, gen.SessionAgentAccountUsageSinceParams{
			Provider: string(p), Harness: harness, SessionID: id, Since: sql.NullTime{Time: time.Time{}, Valid: true},
		})
		if err != nil {
			return err
		}
		for _, row := range rows {
			if err := q.AddDeletedSessionAccountUsage(ctx, gen.AddDeletedSessionAccountUsageParams(row)); err != nil {
				return err
			}
		}
	}
	return nil
}

// accountProviderHarnesses yields each account provider with the harness it
// signs in. The account queries take the pair as arguments, so this mapping
// is the only one.
func accountProviderHarnesses() iter.Seq2[domain.AgentAccountProvider, domain.AgentHarness] {
	return func(yield func(domain.AgentAccountProvider, domain.AgentHarness) bool) {
		for _, p := range domain.AgentAccountProviders {
			for _, harness := range domain.AgentAccountProviderHarnesses(p) {
				if !yield(p, harness) {
					return
				}
			}
		}
	}
}

// sessionAgentAccountChangedSince reports whether the session's account for
// its harness's provider changed after requestedAt. Only the provider of the
// session's own harness can match.
func sessionAgentAccountChangedSince(ctx context.Context, q *gen.Queries, id domain.SessionID, requestedAt time.Time) (bool, error) {
	for p, harness := range accountProviderHarnesses() {
		changed, err := q.SessionAgentAccountChangedSince(ctx, gen.SessionAgentAccountChangedSinceParams{
			SessionID: id, Provider: string(p), Harness: harness, RequestedAt: requestedAt,
		})
		if err != nil || changed {
			return changed, err
		}
	}
	return false, nil
}

func (s *Store) StartClaudeLoginMigration(ctx context.Context, version string, accounts []string) (map[string]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	pending := make(map[string]string)
	err := s.inTx(ctx, "record retired Claude logins", func(q *gen.Queries) error {
		for _, id := range accounts {
			if err := q.RecordRetiredClaudeLogin(ctx, id); err != nil {
				return err
			}
		}
		if err := q.StartClaudeLoginMigration(ctx, version); err != nil {
			return err
		}
		rows, err := q.RetiredClaudeLogins(ctx)
		if err != nil {
			return err
		}
		for _, row := range rows {
			pending[row.AccountID] = row.FirstVersion
		}
		return nil
	})
	return pending, err
}

func (s *Store) FinishClaudeLoginMigration(ctx context.Context, id string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.FinishClaudeLoginMigration(ctx, id)
}

func (s *Store) SessionUsedRetiredClaudeLogin(ctx context.Context, id domain.SessionID, accountID string) (bool, error) {
	return s.qr.SessionUsedRetiredClaudeLogin(ctx, gen.SessionUsedRetiredClaudeLoginParams{ID: id, AccountID: accountID})
}

func (s *Store) ClaudeProjectNotices(ctx context.Context, version string) ([]string, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var projects []string
	var first bool
	err := s.inTx(ctx, "check Claude project notices", func(q *gen.Queries) error {
		rows, err := q.ClaudeProjectNotices(ctx)
		if err != nil {
			return err
		}
		var expired bool
		for _, row := range rows {
			projects = append(projects, string(row.ProjectID))
			if row.FirstVersion != "" && row.FirstVersion != version {
				expired = true
			}
		}
		if expired {
			return clearClaudeCredentials(ctx, q)
		}
		if len(rows) > 0 && rows[0].FirstVersion == "" {
			first = true
			return q.StartClaudeProjectNotices(ctx, version)
		}
		return nil
	})
	return projects, first, err
}

func clearClaudeCredentials(ctx context.Context, q *gen.Queries) error {
	if err := q.ClearClaudeProjectCredentials(ctx); err != nil {
		return err
	}
	return q.ClearClaudeRepoCredentials(ctx)
}

func (s *Store) AcknowledgeClaudeProjectNotices(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "acknowledge Claude project notices", func(q *gen.Queries) error {
		if err := clearClaudeCredentials(ctx, q); err != nil {
			return err
		}
		return q.AcknowledgeClaudeProjectNotices(ctx)
	})
}
