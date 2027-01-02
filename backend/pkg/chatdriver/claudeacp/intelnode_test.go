package claudeacp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const crashingNodeScript = "#!/bin/sh\necho '# Fatal error in , line 0' >&2\necho '# Check failed: 12 == (*__error()).' >&2\nexit 133\n"
const healthyNodeScript = "#!/bin/sh\necho ok\n"

// withIntelMac points the repair seams at a fake Intel Mac and returns the
// repair root and a counter of codesign calls.
func withIntelMac(t *testing.T, codesign func(context.Context, string, string) error) (string, *int) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake Node is a shell script")
	}
	root := filepath.Join(t.TempDir(), "node-jit")
	calls := 0
	oldOS, oldArch, oldSign, oldRoot := jitRepairGOOS, jitRepairGOARCH, codesignNode, jitRepairRoot
	jitRepairGOOS, jitRepairGOARCH = "darwin", "amd64"
	codesignNode = func(ctx context.Context, node, entitlements string) error {
		calls++
		return codesign(ctx, node, entitlements)
	}
	jitRepairRoot = func() (string, error) { return root, nil }
	jitNodesMu.Lock()
	jitNodes = map[string]string{}
	jitNodesMu.Unlock()
	t.Cleanup(func() {
		jitRepairGOOS, jitRepairGOARCH, codesignNode, jitRepairRoot = oldOS, oldArch, oldSign, oldRoot
		jitNodesMu.Lock()
		jitNodes = map[string]string{}
		jitNodesMu.Unlock()
	})
	return root, &calls
}

func writeFakeNode(t *testing.T, script string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "node")
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil { //nolint:gosec // Test executable.
		t.Fatal(err)
	}
	return path
}

// fixingCodesign stands in for a codesign that adds the missing entitlement.
func fixingCodesign(_ context.Context, node, entitlements string) error {
	plist, err := os.ReadFile(entitlements) //nolint:gosec // Test path.
	if err != nil {
		return err
	}
	if !strings.Contains(string(plist), "com.apple.security.cs.allow-unsigned-executable-memory") {
		return errors.New("entitlements lack allow-unsigned-executable-memory")
	}
	return os.WriteFile(node, []byte(healthyNodeScript), 0o755) //nolint:gosec // Test executable.
}

func TestJITCapableNodeKeepsHealthyNode(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, healthyNodeScript)
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got != node {
		t.Fatalf("jitCapableNode = %q, %v; want %q", got, err, node)
	}
	if *calls != 0 {
		t.Fatalf("codesign ran %d times for a healthy Node", *calls)
	}
}

func TestJITCapableNodeSkipsOtherPlatforms(t *testing.T) {
	withIntelMac(t, fixingCodesign)
	jitRepairGOARCH = "arm64"
	node := filepath.Join(t.TempDir(), "missing-node")
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got != node {
		t.Fatalf("jitCapableNode = %q, %v; want untouched %q", got, err, node)
	}
}

func TestJITCapableNodeRepairsEntitlementCrash(t *testing.T) {
	root, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, crashingNodeScript)
	got, err := jitCapableNode(context.Background(), node)
	if err != nil {
		t.Fatalf("jitCapableNode: %v", err)
	}
	if got == node || !strings.HasPrefix(got, root+string(filepath.Separator)) {
		t.Fatalf("jitCapableNode = %q, want a copy under %q", got, root)
	}
	if source, _ := os.ReadFile(node); string(source) != crashingNodeScript { //nolint:gosec // Test path.
		t.Fatal("repair modified the packaged Node")
	}
	entries, _ := os.ReadDir(root)
	if len(entries) != 1 {
		t.Fatalf("repair root holds %d entries, want only the installed copy", len(entries))
	}

	// Cached for the daemon's lifetime.
	again, err := jitCapableNode(context.Background(), node)
	if err != nil || again != got || *calls != 1 {
		t.Fatalf("second call = %q, %v with %d codesign calls; want cached %q", again, err, *calls, got)
	}

	// A new daemon reuses the installed copy without re-signing.
	jitNodesMu.Lock()
	jitNodes = map[string]string{}
	jitNodesMu.Unlock()
	reused, err := jitCapableNode(context.Background(), node)
	if err != nil || reused != got || *calls != 1 {
		t.Fatalf("restart = %q, %v with %d codesign calls; want reused %q", reused, err, *calls, got)
	}
}

