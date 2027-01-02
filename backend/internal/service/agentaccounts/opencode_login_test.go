package agentaccounts

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// fakeDeviceOnly is a provider shaped like opencode: its account is the
// computer's own login, so it adds no environment and refuses every sign-in.
type fakeDeviceOnly struct{ provider domain.AgentAccountProvider }

func (f fakeDeviceOnly) Provider() domain.AgentAccountProvider {
	if f.provider != "" {
		return f.provider
	}
	return domain.AgentAccountProviderOpencode
}

func (fakeDeviceOnly) Identity(context.Context, string) (domain.AgentAccountIdentityCheck, error) {
	return domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true}, nil
}

func (fakeDeviceOnly) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	return domain.AgentAccountLimits{}, nil
}

func (fakeDeviceOnly) LoginArgv(context.Context) ([]string, error) {
	return nil, ports.ErrAgentAccountProviderMismatch
}

func (fakeDeviceOnly) Logout(context.Context, string) error {
	return ports.ErrAgentAccountProviderMismatch
}

func (fakeDeviceOnly) Prepare(string) error { return nil }

func (fakeDeviceOnly) LaunchEnv(string) map[string]string { return nil }

// TestOpencodeLoginIsRefusedWithoutLeavingAFolder: opencode is device-only, so
// both ways of starting a sign-in are refused, and the account folder a
// terminal sign-in created on the way is removed instead of left behind with no
// title to show and no login that could ever fill it.
func TestOpencodeLoginIsRefusedWithoutLeavingAFolder(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{fakeDeviceOnly{}}, root, fakeTerminals{}, nil)

	if _, err := svc.StartLogin(ctx, domain.AgentAccountProviderOpencode, LoginRequest{}); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("StartLogin err = %v, want ErrAgentAccountProviderMismatch", err)
	}
	// The sign-in refuses after the folder exists, so a leftover one would mean
	// a device-only provider quietly accumulating empty account folders.
	entries, err := os.ReadDir(filepath.Join(root, string(domain.AgentAccountProviderOpencode)))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("folders left behind = %v, want none", entries)
	}

	// A named method is refused before any folder or terminal is made.
	if _, err := svc.StartLogin(ctx, domain.AgentAccountProviderOpencode, LoginRequest{Method: "browser"}); !errors.Is(err, ports.ErrAgentAccountMethodInvalid) {
		t.Fatalf("method sign-in err = %v, want ErrAgentAccountMethodInvalid", err)
	}
}

// fakeSignedOutOpencode is device-only like fakeDeviceOnly, but its usage
// reading reports no Console login.
type fakeSignedOutOpencode struct{ fakeDeviceOnly }

func (fakeSignedOutOpencode) Identity(context.Context, string) (domain.AgentAccountIdentityCheck, error) {
	return domain.AgentAccountIdentityCheck{}, nil
}

// fakeFailedOpencode is device-only like fakeDeviceOnly, but its usage probe
// fails before it can report a login or plan.
type fakeFailedOpencode struct{ fakeDeviceOnly }

func (fakeFailedOpencode) ReadAccount(context.Context, string) ports.AgentAccountProbe {
	return ports.AgentAccountProbe{IdentityErr: errors.New("opencode usage: Managed service port 49374 is already in use")}
}

// TestOpencodeFailedReadingIsUnknownNotSignedInPlan: a failed usage probe
// must not list the account as a signed-in OpenCode Go plan.
func TestOpencodeFailedReadingIsUnknownNotSignedInPlan(t *testing.T) {
	ctx := context.Background()
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{fakeFailedOpencode{}}, t.TempDir(), fakeTerminals{}, nil)
	views, err := svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	var found *AccountView
	for i := range views {
		if views[i].Account.Provider == domain.AgentAccountProviderOpencode {
			found = &views[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("views = %+v, want the OpenCode account", views)
	}
	if found.SignedIn || found.LoggedIn || found.Account.Plan != "" || found.Limits != nil {
		t.Fatalf("view = %+v, want an unknown account with no claimed plan or limits", found)
	}
	if !strings.Contains(found.IdentityErr, "Managed service port 49374 is already in use") {
		t.Fatalf("IdentityErr = %q, want the CLI's error", found.IdentityErr)
	}
}

// TestOpencodeBindsWithoutAGoLogin: OpenCode runs free models without a
// Console login, so a signed-out Go usage reading must not refuse a new
// session with ErrAgentAccountDefaultUnusable; the device binding stands.
func TestOpencodeBindsWithoutAGoLogin(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessOpenCode, domain.HarnessOpenCodeV2} {
		for _, accountID := range []string{"", domain.DeviceAgentAccountID(domain.AgentAccountProviderOpencode)} {
			ctx := context.Background()
			store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
			svc := New(store, []ports.AgentAccountProviderCLI{fakeSignedOutOpencode{}}, t.TempDir(), fakeTerminals{}, nil)
			svc.read(ctx, domain.AgentAccount{ID: domain.DeviceAgentAccountID(domain.AgentAccountProviderOpencode), Provider: domain.AgentAccountProviderOpencode})
			if err := svc.BindSession(ctx, "session-1", harness, accountID); err != nil {
				t.Fatalf("%s account %q: BindSession = %v, want the device login bound", harness, accountID, err)
			}
			if got := store.bindings["session-1"]; got != "device-opencode" {
				t.Fatalf("%s account %q: bound = %q, want device-opencode", harness, accountID, got)
			}
		}
	}
}

func TestAnAccountNoSessionStartsOnIsNeverTheDefault(t *testing.T) {
	ctx := context.Background()
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{fakeDeviceOnly{provider: domain.AgentAccountProviderGrok}}, t.TempDir(), fakeTerminals{}, nil)
	id := domain.DeviceAgentAccountID(domain.AgentAccountProviderGrok)
	if err := svc.SetDefault(ctx, id); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) || len(store.defaults) != 0 {
		t.Fatalf("SetDefault = %v, saved %v; want ErrAgentAccountProviderMismatch and nothing saved", err, store.defaults)
	}
	views, err := svc.List(ctx, true)
	if err != nil || len(views) != 1 || views[0].Account.ID != id || views[0].Default {
		t.Fatalf("List = %+v, %v; want %s, not the default", views, err, id)
	}
}
