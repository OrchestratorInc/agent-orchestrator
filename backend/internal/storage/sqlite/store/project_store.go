package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// UpsertProject inserts or replaces a registered project row.
func (s *Store) UpsertProject(ctx context.Context, r domain.ProjectRecord) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "upsert project", func(q *gen.Queries) error {
		config, err := configForUpsert(ctx, q, r)
		if err != nil {
			return err
		}
		if err := upsertProject(ctx, q, r, config); err != nil {
			return err
		}
		return saveDefaultColorsWith(ctx, q, r)
	})
}

// SaveProjectDefaultColors saves a default color for every active project that has neither a chosen nor a saved one,
// so projects from before default colors were saved keep the color they showed.
func (s *Store) SaveProjectDefaultColors(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "save project default colors", func(q *gen.Queries) error { return saveDefaultColors(ctx, q) })
}

// saveDefaultColorsWith keeps the default color r brings, as an imported project does, then saves the missing ones.
func saveDefaultColorsWith(ctx context.Context, q *gen.Queries, r domain.ProjectRecord) error {
	if r.DefaultColor != "" {
		if err := q.SetProjectDefaultColorIfUnset(ctx, gen.SetProjectDefaultColorIfUnsetParams{DefaultColor: r.DefaultColor, ID: domain.ProjectID(r.ID)}); err != nil {
			return err
		}
	}
	return saveDefaultColors(ctx, q)
}

func saveDefaultColors(ctx context.Context, q *gen.Queries) error {
	rows, err := q.ListProjects(ctx)
	if err != nil {
		return err
	}
	projects := make([]domain.ProjectRecord, 0, len(rows))
	for _, row := range rows {
		projects = append(projects, projectRowFromGen(row))
	}
	for id, color := range domain.NewOrchestratorDefaultColors(projects) {
		if err := q.SetProjectDefaultColorIfUnset(ctx, gen.SetProjectDefaultColorIfUnsetParams{DefaultColor: color, ID: domain.ProjectID(id)}); err != nil {
			return err
		}
	}
	return nil
}

// configForUpsert encodes r's config for its row: over the stored one when the
// row exists, so fields this version does not know are kept.
func configForUpsert(ctx context.Context, q *gen.Queries, r domain.ProjectRecord) (sql.NullString, error) {
	stored, err := q.GetProject(ctx, domain.ProjectID(r.ID))
	if errors.Is(err, sql.ErrNoRows) {
		return marshalProjectConfig(r.Config)
	}
	if err != nil {
		return sql.NullString{}, err
	}
	return encodeConfigOver(stored.Config, r.Config)
}

// UpsertWorkspaceProject inserts or replaces a workspace project and its child
// repository registry in one transaction. The child set replaces every scanned
// row; rows added through the repo API are kept.
func (s *Store) UpsertWorkspaceProject(ctx context.Context, r domain.ProjectRecord, repos []domain.WorkspaceRepoRecord) error {
	return s.writeWorkspaceProject(ctx, "upsert workspace project", r, repos, func(q *gen.Queries, config sql.NullString) error {
		return upsertProject(ctx, q, r, config)
	})
}

// ImportWorkspaceProject inserts or replaces a workspace project from an
// authoritative import source, including the source registration timestamp.
func (s *Store) ImportWorkspaceProject(ctx context.Context, r domain.ProjectRecord, repos []domain.WorkspaceRepoRecord) error {
	return s.writeWorkspaceProject(ctx, "import workspace project", r, repos, func(q *gen.Queries, config sql.NullString) error {
		return importProject(ctx, q, r, config)
	})
}

func (s *Store) writeWorkspaceProject(ctx context.Context, label string, r domain.ProjectRecord, repos []domain.WorkspaceRepoRecord, writeProject func(*gen.Queries, sql.NullString) error) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, label, func(q *gen.Queries) error {
		id := domain.ProjectID(r.ID)
		config, err := configForUpsert(ctx, q, r)
		if err != nil {
			return err
		}
		before, err := reposSignature(ctx, q, id)
		if err != nil {
			return err
		}
		if err := writeProject(q, config); err != nil {
			return err
		}
		if err := q.DeleteScannedWorkspaceReposByProject(ctx, id); err != nil {
			return err
		}
		for _, repo := range repos {
			if err := upsertWorkspaceRepo(ctx, q, id, repo); err != nil {
				return err
			}
		}
		if err := bumpIdentityRevisionIfReposChanged(ctx, q, id, before); err != nil {
			return err
		}
		return saveDefaultColorsWith(ctx, q, r)
	})
}

