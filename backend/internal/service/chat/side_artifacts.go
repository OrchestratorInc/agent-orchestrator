package chat

import (
	"context"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type saveTurnArtifacts func(context.Context, []domain.ConversationTurnArtifact) error

// artifactTurn is one main or side turn that may write to a session's artifact directory.
type artifactTurn struct {
	side       bool
	dir        string
	baseline   map[string]artifactStamp
	claims     []string
	overlapped bool
	overlaps   []*artifactTurn
	recorded   []domain.ConversationTurnArtifact
	save       saveTurnArtifacts
}

func (t *artifactTurn) claimed(path string) bool {
	return slices.ContainsFunc(t.claims, func(claim string) bool {
		return path == claim || strings.HasPrefix(path, claim+"/")
	})
}

// artifactTurns credits each changed file to the main chat or the side chat that wrote it.
type artifactTurns struct {
	claimMu sync.Mutex
	// mu is taken inside store transactions, so never call the store while holding it.
	mu   sync.Mutex
	open map[*artifactTurn]bool
}

func (a *artifactTurns) begin(turn *artifactTurn) *artifactTurn {
	a.mu.Lock()
	defer a.mu.Unlock()
	for other := range a.open {
		other.overlapped, turn.overlapped = true, true
		if other.side != turn.side {
			other.overlaps = append(other.overlaps, turn)
			turn.overlaps = append(turn.overlaps, other)
		}
	}
	a.open[turn] = true
	return turn
}

func (a *artifactTurns) end(turn *artifactTurn) {
	if a == nil || turn == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.endLocked(turn)
}

func (a *artifactTurns) endLocked(turn *artifactTurn) {
	delete(a.open, turn)
	turn.baseline = nil
	// A side turn keeps its links: a registration in flight may still claim from an ended main turn.
	if !turn.side {
		turn.overlaps = nil
	}
}

// endMain drops a main turn whose controller stopped before it finished.
func (a *artifactTurns) endMain() {
	a.mu.Lock()
	defer a.mu.Unlock()
	for turn := range a.open {
		if !turn.side {
			a.endLocked(turn)
		}
	}
}

// claim gives paths to a side turn, taking them back from a main turn that ended first.
func (a *artifactTurns) claim(ctx context.Context, turn *artifactTurn, paths []string) error {
	a.claimMu.Lock()
	defer a.claimMu.Unlock()
	a.mu.Lock()
	turn.claims = append(turn.claims, paths...)
	corrected := map[*artifactTurn][]domain.ConversationTurnArtifact{}
	for _, main := range turn.overlaps {
		kept := slices.DeleteFunc(slices.Clone(main.recorded), func(file domain.ConversationTurnArtifact) bool { return turn.claimed(file.Path) })
		if len(kept) != len(main.recorded) {
			corrected[main] = kept
		}
	}
	a.mu.Unlock()
	var failures []error
	for main, kept := range corrected {
		if err := main.save(ctx, kept); err != nil {
			failures = append(failures, err)
			continue
		}
		a.mu.Lock()
		main.recorded = kept
		a.mu.Unlock()
	}
	return errors.Join(failures...)
}

// record must run in the store transaction that ends a main turn: a later claim then saves after it.
func (a *artifactTurns) record(ctx context.Context, turn *artifactTurn, changes []domain.ConversationTurnArtifact, save saveTurnArtifacts) error {
	a.mu.Lock()
	changes = slices.DeleteFunc(changes, func(file domain.ConversationTurnArtifact) bool {
		if turn.side {
			return turn.overlapped && !turn.claimed(file.Path)
		}
		return slices.ContainsFunc(turn.overlaps, func(side *artifactTurn) bool { return side.claimed(file.Path) })
	})
	turn.recorded, turn.save = changes, save
	a.mu.Unlock()
	if len(changes) == 0 {
		return nil
	}
	return save(ctx, changes)
}

func (m *sideManager) sessionArtifactTurns(id domain.SessionID) *artifactTurns {
	m.mu.Lock()
	defer m.mu.Unlock()
	turns := m.artifactTurns[id]
	if turns == nil {
		turns = &artifactTurns{open: map[*artifactTurn]bool{}}
		m.artifactTurns[id] = turns
	}
	return turns
}

func (m *sideManager) beginSideArtifacts(ctx context.Context, runtime *sideRuntime, session domain.SessionID) (end func()) {
	turns := m.sessionArtifactTurns(session)
	dir := m.service.sessionArtifactDir(ctx, session)
	turn := turns.begin(&artifactTurn{side: true, dir: dir})
	if baseline, ok := snapshotArtifacts(ctx, dir); ok {
		turn.baseline = baseline
	}
	runtime.mu.Lock()
	runtime.artifactTurn = turn
	runtime.mu.Unlock()
	return func() {
		turns.end(turn)
		runtime.mu.Lock()
		if runtime.artifactTurn == turn {
			runtime.artifactTurn = nil
		}
		runtime.mu.Unlock()
	}
}

func (m *sideManager) claimSideArtifacts(ctx context.Context, runtime *sideRuntime, paths []string) {
	runtime.mu.Lock()
	turn := runtime.artifactTurn
	runtime.mu.Unlock()
	if turn == nil || len(paths) == 0 {
		return
	}
	if err := m.sessionArtifactTurns(runtime.side.SessionID).claim(ctx, turn, paths); err != nil {
		m.service.log.Warn("side artifacts not removed from the main turn", "side", runtime.side.ID, "error", err)
	}
}

// claimEditedArtifacts covers an artifact the side edits in place, which it does not register again.
func (m *sideManager) claimEditedArtifacts(ctx context.Context, runtime *sideRuntime, event ports.ChatEvent) {
	if event.ActivityKind != domain.ActivityKindFileChange {
		return
	}
	runtime.mu.Lock()
	turn := runtime.artifactTurn
	runtime.mu.Unlock()
	if turn == nil || turn.dir == "" {
		return
	}
	var detail struct {
		Files []struct {
			Path string `json:"path"`
		} `json:"files"`
	}
	if json.Unmarshal(event.Detail, &detail) != nil {
		return
	}
	var paths []string
	for _, file := range detail.Files {
		if !filepath.IsAbs(file.Path) {
			continue
		}
		if rel, err := filepath.Rel(turn.dir, file.Path); err == nil && filepath.IsLocal(rel) {
			paths = append(paths, filepath.ToSlash(rel))
		}
	}
	m.claimSideArtifacts(ctx, runtime, paths)
}

func (m *sideManager) recordSideArtifacts(ctx context.Context, runtime *sideRuntime, side domain.SideConversation, turnID string) {
	runtime.mu.Lock()
	turn := runtime.artifactTurn
	runtime.mu.Unlock()
	if turn == nil || turn.baseline == nil {
		return
	}
	ctx = context.WithoutCancel(ctx)
	after, ok := snapshotArtifacts(ctx, turn.dir)
	if !ok {
		return
	}
	err := m.sessionArtifactTurns(side.SessionID).record(ctx, turn, turnArtifactChanges(turn.baseline, after),
		func(ctx context.Context, files []domain.ConversationTurnArtifact) error {
			return m.store.SetSideTurnArtifacts(ctx, side.ID, turnID, side.Generation, files)
		})
	if err != nil && !errors.Is(err, ErrSideClosed) {
		m.service.log.Warn("side turn artifacts not recorded", "side", side.ID, "turn", turnID, "error", err)
	}
}

// SideArtifactSession returns the parent session that owns a side chat's artifacts.
func (s *Service) SideArtifactSession(hostID domain.SessionID) (domain.SessionID, bool) {
	side, ok := s.SideByHostID(string(hostID))
	return side.SessionID, ok
}

// ClaimSideArtifacts credits registered paths to the side chat's running turn, not the main chat's.
func (s *Service) ClaimSideArtifacts(ctx context.Context, hostID domain.SessionID, paths []string) {
	side, ok := s.SideByHostID(string(hostID))
	if !ok {
		return
	}
	s.sides.mu.Lock()
	runtime := s.sides.runtimes[side.ID]
	s.sides.mu.Unlock()
	if runtime != nil {
		s.sides.claimSideArtifacts(ctx, runtime, paths)
	}
}
