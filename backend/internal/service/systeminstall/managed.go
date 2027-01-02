package systeminstall

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/fspath"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// AO-managed versioned installs.
//
// npm, Bun, uv and pipx update a package by rewriting its directory in place,
// so a session still running the old release can fail on its next lazy load
// (a JS chunk, a bundled helper such as ripgrep, a Python module), and on
// Windows the rewrite fails outright while the release runs. AO therefore
// installs each update into a fresh directory of its own and switches to it
// atomically, the way Claude Code's native installer keeps each release apart:
//
//	<root>/<target>/versions/v12/   one release, never modified after install
//	<root>/<target>/current          → versions/v12 (symlink; a junction on Windows)
//	<root>/<target>/managed.json     method, package, CLI name and version
//	<root>/bin/<cli>                 launcher → ../<target>/current/<bin>
//
// Harness resolvers check <root>/bin first (binaryutil.ManagedBinary), so AO's
// sessions start the current release, while a running session keeps the
// files of the release it started from until it moves and the old directory
// is removed. The user's own install, on PATH for their terminal, is left alone.

// ManagedReleaseStore records which managed release each session launch runs.
// Launches record the harness's current release themselves (a database
// trigger), so the store only needs the current release and the ones in use.
type ManagedReleaseStore interface {
	SetManagedHarnessRelease(ctx context.Context, harness domain.AgentHarness, release string, at time.Time) error
	ListHarnessReleasesInUse(ctx context.Context, harness domain.AgentHarness) ([]string, error)
	PruneSessionHarnessReleases(ctx context.Context) error
}

// managedMethods are the update methods AO installs side by side.
var managedMethods = map[string]bool{"npm": true, "bun": true, "uv": true, "pipx": true}

// managedRecord is <root>/<target>/managed.json.
type managedRecord struct {
	Method  string `json:"method"`
	Package string `json:"package"`
	CLI     string `json:"cli"`
	Version string `json:"version"`
	Dir     string `json:"dir"`
	BinRel  string `json:"binRel"`
}

// ManagedBinDir is where AO's managed launchers live, or "" when managed
// installs are off. The daemon passes it to binaryutil.SetManagedBinDir.
func (s *Service) ManagedBinDir() string {
	if s.managedRoot == "" {
		return ""
	}
	return filepath.Join(s.managedRoot, "bin")
}

// SetBinaryInvalidator late-binds the callback that makes a harness adapter
// resolve its executable again, so the first managed install is picked up
// without a daemon restart.
func (s *Service) SetBinaryInvalidator(invalidate func(Target)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.invalidateBinary = invalidate
}

// managedEligible reports whether an update through plan installs side by side.
func (s *Service) managedEligible(plan Plan) bool {
	if s.launchesAccountScript(plan.Target) {
		return false
	}
	if _, ok := s.officialManagedRecipeFor(plan); ok {
		return s.managedRoot != "" && !plan.Unsupported
	}
	return s.managedRoot != "" && s.installCommands != nil && managedMethods[plan.Method] &&
		plan.Package != "" && !plan.Unsupported &&
		// A managed npm copy installs and runs with the npm and Node on PATH,
		// the daemon's; when that Node is too old, the update keeps validating
		// the installed copy's own Node instead.
		(plan.Method != "npm" || !plan.daemonRuntimeRejected)
}

func (s *Service) managedTargetDir(target Target) string {
	return filepath.Join(s.managedRoot, string(target))
}

// isManagedPath reports whether the executable lives in AO's managed root.
// A launcher in bin may instead link to a user's external installation;
// that installation keeps its own owner, regardless of the launcher's location.
func (s *Service) isManagedPath(path string) bool {
	if s.managedRoot == "" || path == "" {
		return false
	}
	root, err := fspath.Resolved(s.managedRoot)
	if err != nil {
		return false
	}
	resolved, err := fspath.Resolved(path)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(root, resolved)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// readManagedRecord returns target's managed install, if AO manages it.
func (s *Service) readManagedRecord(target Target) (managedRecord, bool) {
	if s.managedRoot == "" {
		return managedRecord{}, false
	}
	return readManagedRecordFile(filepath.Join(s.managedTargetDir(target), "managed.json"))
}

const managedReleaseRecordFile = ".managed.json"

func (s *Service) readManagedReleaseRecord(targetDir, release string) (managedRecord, bool) {
	if release == "" {
		return managedRecord{}, false
	}
	record, ok := readManagedRecordFile(filepath.Join(targetDir, "versions", release, managedReleaseRecordFile))
	if !ok || (record.Dir != "" && record.Dir != release) {
		return managedRecord{}, false
	}
	if record.Dir == "" {
		record.Dir = release
	}
	return record, true
}

func readManagedRecordFile(path string) (managedRecord, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return managedRecord{}, false
	}
	var record managedRecord
	if json.Unmarshal(data, &record) != nil || record.Method == "" || record.Dir == "" {
		return managedRecord{}, false
	}
	return record, true
}

