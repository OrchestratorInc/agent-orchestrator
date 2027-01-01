// Package sessionfolder groups a project's sessions into folders for its list. Standalone sessions take the
// project id domain.StandaloneLinkProject.
package sessionfolder

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// MaxNameLength bounds a folder name, in characters.
const MaxNameLength = 80

var folderIDPattern = regexp.MustCompile(`^fld_[0-9a-f]{12}$`)

// Store persists folders and which sessions are in them.
type Store interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ListSessionFolders(ctx context.Context, projectID domain.ProjectID) ([]domain.SessionFolder, error)
	CreateSessionFolder(ctx context.Context, folder domain.SessionFolder) (id string, created bool, refused domain.SessionID, err error)
	RenameSessionFolder(ctx context.Context, projectID domain.ProjectID, id, name string) (found, taken bool, err error)
	DeleteSessionFolder(ctx context.Context, projectID domain.ProjectID, id string) (bool, error)
	FileSessions(ctx context.Context, projectID domain.ProjectID, folderID string, sessions []domain.SessionID) (found bool, refused domain.SessionID, err error)
}

// Service manages session folders. An agent session changes only its own project's.
type Service struct {
	store Store
}

// New returns a Service over store.
func New(store Store) *Service { return &Service{store: store} }

// List returns a project's folders, or every project's when projectID is empty.
func (s *Service) List(ctx context.Context, projectID domain.ProjectID) ([]domain.SessionFolder, error) {
	if projectID != "" {
		if err := s.requireProject(ctx, projectID); err != nil {
			return nil, err
		}
	}
	return s.store.ListSessionFolders(ctx, projectID)
}

// Create makes a folder and files sessions in it. A folder of the project that already has the name is used instead.
func (s *Service) Create(ctx context.Context, projectID domain.ProjectID, name string, sessions []domain.SessionID) (domain.SessionFolder, bool, error) {
	author, err := s.authorize(ctx, projectID)
	if err != nil {
		return domain.SessionFolder{}, false, err
	}
	if name, err = cleanName(name); err != nil {
		return domain.SessionFolder{}, false, err
	}
	if err := requireSessionIDs(sessions); err != nil {
		return domain.SessionFolder{}, false, err
	}
	newID, err := newFolderID()
	if err != nil {
		return domain.SessionFolder{}, false, err
	}
	id, created, refused, err := s.store.CreateSessionFolder(ctx, domain.SessionFolder{
		ID: newID, ProjectID: projectID, Name: name,
		CreatedBy: author, CreatedAt: time.Now().UTC(), SessionIDs: sessions,
	})
	if err != nil {
		return domain.SessionFolder{}, false, err
	}
	if refused != "" {
		return domain.SessionFolder{}, false, notInProject(refused, projectID)
	}
	folder, err := s.get(ctx, projectID, id)
	return folder, created, err
}

// Placement is the folder a new worker session is filed in as it is created: the project's folder with the id or
// name ref, or a new folder named ref, which the store makes with the session.
func (s *Service) Placement(ctx context.Context, projectID domain.ProjectID, ref string) (domain.SessionFolder, error) {
	author, err := s.authorize(ctx, projectID)
	if err != nil {
		return domain.SessionFolder{}, err
	}
	folders, err := s.store.ListSessionFolders(ctx, projectID)
	if err != nil {
		return domain.SessionFolder{}, err
	}
	ref = strings.Join(strings.Fields(ref), " ")
	if i := slices.IndexFunc(folders, func(f domain.SessionFolder) bool { return f.ID == ref }); i >= 0 {
		return folders[i], nil
	}
	if i := slices.IndexFunc(folders, func(f domain.SessionFolder) bool { return strings.EqualFold(f.Name, ref) }); i >= 0 {
		return folders[i], nil
	}
	if folderIDPattern.MatchString(ref) {
		return domain.SessionFolder{}, notFound(ref)
	}
	name, err := cleanName(ref)
	if err != nil {
		return domain.SessionFolder{}, err
	}
	id, err := newFolderID()
	if err != nil {
		return domain.SessionFolder{}, err
	}
	return domain.SessionFolder{ID: id, ProjectID: projectID, Name: name, CreatedBy: author, CreatedAt: time.Now().UTC()}, nil
}

// Rename changes a folder's name.
func (s *Service) Rename(ctx context.Context, projectID domain.ProjectID, id, name string) (domain.SessionFolder, error) {
	if _, err := s.authorize(ctx, projectID); err != nil {
		return domain.SessionFolder{}, err
	}
	name, err := cleanName(name)
	if err != nil {
		return domain.SessionFolder{}, err
	}
	found, taken, err := s.store.RenameSessionFolder(ctx, projectID, id, name)
	switch {
	case err != nil:
		return domain.SessionFolder{}, err
	case !found:
		return domain.SessionFolder{}, notFound(id)
	case taken:
		return domain.SessionFolder{}, apierr.Conflict("SESSION_FOLDER_NAME_TAKEN", fmt.Sprintf("This project already has a folder named %q.", name), nil)
	}
	return s.get(ctx, projectID, id)
}

