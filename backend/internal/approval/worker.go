package approval

import "github.com/aoagents/agent-orchestrator/backend/internal/domain"

// WorkerSpawn records the proposed worker settings shown for approval.
type WorkerSpawn struct {
	ParentSessionID domain.SessionID      `json:"parentSessionId"`
	ProjectID       domain.ProjectID      `json:"projectId"`
	Harness         domain.AgentHarness   `json:"harness"`
	Mode            domain.SessionMode    `json:"mode"`
	Permissions     domain.PermissionMode `json:"permissions"`
	Model           string                `json:"model,omitempty"`
	Effort          string                `json:"effort,omitempty"`
	Branch          string                `json:"branch,omitempty"`
	BaseBranch      string                `json:"baseBranch,omitempty"`
	DisplayName     string                `json:"displayName,omitempty"`
	Prompt          string                `json:"prompt"`
}
