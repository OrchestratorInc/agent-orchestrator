package domain

import (
	"encoding/json"
	"testing"
)

func TestAgentConfigDistinguishesDefaultAndInheritedModel(t *testing.T) {
	for _, raw := range []string{`{}`, `{"model":""}`, `{"model":"chosen"}`} {
		var config AgentConfig
		if err := json.Unmarshal([]byte(raw), &config); err != nil {
			t.Fatal(err)
		}
		if config.DefaultModel != (raw == `{"model":""}`) {
			t.Fatalf("default marker for %s: %+v", raw, config)
		}
		encoded, err := json.Marshal(config)
		if err != nil {
			t.Fatal(err)
		}
		if string(encoded) != raw {
			t.Fatalf("round trip: %s => %s", raw, encoded)
		}
	}
}

func TestAgentConfigAcceptsFieldsFromOtherVersions(t *testing.T) {
	for _, model := range []string{"", "chosen-model"} {
		raw := `{"model":"` + model + `","effort":"high","permissions":"auto","futureSetting":{"enabled":true}}`
		var config AgentConfig
		if err := json.Unmarshal([]byte(raw), &config); err != nil {
			t.Fatal(err)
		}
		if config.Model != model || config.DefaultModel != (model == "") || config.Effort != "high" || config.Permissions != PermissionModeAuto {
			t.Fatalf("known settings lost: %+v", config)
		}
	}
}