// managedRecordMatchesPlan keeps the Bun entry usable after OMP migrates to
// AO's standalone release. This alias applies only to managed OMP on platforms
// where its isolated standalone installer is supported.
func (s *Service) managedRecordMatchesPlan(record managedRecord, plan Plan) bool {
	method := plan.ownershipMethod()
	return record.Method == method || plan.Target == TargetOMP && method == "bun" &&
		record.Method == "official-installer" && (s.goos == "darwin" || s.goos == "linux")
}

// managedCLINames fixes the executable a managed install puts in bin/ for
// targets whose resolved binary has another name. OpenCode v2 resolves its own
// opencode-v2 launcher but installs bin/opencode, and the Copilot resolver
// follows the npm loader to its platform binary (copilot-darwin-arm64).
var managedCLINames = map[Target]string{
	TargetOpencodeV2: "opencode",
	TargetCopilot:    "copilot",
}

// managedCLIName is the executable name sessions launch, taken from the
// binary AO resolved before the update. managedCLINames overrides it.
func managedCLIName(baseline *installedBaseline) string {
	if baseline == nil || baseline.path == "" {
		return ""
	}
	name := filepath.Base(baseline.path)
	for _, ext := range []string{".cmd", ".exe", ".bat", ".ps1"} {
		name = strings.TrimSuffix(name, ext)
	}
	return name
}

// managedBinRel is where method puts the CLI inside one release directory.
func managedBinRel(goos, method, cli string) string {
	if goos == "windows" {
		if method == "npm" {
			return cli + ".cmd"
		}
		return filepath.Join("bin", cli+".exe")
	}
	return filepath.Join("bin", cli)
}

// managedInstallCommand builds the install of pkgSpec into dir for method.
func managedInstallCommand(target Target, method, pkg, pin, dir string) (argv, env []string) {
	switch method {
	case "npm":
		spec := pkg + "@latest"
		if pin != "" {
			spec = pkg + "@" + pin
		}
		// npm 12 skips install scripts by default and still exits 0, which
		// leaves a package that finishes installing in postinstall broken.
		return []string{"npm", "install", "-g", "--prefix", dir, "--allow-scripts=" + pkg, spec}, nil
	case "bun":
		spec := pkg + "@latest"
		if pin != "" {
			spec = pkg + "@" + pin
		}
		// BUN_INSTALL alone loses to a global or bin directory the user set
		// (env or bunfig), which would install over the copy sessions run.
		return []string{"bun", "install", "-g", spec}, []string{
			"BUN_INSTALL=" + dir,
			"BUN_INSTALL_GLOBAL_DIR=" + filepath.Join(dir, "install", "global"),
			"BUN_INSTALL_BIN=" + filepath.Join(dir, "bin"),
		}
	case "uv":
		spec := pkg
		if pin != "" {
			spec = pkg + "==" + pin
		}
		argv := []string{"uv", "tool", "install", "--force"}
		if python := uvPythonConstraint(target); python != "" {
			argv = append(argv, "--python", python)
		}
		argv = append(argv, spec)
		return argv,
			[]string{"UV_TOOL_DIR=" + filepath.Join(dir, "tools"), "UV_TOOL_BIN_DIR=" + filepath.Join(dir, "bin")}
	case "pipx":
		spec := pkg
		if pin != "" {
			spec = pkg + "==" + pin
		}
		return []string{"pipx", "install", "--force", spec},
			[]string{"PIPX_HOME=" + filepath.Join(dir, "pipx"), "PIPX_BIN_DIR=" + filepath.Join(dir, "bin")}
	}
	return nil, nil
}

func managedReleaseNumber(name string) (int, bool) {
	if !strings.HasPrefix(name, "v") {
		return 0, false
	}
	n, err := strconv.Atoi(strings.TrimPrefix(name, "v"))
	return n, err == nil && n > 0
}

