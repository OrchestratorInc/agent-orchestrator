// Command genschemasnapshot writes the schema snapshot that the sqlite package embeds; `go generate` runs it.
package main

import (
	"context"
	"flag"
	"log"
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func main() {
	out := flag.String("out", "schema_snapshot.sql", "output path for the generated schema snapshot")
	flag.Parse()

	snapshot, err := sqlite.BuildSchemaSnapshot(context.Background())
	if err != nil {
		log.Fatalf("genschemasnapshot: build snapshot: %v", err)
	}
	if err := os.WriteFile(*out, snapshot, 0o600); err != nil {
		log.Fatalf("genschemasnapshot: write %s: %v", *out, err)
	}
}