// ListWorkspaceRepos returns the registered direct child repos for a workspace project.
func (s *Store) ListWorkspaceRepos(ctx context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error) {
	rows, err := s.qr.ListWorkspaceRepos(ctx, domain.ProjectID(projectID))
	if err != nil {
		return nil, errors.Errorf("list workspace repos for %s: %w", projectID, err)
	}
	out := make([]domain.WorkspaceRepoRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.WorkspaceRepoRecord{
			ProjectID:     row.ProjectID,
			Name:          row.Name,
			RelativePath:  row.RelativePath,
			RepoOriginURL: row.RepoOriginURL,
			DefaultBranch: row.DefaultBranch,
			RegisteredAt:  row.RegisteredAt,
			GitStatus:     domain.GitStatus(row.GitStatus),
			SourcePath:    row.SourcePath,
			Setup:         unmarshalWorkspaceRepoSetup(row.Setup),
			Origin:        domain.WorkspaceRepoOrigin(row.Origin),
		})
	}
	return out, nil
}

func upsertWorkspaceRepo(ctx context.Context, q *gen.Queries, projectID domain.ProjectID, repo domain.WorkspaceRepoRecord) error {
	setup, err := json.Marshal(repo.Setup)
	if err != nil {
		return errors.Errorf("encode setup for workspace repo %s: %w", repo.Name, err)
	}
	return q.UpsertWorkspaceRepo(ctx, gen.UpsertWorkspaceRepoParams{
		ProjectID:     projectID,
		Name:          repo.Name,
		RelativePath:  repo.RelativePath,
		RepoOriginURL: repo.RepoOriginURL,
		DefaultBranch: repo.DefaultBranch,
		RegisteredAt:  repo.RegisteredAt,
		GitStatus:     string(repo.GitStatus.WithDefault()),
		SourcePath:    repo.SourcePath,
		Setup:         string(setup),
		Origin:        string(repo.Origin.WithDefault()),
	})
}

func unmarshalWorkspaceRepoSetup(raw string) domain.WorkspaceRepoSetup {
	var setup domain.WorkspaceRepoSetup
	_ = json.Unmarshal([]byte(raw), &setup)
	return setup
}

func upsertProject(ctx context.Context, q *gen.Queries, r domain.ProjectRecord, config sql.NullString) error {
	kind := r.Kind.WithDefault()
	return q.UpsertProject(ctx, gen.UpsertProjectParams{
		ID:            domain.ProjectID(r.ID),
		Path:          r.Path,
		RepoOriginURL: r.RepoOriginURL,
		DisplayName:   r.DisplayName,
		RegisteredAt:  r.RegisteredAt,
		ArchivedAt:    nullTime(r.ArchivedAt),
		Config:        config,
		Kind:          string(kind),
		RootManaged:   boolInt(r.RootManaged),
	})
}

