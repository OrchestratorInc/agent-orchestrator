package opencode

import (
	"encoding/json"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A V2 orchestrator's AO agents all ask before edits, whatever the mode, so a
// mode switch cannot grant one and AO checks each path; other agents keep their
// mode's rules.
func TestPrepareACPConfigContentAsksForEditsWithoutFileEdits(t *testing.T) {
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
			rules, _ := agent.Permission.(map[string]any)
			if noFileEdits && rules["edit"] != "ask" {
				t.Fatalf("%s permission = %v, want edit ask", name, agent.Permission)
			}
			if !noFileEdits && rules["edit"] == "ask" {
				t.Fatalf("worker agent %s asks for edits", name)
			}
		}
	}
}