// nextManagedDir allocates the next unused release directory name (v1, v2, …).
// Short names keep Windows paths well under MAX_PATH.
func nextManagedDir(versionsDir string) string {
	highest := 0
	entries, _ := os.ReadDir(versionsDir)
	for _, entry := range entries {
		if n, ok := managedReleaseNumber(entry.Name()); ok && n > highest {
			highest = n
		}
	}
	return "v" + strconv.Itoa(highest+1)
}

const (
	switchFailed = "Installed, but could not switch to it."
	// After current moved, new sessions already run the new release.
	setupFailed  = "Switched to the new version, but could not finish setting it up."
	recordFailed = "Switched to the new version, but could not record it."
)

// runManagedInstall installs the update into a new release directory,
// verifies it, and switches the target's current release to it. Nothing a
// running session uses is touched; on any failure the new directory is
// removed and the current release stays as it was.
func (s *Service) runManagedInstall(ctx context.Context, plan Plan, baseline *installedBaseline, env []string, out io.Writer) error {
	cli := managedCLINames[plan.Target]
	if cli == "" {
		cli = managedCLIName(baseline)
	}
	if cli == "" {
		// A reinstall has no baseline; it repairs the copy AO already manages.
		if record, ok := s.readManagedRecord(plan.Target); ok {
			cli = record.CLI
		}
	}
	if cli == "" {
		return errors.New("cannot install a managed copy: Orchestrator could not tell which executable sessions run")
	}
	targetDir := s.managedTargetDir(plan.Target)
	versionsDir := filepath.Join(targetDir, "versions")
	if err := os.MkdirAll(versionsDir, 0o750); err != nil {
		return installFailed("Could not create the install folder.", errors.Errorf("create managed install directory: %w", err))
	}
	name := nextManagedDir(versionsDir)
	dir := filepath.Join(versionsDir, name)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return installFailed("Could not create the install folder.", errors.Errorf("create release directory: %w", err))
	}
	keep := false
	defer func() {
		if !keep {
			_ = os.RemoveAll(dir)
		}
	}()

	pkg := packageWithoutLatest(plan.Package)
	pin := plan.managedPin
	if pin == "" && baseline != nil {
		pin = baseline.expected
		if pin == "" {
			pin = baseline.latest
		}
	}
	binRel := managedBinRel(s.goos, plan.Method, cli)
	if recipe, ok := s.officialManagedRecipeFor(plan); ok {
		if err := s.runOfficialManagedInstall(ctx, plan, recipe, pin, dir, env, out); err != nil {
			return err
		}
		binRel = recipe.binRel
	} else {
		argv, extraEnv := managedInstallCommand(plan.Target, plan.Method, pkg, pin, dir)
		if argv == nil {
			return installFailed(fmt.Sprintf("%s cannot install a side-by-side copy.", installMethodLabel(plan.Method)), nil)
		}
		_, _ = fmt.Fprintf(out, "Installing %s into %s\n", pkg, dir)
		if err := s.installCommands.RunInstall(ctx, ports.InstallCommand{Argv: argv, Env: append(append([]string(nil), env...), extraEnv...)}, out, out); err != nil {
			return installFailed("The install command failed.", err)
		}
	}

	binary := filepath.Join(dir, binRel)
	if _, err := os.Stat(binary); err != nil {
		return installFailed(fmt.Sprintf("Installed, but %s was not found.", cli), errors.Errorf("%s is missing", binary))
	}
	version, err := s.probeManagedVersion(ctx, plan.Target, cli, binary)
	if err != nil {
		return err
	}
	scheme := versionSchemeFor(plan.Target)
	if pin != "" {
		installed, okInstalled := scheme.parse(version)
		wanted, okWanted := scheme.parse(pin)
		if comparison, okCompare := scheme.compare(installed, wanted); okInstalled && okWanted && okCompare && comparison < 0 {
			return installFailed(fmt.Sprintf("The new %s reports %s, not %s.", cli, version, pin), nil)
		}
	}
	record := managedRecord{Method: plan.Method, Package: pkg, CLI: cli, Version: version, Dir: name, BinRel: binRel}
	// Persist the full release metadata inside the immutable version directory
	// before switching current so startup recovery can repair a missing or
	// stale managed.json after a crash.
	if err := writeFileAtomic(filepath.Join(dir, managedReleaseRecordFile), mustJSON(record)); err != nil {
		return installFailed(switchFailed, errors.Errorf("prepare release record: %w", err))
	}
	previous := s.currentManagedRelease(targetDir)
	// The switch is marked unsettled before current moves, so a daemon that
	// dies before recording it leaves the mark for startup to reconcile.
	marker := filepath.Join(targetDir, unsettledMarker)
	priorIntent, statErr := os.ReadFile(marker)
	wasUnsettled := statErr == nil
	rollbackMarker := func() {
		// An earlier unsettled switch keeps its mark until its sessions end,
		// restored to the release that stayed active.
		if !wasUnsettled {
			_ = os.Remove(marker)
			return
		}
		if previous != "" {
			_ = writeFileAtomic(marker, []byte(previous))
		} else if len(priorIntent) > 0 {
			_ = writeFileAtomic(marker, priorIntent)
		}
	}
	commitMarker := func() {
		if !wasUnsettled {
			_ = os.Remove(marker)
		}
	}
	if s.releases != nil {
		if err := writeFileAtomic(marker, []byte(name)); err != nil {
			return installFailed(switchFailed, errors.Errorf("prepare release switch: %w", err))
		}
	}
	if err := s.switchManagedCurrent(ctx, targetDir, name); err != nil {
		if s.currentManagedRelease(targetDir) == previous {
			rollbackMarker()
		} else {
			// Windows may have removed current and failed both mklink attempts.
			// Keep the intent and candidate so startup can repair the junction.
			keep = true
		}
		return installFailed(switchFailed, err)
	}
	if s.releases != nil {
		// Still under the harness lock: every launch from here on records this
		// release, and every earlier launch recorded the one it started from.
		// Recorded even if the update is cancelled now, so current and the
		// database never disagree because of the cancel.
		if err := s.releases.SetManagedHarnessRelease(context.WithoutCancel(ctx), domain.AgentHarness(plan.Target), name, time.Now().UTC()); err != nil {
			recordErr := errors.Errorf("record the new release: %w", err)
			// Launches would run the new files while recording the old
			// release, so switch back before anything launches.
			if rollbackErr := s.restoreManagedCurrent(context.WithoutCancel(ctx), targetDir, previous); rollbackErr != nil {
				// current and the database disagree: the mark stays, and
				// every release is kept until no session that may have
				// launched meanwhile is left.
				keep = true
				return installFailed(recordFailed, errors.Join(recordErr, errors.Errorf("restore the previous release: %w", rollbackErr)))
			}
			rollbackMarker()
			return installFailed(switchFailed, recordErr)
		}
	}
	keep = true
	if err := s.ensureManagedLauncher(plan.Target, record); err != nil {
		return installFailed(setupFailed, err)
	}
	if err := writeFileAtomic(filepath.Join(targetDir, "managed.json"), mustJSON(record)); err != nil {
		return installFailed(setupFailed, errors.Errorf("record managed install: %w", err))
	}
	if s.releases != nil {
		commitMarker()
	}
	_, _ = fmt.Fprintf(out, "Orchestrator now runs %s %s from %s\n", cli, version, dir)
	s.mu.Lock()
	invalidate := s.invalidateBinary
	s.mu.Unlock()
	if invalidate != nil {
		invalidate(plan.Target)
	}
	return nil
}

