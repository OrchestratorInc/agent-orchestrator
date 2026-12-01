package gitworktree

import (
	"errors"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

// atPlace attaches the place's error ID for the cause behind err. A nil err
// stays nil, and an ID err already carries still wins (errid.Of reads the
// deepest).
func atPlace(place errid.Causes, err error) error {
	if err == nil {
		return nil
	}
	return errid.Wrap(errid.ForCause(place, gitCause(err)), err)
}

// gitFailureCauses maps classifyGitFailure's names onto cause numbers.
var gitFailureCauses = map[string]errid.Cause{
	"killed":        errid.CauseKilled,
	"git_missing":   errid.CauseBinaryMissing,
	"not_a_repo":    errid.WorkspaceGitworktreeCauseNotARepo,
	"unsafe_repo":   errid.WorkspaceGitworktreeCauseUnsafeRepo,
	"repo_missing":  errid.CauseNotFound,
	"path_too_long": errid.CausePathTooLong,
	"disk_full":     errid.CauseDiskFull,
	"permission":    errid.CausePermissionDenied,
	"in_use":        errid.CauseInUse,
	"repo_corrupt":  errid.WorkspaceGitworktreeCauseRepoCorrupt,
	"ref_conflict":  errid.WorkspaceGitworktreeCauseRefConflict,
	"locked":        errid.CauseLocked,
	"branch_exists": errid.WorkspaceGitworktreeCauseBranchExists,
	"path_exists":   errid.CauseAlreadyExists,
	"ref_missing":   errid.WorkspaceGitworktreeCauseRefMissing,
	"git_error":     errid.CauseExitedNonZero,
}

// gitCause names why a step failed, in the order docs/error-ids.md sets: a
// stopped or timed-out step first, then AO's own refusals, then what git's
// output says (classifyGitFailure), then the typed OS error.
func gitCause(err error) errid.Cause {
	typed := errid.SharedCause(err)
	if typed == errid.CauseCancelled || typed == errid.CauseTimeout {
		return typed
	}
	switch {
	case errors.Is(err, ErrPathOccupied):
		return errid.CauseAlreadyExists
	case errors.Is(err, ErrBranchCheckedOutElsewhere), errors.Is(err, ports.ErrWorkspaceBranchAlreadyExists):
		return errid.WorkspaceGitworktreeCauseBranchExists
	case errors.Is(err, ErrWorktreeLocked):
		return errid.CauseLocked
	case errors.Is(err, ports.ErrWorkspaceNotARepo):
		return errid.WorkspaceGitworktreeCauseNotARepo
	case errors.Is(err, ErrDefaultBranchUnresolved):
		return errid.WorkspaceGitworktreeCauseNoDefaultBranch
	case errors.Is(err, ErrBranchNotFetched), errors.Is(err, errNoBaseRef):
		return errid.WorkspaceGitworktreeCauseRefMissing
	case errors.Is(err, ErrBranchInvalid):
		return errid.WorkspaceGitworktreeCauseInvalidBranch
	case errors.Is(err, ErrUnsafePath):
		return errid.WorkspaceGitworktreeCauseUnsafePath
	}
	var cmd commandError
	if errors.As(err, &cmd) {
		cause := cmd.FailureCause()
		if cause == "permission" && strings.Contains(strings.ToLower(cmd.output), "read-only file system") {
			return errid.CauseReadOnly
		}
		if number, ok := gitFailureCauses[cause]; ok {
			return number
		}
	}
	return typed
}
