//go:build !race

package sqlite

import (
	"encoding/json"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestOrchestratorStarterRoutines(t *testing.T) {
	const before, version = 20261220140754261, 20261220164025213
	db := openMigratedDatabaseCopy(t, before)
	cases := map[string]string{
		"existing": `{"identity":{"setUp":true},"future":42}`,
		"empty":    `{"identity":{"setUp":true},"routines":[]}`,
		"paused":   `{"identity":{"setUp":true},"routines":[{"id":"rt_user","paused":true}]}`,
		"unset":    `{"identity":{"setUp":false}}`,
		"invalid":  `not JSON`,
	}
	for id, cfg := range cases {
		mustExec(t, db, `INSERT INTO projects (id,path,registered_at,config) VALUES (?,?,CURRENT_TIMESTAMP,?)`, id, "/tmp/"+id, cfg)
	}
	upTo(t, db, version)
	for id, original := range cases {
		var raw string
		if err := db.QueryRow("SELECT config FROM projects WHERE id=?", id).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		if id != "existing" && id != "empty" {
			if raw != original {
				t.Fatalf("changed %s: %s", id, raw)
			}
			continue
		}
		var cfg domain.ProjectConfig
		if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
			t.Fatal(err)
		}
		if len(cfg.Routines) != 1 || !cfg.Routines[0].ObjectiveManaged || cfg.Routines[0].CreatedAt.IsZero() || cfg.Routines[0].Schedule != "0 9 * * *" || domain.ValidateRoutines(cfg.Routines) != nil {
			t.Fatalf("bad schedule: %s", raw)
		}
	}
}