// probeManagedVersion runs the new copy's --version.
func (s *Service) probeManagedVersion(ctx context.Context, target Target, cli, binary string) (string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, defaultVerifyTimeout)
	defer cancel()
	output := &capturedOutput{max: maxOutputBytes}
	if err := s.commands.Run(probeCtx, []string{binary, "--version"}, output, output); err != nil {
		detail := errors.Errorf("the new copy did not start: %w", err)
		if text := strings.TrimSpace(output.String()); text != "" {
			detail = errors.Errorf("%w\n%s", detail, text)
		}
		return "", installFailed(fmt.Sprintf("The new %s did not start.", cli), detail)
	}
	version, ok := versionSchemeFor(target).find(installedVersionText(target, binary, output.String()))
	if !ok {
		return "", installFailed(fmt.Sprintf("The new %s did not report its version.", cli), errors.Errorf("the new copy reported no version: %q", strings.TrimSpace(output.String())))
	}
	return version.display, nil
}

// unsettledMarker, in a target's directory, says an update is switching
// current, or switched it but could neither record the switch nor undo it
// (or the daemon died first), so the releases sessions recorded may not be
// the ones they run. Cleanup keeps every release of that target until current
// is recorded and none of its sessions is left.
const unsettledMarker = ".unsettled"

// ReconcileManagedReleases runs at daemon start, before any launch. A switch
// the daemon died in the middle of left its mark: the release new launches
// record is set to the one current points at, the files they run. The mark
// stays, so launches recorded before this keep every release alive.
// An unrepairable missing current is logged and left for a later recovery,
// without preventing other harnesses and durable install jobs from recovering.
func (s *Service) ReconcileManagedReleases(ctx context.Context) error {
	if s.managedRoot == "" || s.releases == nil {
		return nil
	}
	entries, err := os.ReadDir(s.managedRoot)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
targets:
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == "bin" {
			continue
		}
		target := Target(entry.Name())
		targetDir := s.managedTargetDir(target)
		intent, err := os.ReadFile(filepath.Join(targetDir, unsettledMarker))
		hasMarker := err == nil
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		current := s.currentManagedRelease(targetDir)
		if current == "" {
			if !hasMarker {
				continue
			}
			// Windows removes the old junction before mklink. A crash in that gap
			// leaves the durable intent, but no launcher target. Prefer its intended
			// installed release, falling back to the last published managed record
			// (or ahead of a stale marker that predates managed.json).
			record, hasRecord := s.readManagedRecord(target)
			intended := strings.TrimSpace(string(intent))
			candidates := orderedRecoveryCandidates(intended, record, hasRecord)
			hasAnyRecord := false
			for _, candidate := range candidates {
				if candidate == "" || filepath.Base(candidate) != candidate || !strings.HasPrefix(candidate, "v") {
					continue
				}
				candidateRecord, ok := s.readManagedReleaseRecord(targetDir, candidate)
				if !ok && hasRecord {
					candidateRecord, ok = record, true
				}
				if !ok || candidateRecord.BinRel == "" {
					continue
				}
				hasAnyRecord = true
				binary := filepath.Join(targetDir, "versions", candidate, candidateRecord.BinRel)
				if info, err := os.Stat(binary); err != nil || !info.Mode().IsRegular() {
					continue
				}
				if err := s.switchManagedCurrent(ctx, targetDir, candidate); err != nil {
					if ctx.Err() != nil {
						return ctx.Err()
					}
					slog.WarnContext(ctx, "managed harness recovery deferred: current could not be restored", "target", target, "err", err)
					continue targets
				}
				current = candidate
				break
			}
			if current == "" {
				if !hasAnyRecord {
					slog.WarnContext(ctx, "managed harness recovery deferred: missing managed record", "target", target)
				} else {
					slog.WarnContext(ctx, "managed harness recovery deferred: no valid release for missing current", "target", target)
				}
				continue
			}
		}
		// A readable current can serve launches, so failing to record it must
		// still stop startup rather than let launches record the wrong release.
		if hasMarker {
			if err := s.releases.SetManagedHarnessRelease(ctx, domain.AgentHarness(entry.Name()), current, time.Now().UTC()); err != nil {
				return errors.Errorf("recover %s release: %w", target, err)
			}
		}
		s.repairManagedRecordFromCurrent(ctx, target, targetDir, current)
	}
	return nil
}

