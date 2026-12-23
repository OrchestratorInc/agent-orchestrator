package resourcestop

import (
	"regexp"
	"slices"
	"strings"
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Cause is what the computer ran out of.
type Cause string

const (
	// CauseNone means no resource is known to be the cause, which is never shown.
	CauseNone Cause = ""
	// CauseDisk means the computer ran out of disk space.
	CauseDisk Cause = "out_of_disk"
	// CauseMemory means the computer ran out of memory.
	CauseMemory Cause = "out_of_memory"
)

// Machine is what the computer looked like around a stop.
type Machine struct {
	// DiskLow: a volume the session uses is, or moments ago was, low on space.
	DiskLow bool
	// DiskCritical: such a volume has practically no space, counting what the OS would free by itself.
	DiskCritical bool
	// MemoryCritical: memory was critical moments ago.
	MemoryCritical bool
	// OOMKill: the kernel reported killing a process for memory moments ago.
	OOMKill bool
	// SwapOnDisk: swap grows on the same disk (macOS), so a full disk is what ends memory.
	SwapOnDisk bool
}

const (
	sigINT  = 2
	sigQUIT = 3
	sigHUP  = 1
	sigKILL = 9
	sigTERM = 15

	exitKilled       = 128 + sigKILL
	statusNoMemory   = 0xC0000017
	statusCommitFull = 0xC000012D
)

var (
	diskText = regexp.MustCompile(`(?i)\bENOSPC\b|no space left on device|not enough space on the disk|database or disk is full|\bSQLITE_FULL\b|\bos error 28\b|\berrno 28\b`)
	// quotaText: the person's own quota, which no volume reading shows.
	quotaText = regexp.MustCompile(`(?i)\bEDQUOT\b|disk quota exceeded`)
	// watcherText: Linux reports a spent inotify watch limit as ENOSPC with the disk empty.
	watcherText = regexp.MustCompile(`(?i)file watchers|inotify`)
	memoryText  = regexp.MustCompile(`(?i)\bENOMEM\b|cannot allocate memory|runtime: out of memory|std::bad_alloc|not enough memory resources|paging file is too small`)
	killedText  = regexp.MustCompile(`(?i)\bSIGKILL\b|signal: killed|exited with code 137|exit code:? 137`)
	// otherText names a stop that explains itself, so a full disk beside it is a coincidence.
	otherText = regexp.MustCompile(`(?i)unauthori[sz]ed|\b(401|403|429|500|502|503|529)\b|rate.?limit|usage limit|quota|overloaded|api key|log ?in\b|logged out|credential|authenticat|expired|ENOTFOUND|ECONN|ETIMEDOUT|network|permission denied|command not found|unknown (option|argument|flag)|heap out of memory|segmentation fault|panic:|no conversation found`)
	// detailText is what still belongs to the error printed above it: its stack, its fields and the note AO adds.
	detailText = regexp.MustCompile(`^\s*(at |errno:|code:|syscall:|path:|dest:|fd:|[{}]|Node\.js v|ao: the agent stopped by itself)`)
)

// lastWords is how many lines at the end of an agent's output can say why it stopped.
const lastWords = 15

func diskSaid(text string) (disk, quota bool) {
	for line := range strings.Lines(text) {
		if quotaText.MatchString(line) {
			quota = true
		}
		if diskText.MatchString(line) && !watcherText.MatchString(line) {
			disk = true
		}
	}
	return disk, quota
}

// ClassifyExit names the resource whose lack ended an agent process, or CauseNone when that is not established.
func ClassifyExit(r agentexit.Report, output string, m Machine) Cause {
	switch r.Signal {
	case sigKILL:
		return killedCause(m)
	case sigINT, sigHUP, sigTERM, sigQUIT:
		return CauseNone
	}
	switch {
	case r.Signal == 0 && r.ExitCode == 0:
		return CauseNone
	case r.ExitCode == exitKilled:
		return killedCause(m)
	case r.ExitCode == statusNoMemory, r.ExitCode == statusCommitFull:
		return CauseMemory
	case r.ExitCode > 128 && r.ExitCode <= 128+sigTERM && isStopSignal(int(r.ExitCode-128)):
		return CauseNone
	}
	if cause := textCause(output, m); cause != CauseNone {
		return cause
	}
	if m.DiskCritical && !slices.ContainsFunc(lastLines(output, lastWords), func(line string) bool {
		return otherText.MatchString(line) || watcherText.MatchString(line)
	}) {
		return CauseDisk
	}
	return CauseNone
}

// lastLines returns the last n lines that are not blank.
func lastLines(text string, n int) []string {
	lines := slices.DeleteFunc(strings.Split(text, "\n"), func(line string) bool { return strings.TrimSpace(line) == "" })
	return lines[max(0, len(lines)-n):]
}

func isStopSignal(n int) bool {
	return n == sigINT || n == sigHUP || n == sigTERM || n == sigQUIT
}

// ClassifyFailure names the resource whose lack failed a turn, from the error the agent gave.
func ClassifyFailure(text string, m Machine) Cause {
	if cause := textCause(text, m); cause != CauseNone {
		return cause
	}
	if killedText.MatchString(text) {
		return killedCause(m)
	}
	return CauseNone
}

// textCause reads the last words of an agent from the end. A resource named before another explanation was only
// mentioned, in a test's output for example. A quota shows on no volume, so its text alone counts only as the last word.
func textCause(text string, m Machine) Cause {
	lines := lastLines(text, lastWords)
	// Node names ENOSPC once more in the fields below its message about the watchers.
	watchers := slices.ContainsFunc(lines, watcherText.MatchString)
	last := true
	for _, line := range slices.Backward(lines) {
		disk, quota := diskSaid(line)
		disk = disk && (!watchers || !detailText.MatchString(line))
		switch {
		case (disk || quota) && m.DiskLow, quota && last:
			return CauseDisk
		case memoryText.MatchString(line) && (m.MemoryCritical || m.OOMKill):
			return CauseMemory
		case otherText.MatchString(line):
			return CauseNone
		}
		last = last && detailText.MatchString(line)
	}
	return CauseNone
}

func killedCause(m Machine) Cause {
	switch {
	case !m.MemoryCritical && !m.OOMKill:
		return CauseNone
	case m.DiskCritical && m.SwapOnDisk:
		return CauseDisk
	}
	return CauseMemory
}

// OwnWriteFull reports whether AO's own write failed because the disk is full.
func OwnWriteFull(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.ENOSPC) || errors.Is(err, errDiskQuota) {
		return true
	}
	var db interface{ Code() int }
	if errors.As(err, &db) && db.Code()&0xff == 13 { // SQLITE_FULL
		return true
	}
	disk, quota := diskSaid(err.Error())
	return disk || quota
}

// ownWriteBroken reports an I/O error of AO's database, which a full disk can also raise.
func ownWriteBroken(err error) bool {
	var db interface{ Code() int }
	return errors.As(err, &db) && db.Code()&0xff == 10 // SQLITE_IOERR
}
