package pilotupdate

import (
	"context"
	"path/filepath"
)

// CheckResult is the answer of Check.
type CheckResult struct {
	Current string `json:"current"` // commit of the installed ao, "" if unknown
	Target  string `json:"target"`  // full commit of the remote branch
	Newer   bool   `json:"newer"`   // a different commit is on the remote
	Message string `json:"message"`
}

// installedCommit reads the commit from `ao version` of the installed CLI.
func installedCommit(ctx context.Context, o Options) string {
	out, err := o.Exec(ctx, Cmd{Name: filepath.Join(o.BinDir, exeName("ao")), Args: []string{"version"}, Env: cleanEnv()})
	if err != nil {
		return ""
	}
	return CommitOf(out)
}

// Check compares the installed commit with the remote branch. It downloads no
// files. It runs `git ls-remote` only.
func Check(ctx context.Context, o Options) (CheckResult, error) {
	if err := o.defaults(); err != nil {
		return CheckResult{}, err
	}
	target, err := RemoteHead(ctx, o.Exec, o.Repo, o.Branch)
	if err != nil {
		return CheckResult{}, err
	}
	res := CheckResult{Current: installedCommit(ctx, o), Target: target}
	switch {
	case res.Current == "":
		res.Newer = true
		res.Message = "The installed ao does not name its commit. Treat the build as old."
	case SameCommit(res.Current, target):
		res.Message = "Up to date."
	default:
		res.Newer = true
		res.Message = "A newer build of " + o.Branch + " is available."
	}
	st, _ := ReadState(o.Root)
	st.Phase, st.Current, st.CheckedRemote, st.UpdatedAt, st.Message = "checked", res.Current, target, o.Now(), res.Message
	if SameCommit(st.Staged, target) {
		st.UpdateReady = true
	} else {
		st.UpdateReady = false
	}
	if err := WriteState(o.Root, st); err != nil {
		return res, err
	}
	return res, nil
}
