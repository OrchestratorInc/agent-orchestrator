package persistenthost

import (
	"bytes"
	"encoding/binary"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// processes lists the process table. ps is part of every macOS install.
func processes() ([]process, error) {
	out, err := aoprocess.Command("ps", "-A", "-o", "pid=,ppid=,etime=").Output()
	if err != nil {
		return nil, err
	}
	return parsePS(string(out)), nil
}

// processArgs reads pid's arguments with their boundaries. kern.procargs2 is
// argc, the executable path padded with NULs, then NUL-separated arguments.
func processArgs(pid int) ([]string, error) {
	buf, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return nil, err
	}
	if len(buf) < 4 {
		return nil, errors.New("short kern.procargs2")
	}
	argc := int(binary.LittleEndian.Uint32(buf))
	_, rest, _ := bytes.Cut(buf[4:], []byte{0})
	args := strings.SplitN(string(bytes.TrimLeft(rest, "\x00")), "\x00", argc+1)
	if len(args) < argc {
		return nil, errors.New("truncated kern.procargs2")
	}
	return args[:argc], nil
}
