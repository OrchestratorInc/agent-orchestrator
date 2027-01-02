package daemon

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/telemetry/policyauthority"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/helpererrors"
)

func TestHelperErrorDrainReportsAtStartAndOnEachTick(t *testing.T) {
	dir := t.TempDir()
	helpererrors.WriteError(dir, helpererrors.ProcessChatHost, errors.New("first"))
	var reported atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		runHelperErrorDrain(ctx, dir, 10*time.Millisecond, func(context.Context, helpererrors.Record) { reported.Add(1) })
	}()
	waitFor(t, func() bool { return reported.Load() == 1 })
	helpererrors.WriteError(dir, helpererrors.ProcessMCP, errors.New("second"))
	waitFor(t, func() bool { return reported.Load() == 2 })
	cancel()
	<-done
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestHelperRecordsFromBeforeTheLastConsentChangeAreSkipped(t *testing.T) {
	dir := t.TempDir()
	policy := policyauthority.New(filepath.Join(dir, policyauthority.FileName))
	changed := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)
	body := `{"schema_version":1,"events_enabled":true,"consent_generation":"0b5e8a7c-3f4d-4c1a-9b2e-7d6f5a4c3b21","updated_at":"` + changed.Format(time.RFC3339Nano) + `"}`
	if err := os.WriteFile(filepath.Join(dir, policyauthority.FileName), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if !recordedBeforeConsent(ctx, policy, helpererrors.Record{At: changed.Add(-time.Second)}) {
		t.Fatal("a record written before the user turned sharing on would be uploaded")
	}
	if recordedBeforeConsent(ctx, policy, helpererrors.Record{At: changed.Add(time.Second)}) {
		t.Fatal("a record written after opt-in was skipped")
	}
	// The app writes updated_at to the millisecond; a record later in that
	// same millisecond may still predate the opt-in.
	if !recordedBeforeConsent(ctx, policy, helpererrors.Record{At: changed.Add(900 * time.Microsecond)}) {
		t.Fatal("a record inside the policy's own millisecond was uploaded")
	}
	off := `{"schema_version":1,"events_enabled":false,"consent_generation":"0b5e8a7c-3f4d-4c1a-9b2e-7d6f5a4c3b21","updated_at":"` + changed.Format(time.RFC3339Nano) + `"}`
	if err := os.WriteFile(filepath.Join(dir, policyauthority.FileName), []byte(off), 0o600); err != nil {
		t.Fatal(err)
	}
	if !recordedBeforeConsent(ctx, policy, helpererrors.Record{At: changed.Add(time.Hour)}) {
		t.Fatal("a record drained while sharing is off must be dropped, not left for a later opt-in")
	}
	missing := policyauthority.New(filepath.Join(t.TempDir(), policyauthority.FileName))
	if recordedBeforeConsent(ctx, missing, helpererrors.Record{At: changed}) {
		t.Fatal("with no policy file the daemon's default applies and the record should pass")
	}
}
