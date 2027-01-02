package store_test

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// planRecorder explains every single-row query before running it. A test can
// then assert on the plan of the statement sqlc compiled in, instead of on a
// hand-copied duplicate of its text that keeps passing after the real query
// drifts.
type planRecorder struct {
	gen.DBTX
	t     *testing.T
	plans []string
}

func (r *planRecorder) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	r.t.Helper()
	r.plans = append(r.plans, r.explain(ctx, query, args)...)
	return r.DBTX.QueryRowContext(ctx, query, args...)
}

func (r *planRecorder) explain(ctx context.Context, query string, args []any) []string {
	r.t.Helper()
	rows, err := r.QueryContext(ctx, "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		r.t.Fatalf("explain query plan: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var details []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			r.t.Fatalf("scan query plan row: %v", err)
		}
		details = append(details, detail)
	}
	if err := rows.Err(); err != nil {
		r.t.Fatalf("read query plan: %v", err)
	}
	return details
}

// Break caught: SelectVerifiedAuthenticationTurn runs inside the projection
// transaction of every completed turn, and its EXISTS found the turn.completed
// event by walking every archive row of the branch through
// idx_conversation_provider_events_branch and reading each row to test method.
// On a long conversation that scan held the single writer for seconds.
func TestVerifiedAuthenticationTurnLookupSearchesOnlyTurnCompletedArchiveRows(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dataDir)
	seedProject(t, s, "plan")
	record := sampleRecord("plan")
	record.Mode = domain.SessionModeChat
	session, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatal(err)
	}
	conversation, err := s.CreateConversation(ctx, "plan-conv", domain.ConversationScopeSession, "plan", session.ID, histClock)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, session.ID, "gen-1"); err != nil {
		t.Fatal(err)
	}
	startAt := histClock.Add(time.Second)
	if err := s.AdoptProviderTurn(ctx, conversation.ID, session.ID, "gen-1", "turn", "provider-turn", startAt); err != nil {
		t.Fatal(err)
	}
	// A streamed delta sits in the archive next to the completion, as it does in
	// every real turn; the lookup has to find the completion among them.
	if _, err := s.ProjectProviderEvent(ctx, conversation.ID, session.ID, "gen-1", "delta", "reasoning.delta", `{"providerTurnId":"provider-turn"}`, startAt, func(context.Context) error { return nil }); err != nil {
		t.Fatal(err)
	}
	completedAt := startAt.Add(time.Second)
	if _, err := s.ProjectProviderEvent(ctx, conversation.ID, session.ID, "gen-1", "completion", "turn.completed", `{"providerTurnId":"provider-turn","turnState":"completed"}`, completedAt, func(txCtx context.Context) error {
		return s.SettleTurn(txCtx, conversation.ID, "provider-turn", domain.TurnStateCompleted, "", completedAt)
	}); err != nil {
		t.Fatal(err)
	}

	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	for _, tc := range []struct{ name, generation, turn string }{
		{"startup", "", ""},
		{"projection", "gen-1", "provider-turn"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := &planRecorder{DBTX: raw, t: t}
			params := gen.SelectVerifiedAuthenticationTurnParams{
				ConversationID: conversation.ID,
				Generation:     tc.generation,
				ProviderTurnID: tc.turn,
				AfterAt:        sql.NullTime{Time: histClock, Valid: true},
				CompletedAfter: sql.NullTime{Time: histClock, Valid: true},
			}
			turn, err := gen.New(recorder).SelectVerifiedAuthenticationTurn(ctx, params)
			if err != nil {
				t.Fatalf("select verified authentication turn: %v", err)
			}
			if turn.ProviderTurnID != "provider-turn" {
				t.Fatalf("verified turn = %+v, want provider-turn", turn)
			}

			plan := strings.Join(recorder.plans, "\n")
			if !strings.Contains(plan, "idx_conversation_turns_auth_completed") || strings.Contains(plan, "TEMP B-TREE FOR ORDER BY") {
				t.Errorf("authentication recovery must visit newest eligible turns first:\n%s", plan)
			}
			if !strings.Contains(plan, "USING INDEX idx_conversation_provider_events_turn_completed (branch_id=?)") {
				t.Errorf("archive lookup does not search the turn.completed index:\n%s", plan)
			}
			if strings.Contains(plan, "idx_conversation_provider_events_branch") || strings.Contains(plan, "SCAN e") {
				t.Errorf("archive lookup walks the branch's whole provider-event archive:\n%s", plan)
			}
			// A verified completion at the lower bound must be excluded by SQL,
			// before fetching the turn or evaluating its archive evidence.
			params.CompletedAfter.Time = completedAt
			if _, err := gen.New(raw).SelectVerifiedAuthenticationTurn(ctx, params); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("already verified turn: got %v, want no rows", err)
			}
		})
	}
	// A turn already in flight when another turn verified the account can
	// still advance verification. Only its completion needs to be newer.
	verifiedAt := startAt.Add(time.Millisecond)
	if err := s.RecordAccount(ctx, conversation.ID, domain.ConversationAccount{AuthVerifiedAt: &verifiedAt}, completedAt); err != nil {
		t.Fatal(err)
	}
	account, err := s.ReconcileConversationAuthentication(ctx, conversation.ID, "", "", completedAt)
	if err != nil || account == nil || account.AuthVerifiedAt == nil || !account.AuthVerifiedAt.Equal(completedAt) {
		t.Fatalf("overlapping verification: account=%+v err=%v", account, err)
	}
	// A pending reauthentication demand takes precedence over the verification
	// watermark. A successful turn after the demand still clears it at equality.
	requiredAt := startAt.Add(-time.Millisecond)
	demand := domain.ConversationAccount{ReauthRequiredAt: &requiredAt, AuthVerifiedAt: &completedAt, AuthenticationState: "required"}
	if err := s.RecordAccount(ctx, conversation.ID, demand, completedAt); err != nil {
		t.Fatal(err)
	}
	account, err = s.ReconcileConversationAuthentication(ctx, conversation.ID, "", "", completedAt)
	if err != nil || account == nil || account.ReauthRequiredAt != nil || account.AuthenticationState != "authenticated" {
		t.Fatalf("reauthentication at verification boundary: account=%+v err=%v", account, err)
	}
}

