package chat

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A fixed orchestrator does not restore a saved OpenCode approval tier that
// would undo bypass; its other OpenCode agents still restore.
func TestOverridesFixedPermissions(t *testing.T) {
	for mode, want := range map[string]bool{
		"ao-auto":         true,
		"ao-default":      true,
		"ao-accept-edits": true,
		"ao-bypass":       false,
		"plan":            false,
		"build":           false,
		"":                false,
	} {
		if got := overridesFixedPermissions(mode, ports.PermissionModeBypassPermissions); got != want {
			t.Errorf("overridesFixedPermissions(%q) = %v, want %v", mode, got, want)
		}
	}
}