func importProject(ctx context.Context, q *gen.Queries, r domain.ProjectRecord, config sql.NullString) error {
	existingByID, err := q.GetProject(ctx, domain.ProjectID(r.ID))
	if err == nil {
		if existingByID.ArchivedAt.Valid {
			return &domain.ProjectImportConflictError{Conflict: domain.ProjectImportConflict{
				ProjectID:  r.ID,
				Path:       r.Path,
				Reason:     domain.ProjectImportConflictSameIDArchivedTarget,
				TargetID:   string(existingByID.ID),
				TargetPath: existingByID.Path,
			}}
		}
		if existingByID.Path != r.Path {
			return &domain.ProjectImportConflictError{Conflict: domain.ProjectImportConflict{
				ProjectID:  r.ID,
				Path:       r.Path,
				Reason:     domain.ProjectImportConflictSameIDDifferentActivePath,
				TargetID:   string(existingByID.ID),
				TargetPath: existingByID.Path,
			}}
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return errors.Errorf("check imported project id conflict: %w", err)
	}

	existingByPath, err := q.FindProjectByPath(ctx, r.Path)
	if err == nil {
		if existingByPath.ID != domain.ProjectID(r.ID) {
			return &domain.ProjectImportConflictError{Conflict: domain.ProjectImportConflict{
				ProjectID:  r.ID,
				Path:       r.Path,
				Reason:     domain.ProjectImportConflictSamePathDifferentActiveID,
				TargetID:   string(existingByPath.ID),
				TargetPath: existingByPath.Path,
			}}
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return errors.Errorf("check imported project path conflict: %w", err)
	}

	kind := r.Kind.WithDefault()
	return q.UpsertImportedProject(ctx, gen.UpsertImportedProjectParams{
		ID:            domain.ProjectID(r.ID),
		Path:          r.Path,
		RepoOriginURL: r.RepoOriginURL,
		DisplayName:   r.DisplayName,
		RegisteredAt:  r.RegisteredAt,
		ArchivedAt:    nullTime(r.ArchivedAt),
		Config:        config,
		Kind:          string(kind),
		RootManaged:   boolInt(r.RootManaged),
	})
}

// GetProject returns a project by id, active or archived.
func (s *Store) GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error) {
	p, err := s.qr.GetProject(ctx, domain.ProjectID(id))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ProjectRecord{}, false, nil
	}
	if err != nil {
		return domain.ProjectRecord{}, false, errors.Errorf("get project %s: %w", id, err)
	}
	return projectRowFromGen(p), true, nil
}

// FindProjectByPath returns a project registered at path, active or archived.
func (s *Store) FindProjectByPath(ctx context.Context, path string) (domain.ProjectRecord, bool, error) {
	p, err := s.qr.FindProjectByPath(ctx, path)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ProjectRecord{}, false, nil
	}
	if err != nil {
		return domain.ProjectRecord{}, false, errors.Errorf("find project by path %s: %w", path, err)
	}
	return projectRowFromGen(p), true, nil
}

// ListProjects returns active projects ordered by id.
func (s *Store) ListProjects(ctx context.Context) ([]domain.ProjectRecord, error) {
	rows, err := s.qr.ListProjects(ctx)
	if err != nil && strings.Contains(err.Error(), "no such column: default_color") {
		rows, err = s.listProjectsBeforeDefaultColor(ctx)
	}
	if err != nil {
		return nil, errors.Errorf("list projects: %w", err)
	}
	out := make([]domain.ProjectRecord, 0, len(rows))
	for _, p := range rows {
		out = append(out, projectRowFromGen(p))
	}
	return out, nil
}

// listProjectsBeforeDefaultColor reads a source data dir an older AO migrated, as a developer import does.
func (s *Store) listProjectsBeforeDefaultColor(ctx context.Context) ([]gen.Project, error) {
	rows, err := s.qr.ListProjectsBeforeDefaultColor(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]gen.Project, 0, len(rows))
	for _, row := range rows {
		out = append(out, gen.Project(row))
	}
	return out, nil
}

// ListArchivedProjects returns archived projects ordered by id. A new
// project's session prefix is checked against them too, because an archived
// project's branches and worktrees still carry its prefix.
func (s *Store) ListArchivedProjects(ctx context.Context) ([]domain.ProjectRecord, error) {
	rows, err := s.qr.ListArchivedProjects(ctx)
	if err != nil {
		return nil, errors.Errorf("list archived projects: %w", err)
	}
	out := make([]domain.ProjectRecord, 0, len(rows))
	for _, p := range rows {
		out = append(out, projectRowFromGen(p))
	}
	return out, nil
}

