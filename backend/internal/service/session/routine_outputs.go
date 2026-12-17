package session

import (
	"cmp"
	"context"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
)

// AdoptRoutineOutputs hands a routine worker's outputs to its orchestrator, since the worker is hidden and later removed.
// Its deliverables are copied into the orchestrator's artifact directory under a name no earlier copy holds, so each
// report keeps its own file, and registered there; each artifact output then points at that copy, labelled with its path. A PR the worker owns but did not report is added as a pr_created output, so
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
	// copied maps each path in the worker's directory to its copy's path in the orchestrator's.
	copied := map[string]string{}
	for _, rel := range s.routineArtifactPaths(ctx, worker.ID, src, outputs) {
		to, err := copyArtifact(src, dst, rel)
		if err != nil {
			s.warnRoutineOutputs("routine outputs: copy artifact", "worker", worker.ID, "path", rel, "err", err)
			continue
		}
		// One at a time, so a path the orchestrator cannot register does not hold back the rest.
		if _, err := s.RegisterArtifacts(ctx, orchestrator, "", []string{to}); err != nil {
			s.warnRoutineOutputs("routine outputs: register artifact", "worker", worker.ID, "orchestrator", orchestrator, "path", to, "err", err)
			continue
		}
		copied[rel] = to
	}
	for i, output := range outputs {
		if output.Kind != domain.ReportOutputArtifact {
			continue
		}
		if rel, ok := sessionartifacts.RelPath(src, output.Reference); ok && copied[rel] != "" {
			outputs[i].Reference = filepath.Join(dst, filepath.FromSlash(copied[rel]))
			outputs[i].Label = copied[rel]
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

// copyMu keeps two adoptions from choosing the same free name.
var copyMu sync.Mutex

// maxCopyNames bounds the numbered names tried for one copy.
const maxCopyNames = 1000

// copyArtifact copies the file or bundle directory at rel from src into dst under a free name: rel itself, or rel
// numbered (brief-2.md), so it never replaces an earlier copy. It returns the copy's path in dst.
// Both sides are opened as roots, so a symlink or ".." cannot reach outside either directory.
func copyArtifact(src, dst, rel string) (string, error) {
	from, err := os.OpenRoot(src)
	if err != nil {
		return "", err
	}
	defer func() { _ = from.Close() }()
	info, err := from.Lstat(filepath.FromSlash(rel))
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() && !info.IsDir() {
		return "", errors.Errorf("%s is not a file or folder", rel)
	}
	if err := os.MkdirAll(dst, 0o700); err != nil {
		return "", err
	}
	to, err := os.OpenRoot(dst)
	if err != nil {
		return "", err
	}
	defer func() { _ = to.Close() }()
	copyMu.Lock()
	defer copyMu.Unlock()
	target, err := freeName(to, rel)
	if err != nil {
		return "", err
	}
	if info.Mode().IsRegular() {
		return target, copyRootFile(from, to, filepath.FromSlash(rel), filepath.FromSlash(target), info.Mode().Perm())
	}
	err = fs.WalkDir(from.FS(), rel, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() && path.Base(p) == sessionartifacts.VersionsDir {
			return fs.SkipDir
		}
		out := filepath.FromSlash(target + strings.TrimPrefix(p, rel))
		if d.IsDir() {
			return to.MkdirAll(out, 0o700)
		}
		if !d.Type().IsRegular() {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		return copyRootFile(from, to, filepath.FromSlash(p), out, fi.Mode().Perm())
	})
	return target, err
}

// freeName is rel, or rel with a number before its extension, whichever nothing in root holds yet.
func freeName(root *os.Root, rel string) (string, error) {
	dir, base := path.Split(rel)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for n := 1; n <= maxCopyNames; n++ {
		name := rel
		if n > 1 {
			name = dir + stem + "-" + strconv.Itoa(n) + ext
		}
		if _, err := root.Lstat(filepath.FromSlash(name)); errors.Is(err, fs.ErrNotExist) {
			return name, nil
		} else if err != nil {
			return "", err
		}
	}
	return "", errors.Errorf("no free name for %s", rel)
}

// copyRootFile copies src in from to name in to, a name nothing holds yet.
func copyRootFile(from, to *os.Root, src, name string, perm fs.FileMode) error {
	data, err := from.ReadFile(src)
	if err != nil {
		return err
	}
	if dir := filepath.Dir(name); dir != "." {
		if err := to.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	// The name is free (freeName), so it is created exclusively: nothing already there is ever written over, and
	// on failure only the file made here is removed.
	f, err := to.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm|0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = to.Remove(name)
	}
	return err
}

func (s *Service) warnRoutineOutputs(msg string, args ...any) {
	if s.logger != nil {
		s.logger.Warn(msg, args...)
	}
}
