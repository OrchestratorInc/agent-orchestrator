package secrets

import (
	"context"
	"log/slog"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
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
	github := domain.SecretReference{AccountID: work.ID, Reference: "op://Work/GitHub/token"}
	for _, kind := range []string{access.CallerSession, access.CallerToken, access.CallerDevice} {
		if value, err := svc.ReadForUser(access.WithCaller(ctx, access.Caller{Kind: kind}), github); err == nil || value != "" {
			t.Errorf("a %s read %q back", kind, value)
		}
	}
	if len(reader.calls) != 0 {
		t.Fatalf("refused references reached op: %v", reader.calls)
	}
	if value, err := svc.ReadForUser(ctx, github); err != nil || value != "one" {
		t.Fatalf("ReadForUser = %q, %v", value, err)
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