// UpdateProjectSettings atomically updates the user-facing display name and
// config for an active project. It returns ok=false when the project is missing
// or archived.
func (s *Store) UpdateProjectSettings(ctx context.Context, id, displayName string, config domain.ProjectConfig) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var updated bool
	err := s.inTx(ctx, "update project settings", func(q *gen.Queries) error {
		stored, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := preserveChatOrchestratorSelection(ctx, q, domain.ProjectID(id), &config); err != nil {
			return err
		}
		storedConfig, err := unmarshalProjectConfigStrict(stored.Config)
		if err != nil {
			return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
		}
		config.Identity = storedConfig.Identity
		// The objective's routines follow the stored identity: a save prepared before an objective change must not bring back the old ones.
		config.Routines = append(slices.DeleteFunc(slices.Clone(config.Routines), func(r domain.OrchestratorRoutine) bool { return r.ObjectiveManaged }),
			slices.DeleteFunc(slices.Clone(storedConfig.Routines), func(r domain.OrchestratorRoutine) bool { return !r.ObjectiveManaged })...)
		encodedConfig, err := encodeConfigOver(stored.Config, config)
		if err != nil {
			return err
		}
		rows, err := q.UpdateProjectSettings(ctx, gen.UpdateProjectSettingsParams{
			ID: domain.ProjectID(id), DisplayName: displayName, Config: encodedConfig,
		})
		updated = rows > 0
		// An orchestrator with no name of its own shows the project's.
		if err != nil || !updated || stored.DisplayName == displayName || (config.Identity != nil && config.Identity.Name != "") {
			return err
		}
		_, err = q.BumpProjectIdentityRevision(ctx, domain.ProjectID(id))
		return err
	})
	return updated, err
}

// FillProjectRoleAgents gives agent to the project's worker and orchestrator
// roles that name none, in one transaction so a concurrent settings save is
// never overwritten. Roles that already name an agent are kept. It returns the
// stored row and whether anything changed.
func (s *Store) FillProjectRoleAgents(ctx context.Context, id string, agent domain.AgentHarness) (domain.ProjectRecord, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var row domain.ProjectRecord
	var changed bool
	err := s.inTx(ctx, "fill project role agents", func(q *gen.Queries) error {
		stored, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		row = projectRowFromGen(stored)
		if !row.ArchivedAt.IsZero() || !row.Config.FillRoleAgents(agent) {
			return nil
		}
		config, err := encodeConfigOver(stored.Config, row.Config)
		if err != nil {
			return err
		}
		rows, err := q.UpdateProjectSettings(ctx, gen.UpdateProjectSettingsParams{ID: domain.ProjectID(id), DisplayName: row.DisplayName, Config: config})
		changed = rows > 0
		return err
	})
	return row, changed, err
}

// CountProjectsIncludingArchived returns all registry rows, including projects
// the user archived. It is intentionally separate from ListProjects so first-run
// seeding does not recreate Scratch after any project has existed.
func (s *Store) CountProjectsIncludingArchived(ctx context.Context) (int, error) {
	count, err := s.qr.CountProjectsIncludingArchived(ctx)
	if err != nil {
		return 0, errors.Errorf("count projects including archived: %w", err)
	}
	return int(count), nil
}

// ArchiveProject soft-deletes a project and reports whether a row was affected.
// Its open PR watches end with it, so they never hold PR watch slots.
func (s *Store) ArchiveProject(ctx context.Context, id string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var archived bool
	err := s.inTx(ctx, "archive project", func(q *gen.Queries) error {
		n, err := q.ArchiveProject(ctx, gen.ArchiveProjectParams{
			ArchivedAt: nullTime(at),
			ID:         domain.ProjectID(id),
		})
		if err != nil || n == 0 {
			return err
		}
		archived = true
		_, err = q.CancelOpenOrchestratorPRWatchesByProject(ctx, gen.CancelOpenOrchestratorPRWatchesByProjectParams{ClosedAt: nullTime(at.UTC()), ProjectID: id})
		return err
	})
	return archived, err
}

