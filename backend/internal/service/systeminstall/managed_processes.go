package systeminstall

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Detached provider hubs can outlive the AO launch that created them. Durable
// session leases alone cannot prove that their executable/files are unused.
type managedProcessSnapshot struct {
	processes []managedProcess
	opaque    []string
}

type managedProcess struct {
	pid, parent int
	otherUser   bool
	started     time.Time
	executable  string
	command     string
}

func (s *Service) snapshotManagedProcesses(ctx context.Context) (managedProcessSnapshot, error) {
	var snapshot managedProcessSnapshot
	if s.commands == nil {
		return snapshot, errors.New("process inventory unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	probed := time.Now()
	argv := []string{"ps", "-axww", "-o", "pid=,ppid=,uid=,stat=,etime=,comm=,args="}
	if s.goos == "windows" {
		// InputObject @() preserves an array even in Windows PowerShell 5.1.
		argv = []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object Name,ExecutablePath,CommandLine,ProcessId,ParentProcessId,@{n='Started';e={if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}}})"}
	}
	const maxSnapshotBytes = 16 << 20
	out := &capturedOutput{max: maxSnapshotBytes}
	if err := s.commands.Run(ctx, argv, out, io.Discard); err != nil {
		return snapshot, err
	}
	text := out.String()
	if strings.TrimSpace(text) == "" || len(text) >= maxSnapshotBytes {
		return snapshot, errors.New("process inventory empty or truncated")
	}
	if s.goos == "windows" {
		text = strings.TrimPrefix(text, "\xef\xbb\xbf")
		var processes []struct {
			Name            string
			ExecutablePath  string
			CommandLine     string
			ProcessID       int `json:"ProcessId"`
			ParentProcessID int `json:"ParentProcessId"`
			Started         int64
		}
		if err := json.Unmarshal([]byte(text), &processes); err != nil {
			return snapshot, errors.New("invalid process inventory")
		}
		if len(processes) == 0 {
			return snapshot, errors.New("process inventory empty")
		}
		for _, process := range processes {
			if process.Name == "" {
				return snapshot, errors.New("process identity missing")
			}
			row := managedProcess{pid: process.ProcessID, parent: process.ParentProcessID, executable: process.ExecutablePath, command: process.ExecutablePath + "\n" + process.CommandLine}
			if process.Started > 0 {
				row.started = time.UnixMilli(process.Started)
			}
			snapshot.processes = append(snapshot.processes, row)
			if process.CommandLine == "" {
				name := strings.ToLower(process.Name)
				if process.ExecutablePath == "" || managedRuntimeExecutable(name) {
					snapshot.opaque = append(snapshot.opaque, name)
				}
			}
		}
	} else {
		for _, line := range strings.Split(text, "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			fields := strings.Fields(line)
			if len(fields) < 6 {
				return snapshot, errors.New("invalid process inventory")
			}
			pid, err := strconv.Atoi(fields[0])
			if err != nil || pid <= 0 {
				return snapshot, errors.New("invalid process identity")
			}
			parent, err := strconv.Atoi(fields[1])
			if err != nil || parent < 0 {
				return snapshot, errors.New("invalid process parent")
			}
			uid, err := strconv.Atoi(fields[2])
			if err != nil {
				return snapshot, errors.New("invalid process owner")
			}
			// An exited process its parent has not reaped runs no files.
			if strings.HasPrefix(fields[3], "Z") {
				continue
			}
			elapsed, ok := parseProcessElapsed(fields[4])
			if !ok {
				return snapshot, errors.New("invalid process start time")
			}
			command := line
			for _, field := range fields[:5] {
				command = strings.TrimSpace(strings.TrimPrefix(command, field))
			}
			snapshot.processes = append(snapshot.processes, managedProcess{pid: pid, parent: parent, otherUser: uid != os.Geteuid(), started: probed.Add(-elapsed), command: command})
		}
	}
	for i := range snapshot.processes {
		snapshot.processes[i].command = s.managedProcessPath(snapshot.processes[i].command)
		snapshot.processes[i].executable = s.managedProcessPath(snapshot.processes[i].executable)
	}
	return snapshot, nil
}

// parseProcessElapsed reads the ps etime format, [[dd-]hh:]mm:ss.
func parseProcessElapsed(text string) (time.Duration, bool) {
	days, clock, hasDays := strings.Cut(text, "-")
	if !hasDays {
		days, clock = "0", text
	}
	parts := append([]string{days}, strings.Split(clock, ":")...)
	if len(parts) == 3 {
		parts = []string{days, "0", parts[1], parts[2]}
	}
	if len(parts) != 4 {
		return 0, false
	}
	var elapsed time.Duration
	for i, unit := range []time.Duration{24 * time.Hour, time.Hour, time.Minute, time.Second} {
		value, err := strconv.Atoi(parts[i])
		if err != nil || value < 0 {
			return 0, false
		}
		elapsed += time.Duration(value) * unit
	}
	return elapsed, true
}

