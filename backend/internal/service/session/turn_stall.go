package session

import (
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// DefaultTurnStallAfter is how long an active turn may go without output, tool
// activity, or hook events before reads flag it as quiet.
const DefaultTurnStallAfter = 10 * time.Minute

type turnActivityFacts struct {
	ParentAt    int64 `json:"parentAt"`
	LastChildAt int64 `json:"lastChildAt"`
	SnapshotAt  int64 `json:"snapshotAt"`
	Children    map[string]struct {
		Running bool  `json:"running"`
		At      int64 `json:"at"`
	} `json:"children"`
}

func hookFactLiveness(rec domain.SessionRecord) (newest time.Time, hasRunningChild bool) {
	var blob string
	switch rec.Harness {
	case domain.HarnessClaudeCode:
		blob = rec.Metadata.ClaudeActivityFacts
	case domain.HarnessCodex:
		blob = rec.Metadata.CodexActivityFacts
	default:
		return time.Time{}, false
	}
	if blob == "" {
		return time.Time{}, false
	}
	var facts turnActivityFacts
	if err := json.Unmarshal([]byte(blob), &facts); err != nil {
		return time.Time{}, false
	}
	for _, at := range []int64{facts.ParentAt, facts.LastChildAt, facts.SnapshotAt} {
		if at <= 0 {
			continue
		}
		if t := time.Unix(0, at); t.After(newest) {
			newest = t
		}
	}
	for _, child := range facts.Children {
		if child.Running {
			hasRunningChild = true
		}
		if child.At > 0 {
			if t := time.Unix(0, child.At); t.After(newest) {
				newest = t
			}
		}
	}
	return newest, hasRunningChild
}

// deriveTurnStall reports whether an active turn has been quiet for at least
// threshold with no running tool or subagent. Read-time only: never mutates
// activity state or terminates the worker.
func deriveTurnStall(
	rec domain.SessionRecord,
	convLife domain.ConversationLiveness,
	hasRunningTerminalTool bool,
	now time.Time,
	threshold time.Duration,
) (bool, int64) {
	if rec.IsTerminated || rec.Activity.State != domain.ActivityActive || rec.Activity.LastActivityAt.IsZero() {
		return false, 0
	}
	if hasRunningTerminalTool || convLife.HasRunningTool {
		return false, 0
	}
	if threshold <= 0 {
		threshold = DefaultTurnStallAfter
	}
	newest := rec.Activity.LastActivityAt
	if convLife.LastLifeAt.After(newest) {
		newest = convLife.LastLifeAt
	}
	hookAt, hasRunningChild := hookFactLiveness(rec)
	if hasRunningChild {
		return false, 0
	}
	if hookAt.After(newest) {
		newest = hookAt
	}
	silent := now.Sub(newest)
	if silent < threshold {
		return false, 0
	}
	return true, silent.Milliseconds()
}
