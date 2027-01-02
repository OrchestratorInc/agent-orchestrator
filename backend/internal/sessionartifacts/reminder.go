package sessionartifacts

import (
	"fmt"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

const maxReminderFiles = 5

// UnregisteredReminder names the files the artifact lists show only because
// the session registered none, or "" when there are none. Keep the choice of
// files in step with deliverableArtifacts in packages/shared/artifacts.
func UnregisteredReminder(files []domain.SessionArtifactFile) string {
	var root, all []string
	seen := make(map[string]bool)
	for _, file := range files {
		if file.Registered {
			return ""
		}
		path := file.Path
		if bundle := BundleOf(path); bundle != "" {
			path = bundle
		}
		if seen[path] {
			continue
		}
		seen[path] = true
		all = append(all, path)
		if !strings.Contains(path, "/") {
			root = append(root, path)
		}
	}
	listed := root
	if len(listed) == 0 {
		listed = all
	}
	if len(listed) == 0 {
		return ""
	}
	names := strings.Join(listed[:min(len(listed), maxReminderFiles)], ", ")
	if extra := len(listed) - maxReminderFiles; extra > 0 {
		names = fmt.Sprintf("%s and %d more", names, extra)
	}
	return fmt.Sprintf("Report recorded. You registered no artifacts, so the user sees these files as artifacts: %s. "+
		"Run ao artifact add on any the user asked for, and move the rest to the system temp directory unless something still uses them there. "+
		"Pictures for a PR or MR go on the PR or MR.", names)
}
