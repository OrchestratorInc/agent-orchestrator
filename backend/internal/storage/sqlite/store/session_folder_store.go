package store

import (
	"cmp"
	"context"
	"database/sql"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ListSessionFolders returns a project's folders, oldest first, or every active project's and the standalone
// sessions' when projectID is empty.
func (s *Store) ListSessionFolders(ctx context.Context, projectID domain.ProjectID) ([]domain.SessionFolder, error) {
	var every int64
	if projectID == "" {
		every = 1
	}
	tx, err := s.readDB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, errors.Errorf("list session folders: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	folders, err := q.ListSessionFolders(ctx, gen.ListSessionFoldersParams{EveryProject: every, ProjectID: folderProject(projectID)})
	if err != nil {
		return nil, errors.Errorf("list session folders: %w", err)
	}
	members, err := q.ListSessionFolderMembers(ctx, gen.ListSessionFolderMembersParams{EveryProject: every, ProjectID: folderProject(projectID)})
	if err != nil {
		return nil, errors.Errorf("list session folder members: %w", err)
	}
	sessions := map[string][]domain.SessionID{}
	for _, m := range members {
		sessions[m.FolderID] = append(sessions[m.FolderID], domain.SessionID(m.SessionID))
	}
	out := make([]domain.SessionFolder, 0, len(folders))
	for _, f := range folders {
		out = append(out, domain.SessionFolder{
			ID: f.ID, ProjectID: cmp.Or(domain.ProjectID(f.ProjectID), domain.StandaloneLinkProject), Name: f.Name,
			CreatedBy: domain.SessionID(f.CreatedBy), CreatedAt: f.CreatedAt, SessionIDs: sessions[f.ID],
		})
	}
	return out, nil
}

// CreateSessionFolder adds a folder and files sessions in it, or files them in the project's folder that already
// has the name. It returns the folder's id and whether it is new. When a session cannot be filed nothing changes
// and refused names it.
func (s *Store) CreateSessionFolder(ctx context.Context, folder domain.SessionFolder) (id string, created bool, refused domain.SessionID, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err = s.inTx(ctx, "create session folder", func(q *gen.Queries) error {
		n, err := q.InsertSessionFolder(ctx, gen.InsertSessionFolderParams{
			ID: folder.ID, ProjectID: folderProject(folder.ProjectID), Name: folder.Name,
			CreatedBy: string(folder.CreatedBy), CreatedAt: folder.CreatedAt,
		})
		if err != nil {
			return err
		}
		created, id = n > 0, folder.ID
		if !created {
			if id, err = q.GetSessionFolderIDByName(ctx, gen.GetSessionFolderIDByNameParams{ProjectID: folderProject(folder.ProjectID), Name: folder.Name}); err != nil {
				return err
			}
		}
		refused, err = fileSessions(ctx, q, folder.ProjectID, id, folder.SessionIDs)
		return err
	})
	if refused != "" {
		return "", false, refused, nil
	}
	return id, created, "", err
}

// RenameSessionFolder renames a project's folder. taken is set when another folder of the project has the name.
func (s *Store) RenameSessionFolder(ctx context.Context, projectID domain.ProjectID, id, name string) (found, taken bool, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err = s.inTx(ctx, "rename session folder", func(q *gen.Queries) error {
		other, err := q.GetSessionFolderIDByName(ctx, gen.GetSessionFolderIDByNameParams{ProjectID: folderProject(projectID), Name: name})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && other != id {
			taken = true
			found, err = q.IsSessionFolderInProject(ctx, gen.IsSessionFolderInProjectParams{ID: id, ProjectID: folderProject(projectID)})
			return err
		}
		n, err := q.RenameSessionFolder(ctx, gen.RenameSessionFolderParams{ID: id, ProjectID: folderProject(projectID), Name: name})
		found = n > 0
		return err
	})
	return found, taken, err
}

// DeleteSessionFolder removes a project's folder. Its sessions stay, in no folder.
func (s *Store) DeleteSessionFolder(ctx context.Context, projectID domain.ProjectID, id string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteSessionFolder(ctx, gen.DeleteSessionFolderParams{ID: id, ProjectID: folderProject(projectID)})
	if err != nil {
		return false, errors.Errorf("delete session folder %s: %w", id, err)
	}
	return n > 0, nil
}

// FileSessions moves a project's worker sessions into its folder, or out of any folder when folderID is empty.
// When the folder is missing or a session cannot be filed nothing changes; refused names the session.
func (s *Store) FileSessions(ctx context.Context, projectID domain.ProjectID, folderID string, sessions []domain.SessionID) (found bool, refused domain.SessionID, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err = s.inTx(ctx, "file sessions", func(q *gen.Queries) error {
		found = true
		if folderID != "" {
			var err error
			if found, err = q.IsSessionFolderInProject(ctx, gen.IsSessionFolderInProjectParams{ID: folderID, ProjectID: folderProject(projectID)}); err != nil || !found {
				return err
			}
		}
		var err error
		refused, err = fileSessions(ctx, q, projectID, folderID, sessions)
		return err
	})
	if refused != "" {
		err = nil
	}
	return found, refused, err
}

// fileNewSession files a session in the caller's transaction. A folder the project no longer has under its id is
// found or made by its name.
func fileNewSession(ctx context.Context, q *gen.Queries, id domain.SessionID, folder domain.SessionFolder) error {
	project := folderProject(folder.ProjectID)
	found, err := q.IsSessionFolderInProject(ctx, gen.IsSessionFolderInProjectParams{ID: folder.ID, ProjectID: project})
	if err != nil {
		return err
	}
	if !found {
		if _, err := q.InsertSessionFolder(ctx, gen.InsertSessionFolderParams{
			ID: folder.ID, ProjectID: project, Name: folder.Name, CreatedBy: string(folder.CreatedBy), CreatedAt: folder.CreatedAt,
		}); err != nil {
			return err
		}
		if folder.ID, err = q.GetSessionFolderIDByName(ctx, gen.GetSessionFolderIDByNameParams{ProjectID: project, Name: folder.Name}); err != nil {
			return err
		}
	}
	if _, err := fileSessions(ctx, q, folder.ProjectID, folder.ID, []domain.SessionID{id}); err != nil {
		return errors.Errorf("file %s in folder %q: %w", id, folder.Name, err)
	}
	return nil
}

var errSessionNotFiled = errors.New("session cannot be filed")

// fileSessions returns errSessionNotFiled with the first session the project does not list, so the caller's
// transaction rolls back.
func fileSessions(ctx context.Context, q *gen.Queries, projectID domain.ProjectID, folderID string, sessions []domain.SessionID) (domain.SessionID, error) {
	for _, id := range sessions {
		ok, err := q.IsListedInProject(ctx, gen.IsListedInProjectParams{SessionID: id, ProjectID: folderProject(projectID)})
		if err != nil {
			return "", err
		}
		if !ok {
			return id, errSessionNotFiled
		}
		if folderID == "" {
			err = q.TakeSessionOutOfFolder(ctx, string(id))
		} else {
			err = q.PutSessionInFolder(ctx, gen.PutSessionInFolderParams{SessionID: string(id), FolderID: folderID})
		}
		if err != nil {
			return "", err
		}
	}
	return "", nil
}

// folderProject is the project_id the folder queries take: empty for standalone sessions.
func folderProject(projectID domain.ProjectID) string {
	if projectID == domain.StandaloneLinkProject {
		return ""
	}
	return string(projectID)
}
