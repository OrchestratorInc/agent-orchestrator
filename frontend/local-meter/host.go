package main

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"time"
)

type row struct {
	Key   string  `json:"key"`
	Used  float64 `json:"used"`
	Limit float64 `json:"limit"`
	Reset int64   `json:"reset,omitempty"`
}
type packet struct {
	ID   string `json:"id"`
	Rows []row  `json:"rows"`
	At   string `json:"at"`
}

func main() {
	var size uint32
	if binary.Read(os.Stdin, binary.LittleEndian, &size) != nil || size > 4096 {
		return
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(os.Stdin, data); err != nil {
		return
	}
	var p packet
	if json.Unmarshal(data, &p) != nil || len(p.Rows) > 3 {
		return
	}
	allowed := map[string][]string{"muse": {"weekly", "current"}, "cursor": {"cursorWeek"}, "copilot": {"inline", "credits"}, "gemini": {"rpm", "tpm", "rpd"}}
	keys, ok := allowed[p.ID]
	if !ok {
		return
	}
	seen := map[string]bool{}
	for _, r := range p.Rows {
		found := false
		for _, key := range keys {
			if key == r.Key {
				found = true
			}
		}
		if !found || seen[r.Key] || r.Used < 0 || r.Limit <= 0 || r.Limit > 1e10 || r.Used > r.Limit || (p.ID != "gemini" && r.Limit != 100) {
			return
		}
		seen[r.Key] = true
	}
	base, err := os.UserCacheDir()
	if err != nil {
		return
	}
	dir := filepath.Join(base, "AO-Lab", "meter-data")
	if os.MkdirAll(dir, 0700) != nil {
		return
	}
	p.At = time.Now().UTC().Format(time.RFC3339)
	file := filepath.Join(dir, p.ID+".json")
	if len(p.Rows) == 0 {
		// Invalidate the previous reading if a session expires.
		p.Rows = []row{}
	}
	b, err := json.Marshal(p)
	if err != nil {
		return
	}
	tmp, err := os.CreateTemp(dir, "reading-")
	if err != nil {
		return
	}
	_, err = tmp.Write(b)
	if tmp.Close() != nil || err != nil || os.Rename(tmp.Name(), file) != nil {
		return
	}
	binary.Write(os.Stdout, binary.LittleEndian, uint32(4))
	os.Stdout.Write([]byte("true"))
}
