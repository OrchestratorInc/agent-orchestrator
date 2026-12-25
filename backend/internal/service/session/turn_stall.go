package session

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// DefaultTurnStallAfter is how long an active turn may go without output, tool
// activity, or hook events before reads flag it as quiet.
const DefaultTurnStallAfter = 10 * time.Minute

// quietAgents lists the agents a live run showed never read as quiet while busy.
// Every other agent stays Working until it has such a run.
var quietAgents = map[domain.SessionMode][]domain.AgentHarness{
	domain.SessionModeTUI:  {domain.HarnessClaudeCode},
	domain.SessionModeChat: {domain.HarnessClaudeCode},
}

type turnActivityFacts struct {
	LaunchID        string `json:"launchId"`
	NativeSessionID string `json:"nativeSessionId"`
	ParentAt        int64  `json:"parentAt"`
	LastChildAt     int64  `json:"lastChildAt"`
	SnapshotAt      int64  `json:"snapshotAt"`
	Children        map[string]struct {
		Running bool  `json:"running"`
		At      int64 `json:"at"`
	} `json:"children"`
}

func hookFactLiveness(rec domain.SessionRecord) (newest time.Time, hasRunningChild bool) {
	blob := rec.Metadata.ClaudeActivityFacts
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI || blob == "" {
		return time.Time{}, false
	}
	var facts turnActivityFacts
	if err := json.Unmarshal([]byte(blob), &facts); err != nil {
		return time.Time{}, false
	}
	if facts.LaunchID != "" && rec.Metadata.RuntimeLaunchID != "" && facts.LaunchID != rec.Metadata.RuntimeLaunchID {
		return time.Time{}, false
	}
	if facts.NativeSessionID != "" && rec.Metadata.AgentSessionID != "" && facts.NativeSessionID != rec.Metadata.AgentSessionID {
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
// DefaultTurnStallAfter with no running tool or subagent. Read-time only:
// never mutates activity state or terminates the worker.
func deriveTurnStall(
	rec domain.SessionRecord,
	convLife domain.ConversationLiveness,
	hasRunningToolOrSubagent bool,
	now time.Time,
) (bool, int64) {
	mode := domain.NormalizeSessionMode(rec.Mode)
	if !slices.Contains(quietAgents[mode], rec.Harness) {
		return false, 0
	}
	if rec.IsTerminated || rec.Activity.State != domain.ActivityActive || rec.Activity.LastActivityAt.IsZero() {
		return false, 0
	}
	if hasRunningToolOrSubagent || convLife.HasRunningTool {
		return false, 0
	}
	newest := rec.Activity.LastActivityAt
	for _, candidate := range []time.Time{
		convLife.LastLifeAt,
		rec.Metadata.LatestUserPromptAt,
		rec.Metadata.LatestAssistantUpdateAt,
	} {
		if candidate.After(newest) {
			newest = candidate
		}
	}
	if mode == domain.SessionModeTUI && rec.Metadata.NativeIdentityObservedAt.After(newest) {
		newest = rec.Metadata.NativeIdentityObservedAt
	}
	hookAt, hasRunningChild := hookFactLiveness(rec)
	if hasRunningChild {
		return false, 0
	}
	if hookAt.After(newest) {
		newest = hookAt
	}
	silent := now.Sub(newest)
	if silent < DefaultTurnStallAfter {
		return false, 0
	}
	return true, silent.Truncate(time.Minute).Milliseconds()
}
