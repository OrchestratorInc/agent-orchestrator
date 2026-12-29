//go:build !windows

package runtimeselect

import (
	"slices"
	"testing"
)

func TestTmuxPanePIDsFindsOnlyThisDataDirsPanes(t *testing.T) {
	ps := `    1     1 /sbin/launchd
  100   100 /bin/zsh -c cd '/w/a' || exit; . '/home/me/.ao/data/runtime-env/launch-1.env'; exec claude
  200   200 /bin/bash -c cd '/w/b' || exit; export AO_DATA_DIR='/home/me/.ao/data'; export AO_SESSION_ID='b'; codex
  201   200 codex
  300   300 /bin/zsh -c cd '/w/c' || exit; . '/home/me/.ao/dev/lab/data/runtime-env/launch-2.env'; exec claude
  400   400 /bin/zsh -c cd '/w/d' || exit; export AO_DATA_DIR='/home/me/.ao/data-2'; codex
  500   500 /bin/zsh -c cd /home/me/.ao/data && grep AO_DATA_DIR='/home/me/.ao/data' notes
  601   600 /bin/zsh -c cd '/w/e' || exit; . '/home/me/.ao/data/runtime-env/launch-3.env'; exec claude
  700   700 /bin/bash -c cd '/home/me/.ao/data/worktrees/p/s-1' || exit; unset NO_COLOR; '/bin/bash'; exec "${SHELL:-/bin/sh}" -i
  800   800 /bin/bash -c cd '/home/me/.ao/data-2/worktrees/p/s-1' || exit; '/bin/bash'; exec "${SHELL:-/bin/sh}" -i
  900   900 /bin/sh -c cd '/home/me/.ao/data/worktrees/p/s-2' && npm run dev
`
	if got, want := tmuxPanePIDs(ps, "/home/me/.ao/data"), []int{100, 200, 700}; !slices.Equal(got, want) {
		t.Fatalf("pids = %v, want %v", got, want)
	}
}
