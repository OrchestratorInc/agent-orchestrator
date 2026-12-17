package session

import (
	"cmp"
	"context"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// AdoptRoutineOutputs hands a routine worker's outputs to its orchestrator, since the worker is hidden and later removed.
// Its deliverables are copied into the orchestrator's artifact directory and registered there, and each artifact output
// then points at the orchestrator's copy, labelled with its path there. A PR the worker owns but did not report is added as a pr_created output, so
// the orchestrator gets its link. It is best effort: what it cannot hand over stays as reported.
func (s *Service) AdoptRoutineOutputs(ctx context.Context, worker domain.SessionRecord, orchestrator domain.SessionID, outputs []domain.ReportOutput) []domain.ReportOutput {
	if worker.RequestedOutput != domain.RequestedOutputRoutine || orchestrator == "" {
		return outputs
	}
	adopted := s.adoptRoutineArtifacts(ctx, worker, orchestrator, slices.Clone(outputs))
	return s.withRoutinePRs(ctx, worker.ID, adopted)
}

func (s *Service) adoptRoutineArtifacts(ctx context.Context, worker domain.SessionRecord, orchestrator domain.SessionID, outputs []domain.ReportOutput) []domain.ReportOutput {
	target, err := s.GetRecord(ctx, orchestrator)
	if err != nil {
		s.warnRoutineOutputs("routine outputs: orchestrator not found", "worker", worker.ID, "orchestrator", orchestrator, "err", err)
		return outputs
	}
	src := cmp.Or(worker.Metadata.ArtifactDir, sessionartifacts.Dir(s.dataDir, worker.ID))
	dst := cmp.Or(target.Metadata.ArtifactDir, sessionartifacts.Dir(s.dataDir, orchestrator))
	if src == "" || dst == "" {
		return outputs
	}
	var copied []string
	for _, rel := range s.routineArtifactPaths(ctx, worker.ID, src, outputs) {
		if err := copyArtifact(src, dst, rel); err != nil {
			s.warnRoutineOutputs("routine outputs: copy artifact", "worker", worker.ID, "path", rel, "err", err)
			continue
		}
		copied = append(copied, rel)
	}
	// One at a time, so a path the orchestrator cannot register does not hold back the rest.
	registered := copied[:0]
	for _, rel := range copied {
		if _, err := s.RegisterArtifacts(ctx, orchestrator, "", []string{rel}); err != nil {
			s.warnRoutineOutputs("routine outputs: register artifact", "worker", worker.ID, "orchestrator", orchestrator, "path", rel, "err", err)
			continue
		}
		registered = append(registered, rel)
	}
	copied = registered
	for i, output := range outputs {
		if output.Kind != domain.ReportOutputArtifact {
			continue
		}
		if rel, ok := sessionartifacts.RelPath(src, output.Reference); ok && slices.Contains(copied, rel) {
			outputs[i].Reference = filepath.Join(dst, filepath.FromSlash(rel))
			outputs[i].Label = rel
		}
	}
	return outputs
}

// withRoutinePRs adds the links of PRs the worker owns that its report does not already name.
func (s *Service) withRoutinePRs(ctx context.Context, id domain.SessionID, outputs []domain.ReportOutput) []domain.ReportOutput {
	prs, err := s.listPRFacts(ctx, id)
	if err != nil {
		s.warnRoutineOutputs("routine outputs: list PRs", "worker", id, "err", err)
		return outputs
	}
	for _, pr := range prs {
		url := strings.TrimSpace(pr.URL)
		if url == "" || slices.ContainsFunc(outputs, func(o domain.ReportOutput) bool { return o.Kind != domain.ReportOutputArtifact && o.Reference == url }) {
			continue
		}
		outputs = append(outputs, domain.ReportOutput{Kind: domain.ReportOutputPRCreated, Reference: url})
	}
	return outputs
}

// routineArtifactPaths is every deliverable the worker registered or reported, as paths inside its artifact directory.
func (s *Service) routineArtifactPaths(ctx context.Context, id domain.SessionID, dir string, outputs []domain.ReportOutput) []string {
	var paths []string
	add := func(rel string) {
		if rel != "" && rel != "." && !sessionartifacts.Skips(rel) && !slices.Contains(paths, rel) {
			paths = append(paths, rel)
		}
	}
	rows, err := s.store.ListSessionArtifactsForSessions(ctx, []domain.SessionID{id})
	if err != nil {
		s.warnRoutineOutputs("routine outputs: list artifacts", "worker", id, "err", err)
	}
	for _, row := range rows[id] {
		if row.RegisteredAt != nil {
			add(row.Path)
		}
	}
	for _, output := range outputs {
		if output.Kind != domain.ReportOutputArtifact {
			continue
		}
		if rel, ok := sessionartifacts.RelPath(dir, output.Reference); ok {
			add(rel)
		}
	}
	return paths
}

// copyArtifact copies the file or bundle directory at rel from src to dst, replacing what dst had there.
// Both sides are opened as roots, so a symlink or ".." cannot reach outside either directory.
func copyArtifact(src, dst, rel string) error {
	from, err := os.OpenRoot(src)
	if err != nil {
		return err
	}
	defer func() { _ = from.Close() }()
	if err := os.MkdirAll(dst, 0o700); err != nil {
		return err
	}
	to, err := os.OpenRoot(dst)
	if err != nil {
		return err
	}
	defer func() { _ = to.Close() }()
	name := filepath.FromSlash(rel)
	info, err := from.Lstat(name)
	if err != nil {
		return err
	}
	switch {
	case info.Mode().IsRegular():
		return copyRootFile(from, to, name, info.Mode().Perm())
	case info.IsDir():
		return fs.WalkDir(from.FS(), rel, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() && path.Base(p) == sessionartifacts.VersionsDir {
				return fs.SkipDir
			}
			native := filepath.FromSlash(p)
			if d.IsDir() {
				return to.MkdirAll(native, 0o700)
			}
			if !d.Type().IsRegular() {
				return nil
			}
			fi, err := d.Info()
			if err != nil {
				return err
			}
			return copyRootFile(from, to, native, fi.Mode().Perm())
		})
	default:
		return errors.Errorf("%s is not a file or folder", rel)
	}
}

func copyRootFile(from, to *os.Root, name string, perm fs.FileMode) error {
	data, err := from.ReadFile(name)
	if err != nil {
		return err
	}
	if dir := filepath.Dir(name); dir != "." {
		if err := to.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	tmp := name + ".routine-tmp"
	if err := to.WriteFile(tmp, data, perm|0o600); err != nil {
		return err
	}
	if err := to.Rename(tmp, name); err != nil {
		_ = to.Remove(tmp)
		return err
	}
	return nil
}

func (s *Service) warnRoutineOutputs(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Warn(msg, args...)
	}
}
