package chat

import (
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// composerDraftTTL is how long a report that the composer holds a draft
// stands. The app repeats it while the text stays; a closed app stops, and
// whatever waited for the user's message goes after this long.
const composerDraftTTL = 60 * time.Second

// SetComposerDraft records whether one of id's composers holds unsent text.
// While any does, AO's PR feedback waits in the queue to go with the user's
// message. When the last one clears, or sends no report for composerDraftTTL,
// the hook set by SetDraftClearedHook is told so that feedback can go on its
// own. Apps that send no composerID share the empty one.
func (s *Service) SetComposerDraft(id domain.SessionID, composerID string, hasDraft bool) {
	s.draftMu.Lock()
	draft, had := s.drafts[id][composerID]
	if had {
		draft.timer.Stop()
		s.dropComposerDraftLocked(id, composerID)
	}
	if hasDraft {
		if s.drafts == nil {
			s.drafts = map[domain.SessionID]map[string]composerDraft{}
		}
		if s.drafts[id] == nil {
			s.drafts[id] = map[string]composerDraft{}
		}
		s.draftGen++
		gen := s.draftGen
		s.drafts[id][composerID] = composerDraft{gen: gen, timer: time.AfterFunc(composerDraftTTL, func() { s.expireComposerDraft(id, composerID, gen) })}
	}
	last := had && len(s.drafts[id]) == 0
	cleared := s.draftCleared
	s.draftMu.Unlock()
	if last && cleared != nil {
		cleared(id)
	}
}

type composerDraft struct {
	gen   uint64
	timer *time.Timer
}

func (s *Service) dropComposerDraftLocked(id domain.SessionID, composerID string) {
	delete(s.drafts[id], composerID)
	if len(s.drafts[id]) == 0 {
		delete(s.drafts, id)
	}
}

// A newer report (gen) may have replaced this one while its timer fired.
func (s *Service) expireComposerDraft(id domain.SessionID, composerID string, gen uint64) {
	s.draftMu.Lock()
	if draft, ok := s.drafts[id][composerID]; !ok || draft.gen != gen {
		s.draftMu.Unlock()
		return
	}
	s.dropComposerDraftLocked(id, composerID)
	last := len(s.drafts[id]) == 0
	cleared := s.draftCleared
	s.draftMu.Unlock()
	if last && cleared != nil {
		cleared(id)
	}
}

// HasComposerDraft reports whether any of id's composers last said it holds
// unsent text, within composerDraftTTL.
func (s *Service) HasComposerDraft(id domain.SessionID) bool {
	s.draftMu.Lock()
	defer s.draftMu.Unlock()
	return len(s.drafts[id]) > 0
}

// SetDraftClearedHook is called with a session whose composer draft was sent,
// cleared, or expired.
func (s *Service) SetDraftClearedHook(hook func(domain.SessionID)) {
	s.draftMu.Lock()
	s.draftCleared = hook
	s.draftMu.Unlock()
}