func TestAuthenticationRecoveryAfterRestartWithLongHistory(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	s, err := sqlitetest.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	seedProject(t, s, "auth")
	record := sampleRecord("auth")
	record.Mode = domain.SessionModeChat
	session, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatal(err)
	}
	conv, err := s.CreateConversation(ctx, "long", domain.ConversationScopeSession, "auth", session.ID, histClock)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ClaimChatControllerGeneration(ctx, session.ID, "gen-1"); err != nil {
		t.Fatal(err)
	}
	failure := histClock.Add(time.Second)
	if err := s.RecordAccount(ctx, conv.ID, domain.ConversationAccount{ReauthRequiredAt: &failure, ReauthReason: "expired"}, failure); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	start := failure.Add(time.Second)
	end := start.Add(time.Second)
	_, err = db.ExecContext(ctx, `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000)
		INSERT INTO conversation_turns (id,conversation_id,branch_id,handled_by_session_id,controller_generation,provider_turn_id,state,requested_at,started_at,completed_at)
		SELECT 'turn-'||i,id,active_branch_id,current_session_id,'gen-1','provider-'||i,'completed',?1,?1,?2 FROM conversations,n WHERE id=?3`, start, end, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.ExecContext(ctx, `INSERT INTO conversation_provider_events (conversation_id,branch_id,session_id,provider_event_id,method,payload_json,received_at)
		SELECT conversation_id,branch_id,handled_by_session_id,id,'turn.completed',json_object('providerTurnId',provider_turn_id,'turnState','completed','providerConversationId','child'),completed_at
		FROM conversation_turns WHERE conversation_id=?`, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	s, err = sqlite.OpenPreMigrated(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	for _, verified := range []bool{false, true} {
		if verified {
			if _, err := db.ExecContext(ctx, `UPDATE conversation_provider_events SET payload_json=json_remove(payload_json,'$.providerConversationId') WHERE provider_event_id='turn-3000'`); err != nil {
				t.Fatal(err)
			}
		}
		recovery, cancel := context.WithTimeout(ctx, 10*time.Second)
		snapshot, err := s.LoadConversationSnapshotPage(recovery, conv.ID, 0, 1)
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		account := snapshot.Conversation.Account
		if account == nil || (account.ReauthRequiredAt == nil) != verified || (verified && (account.AuthVerifiedAt == nil || !account.AuthVerifiedAt.Equal(end))) {
			t.Fatalf("verified=%t account=%+v", verified, account)
		}
	}
}
