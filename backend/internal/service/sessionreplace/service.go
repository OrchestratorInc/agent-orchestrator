// Package sessionreplace starts a new chat session in the worktree and on the
// branch of a session that cannot resume. The new session gets a handoff note
// made from saved data. The earlier session and its task claims stay as they
// are.
package sessionreplace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Refusal codes. The desktop shows Message to the user.
const (
	CodeOrchestrator     = "REPLACE_ORCHESTRATOR"
	CodeNotChat          = "REPLACE_NOT_CHAT"
	CodeTerminated       = "REPLACE_SESSION_TERMINATED"
	CodeNoWorkspace      = "REPLACE_NO_WORKSPACE"
	CodeWorkspaceProject = "REPLACE_WORKSPACE_PROJECT"
	CodeCanResume        = "REPLACE_CAN_RESUME"
)

var refusalMessages = map[string]string{
	CodeOrchestrator:     "An orchestrator cannot be replaced here.",
	CodeNotChat:          "Only a chat session can be replaced here.",
	CodeTerminated:       "This session was stopped. Restore it, or start a new task.",
	CodeNoWorkspace:      "The worktree or the branch of this session is not saved, or the worktree is missing.",
	CodeWorkspaceProject: "A multi-repo workspace cannot be shared with a new session.",
	CodeCanResume:        "This session can resume. Resume it instead.",
}

// ErrSessionNotFound means the earlier session does not exist.
var ErrSessionNotFound = errors.New("session not found")

// ErrNoteRequired means the note to send is empty.
var ErrNoteRequired = errors.New("handoff note is required")

// Refusal is a reason a session cannot be replaced now.
type Refusal struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (r *Refusal) Error() string { return r.Code + ": " + r.Message }

func refuse(code string) *Refusal { return &Refusal{Code: code, Message: refusalMessages[code]} }

// Sessions reads session records.
type Sessions interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}

// Spawner starts the new session. A repeated client request id returns the
// session the first request made.
type Spawner interface {
	Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error)
}

// Links stores which session replaces which.
type Links interface {
	RecordSessionReplacement(ctx context.Context, replacement domain.SessionReplacement) error
	GetSessionReplacing(ctx context.Context, newID domain.SessionID) (domain.SessionReplacement, bool, error)
	ListSessionReplacedBy(ctx context.Context, oldID domain.SessionID) ([]domain.SessionReplacement, error)
}

// PRs lists the pull requests a session owns.
type PRs interface {
	ListPRFactsForSession(ctx context.Context, id domain.SessionID) ([]domain.PRFacts, error)
}

// Accounts finds the provider account of a session.
type Accounts interface {
	SessionAccountID(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) (string, error)
}

// Deps wires the service. Sessions, Spawner, Links, Turns and NeedsResume are
// required. The other values are optional: without them the note leaves out
// that part.
type Deps struct {
	Sessions Sessions
	Spawner  Spawner
	Links    Links
	PRs      PRs
	Accounts Accounts
	// Turns returns the saved turns of a session, oldest first.
	Turns func(ctx context.Context, id domain.SessionID) ([]domain.HandoffTurn, error)
	// ChangedFiles lists the files changed in a worktree.
	ChangedFiles func(ctx context.Context, rec domain.SessionRecord) []string
	// Claims lists the task claims the session holds in the team queue.
	Claims func(ctx context.Context, rec domain.SessionRecord) ([]Claim, error)
	// NeedsResume reports that the session's agent is not running and a normal
	// resume is the first choice.
	NeedsResume func(ctx context.Context, id domain.SessionID) (bool, error)
	Log         *slog.Logger
}

// Service replaces a session that cannot resume.
type Service struct{ deps Deps }

// New returns the service.
func New(deps Deps) *Service {
	if deps.Log == nil {
		deps.Log = slog.Default()
	}
	return &Service{deps: deps}
}

// Link names a session on the other side of a replacement.
type Link struct {
	SessionID domain.SessionID `json:"sessionId"`
	Title     string           `json:"title"`
	// Exists is false once that session is deleted.
	Exists bool `json:"exists"`
}

