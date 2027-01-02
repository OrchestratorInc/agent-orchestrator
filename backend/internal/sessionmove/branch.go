package sessionmove

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os/exec"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Refusals from ImportBranch.
var (
	ErrMissingCommit    = errors.New("origin does not have the moved commit")
	ErrDiverged         = errors.New("the branch here has commits the moved branch does not")
	ErrBranchCheckedOut = errors.New("the branch is checked out in a worktree here")
)

// originHeads fetches every origin branch, whatever refspec the clone has
// (a --single-branch clone fetches only one).
const originHeads = "+refs/heads/*:refs/remotes/origin/*"

// FetchOrigin fetches every origin branch into repo.
func FetchOrigin(ctx context.Context, repo string) error {
	_, err := runRemoteGit(ctx, repo, "fetch", "--progress", "origin", originHeads)
	return err
}

// ImportBranch fetches origin and makes branch in repo point at tip, which
// AO Cloud pushed. It only creates or fast-forwards the branch, as PlaceBranch.
func ImportBranch(ctx context.Context, moveID, repo, branch, tip string, record func(was string) error) error {
	if err := FetchOrigin(ctx, repo); err != nil {
		return err
	}
	if _, err := runGit(ctx, repo, nil, nil, "cat-file", "-e", tip+"^{commit}"); err != nil {
		return errors.Errorf("%w: %s", ErrMissingCommit, tip)
	}
	return PlaceBranch(ctx, moveID, repo, branch, tip, record)
}

// ErrLocalAhead reports a branch here with commits origin's lacks, which a
// move from AO Cloud could not fast-forward.
var ErrLocalAhead = errors.New("the branch here has commits origin's does not")

// CheckImportBranch says whether a move from AO Cloud could place branch in
// repo, changing nothing but origin's refs: it refuses a branch checked out in
// a worktree and one with commits origin's branch lacks.
func CheckImportBranch(ctx context.Context, repo, branch string) error {
	if err := FetchOrigin(ctx, repo); err != nil {
		return err
	}
	if err := RefuseCheckedOut(ctx, repo, branch); err != nil {
		return err
	}
	local, ok := resolveRef(ctx, repo, "refs/heads/"+branch)
	if !ok {
		return nil
	}
	// Without the branch on origin yet the export pushes it, and the import
	// then refuses a branch here it cannot fast-forward.
	remote, ok := resolveRef(ctx, repo, "refs/remotes/origin/"+branch)
	if !ok {
		return nil
	}
	ahead, err := gitLine(ctx, repo, "rev-list", "--count", remote+".."+local)
	if err != nil {
		return err
	}
	if ahead != "0" {
		return errors.Errorf("%w: %s", ErrLocalAhead, branch)
	}
	return nil
}

// resolveRef returns the commit ref names, and false when it does not exist.
func resolveRef(ctx context.Context, repo, ref string) (string, bool) {
	id, err := gitLine(ctx, repo, "rev-parse", "-q", "--verify", ref)
	return id, err == nil
}

// readRef returns the commit ref names, or "" when it does not exist. One that
// git cannot read is an error.
func readRef(ctx context.Context, repo, ref string) (string, error) {
	id, err := gitLine(ctx, repo, "rev-parse", "-q", "--verify", ref)
	if saysNo(err) {
		// Git says the same of a ref that is broken.
		_, err = symbolicRef(ctx, repo, ref)
		return "", err
	}
	return id, err
}

// symbolicRef returns the ref that name points to, or "" when name does not
// exist or names a commit.
func symbolicRef(ctx context.Context, repo, name string) (string, error) {
	ref, err := gitLine(ctx, repo, "symbolic-ref", "-q", name)
	if saysNo(err) {
		return "", nil
	}
	return ref, err
}

// saysNo reports whether git answered no, rather than failed.
func saysNo(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == 1
}

// What PlaceBranch and UnplaceBranch leave in the branch's reflog.
const (
	placedMessage   = "ao move: place "
	unplacedMessage = "ao move: undo"
)

// placementID names one move's placement of a branch, in every repository.
func placementID(moveID, branch string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(moveID+"\x00"+branch)))
}

// placedRef is there while a move's placement of a branch can be undone: proof
// that it happened in this repository, and not in another that was at its path.
func placedRef(moveID, branch string) string { return "refs/ao/placed/" + placementID(moveID, branch) }

