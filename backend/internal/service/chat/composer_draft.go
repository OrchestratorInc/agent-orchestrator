package chat

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// composerDraftTTL is how long a report that the composer holds a draft
// stands. The app repeats it while the text stays; a closed app stops, and
// whatever waited for the user's message goes after this long.
const composerDraftTTL = 60 * time.Second

// SetComposerDraft records whether the app's composer for id holds unsent
// text. While it does, AO's PR feedback waits in the queue to go with the
// user's message. Clearing it, or no report for composerDraftTTL, tells the
// hook set by SetDraftClearedHook so that feedback can go on its own.
func (s *Service) SetComposerDraft(id domain.SessionID, hasDraft bool) {
	s.draftMu.Lock()
	timer, had := s.drafts[id]
	if had {
		timer.Stop()
		delete(s.drafts, id)
	}
	if hasDraft {
		if s.drafts == nil {
			s.drafts = map[domain.SessionID]*time.Timer{}
		}
		var expiry *time.Timer
		expiry = time.AfterFunc(composerDraftTTL, func() { s.expireComposerDraft(id, expiry) })
		s.drafts[id] = expiry
	}
	cleared := s.draftCleared
	s.draftMu.Unlock()
	if had && !hasDraft && cleared != nil {
		cleared(id)
	}
}

// expireComposerDraft clears id's draft when timer is still the one standing:
// a report that replaced it while this callback was starting keeps the hold.
func (s *Service) expireComposerDraft(id domain.SessionID, timer *time.Timer) {
	s.draftMu.Lock()
	if s.drafts[id] != timer {
		s.draftMu.Unlock()
		return
	}
	delete(s.drafts, id)
	cleared := s.draftCleared
	s.draftMu.Unlock()
	if cleared != nil {
		cleared(id)
	}
}

// HasComposerDraft reports whether the app last said id's composer holds
// unsent text, within composerDraftTTL.
func (s *Service) HasComposerDraft(id domain.SessionID) bool {
	s.draftMu.Lock()
	defer s.draftMu.Unlock()
	_, has := s.drafts[id]
	return has
}

// SetDraftClearedHook is called with a session whose composer draft was sent,
// cleared, or expired.
func (s *Service) SetDraftClearedHook(hook func(domain.SessionID)) {
	s.draftMu.Lock()
	s.draftCleared = hook
	s.draftMu.Unlock()
}
