package sqlitetest

import (
	"context"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// checkTemplateForeignKeys fails the migrated template when a migration left a
// row whose parent is missing. Production only logs such rows, so every test
// store's template is where a migration that orphans rows fails.
func checkTemplateForeignKeys(store *sqlite.Store) error {
	violations, err := store.ForeignKeyViolations(context.Background())
	if err != nil {
		return fmt.Errorf("check template foreign keys: %w", err)
	}
	if len(violations) > 0 {
		return fmt.Errorf("check template foreign keys: migrations left rows pointing at missing parents: %+v", violations)
	}
	return nil
}