func orderedRecoveryCandidates(intended string, record managedRecord, hasRecord bool) []string {
	if !hasRecord {
		return []string{intended}
	}
	if recordNum, okRec := managedReleaseNumber(record.Dir); okRec {
		if intendedNum, okInt := managedReleaseNumber(intended); !okInt || recordNum > intendedNum {
			return []string{record.Dir, intended}
		}
	}
	return []string{intended, record.Dir}
}

func (s *Service) repairManagedRecordFromCurrent(ctx context.Context, target Target, targetDir, current string) {
	record, hasRecord := s.readManagedRecord(target)
	if hasRecord && record.Dir == current {
		return
	}
	releaseRecord, ok := s.readManagedReleaseRecord(targetDir, current)
	if !ok {
		return
	}
	if err := s.ensureManagedLauncher(target, releaseRecord); err != nil {
		slog.WarnContext(ctx, "managed harness launcher repair deferred", "target", target, "release", current, "err", err)
		return
	}
	if err := writeFileAtomic(filepath.Join(targetDir, "managed.json"), mustJSON(releaseRecord)); err != nil {
		slog.WarnContext(ctx, "managed harness record repair deferred", "target", target, "release", current, "err", err)
	}
}

// currentManagedRelease names the release <targetDir>/current points at, or
// "" when there is none yet.
func (s *Service) currentManagedRelease(targetDir string) string {
	current, err := os.Readlink(filepath.Join(targetDir, "current"))
	if err != nil {
		return ""
	}
	return filepath.Base(current)
}

