package domain

import (
	"strings"
	"testing"
)

func TestOrchestratorIdentityLimitsSharedWithCloud(t *testing.T) {
	for _, tc := range []struct {
		name     string
		identity OrchestratorIdentity
		ok       bool
	}{
		{"empty", OrchestratorIdentity{}, true},
		{"objective of 16 KB", OrchestratorIdentity{Objective: strings.Repeat("a", 16<<10)}, true},
		{"objective one byte over 16 KB", OrchestratorIdentity{Objective: strings.Repeat("a", 16<<10+1)}, false},
		{"objective counted in bytes", OrchestratorIdentity{Objective: strings.Repeat("é", 8<<10+1)}, false},
		{"old 4,000-character objective cap gone", OrchestratorIdentity{Objective: strings.Repeat("a", 4001)}, true},
		{"name of 64 characters", OrchestratorIdentity{Name: strings.Repeat("n", 64)}, true},
		{"name of 65 characters", OrchestratorIdentity{Name: strings.Repeat("n", 65)}, false},
		{"name with @", OrchestratorIdentity{Name: "ops@home"}, false},
		{"name with surrounding spaces", OrchestratorIdentity{Name: " Ops"}, false},
		{"colour", OrchestratorIdentity{Color: "blue"}, true},
		{"colour.character", OrchestratorIdentity{Color: "amber.singer"}, true},
		{"colour.character of 32", OrchestratorIdentity{Color: "a" + strings.Repeat("b", 25) + ".cdefg"}, true},
		{"colour.character of 33", OrchestratorIdentity{Color: "a" + strings.Repeat("b", 26) + ".cdefg"}, false},
		{"two characters", OrchestratorIdentity{Color: "blue.drummer.singer"}, false},
		{"empty character", OrchestratorIdentity{Color: "blue."}, false},
		{"empty colour", OrchestratorIdentity{Color: ".drummer"}, false},
		{"upper case", OrchestratorIdentity{Color: "Blue"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.identity.Validate(); (err == nil) != tc.ok {
				t.Fatalf("Validate() = %v, want ok %v", err, tc.ok)
			}
		})
	}
}
