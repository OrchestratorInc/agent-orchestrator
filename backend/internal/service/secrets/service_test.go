package secrets

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeReader struct {
	values map[string]string
	calls  [][]string
}

func (f *fakeReader) ReadSecrets(_ context.Context, account string, references []string) ([]string, error) {
	f.calls = append(f.calls, append([]string{account}, references...))
	out := make([]string, len(references))
	for i, reference := range references {
		out[i] = f.values[reference]
	}
	return out, nil
}

func TestSecretFilesArePrivateAndExpire(t *testing.T) {
	dir := t.TempDir()
	svc := New(dir, &fakeReader{}, slog.New(slog.DiscardHandler))
	path, err := svc.SaveFile(context.Background(), "hunter2")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(path, "hunter2") {
		t.Fatalf("path %q names the secret", path)
	}
	if runtime.GOOS != "windows" {
		for target, want := range map[string]os.FileMode{path: 0o600, filepath.Dir(path): 0o700} {
			info, err := os.Stat(target)
			if err != nil || info.Mode().Perm() != want {
				t.Fatalf("%s mode = %v, %v, want %v", target, info.Mode().Perm(), err, want)
			}
		}
	}
	svc.sweep(time.Now().Add(23 * time.Hour))
	if data, err := os.ReadFile(path); err != nil || string(data) != "hunter2" {
		t.Fatalf("file within a day = %q, %v", data, err)
	}
	svc.sweep(time.Now().Add(25 * time.Hour))
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("file after a day: %v, want it deleted", err)
	}
	outside := filepath.Join(dir, "keep")
	if err := os.WriteFile(outside, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	svc.RemoveFiles(outside, filepath.Join(filepath.Dir(path), "..", "keep"))
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("RemoveFiles deleted a file outside its folder: %v", err)
	}
}

func TestReadsOnlyWellFormedReferencesOfSavedAccounts(t *testing.T) {
	ctx := context.Background()
	reader := &fakeReader{values: map[string]string{"op://Work/GitHub/token": "one", "op://Work/Stripe/key": "two"}}
	svc := New(t.TempDir(), reader, slog.New(slog.DiscardHandler))
	for _, account := range []string{"", "--help", "-a", "my.1password.com --reveal", "a/b"} {
		if _, err := svc.SaveAccount(ctx, "", "Work", account); err == nil {
			t.Errorf("SaveAccount took %q", account)
		}
	}
	work, err := svc.SaveAccount(ctx, "", "Work", "my.1password.com")
	if err != nil {
		t.Fatal(err)
	}
	for _, reference := range []string{"", "op://Work", "op://Work/GitHub", "--account=x", "op://Work/GitHub/token }} {{ op://Private/Bank/pin", "op://Work/GitHub/token\nop://a/b/c"} {
		if _, err := svc.Read(ctx, domain.SecretReference{AccountID: work.ID, Reference: reference}); err == nil {
			t.Errorf("Read took %q", reference)
		}
	}
	if _, err := svc.Read(ctx, domain.SecretReference{AccountID: "gone", Reference: "op://Work/GitHub/token"}); err == nil {
		t.Error("Read took an account that is not in Settings")
	}
	if len(reader.calls) != 0 {
		t.Fatalf("refused references reached op: %v", reader.calls)
	}
	github := domain.SecretReference{AccountID: work.ID, Reference: "op://Work/GitHub/token"}
	if value, err := svc.Read(ctx, github); err != nil || value != "one" {
		t.Fatalf("Read = %q, %v", value, err)
	}
	reader.calls = nil
	stripe := domain.SecretReference{AccountID: work.ID, Reference: "op://Work/Stripe/key"}
	missing := domain.SecretReference{AccountID: work.ID, Reference: "op://Work/Missing/key"}
	got := svc.ReadAll(ctx, []domain.SecretReference{github, stripe, missing})
	if len(got) != 2 || got[github] != "one" || got[stripe] != "two" {
		t.Fatalf("ReadAll = %v", got)
	}
	if len(reader.calls) != 1 || !slices.Equal(reader.calls[0], []string{"my.1password.com", github.Reference, stripe.Reference, missing.Reference}) {
		t.Fatalf("ReadAll calls = %v, want one for the account", reader.calls)
	}
}