func projectRowFromGen(p gen.Project) domain.ProjectRecord {
	r := domain.ProjectRecord{
		ID:               string(p.ID),
		Path:             p.Path,
		RepoOriginURL:    p.RepoOriginURL,
		DisplayName:      p.DisplayName,
		RegisteredAt:     p.RegisteredAt,
		Kind:             domain.ProjectKind(p.Kind).WithDefault(),
		RootManaged:      p.RootManaged != 0,
		OrchestratorID:   p.OrchestratorID,
		IdentityRevision: p.IdentityRevision,
		DefaultColor:     p.DefaultColor,
		Config:           unmarshalProjectConfig(p.Config),
		ConfigRevision:   projectConfigRevision(p.Config),
	}
	if p.ArchivedAt.Valid {
		r.ArchivedAt = p.ArchivedAt.Time
	}
	return r
}

func projectConfigRevision(raw sql.NullString) string {
	sum := sha256.Sum256([]byte(raw.String))
	return hex.EncodeToString(sum[:8])
}

// marshalProjectConfig encodes the typed per-project config into the nullable
// JSON column. An IsZero config stores SQL NULL so an unset config round-trips
// back to a zero value rather than an empty object.
func marshalProjectConfig(cfg domain.ProjectConfig) (sql.NullString, error) {
	if cfg.IsZero() {
		return sql.NullString{}, nil
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		return sql.NullString{}, errors.Errorf("marshal project config: %w", err)
	}
	return sql.NullString{String: string(data), Valid: true}, nil
}

// unmarshalProjectConfig decodes the nullable JSON column back into the typed
// struct. SQL NULL (an unset config) decodes to a zero value. A damaged config
// (invalid JSON from a direct DB edit or migration bug) also degrades to a zero
// config rather than erroring — a corrupt config must never block access to the
// project row, nor fail an entire ListProjects.
func unmarshalProjectConfig(s sql.NullString) domain.ProjectConfig {
	if !s.Valid || s.String == "" {
		return domain.ProjectConfig{}
	}
	var cfg domain.ProjectConfig
	if err := json.Unmarshal([]byte(s.String), &cfg); err != nil {
		return domain.ProjectConfig{}
	}
	return cfg
}

// unmarshalProjectConfigStrict decodes stored config for read-modify-write paths
// that must fail rather than overwrite damaged JSON with a zero config.
func unmarshalProjectConfigStrict(s sql.NullString) (domain.ProjectConfig, error) {
	if !s.Valid || s.String == "" {
		return domain.ProjectConfig{}, nil
	}
	var cfg domain.ProjectConfig
	if err := json.Unmarshal([]byte(s.String), &cfg); err != nil {
		return domain.ProjectConfig{}, errors.Errorf("decode stored project config: %w", err)
	}
	return cfg, nil
}

func nullTime(t time.Time) sql.NullTime {
	if t.IsZero() {
		return sql.NullTime{}
	}
	return sql.NullTime{Time: t, Valid: true}
}

// SetProjectPermissions serializes a focused read-modify-write with other writes.
func (s *Store) SetProjectPermissions(ctx context.Context, id string, permissions domain.PermissionMode) (domain.ProjectRecord, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var row domain.ProjectRecord
	var updated bool
	err := s.inTx(ctx, "set project permissions", func(q *gen.Queries) error {
		stored, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		row = projectRowFromGen(stored)
		if !row.ArchivedAt.IsZero() {
			return nil
		}
		worker := row.Config.AgentConfig.Permissions
		if row.Config.Worker.AgentConfig.Permissions != "" {
			worker = row.Config.Worker.AgentConfig.Permissions
		}
		orchestrator := row.Config.AgentConfig.Permissions
		if row.Config.Orchestrator.AgentConfig.Permissions != "" {
			orchestrator = row.Config.Orchestrator.AgentConfig.Permissions
		}
		if worker == "" {
			worker = domain.PermissionModeDefault
		}
		if orchestrator == "" {
			orchestrator = domain.PermissionModeDefault
		}
		for kind, mode := range map[domain.SessionKind]domain.PermissionMode{domain.KindWorker: worker, domain.KindOrchestrator: orchestrator} {
			if err := q.PinProjectSessionPermissions(ctx, gen.PinProjectSessionPermissionsParams{ProjectID: optionalProjectID(domain.ProjectID(id)), Kind: kind, Permissions: string(mode)}); err != nil {
				return err
			}
		}

		row.Config.AgentConfig.Permissions = permissions
		row.Config.Worker.AgentConfig.Permissions = ""
		row.Config.Orchestrator.AgentConfig.Permissions = ""
		config, err := encodeConfigOver(stored.Config, row.Config)
		if err != nil {
			return err
		}
		rows, err := q.UpdateProjectSettings(ctx, gen.UpdateProjectSettingsParams{ID: domain.ProjectID(id), DisplayName: row.DisplayName, Config: config})
		updated = rows > 0
		return err
	})
	return row, updated, err
}

