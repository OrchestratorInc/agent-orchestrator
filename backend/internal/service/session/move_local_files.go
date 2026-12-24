package session

import (
	"bytes"
	"context"
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/nativetransfer"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// MoveLocalFiles lists the files outside the session's worktree that its
// task and its agent's conversation name and that exist on this computer,
// for a move to AO Cloud to copy as artifacts. Secrets and files over the
// limits are listed with why they stay.
func (s *Service) MoveLocalFiles(ctx context.Context, id domain.SessionID) (sessionmove.LocalFiles, error) {
	rec, project, _, err := s.moveSource(ctx, id, false)
	if err != nil {
		return sessionmove.LocalFiles{}, err
	}
	wt := rec.Metadata.WorkspacePath
	home, _ := os.UserHomeDir()
	scan := sessionmove.LocalFileScan{
		Worktree: wt, Home: home, DataDir: s.dataDir, Texts: []string{rec.Metadata.Prompt},
		Aliases: map[string]string{nativetransfer.CloudCwdPlaceholder: wt},
	}
	if home != "" {
		scan.Aliases[nativetransfer.CloudHomePlaceholder] = home
	}
	if project.Path != "" {
		scan.Roots = []string{project.Path}
	}
	if project.Kind.WithDefault() == domain.ProjectKindWorkspace {
		// The move carries these repositories, which can live outside the project's folder.
		repos, err := s.workspaceRepos(ctx, project)
		if err != nil {
			return sessionmove.LocalFiles{}, err
		}
		for _, repo := range repos {
			scan.Roots = append(scan.Roots, repo.source)
		}
	}
	if t, ok := s.manager.(cloudTranscripts); ok {
		var transcript bytes.Buffer
		if _, err := t.WriteCloudTranscript(ctx, rec, project, &transcript, CloudTranscriptMaxBytes); err == nil {
			scan.Transcript = transcript.Bytes()
		} else {
			s.moveLog().DebugContext(ctx, "move: local files read the task only", "session", id, "err", err)
		}
	}
	return sessionmove.ScanLocalFiles(scan), nil
}
