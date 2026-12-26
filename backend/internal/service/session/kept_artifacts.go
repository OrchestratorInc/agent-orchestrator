package session

import (
	"cmp"
	"context"
	"os"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// keptArtifactStore records the artifacts a person keeps when they delete
// their session. It is optional so focused store fakes need not implement it.
type keptArtifactStore interface {
	ListKeptArtifactSessions(ctx context.Context) ([]domain.KeptArtifactSession, error)
	GetKeptArtifactSession(ctx context.Context, id domain.SessionID) (domain.KeptArtifactSession, bool, error)
	ListSessionArtifacts(ctx context.Context, id domain.SessionID) ([]domain.SessionArtifactRecord, error)
	ForgetKeptArtifactSession(ctx context.Context, id domain.SessionID) error
	ListRemovedProjectSessionIDs(ctx context.Context) ([]domain.SessionID, error)
}

// keepingDeleteCommander and artifactKeeper are optional so focused fakes need
// not implement them.
type keepingDeleteCommander interface {
	DeleteSessionKeepingArtifacts(ctx context.Context, kept domain.KeptArtifactSession, cleanup bool, save func(context.Context) (domain.KeptArtifactFiles, error)) error
}

type artifactKeeper interface {
	SaveForKeeping(ctx context.Context, sess domain.SessionRecord) (domain.KeptArtifactFiles, error)
	FinishKeeping(ctx context.Context, id domain.SessionID, gone []string) error
}

// keptCleanupBudget bounds the clean-up after a session was deleted.
const keptCleanupBudget = time.Minute

// KeptArtifacts is one set of artifacts no session or project lists: those of
// a session deleted with its artifacts kept, or of a session in a removed
// project. They are view only.
type KeptArtifacts struct {
	SessionID domain.SessionID
	// ProjectID is the session's project, empty when it has none any more.
	ProjectID domain.ProjectID
	Title     string
	// SessionDeleted is set when the session itself is gone; otherwise its
	// project was removed and the session row remains.
	SessionDeleted bool
	// At is when the session was deleted, or last updated.
	At    time.Time
	Files []domain.SessionArtifactFile
}

// DeleteKeepingArtifacts deletes a terminated session the way Delete does but
// keeps its artifact files, view only, until they are deleted one by one, each
// with its ID and its final version. A session without artifact files is simply
// deleted.
func (s *Service) DeleteKeepingArtifacts(ctx context.Context, id domain.SessionID, cleanup bool) error {
	dir := sessionartifacts.Dir(s.dataDir, id)
	hasFiles, err := sessionartifacts.HasFiles(ctx, dir)
	if err != nil {
		return errors.Errorf("delete %s: check artifacts: %w", id, err)
	}
	if !hasFiles {
		return s.Delete(ctx, id, cleanup)
	}
	keeper, ok := s.artifactDeleter.(artifactKeeper)
	deleter, canDelete := s.manager.(keepingDeleteCommander)
	if !ok || !canDelete {
		return apierr.NotImplemented("SESSION_DELETE_UNSUPPORTED", "Keeping artifacts is not supported by this daemon")
	}
	rec, found, err := s.store.GetSession(ctx, id)
	if err != nil {
		return toAPIError(err)
	}
	if !found {
		return apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	// Kept files are read from <dataDir>/artifacts/<id>; ones written
	// elsewhere could not be found again once the session is gone.
	if stored := rec.Metadata.ArtifactDir; stored != "" && filepath.Clean(stored) != dir {
		return errors.Errorf("delete %s: artifact dir %q is outside the data dir", id, stored)
	}
	title := presentedTerminalTitle(rec, s.storedTerminalTitles(ctx, []domain.SessionID{id})[id])
	var files domain.KeptArtifactFiles
	err = deleter.DeleteSessionKeepingArtifacts(ctx, domain.KeptArtifactSession{
		SessionID: id, ProjectID: rec.ProjectID, Title: cmp.Or(title, recordTitle(rec)), KeptAt: s.now(),
	}, cleanup, func(ctx context.Context) (_ domain.KeptArtifactFiles, err error) {
		files, err = keeper.SaveForKeeping(ctx, rec)
		return files, err
	})
	if errors.Is(err, domain.ErrSessionArtifactsChanged) {
		return apierr.Conflict("ARTIFACT_SCAN_FAILED", "Couldn't check the artifact folder; try again in a moment", nil)
	}
	if err != nil {
		return toAPIError(err)
	}
	s.cancelTitleRefinement(id)
	// The session is gone, so nothing runs this again if the request ends first.
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), keptCleanupBudget)
	defer cancel()
	if err := keeper.FinishKeeping(cleanupCtx, id, files.Gone); err != nil && s.logger != nil {
		s.logger.Warn("clean up after keeping artifacts", "session", id, "err", err)
	}
	return nil
}

// forgetKeptArtifacts drops a kept record for a session whose files are gone.
func (s *Service) forgetKeptArtifacts(ctx context.Context, id domain.SessionID) {
	keeper, ok := s.store.(keptArtifactStore)
	if !ok {
		return
	}
	if err := keeper.ForgetKeptArtifactSession(ctx, id); err != nil && s.logger != nil {
		s.logger.Warn("forget kept artifacts", "session", id, "err", err)
	}
}

// keptTitle is the title a session's kept artifacts are listed under.
func keptTitle(sess domain.Session) string {
	return cmp.Or(sess.TerminalTitle, recordTitle(sess.SessionRecord))
}

// recordTitle is a session's title without its terminal program's.
func recordTitle(rec domain.SessionRecord) string {
	return cmp.Or(rec.DisplayName, string(rec.IssueID), string(rec.ID))
}

