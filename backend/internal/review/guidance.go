package review

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// reviewGuidance is the project-authored material that tells the native
// reviewer how to judge a change: the repository's coding standards and its
// review guidance.
type reviewGuidance struct {
	CodingStandards string
	ReviewGuidance  string
}

// loadReviewGuidance reads the project's inline and repo-relative guidance.
// Files are read from the project checkout, not the worker's worktree, so the
// curated rules are the project owner's current copy rather than anything the
// reviewed PR may have changed.
func loadReviewGuidance(projectPath string, cfg domain.ProjectConfig) (reviewGuidance, error) {
	standards, err := reviewGuidancePart(projectPath, cfg.CodingStandards, cfg.CodingStandardsFile, "codingStandardsFile")
	if err != nil {
		return reviewGuidance{}, err
	}
	guidance, err := reviewGuidancePart(projectPath, cfg.ReviewGuidance, cfg.ReviewGuidanceFile, "reviewGuidanceFile")
	if err != nil {
		return reviewGuidance{}, err
	}
	return reviewGuidance{CodingStandards: standards, ReviewGuidance: guidance}, nil
}

func reviewGuidancePart(projectPath, inline, rel, field string) (string, error) {
	parts := make([]string, 0, 2)
	if v := strings.TrimSpace(inline); v != "" {
		parts = append(parts, v)
	}
	if rel := strings.TrimSpace(rel); rel != "" {
		path, err := projectGuidanceFile(projectPath, rel)
		if err != nil {
			return "", errors.Errorf("%s: %w", field, err)
		}
		data, err := os.ReadFile(path) //nolint:gosec // path is project config validated as repo-relative
		if err != nil {
			return "", errors.Errorf("read %s %s: %w", field, rel, err)
		}
		if v := strings.TrimSpace(string(data)); v != "" {
			parts = append(parts, v)
		}
	}
	return strings.Join(parts, "\n\n"), nil
}

// projectGuidanceFile resolves a repo-relative guidance path against the
// project checkout and refuses anything that would escape it, including through
// a symlink.
func projectGuidanceFile(projectPath, rel string) (string, error) {
	if strings.TrimSpace(projectPath) == "" {
		return "", errors.Errorf("project path is required")
	}
	if filepath.IsAbs(rel) || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, `\`) {
		return "", errors.Errorf("path must be repo-relative and must not escape the project root")
	}
	clean := filepath.Clean(filepath.FromSlash(rel))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", errors.Errorf("path must be repo-relative and must not escape the project root")
	}
	root, err := filepath.EvalSymlinks(projectPath)
	if err != nil {
		return "", errors.Errorf("resolve project root: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(filepath.Join(projectPath, clean))
	if err != nil {
		return "", err
	}
	within, err := filepath.Rel(root, resolved)
	if err != nil || within == ".." || strings.HasPrefix(within, ".."+string(filepath.Separator)) {
		return "", errors.Errorf("path must be repo-relative and must not escape the project root")
	}
	return resolved, nil
}