func managedRuntimeExecutable(name string) bool {
	switch name {
	case "node.exe", "bun.exe", "python.exe", "python3.exe", "pythonw.exe", "cmd.exe", "powershell.exe", "pwsh.exe":
		return true
	default:
		return false
	}
}

func (s *Service) managedProcessPath(path string) string {
	path = strings.ReplaceAll(filepath.ToSlash(path), "\\", "/")
	if s.goos == "windows" {
		path = strings.ToLower(path)
	}
	return path
}

// managedSwitchMargin absorbs whole-second process ages and small clock steps.
const managedSwitchMargin = time.Minute

// managedReleasesRunning reports known=false when some process may run any release.
func (s *Service) managedReleasesRunning(ctx context.Context, snapshot managedProcessSnapshot, target Target, record managedRecord, switched time.Time, releases []string) (running map[string]bool, known bool) {
	for _, name := range snapshot.opaque {
		// A loader's native child, such as copilot-win32-x64.exe, counts too.
		if name == strings.ToLower(record.CLI)+".exe" || managedRuntimeExecutable(name) ||
			(strings.HasPrefix(name, strings.ToLower(record.CLI)+"-") && strings.HasSuffix(name, ".exe")) {
			// An unreadable script command line cannot rule out an old module.
			return nil, false
		}
	}
	cli := record.CLI
	if target == TargetOpencodeV2 {
		cli = "opencode-v2"
	}
	roots := []string{s.managedTargetDir(target)}
	// Processes may show canonical paths while AO's data directory uses a symlink.
	if canonical, err := filepath.EvalSymlinks(roots[0]); err == nil && canonical != roots[0] {
		roots = append(roots, canonical)
	}
	var shared []string
	for _, root := range roots {
		launcher := filepath.Join(filepath.Dir(root), "bin", cli)
		shared = append(shared, filepath.Join(root, "current"), launcher)
		if s.goos == "windows" {
			shared = append(shared, launcher+".cmd")
		}
	}
	running = map[string]bool{}
	mark := func(text string) bool {
		found := false
		for _, release := range releases {
			for _, root := range roots {
				if s.commandUsesPaths(text, filepath.Join(root, "versions", release)) {
					running[release], found = true, true
				}
			}
		}
		return found
	}
	beforeSwitch := func(process managedProcess) bool {
		return process.started.Before(switched.Add(managedSwitchMargin))
	}
	// Linux ages stop while a VM is paused, so an old process can look new there.
	mayBeOld := func(process managedProcess) bool {
		return s.goos == "linux" || beforeSwitch(process)
	}
	children := map[int][]managedProcess{}
	// launches holds every process that answers for its own release, true for a suspect.
	launches := map[int]bool{}
	var suspects, probes []managedProcess
	for _, process := range snapshot.processes {
		children[process.parent] = append(children[process.parent], process)
		explicit := mark(process.command)
		switch {
		case s.commandUsesPaths(process.command, shared...):
			launches[process.pid] = mayBeOld(process)
			if launches[process.pid] {
				suspects = append(suspects, process)
			} else {
				probes = append(probes, process)
			}
		case !explicit && processNamed(process.command, record.CLI):
			launches[process.pid] = false
			probes = append(probes, process)
		}
	}
	// A script launcher or host is not itself a release file; the agent it started is.
	families := make([][]managedProcess, len(suspects))
	lookups := slices.Clone(probes)
	for i, suspect := range suspects {
		seen := map[int]bool{suspect.pid: true}
		family := []managedProcess{suspect}
		for next := 0; next < len(family); next++ {
			if _, separate := launches[family[next].pid]; separate && next > 0 {
				continue
			}
			for _, child := range children[family[next].pid] {
				// What an old process started after the switch says nothing about its own release.
				if !seen[child.pid] && (beforeSwitch(child) || !beforeSwitch(suspect)) {
					seen[child.pid] = true
					family = append(family, child)
				}
			}
		}
		families[i] = family
		lookups = append(lookups, family...)
	}
	executables := s.processExecutables(ctx, lookups)
	for _, process := range probes {
		// Another user's process is unreadable; only a shared path ties it to these releases.
		if executables[process.pid] == "" && mayBeOld(process) && !process.otherUser {
			return nil, false
		}
	}
	for _, process := range lookups {
		mark(executables[process.pid])
	}
	for _, family := range families {
		if executables[family[0].pid] == "" {
			return nil, false
		}
		host := orchestratorExecutable(executables[family[0].pid])
		// A terminal host stays open after its agent exits.
		if host && len(children[family[0].pid]) == 0 {
			continue
		}
		identified := mark(executables[family[0].pid])
		for _, process := range family[1:] {
			suspect, separate := launches[process.pid]
			// A script can start a newer release than its own; only a host runs none itself.
			if host || !separate {
				identified = identified || suspect || mark(executables[process.pid])
			}
		}
		if !identified {
			return nil, false
		}
	}
	return running, true
}

