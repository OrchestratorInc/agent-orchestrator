package daemon

import (
	"errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
	"os"
	"path/filepath"
)

func cleanLocalProfile(dir string) error {
	for _, name := range []string{"daemon.lock", "ao.db", "ao.db-wal", "ao.db-shm", "ao.db-journal", "search.db", "search.db-wal", "search.db-shm", "search.db-journal", "telemetry", "worktrees"} {
		path := filepath.Join(dir, name)
		if err := runfile.Owned(path, name == "telemetry" || name == "worktrees"); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer func() { _ = root.Close() }()
	for _, name := range []string{"telemetry_experiment_cohort", "telemetry_install_id", "telemetry_anonymous_id", "telemetry_installed_emitted", "telemetry_bound_user", "telemetry_first_version", "telemetry_first_open_emitted", "telemetry_policy.json", "telemetry_sentry_budget.json", "telemetry_tenure.json", "telemetry_cli_daily.json", "telemetry_opt_out", "telemetry/cli-usage-daily.json"} {
		info, err := root.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			if err := root.Remove(name); err != nil {
				return err
			}
		}
	}
	return nil
}