func TestJITCapableNodeReportsFailedRepair(t *testing.T) {
	withIntelMac(t, func(context.Context, string, string) error { return nil })
	node := writeFakeNode(t, crashingNodeScript)
	_, err := jitCapableNode(context.Background(), node)
	if err == nil {
		t.Fatal("jitCapableNode succeeded although the re-signed copy still crashes")
	}
	for _, want := range []string{"allow-unsigned-executable-memory", "Terminal mode", "does not run JavaScript"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error = %q, want it to mention %q", err, want)
		}
	}
}

func TestJITCapableNodeLeavesUnrelatedFailures(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, "#!/bin/sh\necho boom >&2\nexit 1\n")
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got != node || *calls != 0 {
		t.Fatalf("jitCapableNode = %q, %v with %d codesign calls; want bundled Node unchanged", got, err, *calls)
	}
}

const failingNodeScript = "#!/bin/sh\necho 'cannot start' >&2\nexit 1\n"

func TestJITCapableNodeRejectsRepairThatFailsOtherwise(t *testing.T) {
	root, _ := withIntelMac(t, func(_ context.Context, node, _ string) error {
		return os.WriteFile(node, []byte(failingNodeScript), 0o755) //nolint:gosec // Test executable.
	})
	node := writeFakeNode(t, crashingNodeScript)
	_, err := jitCapableNode(context.Background(), node)
	if err == nil || !strings.Contains(err.Error(), "exit 1") {
		t.Fatalf("jitCapableNode error = %v, want the re-signed copy's exit 1 rejected", err)
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatalf("repair root holds %d entries, want the unusable copy discarded", len(entries))
	}
}

func TestJITCapableNodeRebuildsUnusableInstalledCopy(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, crashingNodeScript)
	installed, err := jitCapableNode(context.Background(), node)
	if err != nil {
		t.Fatalf("jitCapableNode: %v", err)
	}
	if err := os.WriteFile(installed, []byte(failingNodeScript), 0o755); err != nil { //nolint:gosec // Test executable.
		t.Fatal(err)
	}
	jitNodesMu.Lock()
	jitNodes = map[string]string{}
	jitNodesMu.Unlock()

	rebuilt, err := jitCapableNode(context.Background(), node)
	if err != nil || rebuilt != installed || *calls != 2 {
		t.Fatalf("restart = %q, %v with %d codesign calls; want %q rebuilt", rebuilt, err, *calls, installed)
	}
	if content, _ := os.ReadFile(rebuilt); string(content) != healthyNodeScript { //nolint:gosec // Test path.
		t.Fatalf("installed copy was not rebuilt: %q", content)
	}
}

func TestJITCapableNodePreservesInstalledCopyOnSmokeTimeout(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, crashingNodeScript)
	installed, err := repairNodeJIT(t.Context(), node)
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(installed)
	if err != nil {
		t.Fatal(err)
	}

	oldSmoke := runNodeSmoke
	t.Cleanup(func() { runNodeSmoke = oldSmoke })
	checks := 0
	runNodeSmoke = func(ctx context.Context, path string) (int, string, error) {
		if path != installed {
			return oldSmoke(ctx, path)
		}
		checks++
		if checks > 1 {
			return oldSmoke(ctx, path)
		}
		smokeCtx, cancel := context.WithTimeout(ctx, 0)
		defer cancel()
		if ctx.Err() != nil {
			t.Errorf("parent context is already done: %v", ctx.Err())
		}
		return oldSmoke(smokeCtx, path)
	}

	if got, err := jitCapableNode(t.Context(), node); got != "" || !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("timed-out check = %q, %v; want no path and a deadline error", got, err)
	}
	if after, err := os.Stat(installed); err != nil || !os.SameFile(before, after) || *calls != 1 {
		t.Fatalf("installed copy removed or replaced after timeout: stat = %v, codesign calls = %d", err, *calls)
	}
	if got, err := jitCapableNode(t.Context(), node); err != nil || got != installed || checks != 2 || *calls != 1 {
		t.Fatalf("retry = %q, %v after %d checks and %d codesign calls; want the original copy rechecked and reused", got, err, checks, *calls)
	}
}