// Preview is what the desktop shows before the user starts the new session.
type Preview struct {
	Allowed bool
	Refusal *Refusal
	// Note is the first message of the new session. The user can edit it.
	Note          string
	Branch        string
	WorkspacePath string
	Claims        []Claim
	ClaimsUnknown bool
	// Replaces is the session this one replaced, if any.
	Replaces *Link
	// ReplacedBy are the sessions that took over this one.
	ReplacedBy []Link
}

// Preview checks if the session can be replaced and builds the note.
func (s *Service) Preview(ctx context.Context, id domain.SessionID) (Preview, error) {
	rec, err := s.load(ctx, id)
	if err != nil {
		return Preview{}, err
	}
	out := Preview{Branch: rec.Metadata.Branch, WorkspacePath: rec.Metadata.WorkspacePath}
	if err := s.links(ctx, rec, &out); err != nil {
		return Preview{}, err
	}
	if refusal, err := s.check(ctx, rec); err != nil {
		return Preview{}, err
	} else if refusal != nil {
		out.Refusal = refusal
		return out, nil
	}
	input, err := s.noteInput(ctx, rec)
	if err != nil {
		return Preview{}, err
	}
	out.Allowed = true
	out.Claims, out.ClaimsUnknown = input.Claims, input.ClaimsUnknown
	out.Note = BuildNote(input)
	return out, nil
}

