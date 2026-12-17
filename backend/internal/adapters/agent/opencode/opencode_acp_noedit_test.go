package opencode

import (
	"encoding/json"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A V2 orchestrator's AO agents all deny edits, whatever the mode, so a mode
// switch cannot grant one; other agents keep their mode's rules.
func TestPrepareACPConfigContentDeniesEditsWithoutFileEdits(t *testing.T) {
	for _, noFileEdits := range []bool{true, false} {
		content, err := PrepareACPConfigContent("", "AO rules", ports.PermissionModeDefault, noFileEdits)
		if err != nil {
			t.Fatal(err)
		}
		var config struct {
			Agent map[string]struct {
				Permission any `json:"permission"`
			} `json:"agent"`
		}
		if err := json.Unmarshal([]byte(content), &config); err != nil {
			t.Fatal(err)
		}
		for name, agent := range config.Agent {
			deny, _ := agent.Permission.(map[string]any)
			if noFileEdits && deny["edit"] != "deny" {
				t.Fatalf("%s permission = %v, want edit deny", name, agent.Permission)
			}
			if !noFileEdits && deny["edit"] == "deny" {
				t.Fatalf("worker agent %s denies edits", name)
			}
		}
	}
}
