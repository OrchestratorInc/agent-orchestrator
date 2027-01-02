package store

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
)

// UsageBrowserToolBatch is one session's unsent uses of one browser tool
// family, and whether Orchestrator's own browser was used before it.
type UsageBrowserToolBatch struct {
	SessionID          string
	ProjectID          string
	ProjectTelemetryID string
	Kind               string
	Harness            string
	Family             string
	Count              int64
	AfterAOBrowser     bool
}

// recordUsageBrowserTool counts a newly stored chat activity that is browser
// use, once per family it used, by family only. It runs inside the activity
// insert, so a replayed activity is not counted again. Standalone sessions are
// excluded.
func (s *Store) recordUsageBrowserTool(ctx context.Context, db gen.DBTX, conversationID string, activity domain.ConversationActivity, now time.Time) error {
	if !s.usageAllowed() {
		return nil
	}
	return s.countUsageBrowserFamilies(ctx, db, conversationID,
		telemetrymeta.BrowserToolUses(activity.Kind, activity.Summary, activity.Detail), now)
}

// recordUsageBrowserToolUpdate counts the families an update to a stored
// activity shows that its stored content did not: a provider can name the
// tool or command only once the call is under way. An update that repeats
// what is stored (a replay) counts nothing.
func (s *Store) recordUsageBrowserToolUpdate(ctx context.Context, db gen.DBTX, conversationID string, storedKind domain.ActivityKind, storedSummary, storedDetail string, activity domain.ConversationActivity, now time.Time) error {
	if !s.usageAllowed() {
		return nil
	}
	kind := activity.Kind
	if kind == "" {
		kind = storedKind
	}
	before := telemetrymeta.BrowserToolUses(storedKind, storedSummary, []byte(storedDetail))
	var added []string
	for _, family := range telemetrymeta.BrowserToolUses(kind, activity.Summary, activity.Detail) {
		if !slices.Contains(before, family) {
			added = append(added, family)
		}
	}
	return s.countUsageBrowserFamilies(ctx, db, conversationID, added, now)
}

func (s *Store) countUsageBrowserFamilies(ctx context.Context, db gen.DBTX, conversationID string, families []string, now time.Time) error {
	for _, family := range families {
		_, err := db.ExecContext(ctx, `INSERT INTO usage_browser_tool_counts (session_id, family, count, first_at)
			SELECT c.session_id, ?, 1, ? FROM conversations c JOIN sessions s ON s.id = c.session_id
			WHERE c.id = ? AND s.project_id IS NOT NULL
			ON CONFLICT(session_id, family) DO UPDATE SET
				count = MIN(usage_browser_tool_counts.count + 1, 1000000000)`, family, now, conversationID)
		if err != nil {
			return errors.Errorf("count browser tool use: %w", err)
		}
	}
	return nil
}

// DrainUsageBrowserTools atomically reserves at most limit unsent session and
// family counts. Orchestrator's own browser is never returned as a family.
func (s *Store) DrainUsageBrowserTools(ctx context.Context, limit int, terminatedOnly bool, installID string) ([]UsageBrowserToolBatch, error) {
	if installID == "" {
		return nil, errors.Errorf("usage identity requires install")
	}
	if limit < 1 || limit > 1000 {
		limit = 1000
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	out, err := func() ([]UsageBrowserToolBatch, error) {
		rows, err := tx.QueryContext(ctx, `SELECT b.session_id, s.project_id, s.kind, s.harness, b.family, b.count,
			EXISTS (SELECT 1 FROM usage_browser_tool_counts a
				WHERE a.session_id = b.session_id AND a.family = ? AND a.first_at <= b.first_at)
		FROM usage_browser_tool_counts b JOIN sessions s ON s.id = b.session_id
		WHERE b.count > 0 AND b.family <> ? AND s.project_id IS NOT NULL AND (? = 0 OR s.is_terminated = 1)
		ORDER BY b.session_id, b.family LIMIT ?`,
			telemetrymeta.BrowserToolAO, telemetrymeta.BrowserToolAO, terminatedOnly, limit)
		if err != nil {
			return nil, err
		}
		defer func() { _ = rows.Close() }()
		var batches []UsageBrowserToolBatch
		for rows.Next() {
			var b UsageBrowserToolBatch
			if err := rows.Scan(&b.SessionID, &b.ProjectID, &b.Kind, &b.Harness, &b.Family, &b.Count, &b.AfterAOBrowser); err != nil {
				return nil, err
			}
			batches = append(batches, b)
		}
		return batches, rows.Err()
	}()
	if err != nil {
		return nil, err
	}
	for i := range out {
		b := &out[i]
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO usage_project_identity
			(project_id, install_id, telemetry_id) VALUES (?, ?, ?)`, b.ProjectID, installID, uuid.NewString()); err != nil {
			return nil, err
		}
		if err := tx.QueryRowContext(ctx, `SELECT telemetry_id FROM usage_project_identity
			WHERE project_id = ? AND install_id = ?`, b.ProjectID, installID).Scan(&b.ProjectTelemetryID); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE usage_browser_tool_counts SET count = 0
			WHERE session_id = ? AND family = ?`, b.SessionID, b.Family); err != nil {
			return nil, err
		}
	}
	return out, tx.Commit()
}

// DiscardUsageBrowserTools clears unsent browser tool counts when the
// installation opts out.
func (s *Store) DiscardUsageBrowserTools(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx, `DELETE FROM usage_browser_tool_counts`)
	return err
}
