package session

import (
	"context"
	"maps"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitrun"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// MoveRepositoryProgress is how far a move is with one repository here.
type MoveRepositoryProgress struct {
	Repository string
	Done       bool
	Phase      gitrun.Phase
	Percent    *int
	Bytes      int64
	Attempt    int
}

type cloudMoves struct {
	runs   sync.Map // move id -> *moveRun
	cloner MoveCloner

	mu       sync.Mutex
	clones   map[string]*moveClone // by folder and repositories
	work     []*moveWork
	starting map[*moveHere]struct{}   // imports whose session starts here now
	resuming map[domain.SessionID]int // sessions whose agent starts again now after a cancelled move
	branches map[string]chan struct{} // branches an import places or puts back now, closed once it ended
}

type moveRun struct {
	mu           sync.Mutex
	repositories []MoveRepositoryProgress
}

func newMoveRun(repositories []string) *moveRun {
	run := &moveRun{repositories: make([]MoveRepositoryProgress, len(repositories))}
	for i, repository := range repositories {
		run.repositories[i].Repository = repository
	}
	return run
}

func (r *moveRun) set(i int, change func(*MoveRepositoryProgress)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	change(&r.repositories[i])
}

func (r *moveRun) done(i int) {
	r.set(i, func(repo *MoveRepositoryProgress) { repo.Done = true })
}

func (r *moveRun) following(ctx context.Context, i int) context.Context {
	return sessionmove.WithProgress(ctx, func(p gitrun.Progress) {
		r.set(i, func(repo *MoveRepositoryProgress) { repo.Phase, repo.Percent, repo.Bytes = p.Phase, p.Percent, p.Bytes })
	})
}

// showMove has MoveProgress report the move until hide; a preview, without a move id, shows nothing.
func (s *Service) showMove(moveID string, repositories ...string) (run *moveRun, hide func()) {
	run = newMoveRun(repositories)
	if moveID != "" {
		s.cloudMoves.runs.Store(moveID, run)
	}
	return run, func() { s.cloudMoves.runs.CompareAndDelete(moveID, run) }
}

// MoveProgress reports the repositories a move clones, fetches or pushes here now.
func (s *Service) MoveProgress(moveID string) []MoveRepositoryProgress {
	value, ok := s.cloudMoves.runs.Load(moveID)
	if !ok {
		return nil
	}
	run, _ := value.(*moveRun)
	run.mu.Lock()
	defer run.mu.Unlock()
	return append([]MoveRepositoryProgress(nil), run.repositories...)
}

func repositoryLabel(url string) string {
	id, err := domain.ParseRepositoryIdentity(strings.TrimSpace(url))
	if err != nil {
		return ""
	}
	return id.Namespace + "/" + id.Name
}

// MoveCloner clones repositories and adds them as a project.
type MoveCloner interface {
	CloneForMove(ctx context.Context, in projectsvc.CloneInput, onProgress func(repository int, progress projectsvc.CloneProgress)) (projectsvc.Project, error)
}

// SetMoveCloner lets a move here clone a repository no project here has.
func (s *Service) SetMoveCloner(c MoveCloner) { s.cloudMoves.cloner = c }

// moveCloneAnswer is how long a request waits for a running clone. Tests shorten it.
var moveCloneAnswer = 25 * time.Second

const (
	// moveCloneLimit ends a clone that never goes quiet but gets nowhere.
	moveCloneLimit = 6 * time.Hour
	// moveCloneKept is how long a failure no request was told of waits for the next one.
	moveCloneKept = time.Minute
)

type moveClone struct {
	run       *moveRun
	askers    map[string]time.Time // when each move last asked for it
	cancel    context.CancelCauseFunc
	cancelled bool
	ended     chan struct{}
	endedAt   time.Time
	project   projectsvc.Project
	err       error
}

// leave forgets that moveID asked for the clone, and reports whether no other move waits for it.
func (c *moveClone) leave(moveID string, now time.Time) bool {
	if _, asked := c.askers[moveID]; !asked {
		return false
	}
	delete(c.askers, moveID)
	for _, at := range c.askers {
		if now.Sub(at) < moveCloneAnswer+10*time.Second {
			return false
		}
	}
	return true
}

// CloneForMove starts or joins a clone that outlives the request; ended is false while it runs.
func (s *Service) CloneForMove(ctx context.Context, moveID string, in projectsvc.CloneInput) (project projectsvc.Project, ended bool, err error) {
	if moveID == "" {
		return projectsvc.Project{}, false, apierr.Invalid("MOVE_ID_REQUIRED", "moveId is required", nil)
	}
	if s.cloudMoves.cloner == nil {
		return projectsvc.Project{}, false, apierr.NotImplemented("MOVE_UNSUPPORTED", "This build cannot clone for a move")
	}
	project, err = cancellable(ctx, s, moveID, "", func(ctx context.Context) (projectsvc.Project, error) {
		key, clone, err := s.moveCloneOf(ctx, moveID, in)
		if err != nil {
			return projectsvc.Project{}, err
		}
		answer := time.NewTimer(moveCloneAnswer)
		defer answer.Stop()
		select {
		case <-clone.ended:
			ended = true
			if ctx.Err() == nil {
				s.forgetMoveClone(key, clone)
			}
			return clone.project, clone.err
		case <-answer.C:
			return projectsvc.Project{}, nil
		case <-ctx.Done():
			return projectsvc.Project{}, ctx.Err()
		}
	})
	return project, ended, err
}

func (s *Service) forgetMoveClone(key string, clone *moveClone) {
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	if s.cloudMoves.clones[key] == clone {
		delete(s.cloudMoves.clones, key)
	}
}

func (s *Service) moveCloneOf(ctx context.Context, moveID string, in projectsvc.CloneInput) (key string, clone *moveClone, err error) {
	remoteURLs := append([]string{in.RemoteURL}, in.WorkspaceRemoteURLs...)
	key = in.DestinationParent + "\x00" + strings.Join(remoteURLs, "\x00")
	if in.Name != nil {
		key += "\x00\x00" + *in.Name
	}
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	if errors.Is(context.Cause(ctx), errMoveCancelled) {
		return "", nil, errMoveCancelled
	}
	maps.DeleteFunc(s.cloudMoves.clones, func(_ string, c *moveClone) bool {
		return !c.endedAt.IsZero() && s.clock().Sub(c.endedAt) > moveCloneKept
	})
	clone = s.cloudMoves.clones[key]
	if clone == nil || clone.cancelled {
		labels := make([]string, len(remoteURLs))
		for i, remoteURL := range remoteURLs {
			labels[i] = repositoryLabel(remoteURL)
		}
		previous := clone
		clone = &moveClone{run: newMoveRun(labels), askers: map[string]time.Time{}, ended: make(chan struct{})}
		cloneCtx, cancel := context.WithCancelCause(s.backgroundContext)
		clone.cancel = cancel
		if s.cloudMoves.clones == nil {
			s.cloudMoves.clones = map[string]*moveClone{}
		}
		s.cloudMoves.clones[key] = clone
		go func() {
			if previous != nil {
				<-previous.ended
			}
			s.runMoveClone(cloneCtx, key, clone, in)
		}()
	}
	if clone.endedAt.IsZero() {
		clone.askers[moveID] = s.clock()
		s.cloudMoves.runs.Store(moveID, clone.run)
	}
	return key, clone, nil
}

func (s *Service) runMoveClone(ctx context.Context, key string, clone *moveClone, in projectsvc.CloneInput) {
	defer clone.cancel(nil)
	ctx, cancel := context.WithTimeout(ctx, moveCloneLimit)
	defer cancel()
	clone.project, clone.err = s.cloudMoves.cloner.CloneForMove(ctx, in, func(repository int, progress projectsvc.CloneProgress) {
		if progress.Done {
			clone.run.done(repository)
			return
		}
		clone.run.set(repository, func(repo *MoveRepositoryProgress) {
			repo.Phase, repo.Percent, repo.Bytes, repo.Attempt = progress.Phase, progress.Percent, progress.Bytes, progress.Attempt
		})
	})
	switch {
	case clone.err != nil && errors.Is(context.Cause(ctx), errMoveCancelled):
		clone.err = errMoveCancelled
	case clone.err != nil:
		s.moveLog().WarnContext(ctx, "move: clone failed", "err", clone.err)
	}
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	clone.endedAt = s.clock()
	if s.cloudMoves.clones[key] == clone && (clone.err == nil || clone.cancelled) {
		delete(s.cloudMoves.clones, key)
	}
	s.cloudMoves.runs.Range(func(moveID, run any) bool {
		if run == clone.run {
			s.cloudMoves.runs.CompareAndDelete(moveID, run)
		}
		return true
	})
	close(clone.ended)
}
