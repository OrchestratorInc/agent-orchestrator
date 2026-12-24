package systeminstall

import (
	"bytes"
	"context"
	"os/exec"
	"testing"
)

type scratchVerifier struct{ path string }

func (v scratchVerifier) Verify(context.Context, Target) (VerifyResult, error) {
	out, err := exec.Command(v.path, "--version").CombinedOutput()
	return VerifyResult{ResolvedPath: v.path, Output: string(bytes.TrimSpace(out))}, err
}

func TestScratchSwitched(t *testing.T) {
	v := scratchVerifier{"/tmp/gh/.local/bin/cursor-agent"}
	r, err := v.Verify(context.Background(), TargetCursor)
	t.Logf("probe %q %v layout=%q", r.Output, err, packageLayout(r.ResolvedPath))
	ver, ok := versionBuildSuffix.find(installedVersionText(TargetCursor, r.ResolvedPath, r.Output))
	t.Logf("installed version parsed: %q ok=%v", ver.display, ok)
	for _, before := range []string{"2026.12.20-abc1234", ""} {
		b := &installedBaseline{target: TargetCursor, path: r.ResolvedPath, version: before, latest: "2026.12.23-045d656", scheme: versionBuildSuffix}
		f, n := updateOutcome(b, r)
		t.Logf("before=%q latest=%s => failure=%q note=%q", before, b.latest, f, n)
	}
	t.Logf("maintainable=%v", vendorMaintainable("linux", TargetCursor, v.path, "/tmp/gh"))
}
