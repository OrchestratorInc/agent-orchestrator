package pilotupdate

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"

	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

// ChatHost is one detached chat provider host. The token in host.json is never
// read into this value.
type ChatHost struct {
	SessionID string `json:"sessionId"`
	PID       int    `json:"pid"`
	Alive     bool   `json:"alive"`
}

// SnapshotChatHosts lists the hosts in <dataDir>/chat-hosts/*/host.json.
func SnapshotChatHosts(dataDir string, alive func(int) bool) []ChatHost {
	if alive == nil {
		alive = processalive.Alive
	}
	matches, _ := filepath.Glob(filepath.Join(dataDir, "chat-hosts", "*", "host.json"))
	var out []ChatHost
	for _, m := range matches {
		data, err := os.ReadFile(m)
		if err != nil {
			continue
		}
		var d struct {
			SessionID string `json:"sessionId"`
			PID       int    `json:"pid"`
		}
		if json.Unmarshal(data, &d) != nil || d.PID <= 0 {
			continue
		}
		out = append(out, ChatHost{SessionID: d.SessionID, PID: d.PID, Alive: alive(d.PID)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].SessionID < out[j].SessionID })
	return out
}

// LostChatHosts returns the hosts that were alive before and are not alive
// after with the same PID. A new host for the same session is not a loss: the
// chat resumed by native resume. The caller reports both.
func LostChatHosts(before, after []ChatHost) []ChatHost {
	now := map[int]bool{}
	for _, h := range after {
		if h.Alive {
			now[h.PID] = true
		}
	}
	var lost []ChatHost
	for _, h := range before {
		if h.Alive && !now[h.PID] {
			lost = append(lost, h)
		}
	}
	return lost
}