// Delete removes a folder. Its sessions stay in the project's list.
func (s *Service) Delete(ctx context.Context, projectID domain.ProjectID, id string) error {
	if _, err := s.authorize(ctx, projectID); err != nil {
		return err
	}
	found, err := s.store.DeleteSessionFolder(ctx, projectID, id)
	if err == nil && !found {
		return notFound(id)
	}
	return err
}

// File moves sessions into a folder, or out of any folder when folderID is empty. It moves all of them or none.
func (s *Service) File(ctx context.Context, projectID domain.ProjectID, folderID string, sessions []domain.SessionID) error {
	if _, err := s.authorize(ctx, projectID); err != nil {
		return err
	}
	if len(sessions) == 0 {
		return apierr.Invalid("SESSIONS_REQUIRED", "Name at least one session.", nil)
	}
	if err := requireSessionIDs(sessions); err != nil {
		return err
	}
	found, refused, err := s.store.FileSessions(ctx, projectID, folderID, sessions)
	switch {
	case err != nil:
		return err
	case !found:
		return notFound(folderID)
	case refused != "":
		return notInProject(refused, projectID)
	}
	return nil
}

// CheckCaller refuses a caller that may not change the project's folders. It changes nothing.
func (s *Service) CheckCaller(ctx context.Context, projectID domain.ProjectID) error {
	_, err := s.authorize(ctx, projectID)
	return err
}

// authorize refuses an agent session outside the project, and one this daemon does not know. It returns the agent
// session that asked, or "" for the user.
func (s *Service) authorize(ctx context.Context, projectID domain.ProjectID) (domain.SessionID, error) {
	if err := s.requireProject(ctx, projectID); err != nil {
		return "", err
	}
	id := domain.SessionID(caller.From(ctx))
	if id == "" {
		return "", nil
	}
	session, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return "", err
	}
	if !ok || cmp.Or(session.ProjectID, domain.StandaloneLinkProject) != projectID {
		return "", apierr.Forbidden("SESSION_FOLDER_OTHER_PROJECT", "An agent can change only the folders of its own project.")
	}
	return id, nil
}

func (s *Service) requireProject(ctx context.Context, id domain.ProjectID) error {
	if id == domain.StandaloneLinkProject {
		return nil
	}
	project, ok, err := s.store.GetProject(ctx, string(id))
	if err != nil {
		return err
	}
	if !ok || !project.ArchivedAt.IsZero() {
		return apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	return nil
}

func (s *Service) get(ctx context.Context, projectID domain.ProjectID, id string) (domain.SessionFolder, error) {
	folders, err := s.store.ListSessionFolders(ctx, projectID)
	if err != nil {
		return domain.SessionFolder{}, err
	}
	i := slices.IndexFunc(folders, func(f domain.SessionFolder) bool { return f.ID == id })
	if i < 0 {
		return domain.SessionFolder{}, notFound(id)
	}
	return folders[i], nil
}

func newFolderID() (string, error) {
	raw := make([]byte, 6)
	if _, err := rand.Read(raw); err != nil {
		return "", errors.Errorf("make folder id: %w", err)
	}
	return "fld_" + hex.EncodeToString(raw), nil
}

func cleanName(name string) (string, error) {
	name = strings.Join(strings.Fields(name), " ")
	if name == "" || utf8.RuneCountInString(name) > MaxNameLength {
		return "", apierr.Invalid("INVALID_FOLDER_NAME", fmt.Sprintf("A folder name has 1 to %d characters.", MaxNameLength), nil)
	}
	return name, nil
}

func requireSessionIDs(sessions []domain.SessionID) error {
	if slices.ContainsFunc(sessions, func(id domain.SessionID) bool { return strings.TrimSpace(string(id)) == "" }) {
		return apierr.Invalid("INVALID_SESSION_ID", "A session id cannot be empty.", nil)
	}
	return nil
}

func notFound(id string) error {
	return apierr.NotFound("SESSION_FOLDER_NOT_FOUND", fmt.Sprintf("This project has no folder %s.", id))
}

func notInProject(id domain.SessionID, projectID domain.ProjectID) error {
	return apierr.Invalid("SESSION_NOT_IN_PROJECT", fmt.Sprintf("%s is not a worker session of project %s, so nothing was filed.", id, projectID), nil)
}