// SetProjectReviews turns the project's review question on or off, or has reviewer review every pull request of its
// current and future workers. A worker with an open pull request outside prURLs keeps its own settings.
func (s *Store) SetProjectReviews(ctx context.Context, id string, reviewer *domain.ReviewerConfig, ask bool, prURLs []string, now time.Time) (domain.ProjectRecord, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	urls, err := encodePRURLs(prURLs)
	if err != nil {
		return domain.ProjectRecord{}, false, err
	}
	var row domain.ProjectRecord
	var updated bool
	err = s.inTx(ctx, "set project reviews", func(q *gen.Queries) error {
		stored, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		row = projectRowFromGen(stored)
		if !row.ArchivedAt.IsZero() {
			return nil
		}
		row.Config = row.Config.WithReviews(reviewer, ask)
		if reviewer != nil {
			if err := q.EnableProjectAutoReview(ctx, gen.EnableProjectAutoReviewParams{UpdatedAt: now, ProjectID: optionalProjectID(domain.ProjectID(id)), PRUrls: urls}); err != nil {
				return err
			}
		}
		config, err := encodeConfigOver(stored.Config, row.Config)
		if err != nil {
			return err
		}
		rows, err := q.UpdateProjectSettings(ctx, gen.UpdateProjectSettingsParams{ID: domain.ProjectID(id), DisplayName: row.DisplayName, Config: config})
		updated = rows > 0
		row.ConfigRevision = projectConfigRevision(config)
		return err
	})
	return row, updated, err
}

// HasWorkerReviewerPermissions reports whether a worker whose reviewer SetProjectReviews would replace has a permission
// mode saved for it.
func (s *Store) HasWorkerReviewerPermissions(ctx context.Context, id domain.ProjectID, prURLs []string) (bool, error) {
	urls, err := encodePRURLs(prURLs)
	if err != nil {
		return false, err
	}
	saved, err := s.qr.HasWorkerReviewerPermissions(ctx, gen.HasWorkerReviewerPermissionsParams{ProjectID: optionalProjectID(id), PRUrls: urls})
	if err != nil {
		return false, errors.Errorf("read worker reviewer permissions in %s: %w", id, err)
	}
	return saved, nil
}

func encodePRURLs(urls []string) (string, error) {
	encoded, err := json.Marshal(append([]string{}, urls...))
	if err != nil {
		return "", errors.Errorf("encode pull request urls: %w", err)
	}
	return string(encoded), nil
}

// SetProjectInstructions serializes a focused read-modify-write of worker
// and/or orchestrator instructions so concurrent config updates are preserved.
func (s *Store) SetProjectInstructions(ctx context.Context, id string, agentRules, orchestratorRules *string) (domain.ProjectRecord, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var row domain.ProjectRecord
	var updated bool
	err := s.inTx(ctx, "set project instructions", func(q *gen.Queries) error {
		stored, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		row = projectRowFromGen(stored)
		if !row.ArchivedAt.IsZero() {
			return nil
		}
		cfg, err := unmarshalProjectConfigStrict(stored.Config)
		if err != nil {
			return err
		}
		row.Config = cfg
		if agentRules != nil {
			row.Config.AgentRules = *agentRules
		}
		if orchestratorRules != nil {
			row.Config.OrchestratorRules = *orchestratorRules
		}
		config, err := encodeConfigOver(stored.Config, row.Config)
		if err != nil {
			return err
		}
		rows, err := q.UpdateProjectSettings(ctx, gen.UpdateProjectSettingsParams{ID: domain.ProjectID(id), DisplayName: row.DisplayName, Config: config})
		updated = rows > 0
		return err
	})
	return row, updated, err
}