// restoreManagedCurrent points current back at previous after a switch that
// could not be recorded. With no previous release it removes current: nothing
// launched from it, since the launcher is written only after the record.
func (s *Service) restoreManagedCurrent(ctx context.Context, targetDir, previous string) error {
	if previous == "" {
		if err := os.Remove(filepath.Join(targetDir, "current")); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return s.switchManagedCurrent(ctx, targetDir, previous)
}

// switchManagedCurrent points <targetDir>/current at versions/<name>. It runs
// while the update holds the harness, so no session starts mid-switch.
func (s *Service) switchManagedCurrent(ctx context.Context, targetDir, name string) error {
	current := filepath.Join(targetDir, "current")
	if s.goos == "windows" {
		// Symlinks need a privilege on Windows; a junction does not. Replacing
		// it is not atomic, which the harness lock makes harmless.
		previous, _ := os.Readlink(current)
		_ = os.Remove(current)
		err := s.commands.Run(ctx, []string{"cmd", "/c", "mklink", "/J", current, filepath.Join(targetDir, "versions", name)}, io.Discard, io.Discard)
		if err != nil && previous != "" {
			// A failed or cancelled switch must not leave the launcher
			// pointing through a missing current: put the old junction back.
			_ = os.Remove(current)
			if restoreErr := s.commands.Run(context.WithoutCancel(ctx), []string{"cmd", "/c", "mklink", "/J", current, previous}, io.Discard, io.Discard); restoreErr != nil {
				err = errors.Join(err, errors.Errorf("restore the previous release: %w", restoreErr))
			}
		}
		return err
	}
	tmp := filepath.Join(targetDir, ".current-"+name)
	_ = os.Remove(tmp)
	if err := os.Symlink(filepath.Join("versions", name), tmp); err != nil {
		return errors.Errorf("prepare release switch: %w", err)
	}
	if err := os.Rename(tmp, current); err != nil {
		_ = os.Remove(tmp)
		return errors.Errorf("switch release: %w", err)
	}
	return nil
}

// ensureManagedLauncher creates <root>/bin/<cli>, a stable path into the
// current release. It never changes once written, so resolvers may cache it.
func (s *Service) ensureManagedLauncher(target Target, record managedRecord) error {
	binDir := s.ManagedBinDir()
	if err := os.MkdirAll(binDir, 0o750); err != nil {
		return errors.Errorf("create launcher directory: %w", err)
	}
	launcherCLI := record.CLI
	if target == TargetOpencodeV2 {
		launcherCLI = "opencode-v2"
	}
	if s.goos == "windows" {
		launcher := filepath.Join(binDir, launcherCLI+".cmd")
		script := fmt.Sprintf("@\"%%~dp0..\\%s\\current\\%s\" %%*\r\n", target, record.BinRel)
		return writeFileAtomic(launcher, []byte(script))
	}
	launcher := filepath.Join(binDir, launcherCLI)
	want := filepath.Join("..", string(target), "current", record.BinRel)
	if existing, err := os.Readlink(launcher); err == nil && existing == want {
		return nil
	}
	tmp := launcher + ".tmp"
	_ = os.Remove(tmp)
	if err := os.Symlink(want, tmp); err != nil {
		return errors.Errorf("create launcher: %w", err)
	}
	return os.Rename(tmp, launcher)
}

const managedReleasePruneInterval = time.Hour

func (s *Service) currentTime() time.Time {
	if s.now != nil {
		return s.now()
	}
	return time.Now()
}

// RemoveUnusedManagedReleases deletes every release directory that is neither
// current (per managed.json or the current link) nor run by a live session or
// process. What a session runs is recorded per launch in the database, so a
// daemon restart, or a Chat that reconnected to its old process, never lets a
// release in use be deleted. A process that may run any release keeps them all. A directory a
// process still holds (Windows refuses the delete) is left for the next call.
// Without the release store nothing is deleted.
func (s *Service) RemoveUnusedManagedReleases(ctx context.Context) {
	if s.managedRoot == "" || s.releases == nil {
		return
	}
	entries, err := os.ReadDir(s.managedRoot)
	if err != nil {
		if os.IsNotExist(err) {
			s.pruneManagedReleasesOnce(ctx)
		}
		return
	}
	targets := make([]Target, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() != "bin" {
			targets = append(targets, Target(entry.Name()))
		}
	}
	if len(targets) == 0 {
		s.pruneManagedReleasesOnce(ctx)
		return
	}
	s.mu.Lock()
	s.managedReleasesPrunedEmpty = false
	s.mu.Unlock()

	anyUnsettled, anyExtraRelease := false, false
	for _, target := range targets {
		unsettled, extra := s.managedTargetNeedsWork(target)
		anyUnsettled = anyUnsettled || unsettled
		anyExtraRelease = anyExtraRelease || extra
	}
	if !anyUnsettled && !anyExtraRelease {
		s.pruneManagedReleasesPeriodically(ctx)
		return
	}
	usage := make(map[Target]managedReleaseUsage, len(targets))
	if anyExtraRelease {
		for _, target := range targets {
			usage[target] = s.managedReleaseUsage(target)
		}
		processes, snapErr := s.snapshotManagedProcesses(ctx)
		if snapErr != nil {
			// Unknown process state is never proof that an old release is unused.
			for target, use := range usage {
				if len(use.releases) > 1 && ctx.Err() == nil {
					s.noteManagedCleanup(ctx, target, "kept old releases: running processes could not be listed")
				}
			}
			return
		}
		for target, use := range usage {
			if use.current != "" {
				use.running, use.known = s.managedReleasesRunning(ctx, processes, target, use.record, use.switched, use.releases)
				usage[target] = use
			}
		}
	}
	s.pruneManagedReleasesPeriodically(ctx)
	for _, target := range targets {
		if ctx.Err() != nil {
			continue
		}
		gate := s.harnessGate(domain.AgentHarness(target))
		if !gate.TryLock() {
			continue
		}
		// Read with launches and updates held off, so neither the current
		// release nor what sessions run can change before the deletion.
		record, ok := s.readManagedRecord(target)
		if !ok {
			gate.Unlock()
			continue
		}
		marker := filepath.Join(s.managedTargetDir(target), unsettledMarker)
		_, markerErr := os.Stat(marker)
		// Reviewers have no release row; only a native agent's process shows its copy.
		sessions, reviewers, err := s.harnessInUse(ctx, target)
		if err != nil {
			gate.Unlock()
			continue
		}
		if len(reviewers) > 0 && (!reviewerProcessNamesRelease[target] || !os.IsNotExist(markerErr)) {
			if len(usage[target].releases) > 1 {
				s.noteManagedCleanup(ctx, target, "kept old releases: a running reviewer may use any of them")
			}
			gate.Unlock()
			continue
		}
		// current can be ahead of managed.json when an update switched it but
		// failed before writing the file; it is what launches run, so it is
		// kept too. Without it, nothing is known to be safe.
		current, err := os.Readlink(filepath.Join(s.managedTargetDir(target), "current"))
		if err != nil {
			gate.Unlock()
			continue
		}
		// After a switch that was neither recorded nor undone, keep recovery
		// intent and every release until current is durably recorded and no
		// session with an uncertain release remains.
		if markerErr == nil {
			if len(sessions) > 0 {
				gate.Unlock()
				continue
			}
			if err := s.releases.SetManagedHarnessRelease(ctx, domain.AgentHarness(target), filepath.Base(current), time.Now().UTC()); err != nil {
				gate.Unlock()
				continue
			}
			if err := os.Remove(marker); err != nil {
				gate.Unlock()
				continue
			}
		} else if !os.IsNotExist(markerErr) {
			gate.Unlock()
			continue
		}
		use := usage[target]
		// A switch since the process list was read makes that list stale.
		if len(use.releases) < 2 || use.current != filepath.Base(current) {
			gate.Unlock()
			continue
		}
		if !use.known {
			s.noteManagedCleanup(ctx, target, "kept old releases: a running process could not be matched to one")
			gate.Unlock()
			continue
		}
		inUse, err := s.releases.ListHarnessReleasesInUse(ctx, domain.AgentHarness(target))
		if err != nil {
			gate.Unlock()
			continue
		}
		keep := map[string]bool{record.Dir: true, filepath.Base(current): true}
		for _, release := range inUse {
			keep[release] = true
		}
		var removed, failed []string
		for _, name := range use.releases {
			if keep[name] || use.running[name] {
				continue
			}
			if err := removeManagedRelease(filepath.Join(s.managedTargetDir(target), "versions"), name); err != nil {
				failed = append(failed, err.Error())
			} else {
				removed = append(removed, name)
			}
		}
		if len(removed) > 0 {
			slog.InfoContext(ctx, "removed unused managed releases", "target", target, "releases", removed)
		}
		note := ""
		if len(failed) > 0 {
			note = "could not remove old releases: " + strings.Join(failed, "; ")
		}
		s.noteManagedCleanup(ctx, target, note)
		gate.Unlock()
	}
}

// reviewerProcessNamesRelease lists harnesses that run a native program; a script agent can hide its files.
var reviewerProcessNamesRelease = map[Target]bool{TargetClaudeCode: true, TargetCodex: true}

// managedReleaseUsage is read before the harness gate is taken: launches are refused while it is held.
type managedReleaseUsage struct {
	record   managedRecord
	current  string
	switched time.Time
	releases []string
	running  map[string]bool
	known    bool
}

func (s *Service) managedReleaseUsage(target Target) managedReleaseUsage {
	record, ok := s.readManagedRecord(target)
	targetDir := s.managedTargetDir(target)
	entries, err := os.ReadDir(filepath.Join(targetDir, "versions"))
	// Target before time: a switch in between leaves the old target, which the check under the gate rejects.
	current := s.currentManagedRelease(targetDir)
	link, linkErr := os.Lstat(filepath.Join(targetDir, "current"))
	if !ok || err != nil || linkErr != nil || len(entries) < 2 {
		return managedReleaseUsage{}
	}
	use := managedReleaseUsage{record: record, current: current, switched: link.ModTime()}
	for _, entry := range entries {
		use.releases = append(use.releases, entry.Name())
	}
	return use
}

const removingReleasePrefix = ".removing-"

// removeManagedRelease renames first, so an interrupted delete never leaves part of a release under its name.
func removeManagedRelease(versionsDir, name string) error {
	doomed := filepath.Join(versionsDir, name)
	if !strings.HasPrefix(name, removingReleasePrefix) {
		doomed = filepath.Join(versionsDir, removingReleasePrefix+name)
		if err := os.RemoveAll(doomed); err != nil {
			return err
		}
		if err := os.Rename(filepath.Join(versionsDir, name), doomed); err != nil {
			return err
		}
	}
	return os.RemoveAll(doomed)
}

func (s *Service) noteManagedCleanup(ctx context.Context, target Target, note string) {
	s.mu.Lock()
	changed := s.managedCleanupNotes[target] != note
	if changed {
		if s.managedCleanupNotes == nil {
			s.managedCleanupNotes = map[Target]string{}
		}
		s.managedCleanupNotes[target] = note
	}
	s.mu.Unlock()
	if changed && note != "" {
		slog.InfoContext(ctx, note, "target", target)
	}
}

func (s *Service) pruneManagedReleasesOnce(ctx context.Context) {
	s.mu.Lock()
	if s.managedReleasesPrunedEmpty {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	if err := s.releases.PruneSessionHarnessReleases(ctx); err != nil {
		return
	}
	s.mu.Lock()
	s.managedReleasesPrunedEmpty = true
	s.managedReleasesPrunedAt = s.currentTime()
	s.mu.Unlock()
}

func (s *Service) pruneManagedReleasesPeriodically(ctx context.Context) {
	now := s.currentTime()
	s.mu.Lock()
	if !s.managedReleasesPrunedAt.IsZero() && now.Sub(s.managedReleasesPrunedAt) < managedReleasePruneInterval {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	if err := s.releases.PruneSessionHarnessReleases(ctx); err != nil {
		return
	}
	s.mu.Lock()
	s.managedReleasesPrunedAt = now
	s.mu.Unlock()
}

func (s *Service) managedTargetNeedsWork(target Target) (unsettled, hasExtraRelease bool) {
	record, ok := s.readManagedRecord(target)
	if !ok {
		return false, false
	}
	targetDir := s.managedTargetDir(target)
	current, err := os.Readlink(filepath.Join(targetDir, "current"))
	if err != nil {
		return false, false
	}
	if _, err := os.Stat(filepath.Join(targetDir, unsettledMarker)); err == nil {
		unsettled = true
	} else if !os.IsNotExist(err) {
		return false, false
	}
	releases, err := os.ReadDir(filepath.Join(targetDir, "versions"))
	if err != nil {
		return unsettled, false
	}
	currentBase := filepath.Base(current)
	for _, release := range releases {
		name := release.Name()
		if name != record.Dir && name != currentBase {
			hasExtraRelease = true
			break
		}
	}
	return unsettled, hasExtraRelease
}

func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func mustJSON(value any) []byte {
	data, _ := json.MarshalIndent(value, "", "  ")
	return data
}