// Start starts the new session with note as its first message. An empty note
// is refused: the user sees and confirms the note first. The same
// clientRequestID returns the same new session.
func (s *Service) Start(ctx context.Context, id domain.SessionID, clientRequestID, note string) (domain.SessionRecord, error) {
	if strings.TrimSpace(note) == "" {
		return domain.SessionRecord{}, ErrNoteRequired
	}
	rec, err := s.load(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if refusal, err := s.check(ctx, rec); err != nil {
		return domain.SessionRecord{}, err
	} else if refusal != nil {
		return domain.SessionRecord{}, refusal
	}
	cfg := ports.SpawnConfig{
		ProjectID:         rec.ProjectID,
		ClientRequestID:   clientRequestID,
		ClientRequestHash: requestHash(rec.ID),
		Kind:              domain.KindWorker,
		Harness:           rec.Harness,
		Prompt:            note,
		AgentConfig: ports.AgentConfig{
			Model: rec.Metadata.Model, Effort: rec.Metadata.Effort, Permissions: rec.Metadata.Permissions,
		},
		EffortOverride:      true,
		RequestedMode:       domain.SessionModeChat,
		DisplayName:         newTitle(rec),
		DisplayNameExplicit: true,
		KeepDisplayName:     true,
		Async:               true,
		AdoptWorkspace:      &ports.SpawnAdoptWorkspace{SourceSessionID: rec.ID},
	}
	if s.deps.Accounts != nil {
		account, err := s.deps.Accounts.SessionAccountID(ctx, rec.ID, rec.Harness)
		if err != nil {
			return domain.SessionRecord{}, fmt.Errorf("read account of %s: %w", rec.ID, err)
		}
		cfg.AgentAccountID = account
	}
	created, _, _, err := s.deps.Spawner.Spawn(ctx, cfg)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	// The insert ignores a repeat, so a retried request is safe.
	if err := s.deps.Links.RecordSessionReplacement(ctx, domain.SessionReplacement{
		NewSessionID: created.ID, OldSessionID: rec.ID, CreatedAt: time.Now().UTC(),
	}); err != nil {
		return domain.SessionRecord{}, err
	}
	return created, nil
}

func (s *Service) load(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	rec, found, err := s.deps.Sessions.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if !found {
		return domain.SessionRecord{}, ErrSessionNotFound
	}
	return rec, nil
}

// check returns the reason a session cannot be replaced, or nil.
func (s *Service) check(ctx context.Context, rec domain.SessionRecord) (*Refusal, error) {
	switch {
	case rec.Kind == domain.KindOrchestrator:
		return refuse(CodeOrchestrator), nil
	case domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat:
		return refuse(CodeNotChat), nil
	case rec.IsTerminated:
		return refuse(CodeTerminated), nil
	case rec.Metadata.WorkspaceRepoPath != "":
		return refuse(CodeWorkspaceProject), nil
	case rec.Metadata.WorkspacePath == "" || rec.Metadata.Branch == "":
		return refuse(CodeNoWorkspace), nil
	}
	if info, err := os.Stat(rec.Metadata.WorkspacePath); err != nil || !info.IsDir() {
		return refuse(CodeNoWorkspace), nil
	}
	needs, err := s.deps.NeedsResume(ctx, rec.ID)
	if err != nil {
		return nil, err
	}
	if !needs {
		return refuse(CodeCanResume), nil
	}
	return nil, nil
}

func (s *Service) noteInput(ctx context.Context, rec domain.SessionRecord) (NoteInput, error) {
	in := NoteInput{
		SessionID:     rec.ID,
		Title:         Title(rec),
		Project:       string(rec.ProjectID),
		WorkspacePath: rec.Metadata.WorkspacePath,
		Branch:        rec.Metadata.Branch,
		OriginalTask:  rec.Metadata.Prompt,
	}
	if s.deps.Turns != nil {
		turns, err := s.deps.Turns(ctx, rec.ID)
		if err != nil {
			return NoteInput{}, fmt.Errorf("read turns of %s: %w", rec.ID, err)
		}
		in.Turns = turns
	}
	if s.deps.ChangedFiles != nil {
		in.ChangedFiles = s.deps.ChangedFiles(ctx, rec)
	}
	if s.deps.PRs != nil {
		prs, err := s.deps.PRs.ListPRFactsForSession(ctx, rec.ID)
		if err != nil {
			return NoteInput{}, fmt.Errorf("read pull requests of %s: %w", rec.ID, err)
		}
		for _, pr := range prs {
			if pr.Merged || pr.Closed {
				continue
			}
			in.PRs = append(in.PRs, PR{
				URL: pr.URL, Number: pr.Number, Draft: pr.Draft, Branch: pr.SourceBranch, Target: pr.TargetBranch,
				CI: string(pr.CI), Review: string(pr.Review),
			})
		}
	}
	if s.deps.Claims != nil {
		claims, err := s.deps.Claims(ctx, rec)
		if err != nil {
			// The note still helps without the claims; it says they are unknown.
			s.deps.Log.Debug("session replace: read task claims", "session", rec.ID, "err", err)
			in.ClaimsUnknown = true
		}
		in.Claims = claims
	}
	return in, nil
}

func (s *Service) links(ctx context.Context, rec domain.SessionRecord, out *Preview) error {
	if replaced, found, err := s.deps.Links.GetSessionReplacing(ctx, rec.ID); err != nil {
		return err
	} else if found {
		link := s.link(ctx, replaced.OldSessionID)
		out.Replaces = &link
	}
	list, err := s.deps.Links.ListSessionReplacedBy(ctx, rec.ID)
	if err != nil {
		return err
	}
	for _, item := range list {
		out.ReplacedBy = append(out.ReplacedBy, s.link(ctx, item.NewSessionID))
	}
	return nil
}

func (s *Service) link(ctx context.Context, id domain.SessionID) Link {
	link := Link{SessionID: id, Title: string(id)}
	if rec, found, err := s.deps.Sessions.GetSession(ctx, id); err == nil && found {
		link.Title, link.Exists = Title(rec), true
	}
	return link
}

// Title is the name of a session in a note or a link.
func Title(rec domain.SessionRecord) string {
	if name := strings.TrimSpace(rec.DisplayName); name != "" {
		return name
	}
	if prompt := strings.TrimSpace(rec.Metadata.Prompt); prompt != "" {
		line, _, _ := strings.Cut(prompt, "\n")
		return strings.TrimSpace(line)
	}
	return string(rec.ID)
}

func newTitle(rec domain.SessionRecord) string { return Title(rec) + " (new session)" }

func requestHash(old domain.SessionID) string {
	sum := sha256.Sum256([]byte("session-replace\x00" + string(old)))
	return hex.EncodeToString(sum[:])
}
