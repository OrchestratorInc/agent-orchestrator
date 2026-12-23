package session

import (
	"context"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// transferCommander moves sessions between machines. Production delegates to
// Session Manager; focused fakes need not implement it.
type transferCommander interface {
	ConfirmReceive(ctx context.Context, t domain.SessionTransfer, rec domain.SessionRecord, effects []sessionmanager.ReceiveEffect) (bool, []string, error)
	PrepareTransfer(ctx context.Context, id domain.SessionID, transferID string, dest domain.SessionTransferDestination, stopTurn bool) (domain.SessionTransfer, error)
	CancelReceive(ctx context.Context, transferID string) error
	CancelTransfer(ctx context.Context, id domain.SessionID, transferID string) error
	TransferArchivePath(id domain.SessionID, transferID string) (string, error)
	StoreTransferArchive(transferID string, r io.Reader) error
	ReceiveTransfer(ctx context.Context, projectID domain.ProjectID, t domain.SessionTransfer, prompt string) (domain.SessionRecord, error)
	CommitTransfer(ctx context.Context, id domain.SessionID, transferID string, dest domain.SessionTransferDestination) (domain.SessionMovedTo, error)
	SessionMovedTo(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error)
	ProjectOrchestrator(ctx context.Context, project domain.ProjectID) (domain.SessionID, bool, error)
}

// SetRemoteHandoffNote late-binds the note a moved session starts from when
// its conversation cannot be resumed on the destination.
func (s *Service) SetRemoteHandoffNote(build func(ctx context.Context, rec domain.SessionRecord, source string) (string, error)) {
	s.remoteHandoffNote = build
}

func (s *Service) transfers() (transferCommander, error) {
	tc, ok := s.manager.(transferCommander)
	if !ok {
		return nil, apierr.NotImplemented("TRANSFER_UNAVAILABLE", "Moving sessions is not available in this build")
	}
	return tc, nil
}

// PrepareTransfer stops the session's agent, bundles its branch and uncommitted
// work, exports its conversation, and returns what the destination needs.
// sourceLabel names this machine as the user sees it; empty uses MachineName.
// dest names the machine the session is moving to, for the pending marker.
// stopTurn ends a turn in progress instead of refusing.
func (s *Service) PrepareTransfer(ctx context.Context, id domain.SessionID, transferID, sourceLabel string, dest domain.SessionTransferDestination, stopTurn bool) (domain.SessionTransfer, error) {
	tc, err := s.transfers()
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	t, err := tc.PrepareTransfer(ctx, id, transferID, dest, stopTurn)
	if err != nil {
		return domain.SessionTransfer{}, transferError(err)
	}
	t.Source.Label = strings.TrimSpace(sourceLabel)
	if t.Source.Label == "" {
		t.Source.Label = MachineName()
	}
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionTransfer{}, err
	}
	if !ok {
		return domain.SessionTransfer{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if s.moveParents != nil {
		if t.Parent, err = s.moveParents.ParentForMove(ctx, id); err != nil {
			return domain.SessionTransfer{}, err
		}
	}
	t.Artifacts = s.artifactTotals(ctx, rec)
	if t.Branch != "" {
		rec.Metadata.Branch = t.Branch
	}
	if s.remoteHandoffNote != nil {
		if t.HandoffNote, err = s.remoteHandoffNote(ctx, rec, t.Source.Label); err != nil {
			s.logger.Warn("transfer: handoff note failed; using the task only", "sessionID", id, "error", err)
		}
	}
	if t.HandoffNote == "" {
		t.HandoffNote = minimalTransferNote(rec, t)
	}
	prs, err := s.ListPRs(ctx, id)
	if err != nil {
		s.logger.Warn("transfer: list PRs failed", "sessionID", id, "error", err)
	}
	for _, pr := range prs {
		if !pr.Merged && !pr.Closed {
			t.PullRequests = append(t.PullRequests, pr.URL)
		}
	}
	return t, nil
}

// artifactsStayedNote tells the moved agent which files it no longer has, with
// a space before it; empty when there are none.
func artifactsStayedNote(t domain.SessionTransfer) string {
	if t.Artifacts == nil || t.Artifacts.Files == 0 {
		return ""
	}
	return fmt.Sprintf(" Its artifact files (%d) stayed on %s and cannot be opened here.", t.Artifacts.Files, t.Source.Label)
}

func minimalTransferNote(rec domain.SessionRecord, t domain.SessionTransfer) string {
	var b strings.Builder
	fmt.Fprintf(&b, "This AO session moved here from %s. Its earlier conversation could not be resumed, so this is what is known.\n", t.Source.Label)
	fmt.Fprintf(&b, "Git branch: %s. The branch and uncommitted changes came with it; check the workspace before continuing.%s\n", rec.Metadata.Branch, artifactsStayedNote(t))
	if task := strings.TrimSpace(rec.Metadata.Prompt); task != "" {
		fmt.Fprintf(&b, "\nOriginal task:\n%s\n", task)
	}
	if latest := strings.TrimSpace(rec.Metadata.LatestUserPrompt); latest != "" && latest != strings.TrimSpace(rec.Metadata.Prompt) {
		fmt.Fprintf(&b, "\nLatest request:\n%s\n", latest)
	}
	if update := strings.TrimSpace(rec.Metadata.LatestAssistantUpdate); update != "" {
		fmt.Fprintf(&b, "\nLatest update from the previous agent:\n%s\n", update)
	}
	b.WriteString("\nReply with a few lines on where things stand, then wait for the user.")
	return b.String()
}

// CancelTransfer forgets an unfinished move so the session can resume here.
func (s *Service) CancelTransfer(ctx context.Context, id domain.SessionID, transferID string) error {
	tc, err := s.transfers()
	if err != nil {
		return err
	}
	return transferError(tc.CancelTransfer(ctx, id, transferID))
}

// CancelReceive blocks a late receive before the source resumes.
func (s *Service) CancelReceive(ctx context.Context, transferID string) error {
	tc, err := s.transfers()
	if err != nil {
		return err
	}
	return transferError(tc.CancelReceive(ctx, transferID))
}

// TransferArchivePath is the file session id's prepared transfer carries.
func (s *Service) TransferArchivePath(id domain.SessionID, transferID string) (string, error) {
	tc, err := s.transfers()
	if err != nil {
		return "", err
	}
	path, err := tc.TransferArchivePath(id, transferID)
	return path, transferError(err)
}

// StoreTransferArchive keeps the file uploaded for a transfer.
func (s *Service) StoreTransferArchive(transferID string, r io.Reader) error {
	tc, err := s.transfers()
	if err != nil {
		return err
	}
	return transferError(tc.StoreTransferArchive(transferID, r))
}

// ReceiveTransfer starts a session in projectID that continues t, then claims
// its pull requests. A claim that fails is reported, not fatal. resumed is
// false when the agent started from the handoff note instead of its own
// conversation.
func (s *Service) ReceiveTransfer(ctx context.Context, projectID domain.ProjectID, t domain.SessionTransfer) (sess domain.Session, resumed bool, warnings []string, err error) {
	tc, err := s.transfers()
	if err != nil {
		return domain.Session{}, false, nil, err
	}
	orchestrator, _, err := tc.ProjectOrchestrator(ctx, projectID)
	if err != nil {
		return domain.Session{}, false, nil, transferError(errors.Join(sessionmanager.ErrTransferUnconfirmed, err))
	}
	// Starting an orchestrator holds this lock too, so the project gets only one.
	unlock := func() {}
	if t.Kind == domain.KindOrchestrator {
		unlock = s.lockOrchestratorProject(projectID)
	}
	prompt := transferResumeNote(t, orchestrator)
	arriving := t
	arriving.Parent = nil
	if s.moveParents != nil && t.Kind != domain.KindOrchestrator {
		kept, err := s.moveParents.OrchestratorOf(ctx, projectID, t.Parent)
		if err != nil {
			return domain.Session{}, false, nil, transferError(errors.Join(sessionmanager.ErrTransferUnconfirmed, err))
		}
		if kept != nil {
			arriving.Parent = t.Parent
			prompt = workerResumeNote(t, fmt.Sprintf("You still report to the orchestrator %s, which runs %s; `ao report` and `ao send` reach it from here.", kept.ID, kept.Where()))
		}
	}
	rec, err := tc.ReceiveTransfer(ctx, projectID, arriving, prompt)
	unlock()
	if err != nil {
		return domain.Session{}, false, nil, transferError(err)
	}
	if s.moveParents != nil {
		if err := s.moveParents.MovedHere(ctx, rec.ID, t.Parent); err != nil {
			return domain.Session{}, false, nil, transferError(errors.Join(sessionmanager.ErrTransferUnconfirmed, err))
		}
	}
	var effects []sessionmanager.ReceiveEffect
	if t.Mode == domain.SessionModeChat && t.Native != nil {
		effects = append(effects, sessionmanager.ReceiveEffect{Key: "chat", Apply: func(bool) string {
			if rec.Mode != domain.SessionModeChat && s.switchMovedSessionToChat(ctx, rec.ID) != nil {
				return movedChatInTerminal
			}
			return ""
		}})
	}
	for _, pr := range t.PullRequests {
		effects = append(effects, sessionmanager.ReceiveEffect{Key: "pr:" + pr, Apply: func(first bool) string {
			if _, err := s.ClaimPR(ctx, rec.ID, pr, ClaimPROptions{AllowTakeover: first}); err != nil {
				return fmt.Sprintf("Could not claim %s here: %v", pr, err)
			}
			return ""
		}})
	}
	resumed, warnings, err = tc.ConfirmReceive(ctx, t, rec, effects)
	if err != nil {
		return domain.Session{}, false, nil, transferError(errors.Join(sessionmanager.ErrTransferUnconfirmed, err))
	}
	if t.Artifacts != nil && t.Artifacts.Files > 0 {
		warnings = append(warnings, fmt.Sprintf("Its artifact files (%d) stayed on %s. Open them there from the archived session.", t.Artifacts.Files, t.Source.Label))
	}
	sess, err = s.Get(ctx, rec.ID)
	if err != nil {
		return domain.Session{}, false, nil, transferError(errors.Join(sessionmanager.ErrTransferUnconfirmed, err))
	}
	return sess, resumed, warnings, nil
}

// transferResumeNote is the first turn of a resumed moved conversation.
// orchestrator is this project's live orchestrator, empty when it has none.
func transferResumeNote(t domain.SessionTransfer, orchestrator domain.SessionID) string {
	if t.Kind == domain.KindOrchestrator {
		return fmt.Sprintf("This orchestrator just moved to another computer from %s, with the whole project. File paths in this conversation were updated to this computer's worktree. Its workers are moving here too, and a message gives each one's new session ID as it arrives. Sessions on %s can no longer be reached.%s Reply with one line saying you are ready, then wait for the user.", t.Source.Label, t.Source.Label, artifactsStayedNote(t))
	}
	if orchestrator != "" {
		return workerResumeNote(t, fmt.Sprintf("You now report to the orchestrator %s on this computer; the one on %s cannot be reached from here.", orchestrator, t.Source.Label))
	}
	return workerResumeNote(t, fmt.Sprintf("This project has no orchestrator on this computer, and the one on %s cannot be reached from here.", t.Source.Label))
}

func workerResumeNote(t domain.SessionTransfer, orchestrator string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "This session just moved to another computer from %s.", t.Source.Label)
	b.WriteString(" File paths in this conversation were updated to this computer's worktree.")
	fmt.Fprintf(&b, " The branch %s", t.Branch)
	if t.PreservedRef != "" {
		b.WriteString(" and your uncommitted changes")
	}
	b.WriteString(" came with it; check `git status` before relying on earlier output.")
	b.WriteString(artifactsStayedNote(t))
	if len(t.PullRequests) > 0 {
		fmt.Fprintf(&b, " This session now owns %s.", strings.Join(t.PullRequests, ", "))
	}
	fmt.Fprintf(&b, " %s", orchestrator)
	b.WriteString(" Reply with one line saying you are ready, then wait for the user.")
	return b.String()
}

// CommitTransfer marks a moved session and ends it here.
func (s *Service) CommitTransfer(ctx context.Context, id domain.SessionID, transferID string, dest domain.SessionTransferDestination) (domain.SessionMovedTo, error) {
	tc, err := s.transfers()
	if err != nil {
		return domain.SessionMovedTo{}, err
	}
	moved, err := tc.CommitTransfer(ctx, id, transferID, dest)
	return moved, transferError(err)
}

// SessionMovedTo reports where a moved session continues.
func (s *Service) SessionMovedTo(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error) {
	tc, ok := s.manager.(transferCommander)
	if !ok {
		return domain.SessionMovedTo{}, false, nil
	}
	return tc.SessionMovedTo(ctx, id)
}

// transferError gives transfer refusals stable API codes.
func transferError(err error) error {
	if err == nil {
		return nil
	}
	msg := strings.TrimPrefix(err.Error(), "session: ")
	switch {
	// First: it wraps why the start failed, which says nothing about what still runs.
	case errors.Is(err, sessionmanager.ErrTransferUnconfirmed):
		return apierr.Conflict("TRANSFER_UNCONFIRMED", shortenTransferText(msg), nil)
	case errors.Is(err, sessionmanager.ErrNotFound):
		return apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	case errors.Is(err, sessionmanager.ErrTransferAgentBusy):
		return apierr.Conflict("TRANSFER_AGENT_BUSY", msg, nil)
	case errors.Is(err, sessionmanager.ErrTransferOrchestratorExists):
		return apierr.Conflict("TRANSFER_ORCHESTRATOR_EXISTS", "That computer already runs an orchestrator for this project.", nil)
	case errors.Is(err, sessionmanager.ErrTransferRepoMismatch):
		return apierr.Conflict("TRANSFER_REPO_MISMATCH", "The project on that computer is a different repository.", nil)
	case errors.Is(err, ports.ErrTransferBranchDiverged):
		return apierr.Conflict("TRANSFER_BRANCH_DIVERGED", fmt.Sprintf("Branch %s on that computer has commits this session does not. Push or delete it there, then move the session.", transferDetail(err, ports.ErrTransferBranchDiverged)), nil)
	case errors.Is(err, sessionmanager.ErrTransferPreservedMismatch):
		return apierr.Conflict("TRANSFER_PRESERVED_MISMATCH", msg, nil)
	case errors.Is(err, ports.ErrWorkspaceBranchCheckedOutElsewhere):
		return apierr.Conflict("TRANSFER_BRANCH_IN_USE", fmt.Sprintf("The branch is in use on that computer: %s. Close it there, then move the session.", transferDetail(err, ports.ErrWorkspaceBranchCheckedOutElsewhere)), nil)
	case errors.Is(err, ports.ErrTransferGitBusy):
		doing := transferDetail(err, ports.ErrTransferGitBusy)
		text := "Git is in the middle of " + doing + " here. Finish or abort it, then move the session."
		if doing == "unresolved conflicts" {
			text = "Git has unresolved conflicts here. Resolve or undo them, then move the session."
		}
		return apierr.Conflict("TRANSFER_GIT_BUSY", text, nil)
	case errors.Is(err, ports.ErrTransferNestedRepo):
		return apierr.Conflict("TRANSFER_NESTED_REPO", fmt.Sprintf("The folder %s is its own git repository, which a move cannot carry. Move it out, or add it to .gitignore, then move the session.", transferDetail(err, ports.ErrTransferNestedRepo)), nil)
	case errors.Is(err, ports.ErrTransferSubmodule):
		return apierr.Conflict("TRANSFER_SUBMODULE", fmt.Sprintf("The submodule %s has work that is not pushed, which a move cannot carry. Commit and push it, then move the session.", transferDetail(err, ports.ErrTransferSubmodule)), nil)
	case errors.Is(err, ports.ErrTransferLFS):
		return apierr.Conflict("TRANSFER_LFS", "This work has Git LFS files that are not pushed, which a move cannot carry. Commit and push them, then move the session.", nil)
	case errors.Is(err, sessionmanager.ErrTransferTooLarge):
		return apierr.Conflict("TRANSFER_TOO_LARGE", fmt.Sprintf("The unpushed work is %s, over the %d MB a move carries. Push the branch, then move the session.", transferDetail(err, sessionmanager.ErrTransferTooLarge), sessionmanager.MaxTransferArchiveBytes>>20), nil)
	case errors.Is(err, ports.ErrTransferFetch):
		return apierr.Conflict("TRANSFER_FETCH_FAILED", "Could not bring in the moved work: "+transferDetail(err, ports.ErrTransferFetch), nil)
	case errors.Is(err, ports.ErrDetachedHead):
		return apierr.Conflict("TRANSFER_DETACHED_HEAD", "The session's folder has no branch checked out. Check out a branch, then move the session.", nil)
	case errors.Is(err, sessionmanager.ErrSessionMovedToHost), errors.Is(err, sessionmanager.ErrSessionMoved):
		return apierr.Conflict("SESSION_MOVED", msg, nil)
	case errors.Is(err, sessionmanager.ErrTransferPending):
		return apierr.Conflict("TRANSFER_PENDING", msg, nil)
	case errors.Is(err, sessionmanager.ErrTransferNotPending):
		return apierr.Conflict("TRANSFER_NOT_PENDING", msg, nil)
	case errors.Is(err, sessionmanager.ErrClientRequestConflict):
		return apierr.Conflict("TRANSFER_CONFLICT", "That computer already received a different move with this ID.", nil)
	case errors.Is(err, sessionmanager.ErrTransferDefaultBranch):
		return apierr.Conflict("TRANSFER_DEFAULT_BRANCH", msg, nil)
	case errors.Is(err, sessionmanager.ErrTransferArchive):
		return apierr.Invalid("TRANSFER_ARCHIVE_INVALID", msg, nil)
	case errors.Is(err, sessionmanager.ErrTransferUnsupported):
		return apierr.Invalid("TRANSFER_UNSUPPORTED", msg, nil)
	case errors.Is(err, ports.ErrWorkspaceBranchInvalid):
		return apierr.Invalid("TRANSFER_UNSUPPORTED", msg, nil)
	}
	// Receive spawns a session, so spawn failures (missing tmux, agent binary) keep their codes.
	mapped := mapSessionError(err)
	var apiErr *apierr.Error
	if errors.As(mapped, &apiErr) {
		return mapped
	}
	// Anything else is this computer's own problem, such as a file it cannot
	// read, which the user can only fix when told.
	return apierr.Internal("TRANSFER_FAILED", "The move failed: "+shortenTransferText(msg))
}

// shortenTransferText keeps the end of an error, where the cause is.
func shortenTransferText(text string) string {
	runes := []rune(strings.Join(strings.Fields(text), " "))
	if len(runes) > 300 {
		runes = append([]rune("..."), runes[len(runes)-297:]...)
	}
	return string(runes)
}

// transferDetail is what an error says after the sentinel it wraps.
func transferDetail(err, sentinel error) string {
	_, detail, _ := strings.Cut(err.Error(), sentinel.Error()+": ")
	return detail
}

// MachineName is this computer's hostname without the ".local" suffix, used
// when the app has only "This computer" to call it.
func MachineName() string {
	name, _ := os.Hostname()
	if name = strings.TrimSuffix(name, ".local"); name == "" {
		return "another computer"
	}
	return name
}