// ListKeptArtifacts lists the artifacts of deleted sessions that kept them,
// most recently deleted first, then those of sessions in removed projects.
// A set with no files left is left out.
func (s *Service) ListKeptArtifacts(ctx context.Context) ([]KeptArtifacts, error) {
	keeper, ok := s.store.(keptArtifactStore)
	if !ok {
		return nil, nil
	}
	kept, err := keeper.ListKeptArtifactSessions(ctx)
	if err != nil {
		return nil, err
	}
	var out []KeptArtifacts
	for _, k := range kept {
		files, err := s.keptFiles(ctx, keeper, k.SessionID)
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("list kept artifacts", "session", k.SessionID, "err", err)
			}
			continue
		}
		if len(files) == 0 {
			continue
		}
		out = append(out, KeptArtifacts{SessionID: k.SessionID, ProjectID: k.ProjectID, Title: k.Title, SessionDeleted: true, At: k.KeptAt, Files: files})
	}
	removed, err := keeper.ListRemovedProjectSessionIDs(ctx)
	if err != nil {
		return nil, err
	}
	for _, id := range removed {
		sess, err := s.Get(ctx, id)
		if err != nil {
			if s.logger != nil && !isNotFound(err) {
				s.logger.Warn("list artifacts of removed project session", "session", id, "err", err)
			}
			continue
		}
		if len(sess.ArtifactFiles) == 0 {
			continue
		}
		out = append(out, KeptArtifacts{SessionID: id, Title: keptTitle(sess), At: sess.UpdatedAt, Files: sess.ArtifactFiles})
	}
	return out, nil
}

// keptFiles lists the files kept with a deleted session, with their links.
func (s *Service) keptFiles(ctx context.Context, keeper keptArtifactStore, id domain.SessionID) ([]domain.SessionArtifactFile, error) {
	rows, err := keeper.ListSessionArtifacts(ctx, id)
	if err != nil {
		return nil, err
	}
	observation, err := sessionartifacts.Observe(ctx, sessionartifacts.Dir(s.dataDir, id), sessionartifacts.RegisteredPaths(rows))
	if err != nil {
		return nil, err
	}
	files := observation.Apply(rows)
	s.shareLinks.Apply(id, files)
	return files, nil
}

// ArtifactSession returns the session whose artifact files a request reads:
// the session itself, or, for a session deleted with its artifacts kept, a
// terminated stand-in holding only its artifact directory and files.
func (s *Service) ArtifactSession(ctx context.Context, id domain.SessionID) (sess domain.Session, kept bool, err error) {
	sess, err = s.Get(ctx, id)
	if err == nil || !isNotFound(err) {
		return sess, false, err
	}
	keeper, ok := s.store.(keptArtifactStore)
	if !ok {
		return domain.Session{}, false, err
	}
	record, found, lookupErr := keeper.GetKeptArtifactSession(ctx, id)
	if lookupErr != nil {
		return domain.Session{}, false, lookupErr
	}
	if !found {
		return domain.Session{}, false, err
	}
	files, filesErr := s.keptFiles(ctx, keeper, id)
	if filesErr != nil {
		return domain.Session{}, false, filesErr
	}
	stand := domain.Session{ArtifactFiles: files}
	stand.ID = id
	stand.ProjectID = record.ProjectID
	stand.DisplayName = record.Title
	stand.IsTerminated = true
	stand.Metadata.ArtifactDir = sessionartifacts.Dir(s.dataDir, id)
	return stand, true, nil
}

// ArtifactRecord is ArtifactSession without its read model or directory walk,
// for serving a file: a player requests one range after another.
func (s *Service) ArtifactRecord(ctx context.Context, id domain.SessionID) (rec domain.SessionRecord, kept bool, err error) {
	rec, err = s.GetRecord(ctx, id)
	if err == nil {
		rec.Metadata.ArtifactDir = cmp.Or(rec.Metadata.ArtifactDir, sessionartifacts.Dir(s.dataDir, id))
		return rec, false, nil
	}
	keeper, ok := s.store.(keptArtifactStore)
	if !ok || !isNotFound(err) {
		return domain.SessionRecord{}, false, err
	}
	record, found, lookupErr := keeper.GetKeptArtifactSession(ctx, id)
	if lookupErr != nil {
		return domain.SessionRecord{}, false, lookupErr
	}
	if !found {
		return domain.SessionRecord{}, false, err
	}
	rec = domain.SessionRecord{ID: id, ProjectID: record.ProjectID, DisplayName: record.Title, IsTerminated: true}
	rec.Metadata.ArtifactDir = sessionartifacts.Dir(s.dataDir, id)
	return rec, true, nil
}

// ForgetKeptArtifact forgets a kept artifact whose file was just deleted.
// Once the session has no files left, its directory and record go too.
func (s *Service) ForgetKeptArtifact(ctx context.Context, id domain.SessionID, path string) error {
	keeper, ok := s.store.(keptArtifactStore)
	if !ok {
		return nil
	}
	if err := s.store.RemoveSessionArtifact(ctx, id, path); err != nil {
		return err
	}
	dir := sessionartifacts.Dir(s.dataDir, id)
	hasFiles, err := sessionartifacts.HasFiles(ctx, dir)
	if err != nil || hasFiles {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return errors.Errorf("remove kept artifact dir of %s: %w", id, err)
	}
	return keeper.ForgetKeptArtifactSession(ctx, id)
}

func isNotFound(err error) bool {
	var apiErr *apierr.Error
	return errors.As(err, &apiErr) && apiErr.Kind == apierr.KindNotFound
}

// ShareLinks is the record of published artifact links this service reads.
func (s *Service) ShareLinks() *sessionartifacts.ShareLinks { return s.shareLinks }
