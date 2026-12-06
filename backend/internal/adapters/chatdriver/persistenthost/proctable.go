package persistenthost

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// process is one entry of the process table.
type process struct {
	pid, ppid int
	age       time.Duration
}

// hostProcess is a live chat host found in the process table.
type hostProcess struct {
	pid       int
	sessionID string
	age       time.Duration
}

// hostProcesses picks the chat hosts serving dataDir out of procs, reading
// each process's arguments with args. Arguments are matched with their
// boundaries, which a joined command line such as ps prints loses.
func hostProcesses(procs []process, dataDir string, self int, args func(pid int) ([]string, error)) []hostProcess {
	exe, _ := os.Executable()
	var hosts []hostProcess
	for _, p := range procs {
		if p.pid <= 1 || p.pid == self {
			continue
		}
		argv, err := args(p.pid)
		if err != nil {
			continue
		}
		if sessionID, ok := hostSessionID(argv, dataDir, filepath.Base(exe)); ok {
			hosts = append(hosts, hostProcess{pid: p.pid, sessionID: sessionID, age: p.age})
		}
	}
	return hosts
}

// hostSessionID returns the session of a chat host serving dataDir: the
// packaged `ao-chat-host <session> <data dir>`, or `chat-host` run as a
// subcommand of an executable named like this one.
func hostSessionID(argv []string, dataDir, self string) (string, bool) {
	switch {
	case len(argv) > 0 && strings.TrimSuffix(filepath.Base(argv[0]), ".exe") == "ao-chat-host":
		argv = argv[1:]
	case len(argv) > 1 && argv[1] == "chat-host" && filepath.Base(argv[0]) == self:
		argv = argv[2:]
	default:
		return "", false
	}
	if len(argv) < 2 || argv[0] == "" || argv[1] != dataDir {
		return "", false
	}
	return argv[0], true
}

// parsePS reads `ps -o pid=,ppid=,etime=` output.
func parsePS(out string) []process {
	var procs []process
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			continue
		}
		pid, pidErr := strconv.Atoi(fields[0])
		ppid, ppidErr := strconv.Atoi(fields[1])
		if pidErr == nil && ppidErr == nil {
			procs = append(procs, process{pid: pid, ppid: ppid, age: parseElapsed(fields[2])})
		}
	}
	return procs
}

// parseElapsed reads ps's `[[dd-]hh:]mm:ss` elapsed time. Anything else reads
// as zero, which spares the host.
func parseElapsed(s string) time.Duration {
	days := 0
	if d, rest, ok := strings.Cut(s, "-"); ok {
		n, err := strconv.Atoi(d)
		if err != nil {
			return 0
		}
		days, s = n, rest
	}
	seconds := 0
	for _, part := range strings.Split(s, ":") {
		n, err := strconv.Atoi(part)
		if err != nil {
			return 0
		}
		seconds = seconds*60 + n
	}
	return time.Duration(days*86400+seconds) * time.Second
}

// procTicksPerSecond is Linux's USER_HZ, the unit of /proc/<pid>/stat times.
// ponytail: fixed at 100 on every architecture AO ships for; read
// sysconf(_SC_CLK_TCK) if a target ever differs.
const procTicksPerSecond = 100

// parseProcStat reads the parent and age of a process from its
// /proc/<pid>/stat, given the system's uptime in seconds. The command name, in
// parentheses, may hold spaces, so the fields after it are counted from its
// closing parenthesis: the parent is field 4 and the start time field 22.
func parseProcStat(pid int, stat []byte, uptime float64) (process, bool) {
	end := bytes.LastIndexByte(stat, ')')
	if end < 0 {
		return process{}, false
	}
	fields := strings.Fields(string(stat[end+1:]))
	if len(fields) < 20 {
		return process{}, false
	}
	ppid, ppidErr := strconv.Atoi(fields[1])
	start, startErr := strconv.ParseFloat(fields[19], 64)
	if ppidErr != nil || startErr != nil {
		return process{}, false
	}
	age := max(uptime-start/procTicksPerSecond, 0)
	return process{pid: pid, ppid: ppid, age: time.Duration(age * float64(time.Second))}, true
}