// OwnProjectRoot records old sessions' layout, points the project at its owned
// root and, when asked, replaces its repos, in one transaction.
func (s *Store) OwnProjectRoot(ctx context.Context, change domain.OwnedRootChange) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "own project root", func(q *gen.Queries) error {
		projectID := domain.ProjectID(change.ProjectID)
		if err := q.RecordSessionWorkspaceLayouts(ctx, gen.RecordSessionWorkspaceLayoutsParams{
			WorkspaceLayout: string(change.PriorLayout),
			ProjectID:       &projectID,
		}); err != nil {
			return err
		}
		n, err := q.SetProjectOwnedRoot(ctx, gen.SetProjectOwnedRootParams{
			Path: change.Path,
			Kind: string(domain.ProjectKindWorkspace),
			ID:   projectID,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return errors.Errorf("own project root %s: project not found", change.ProjectID)
		}
		repos := change.Repos
		if change.SetupRepo != "" {
			// Read the config here, not before the git work that preceded this
			// call, so an edit made meanwhile is neither lost nor left behind.
			stored, err := q.GetProject(ctx, projectID)
			if err != nil {
				return err
			}
			current, err := unmarshalProjectConfigStrict(stored.Config)
			if err != nil {
				return err
			}
			cfg, setup, branch := current.WithoutRootSetup()
			storedConfig := stored.Config
			repos = slices.Clone(repos)
			moved := false
			for i := range repos {
				if repos[i].Name == change.SetupRepo {
					repos[i].Setup, repos[i].DefaultBranch, moved = setup, branch, true
				}
			}
			if !moved {
				return errors.Errorf("own project root %s: setup repo %q is not in the repo list", change.ProjectID, change.SetupRepo)
			}
			config, err := encodeConfigOver(storedConfig, cfg)
			if err != nil {
				return err
			}
			if _, err := q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: config, ID: projectID}); err != nil {
				return err
			}
		}
		if repos == nil {
			return nil
		}
		before, err := reposSignature(ctx, q, projectID)
		if err != nil {
			return err
		}
		if err := q.DeleteWorkspaceReposByProject(ctx, projectID); err != nil {
			return err
		}
		for _, repo := range repos {
			if err := upsertWorkspaceRepo(ctx, q, projectID, repo); err != nil {
				return err
			}
		}
		return bumpIdentityRevisionIfReposChanged(ctx, q, projectID, before)
	})
}

// AddWorkspaceRepo writes one repo row for a project.
func (s *Store) AddWorkspaceRepo(ctx context.Context, projectID string, repo domain.WorkspaceRepoRecord) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	id := domain.ProjectID(projectID)
	return s.inTx(ctx, "add workspace repo", func(q *gen.Queries) error {
		before, err := reposSignature(ctx, q, id)
		if err != nil {
			return err
		}
		if err := upsertWorkspaceRepo(ctx, q, id, repo); err != nil {
			return err
		}
		return bumpIdentityRevisionIfReposChanged(ctx, q, id, before)
	})
}

// RemoveAddedWorkspaceRepo deletes an added repo row. Scanned rows are never
// removed here; it reports whether a row went.
func (s *Store) RemoveAddedWorkspaceRepo(ctx context.Context, projectID, name string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var removed bool
	err := s.inTx(ctx, "remove added workspace repo", func(q *gen.Queries) error {
		n, err := q.DeleteAddedWorkspaceRepo(ctx, gen.DeleteAddedWorkspaceRepoParams{ProjectID: domain.ProjectID(projectID), Name: name})
		removed = n > 0
		if err != nil || !removed {
			return err
		}
		_, err = q.BumpProjectIdentityRevision(ctx, domain.ProjectID(projectID))
		return err
	})
	return removed, err
}