func TestJITCapableNodePreservesInstalledCopyOnSignal(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, crashingNodeScript)
	installed, err := repairNodeJIT(t.Context(), node)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(installed, []byte("#!/bin/sh\nkill -s TERM $$\n"), 0o755); err != nil { //nolint:gosec // Test executable.
		t.Fatal(err)
	}
	if _, err := jitCapableNode(t.Context(), node); err == nil || *calls != 1 {
		t.Fatalf("interrupted check = %v with %d codesign calls; want an error without re-signing", err, *calls)
	}
	if _, err := os.Stat(installed); err != nil {
		t.Fatalf("interrupted check removed the installed copy: %v", err)
	}
}

func TestJITCapableNodeRetriesInconclusiveSmokeTest(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	oldSmoke := runNodeSmoke
	t.Cleanup(func() { runNodeSmoke = oldSmoke })
	timedOut := false
	runNodeSmoke = func(ctx context.Context, node string) (int, string, error) {
		if !timedOut {
			timedOut = true
			return 0, "", context.DeadlineExceeded
		}
		return oldSmoke(ctx, node)
	}
	node := writeFakeNode(t, crashingNodeScript)

	first, err := jitCapableNode(context.Background(), node)
	if err != nil || first != node || *calls != 0 {
		t.Fatalf("timed-out check = %q, %v with %d codesign calls; want the bundled Node for now", first, err, *calls)
	}
	second, err := jitCapableNode(context.Background(), node)
	if err != nil || second == node || *calls != 1 {
		t.Fatalf("retry = %q, %v with %d codesign calls; want a repaired copy", second, err, *calls)
	}
}

func TestJITCapableNodeRetriesFailedRepair(t *testing.T) {
	fail := true
	_, calls := withIntelMac(t, func(ctx context.Context, node, entitlements string) error {
		if fail {
			return errors.New("codesign unavailable")
		}
		return fixingCodesign(ctx, node, entitlements)
	})
	node := writeFakeNode(t, crashingNodeScript)
	if _, err := jitCapableNode(context.Background(), node); err == nil {
		t.Fatal("jitCapableNode succeeded although codesign failed")
	}
	fail = false
	repaired, err := jitCapableNode(context.Background(), node)
	if err != nil || repaired == node || *calls != 2 {
		t.Fatalf("retry = %q, %v with %d codesign calls; want the repair retried", repaired, err, *calls)
	}
}