// PlaceBranch creates branch at tip, or fast-forwards it. Before it takes the
// branch it records the commit it is at, "" when there is none. It refuses a
// branch with commits tip lacks, and one checked out in a worktree, whose files
// would no longer match it.
func PlaceBranch(ctx context.Context, moveID, repo, branch, tip string, record func(was string) error) error {
	was, err := placeableFrom(ctx, repo, branch, tip)
	if err != nil {
		return err
	}
	if err := record(was); err != nil || was == tip {
		return err
	}
	change := "create refs/heads/" + branch + " " + tip
	if was != "" {
		change = "update refs/heads/" + branch + " " + tip + " " + was
	}
	return updateRefs(ctx, repo, placedMessage+placementID(moveID, branch), "update "+placedRef(moveID, branch)+" "+tip, change)
}

// updateRefs makes all changes, or none.
func updateRefs(ctx context.Context, repo, message string, changes ...string) error {
	_, err := runGit(ctx, repo, nil, strings.NewReader(strings.Join(changes, "\n")+"\n"), "update-ref", "--create-reflog", "-m", message, "--stdin")
	return err
}

// UnplaceBranch puts a branch back where PlaceBranch found it, and reports
// whether the branch was still this placement's to undo. It is not in another
// repository that took this one's path, nor once someone put the branch at the
// same commit again. One that has moved on since stays where it is. It refuses
// one a worktree has checked out.
func UnplaceBranch(ctx context.Context, placed domain.MovePlacement) (own bool, err error) {
	marker, err := readRef(ctx, placed.Repo, placedRef(placed.MoveID, placed.Branch))
	if err != nil || marker == "" {
		return false, err
	}
	ref := "refs/heads/" + placed.Branch
	at, err := readRef(ctx, placed.Repo, ref)
	if err != nil || at == "" {
		return err == nil, err
	}
	log, err := runGit(ctx, placed.Repo, nil, nil, "-c", "log.showSignature=false", "reflog", "show", "--format=%H %gs", ref, "--")
	if err != nil {
		return false, err
	}
	for line := range strings.Lines(log) {
		if was, how, _ := strings.Cut(strings.TrimSpace(line), " "); was == placed.Tip {
			if how != placedMessage+placementID(placed.MoveID, placed.Branch) && how != unplacedMessage {
				return false, nil
			}
			break
		}
	}
	if at != placed.Tip {
		return true, nil
	}
	if err := RefuseCheckedOut(ctx, placed.Repo, placed.Branch); err != nil {
		return true, err
	}
	change := "delete " + ref + " " + placed.Tip
	if placed.Was != "" {
		change = "update " + ref + " " + placed.Was + " " + placed.Tip
	}
	return true, updateRefs(ctx, placed.Repo, unplacedMessage, change)
}

// ForgetPlaced ends what UnplaceBranch could undo.
func ForgetPlaced(ctx context.Context, moveID, repo, branch string) error {
	_, err := runGit(ctx, repo, nil, nil, "update-ref", "-d", placedRef(moveID, branch))
	return err
}

func placeableFrom(ctx context.Context, repo, branch, tip string) (string, error) {
	if err := RefuseCheckedOut(ctx, repo, branch); err != nil {
		return "", err
	}
	cur, ok := resolveRef(ctx, repo, "refs/heads/"+branch)
	if !ok || cur == tip {
		return cur, nil
	}
	if _, err := runGit(ctx, repo, nil, nil, "merge-base", "--is-ancestor", cur, tip); err != nil {
		if saysNo(err) {
			return "", errors.Errorf("%w: %s", ErrDiverged, branch)
		}
		return "", err
	}
	return cur, nil
}

// RefuseCheckedOut returns ErrBranchCheckedOut when a worktree of repo has branch checked out.
func RefuseCheckedOut(ctx context.Context, repo, branch string) error {
	ref := "refs/heads/" + branch
	if _, err := runGit(ctx, repo, nil, nil, "check-ref-format", ref); err != nil {
		return errors.Errorf("branch %q: %w", branch, err)
	}
	list, err := runGit(ctx, repo, nil, nil, "worktree", "list", "--porcelain")
	if err != nil {
		return err
	}
	for _, line := range strings.Split(list, "\n") {
		if line == "branch "+ref {
			return errors.Errorf("%w: %s", ErrBranchCheckedOut, branch)
		}
	}
	return nil
}