func processNamed(command, cli string) bool {
	name, _, _ := strings.Cut(command, " ")
	return cli != "" && name[strings.LastIndex(name, "/")+1:] == cli
}

func orchestratorExecutable(executable string) bool {
	path, _, _ := strings.Cut(executable, "\n")
	name := strings.TrimSuffix(path[strings.LastIndex(path, "/")+1:], " (deleted)")
	switch strings.TrimSuffix(name, ".exe") {
	case "ao", "ao-chat-host":
		return true
	}
	return false
}

// processExecutables leaves a process the OS would not describe empty.
func (s *Service) processExecutables(ctx context.Context, processes []managedProcess) map[int]string {
	executables := make(map[int]string, len(processes))
	pids := make([]string, 0, len(processes))
	for _, process := range processes {
		if _, seen := executables[process.pid]; seen {
			continue
		}
		executables[process.pid] = process.executable
		pids = append(pids, strconv.Itoa(process.pid))
	}
	switch {
	case len(pids) == 0 || s.goos == "windows":
	case s.goos == "linux":
		for _, process := range processes {
			if executable, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", process.pid)); err == nil {
				executables[process.pid] = s.managedProcessPath(executable)
			}
		}
	default:
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		out := &capturedOutput{max: 16 << 20}
		// lsof exits 1 when one of the processes has gone; the rest still count.
		_ = s.commands.Run(ctx, []string{"lsof", "-b", "-w", "-n", "-P", "-a", "-p", strings.Join(pids, ","), "-d", "txt", "-Fpn"}, out, io.Discard)
		pid := 0
		for _, line := range strings.Split(out.String(), "\n") {
			if value, ok := strings.CutPrefix(line, "p"); ok {
				pid, _ = strconv.Atoi(value)
			} else if path, ok := strings.CutPrefix(line, "n"); ok && pid > 0 {
				executables[pid] += s.managedProcessPath(path) + "\n"
			}
		}
	}
	return executables
}

func (s *Service) processSnapshotUsesPaths(snapshot managedProcessSnapshot, paths ...string) bool {
	for _, process := range snapshot.processes {
		if s.commandUsesPaths(process.command, paths...) {
			return true
		}
	}
	return false
}

func (s *Service) commandUsesPaths(command string, paths ...string) bool {
	for _, path := range paths {
		path = s.managedProcessPath(path)
		for offset := 0; offset < len(command); {
			index := strings.Index(command[offset:], path)
			if index < 0 {
				break
			}
			end := offset + index + len(path)
			if end == len(command) || strings.ContainsRune("/ \t\r\n\"'", rune(command[end])) {
				return true
			}
			offset = end
		}
	}
	return false
}

// A formula's Cellar also holds old provider hubs that have no session lease.
func (s *Service) brewCleanupHasProcess(ctx context.Context, target Target, formula string, snapshot managedProcessSnapshot) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out := &capturedOutput{max: maxOutputBytes}
	if err := s.commands.Run(ctx, []string{"brew", "--cellar", formula}, out, io.Discard); err != nil {
		return false, err
	}
	cellar := strings.TrimSpace(out.String())
	if !filepath.IsAbs(cellar) || len(cellar) >= maxOutputBytes {
		return false, errors.New("formula Cellar could not be verified")
	}
	var binary string
	if resolver, ok := s.verifier.(interface {
		Resolve(context.Context, Target) (string, error)
	}); ok {
		var err error
		binary, err = resolver.Resolve(ctx, target)
		if err != nil {
			return false, err
		}
	} else if s.verifier != nil {
		result, err := s.verifier.Verify(ctx, target)
		if err != nil {
			return false, err
		}
		binary = result.ResolvedPath
	}
	if binary == "" {
		return false, errors.New("formula executable could not be verified")
	}
	paths := []string{cellar, binary}
	if canonical, err := filepath.EvalSymlinks(cellar); err == nil && canonical != cellar {
		paths = append(paths, canonical)
	}
	return s.processSnapshotUsesPaths(snapshot, paths...), nil
}