// UpdateWorkspaceRepoSetup replaces one repo's setup and reports whether the
// repo exists.
func (s *Store) UpdateWorkspaceRepoSetup(ctx context.Context, projectID, name string, setup domain.WorkspaceRepoSetup) (bool, error) {
	data, err := json.Marshal(setup)
	if err != nil {
		return false, errors.Errorf("encode setup for workspace repo %s: %w", name, err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.UpdateWorkspaceRepoSetup(ctx, gen.UpdateWorkspaceRepoSetupParams{
		Setup:     string(data),
		ProjectID: domain.ProjectID(projectID),
		Name:      name,
	})
	return n > 0, err
}

// ReplaceProjectConfig replaces only a project's config, keeping its stored
// orchestrator identity and the fields this version does not know. Path, kind
// and root ownership are left alone, so a config save cannot undo a move onto
// an owned root.
func (s *Store) ReplaceProjectConfig(ctx context.Context, id string, config domain.ProjectConfig) (bool, error) {
	return s.ReplaceProjectConfigAt(ctx, id, "", config)
}

// ReplaceProjectConfigAt replaces the config only while it is still at baseRevision; "" skips the check.
func (s *Store) ReplaceProjectConfigAt(ctx context.Context, id, baseRevision string, config domain.ProjectConfig) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var updated bool
	err := s.inTx(ctx, "replace project config", func(q *gen.Queries) error {
		row, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if baseRevision != "" && projectConfigRevision(row.Config) != baseRevision {
			return domain.ErrProjectConfigChanged
		}
		stored, err := unmarshalProjectConfigStrict(row.Config)
		if err != nil {
			return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
		}
		config.Identity = stored.Identity
		encoded, err := encodeConfigOver(row.Config, config)
		if err != nil {
			return err
		}
		rows, err := q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: encoded, ID: domain.ProjectID(id)})
		updated = rows > 0
		return err
	})
	return updated, err
}

// MarkProjectOrchestratorV2 sets only the orchestrator identity's V2Marked
// flag, against the config stored at the time of the write.
func (s *Store) MarkProjectOrchestratorV2(ctx context.Context, id string) (bool, error) {
	return s.setProjectOrchestratorV2Marked(ctx, id, true)
}

// UnmarkProjectOrchestratorV2 clears only the orchestrator identity's V2Marked flag,
// against the config stored at the time of the write.
func (s *Store) UnmarkProjectOrchestratorV2(ctx context.Context, id string) (bool, error) {
	return s.setProjectOrchestratorV2Marked(ctx, id, false)
}

func (s *Store) setProjectOrchestratorV2Marked(ctx context.Context, id string, marked bool) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var updated bool
	err := s.inTx(ctx, "mark project orchestrator v2", func(q *gen.Queries) error {
		row, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		config, err := unmarshalProjectConfigStrict(row.Config)
		if err != nil {
			return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
		}
		identity := domain.OrchestratorIdentity{}
		if config.Identity != nil {
			identity = *config.Identity
		}
		identity.V2Marked = marked
		config.Identity = &identity
		encoded, err := encodeConfigOver(row.Config, config)
		if err != nil {
			return err
		}
		rows, err := q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: encoded, ID: domain.ProjectID(id)})
		updated = rows > 0
		return err
	})
	return updated, err
}

// SetProjectOrchestratorAgent saves only a project's orchestrator agent,
// clearing its agent-specific settings, against the config stored at the time
// of the write.
func (s *Store) SetProjectOrchestratorAgent(ctx context.Context, id string, harness domain.AgentHarness) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var updated bool
	err := s.inTx(ctx, "set project orchestrator agent", func(q *gen.Queries) error {
		row, err := q.GetProject(ctx, domain.ProjectID(id))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		config, err := unmarshalProjectConfigStrict(row.Config)
		if err != nil {
			return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
		}
		config.Orchestrator.Harness = harness
		config.Orchestrator.AgentConfig = domain.AgentConfig{}
		encoded, err := encodeConfigOver(row.Config, config)
		if err != nil {
			return err
		}
		rows, err := q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: encoded, ID: domain.ProjectID(id)})
		updated = rows > 0
		return err
	})
	return updated, err
}
