package process

import (
	"bytes"
	"encoding/binary"
	"strings"
)

// ParseProcArgs reads macOS's KERN_PROCARGS2 block: argc, the executable path, NUL padding, the arguments, the environment.
func ParseProcArgs(data []byte) (args, environ []string, ok bool) {
	if len(data) < 4 {
		return nil, nil, false
	}
	argc := int(binary.LittleEndian.Uint32(data))
	_, rest, found := bytes.Cut(data[4:], []byte{0})
	fields := nulFields(bytes.TrimLeft(rest, "\x00"))
	if !found || argc < 1 || argc > len(fields) {
		return nil, nil, false
	}
	return fields[:argc], fields[argc:], true
}

func nulFields(data []byte) []string {
	return strings.Split(strings.TrimRight(string(data), "\x00"), "\x00")
}