func TestWarmIntelNodeSettlesTheCheckBeforeChatStarts(t *testing.T) {
	root, calls := withIntelMac(t, fixingCodesign)
	oldSmoke := runNodeSmoke
	t.Cleanup(func() { runNodeSmoke = oldSmoke })
	smokes := 0
	runNodeSmoke = func(ctx context.Context, node string) (int, string, error) {
		smokes++
		return oldSmoke(ctx, node)
	}
	runtimeDir := t.TempDir()
	node := filepath.Join(runtimeDir, "node", "bin", "node")
	entry := filepath.Join(runtimeDir, "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")
	for _, dir := range []string{filepath.Dir(node), filepath.Dir(entry)} {
		if err := os.MkdirAll(dir, 0o755); err != nil { //nolint:gosec // Test directory.
			t.Fatal(err)
		}
	}
	shippedNode := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.23.5; exit 0; fi\n" + strings.TrimPrefix(crashingNodeScript, "#!/bin/sh\n")
	if err := os.WriteFile(node, []byte(shippedNode), 0o755); err != nil { //nolint:gosec // Test executable.
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_CLAUDE_ACP_COMMAND", "")
	t.Setenv("AO_ACP_RUNTIME_DIR", runtimeDir)

	WarmIntelNode(context.Background(), nil)
	if *calls != 1 {
		t.Fatalf("warm-up ran codesign %d times, want the repair done once at startup", *calls)
	}

	smokes = 0
	launch, err := resolveRuntime(context.Background())
	if err != nil {
		t.Fatalf("resolveRuntime: %v", err)
	}
	if !strings.HasPrefix(launch.command, root+string(filepath.Separator)) || smokes != 0 || *calls != 1 {
		t.Fatalf("first Chat start = %q after %d smoke tests and %d codesign calls; want the warmed copy under %q with no new work", launch.command, smokes, *calls, root)
	}
}

func TestJITCapableNodeCanceledWaiterLeavesTheRunningCheck(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	oldSmoke := runNodeSmoke
	t.Cleanup(func() { runNodeSmoke = oldSmoke })
	started, release := make(chan struct{}), make(chan struct{})
	var hold, releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	runNodeSmoke = func(ctx context.Context, node string) (int, string, error) {
		hold.Do(func() { close(started); <-release })
		return oldSmoke(ctx, node)
	}
	node := writeFakeNode(t, crashingNodeScript)
	warm := make(chan error, 1)
	go func() {
		_, err := jitCapableNode(context.Background(), node)
		warm <- err
	}()
	<-started

	ctx, cancel := context.WithCancel(context.Background())
	waiter := make(chan error, 1)
	go func() {
		_, err := jitCapableNode(ctx, node)
		waiter <- err
	}()
	cancel()
	select {
	case err := <-waiter:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled Chat start = %v, want context.Canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled Chat start still waits for the running check")
	}

	releaseOnce.Do(func() { close(release) })
	if err := <-warm; err != nil {
		t.Fatalf("running check: %v", err)
	}
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got == node || *calls != 1 {
		t.Fatalf("after the check = %q, %v with %d codesign calls; want the cached copy", got, err, *calls)
	}
}

func TestJITCapableNodeCanceledFirstCallerLeavesTheCheckRunning(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	oldSmoke := runNodeSmoke
	t.Cleanup(func() { runNodeSmoke = oldSmoke })
	started, release := make(chan struct{}), make(chan struct{})
	var hold, releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	var smokes atomic.Int32
	runNodeSmoke = func(ctx context.Context, node string) (int, string, error) {
		smokes.Add(1)
		hold.Do(func() { close(started); <-release })
		return oldSmoke(ctx, node)
	}
	node := writeFakeNode(t, crashingNodeScript)

	// A Chat start owns the check, then is canceled while the smoke test runs.
	ctx, cancel := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() {
		_, err := jitCapableNode(ctx, node)
		first <- err
	}()
	<-started
	cancel()
	select {
	case err := <-first:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled Chat start = %v, want context.Canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled Chat start still waits for its check")
	}

	releaseOnce.Do(func() { close(release) })
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got == node || *calls != 1 || smokes.Load() != 2 {
		t.Fatalf("next caller = %q, %v after %d codesign calls and %d smoke tests; want the first check's repaired copy (1 codesign, 2 smokes)",
			got, err, *calls, smokes.Load())
	}
}

// waitingCtx signals when jitCapableNode starts waiting on a running check.
type waitingCtx struct {
	context.Context
	waiting chan struct{}
	once    sync.Once
}

func (c *waitingCtx) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

func TestJITCapableNodeWaiterRetriesAfterInconclusiveCheck(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	oldSmoke := runNodeSmoke
	t.Cleanup(func() { runNodeSmoke = oldSmoke })
	started, release := make(chan struct{}), make(chan struct{})
	var hold, releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	var smokes atomic.Int32
	runNodeSmoke = func(ctx context.Context, node string) (int, string, error) {
		if smokes.Add(1) == 1 {
			hold.Do(func() { close(started); <-release })
			return 0, "", context.DeadlineExceeded
		}
		return oldSmoke(ctx, node)
	}
	node := writeFakeNode(t, crashingNodeScript)

	owner := make(chan string, 1)
	go func() {
		got, _ := jitCapableNode(context.Background(), node)
		owner <- got
	}()
	<-started
	ctx := &waitingCtx{Context: context.Background(), waiting: make(chan struct{})}
	waiter := make(chan string, 1)
	go func() {
		got, _ := jitCapableNode(ctx, node)
		waiter <- got
	}()
	select {
	case <-ctx.waiting:
	case <-time.After(5 * time.Second):
		t.Fatal("second caller never waited for the running check")
	}
	releaseOnce.Do(func() { close(release) })

	if got := <-owner; got != node {
		t.Fatalf("inconclusive check = %q, want the bundled Node for now", got)
	}
	repaired := <-waiter
	if repaired == node || *calls != 1 {
		t.Fatalf("waiter = %q after %d codesign calls; want it to run its own check and repair", repaired, *calls)
	}
	smokes.Store(0)
	if got, err := jitCapableNode(context.Background(), node); err != nil || got != repaired || smokes.Load() != 0 {
		t.Fatalf("next caller = %q, %v after %d smoke tests; want the waiter's cached copy %q", got, err, smokes.Load(), repaired)
	}
}

func plantStage(t *testing.T, dir string, age time.Duration) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "node"), []byte(healthyNodeScript), 0o600); err != nil {
		t.Fatal(err)
	}
	mtime := time.Now().Add(-age)
	if err := os.Chtimes(dir, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

func TestJITCapableNodeRemovesOnlyAbandonedStagingDirs(t *testing.T) {
	root, _ := withIntelMac(t, fixingCodesign)
	abandoned := filepath.Join(root, "0123456789abcdef.tmp-1")
	live := filepath.Join(root, "0123456789abcdef.tmp-2")
	plantStage(t, abandoned, 2*staleJITStageAge)
	plantStage(t, live, time.Minute)
	node := writeFakeNode(t, crashingNodeScript)
	if _, err := jitCapableNode(context.Background(), node); err != nil {
		t.Fatalf("jitCapableNode: %v", err)
	}
	if _, err := os.Stat(abandoned); !os.IsNotExist(err) {
		t.Fatalf("abandoned staging dir survived: %v", err)
	}
	if _, err := os.Stat(live); err != nil {
		t.Fatalf("another repair's live staging dir was removed: %v", err)
	}
}

func TestJITCapableNodeStagingCleanupReadsRootLiterally(t *testing.T) {
	withIntelMac(t, fixingCodesign)
	// As a glob pattern, "ao[1]" would match the sibling "ao1" instead.
	base := t.TempDir()
	root := filepath.Join(base, "ao[1]", "node-jit")
	sibling := filepath.Join(base, "ao1", "node-jit", "0123456789abcdef.tmp-1")
	stale := filepath.Join(root, "0123456789abcdef.tmp-2")
	for _, dir := range []string{sibling, stale} {
		plantStage(t, dir, 2*staleJITStageAge)
	}
	jitRepairRoot = func() (string, error) { return root, nil }
	node := writeFakeNode(t, crashingNodeScript)
	if _, err := jitCapableNode(context.Background(), node); err != nil {
		t.Fatalf("jitCapableNode: %v", err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("staging dir under the configured root survived: %v", err)
	}
	if _, err := os.Stat(sibling); err != nil {
		t.Fatalf("staging dir outside the configured root was removed: %v", err)
	}
}

func TestJITCapableNodeLeavesNodeThatAborts(t *testing.T) {
	// SIGABRT, which darwin names "abort trap", is not the JIT crash.
	_, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, "#!/bin/sh\necho 'dyld: Library not loaded' >&2\nkill -s ABRT $$\n")
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got != node || *calls != 0 {
		t.Fatalf("jitCapableNode = %q, %v with %d codesign calls; want bundled Node unchanged", got, err, *calls)
	}
}

func TestJITCapableNodeRepairsSIGTRAPWithoutMarker(t *testing.T) {
	_, calls := withIntelMac(t, fixingCodesign)
	node := writeFakeNode(t, "#!/bin/sh\nkill -s TRAP $$\n")
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got == node || *calls != 1 {
		t.Fatalf("jitCapableNode = %q, %v with %d codesign calls; want a repaired copy", got, err, *calls)
	}
}

func TestJITCapableNodeUsesCopyInstalledByAnotherRepair(t *testing.T) {
	var root string
	root, _ = withIntelMac(t, func(ctx context.Context, node, entitlements string) error {
		// Another daemon's repair installs the same copy while this one signs.
		entries, _ := os.ReadDir(root)
		for _, entry := range entries {
			if strings.Contains(entry.Name(), ".tmp-") {
				final := filepath.Join(root, strings.SplitN(entry.Name(), ".tmp-", 2)[0])
				if err := os.MkdirAll(final, 0o700); err != nil {
					return err
				}
				if err := os.WriteFile(filepath.Join(final, "node"), []byte(healthyNodeScript), 0o755); err != nil { //nolint:gosec // Test executable.
					return err
				}
			}
		}
		return fixingCodesign(ctx, node, entitlements)
	})
	node := writeFakeNode(t, crashingNodeScript)
	got, err := jitCapableNode(context.Background(), node)
	if err != nil || got == node || !strings.HasPrefix(got, root+string(filepath.Separator)) {
		t.Fatalf("jitCapableNode = %q, %v; want the copy the other repair installed", got, err)
	}
	if left, _ := filepath.Glob(filepath.Join(root, "*.tmp-*")); len(left) != 0 {
		t.Fatalf("losing repair left its staging dir: %v", left)
	}
}
