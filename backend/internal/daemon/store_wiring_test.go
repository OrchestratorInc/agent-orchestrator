package daemon

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestOpenStoreStartsOnlyNewDesktopInstallsOnV2(t *testing.T) {
	existing := t.TempDir()
	for _, tc := range []struct {
		name, dir, owner string
		want             domain.OrchestratorMode
	}{
		{"new server install", existing, "", domain.OrchestratorModeV1},
		{"existing install opened by the app", existing, "app", domain.OrchestratorModeV1},
		{"new desktop install", t.TempDir(), "app", domain.OrchestratorModeV2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_OWNER", tc.owner)
			store, err := openStore(config.Config{DataDir: tc.dir}, slog.New(slog.DiscardHandler))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = store.Close() }()
			settings, err := store.GetAppSettings(context.Background())
			if err != nil || settings.OrchestratorMode != tc.want {
				t.Fatalf("mode = %q, err = %v; want %q", settings.OrchestratorMode, err, tc.want)
			}
		})
	}
}

func TestOpenStoreRefusesDatabaseMigratedByNewerAO(t *testing.T) {
	cfg := config.Config{DataDir: t.TempDir()}
	sqlitetest.MustCreateNewerSchemaAt(t, cfg.DataDir)

	store, err := openStore(cfg, slog.New(slog.DiscardHandler))
	if err == nil {
		_ = store.Close()
		t.Fatal("openStore succeeded on a database a newer AO migrated; want a refusal")
	}
	if !errors.Is(err, sqlite.ErrSchemaNewer) {
		t.Fatalf("openStore error = %v, want sqlite.ErrSchemaNewer", err)
	}
	// Run returns this error unchanged and the process prints it to stderr,
	// which the desktop shows under "Show details".
	if !strings.HasPrefix(err.Error(), "open store: ") || !strings.Contains(err.Error(), fmt.Sprintf("migration %d applied", sqlitetest.NewerSchemaVersion)) {
		t.Fatalf("openStore error = %q, want an %q-prefixed message naming the newer migration", err, "open store: ")
	}
}

func TestOpenStoreAllowNewerSchemaOpensAndWarns(t *testing.T) {
	var logs bytes.Buffer
	cfg := config.Config{DataDir: t.TempDir(), AllowNewerSchema: true}
	sqlitetest.MustCreateNewerSchemaAt(t, cfg.DataDir)

	store, err := openStore(cfg, slog.New(slog.NewTextHandler(&logs, nil)))
	if err != nil {
		t.Fatalf("openStore with AO_ALLOW_NEWER_SCHEMA: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	if !strings.Contains(logs.String(), "level=WARN") || !strings.Contains(logs.String(), "AO_ALLOW_NEWER_SCHEMA") {
		t.Fatalf("override was not announced with a warning; log:\n%s", logs.String())
	}
}

func TestOpenStoreOpensCurrentDatabaseWithoutWarning(t *testing.T) {
	var logs bytes.Buffer
	cfg := config.Config{DataDir: t.TempDir()}

	store, err := openStore(cfg, slog.New(slog.NewTextHandler(&logs, nil)))
	if err != nil {
		t.Fatalf("openStore on a fresh data dir: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	if logs.Len() != 0 {
		t.Fatalf("openStore logged without the override set:\n%s", logs.String())
	}
}
