package agentaccounts

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func newDuplicateFixture(t *testing.T, device string) (*Service, *fakeClaude, *memStore, string) {
	t.Helper()
	root := t.TempDir()
	signedIn := map[string]string{}
	if device != "" {
		signedIn[""] = device
	}
	claude := &fakeClaude{signedInAs: signedIn}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	return New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil), claude, store, root
}

func addSaved(t *testing.T, svc *Service, claude *fakeClaude, root, email string) string {
	t.Helper()
	ctx := context.Background()
	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[filepath.Join(root, "claude", start.OperationID)] = email
	status, _, err := svc.VerifyLogin(ctx, start.OperationID)
	if err != nil || status != LoginComplete {
		t.Fatalf("add %s = %q, %v", email, status, err)
	}
	return start.OperationID
}

func viewByID(t *testing.T, views []AccountView, id string) AccountView {
	t.Helper()
	for _, view := range views {
		if view.Account.ID == id {
			return view
		}
	}
	t.Fatalf("no account %q in %+v", id, views)
	return AccountView{}
}

func TestListNamesTheAccountTheComputersLoginDuplicates(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name        string
		deviceAfter string
		before      string
		savedHome   func(home string, claude *fakeClaude)
		deviceFails bool
		makeDefault string
		want        bool
	}{
		{name: "terminal signs in after the account was added", before: "", deviceAfter: "a@example.com", want: true},
		{name: "terminal switches from another login", before: "b@example.com", deviceAfter: "a@example.com", want: true},
		{name: "email differs only in case", before: "", deviceAfter: "A@Example.COM", want: true},
		{name: "the computer's login is the default", before: "", deviceAfter: "a@example.com", makeDefault: "device", want: true},
		{name: "the saved account is the default", before: "", deviceAfter: "a@example.com", makeDefault: "saved", want: true},
		{name: "a failed check keeps the last good reading", before: "", deviceAfter: "a@example.com", deviceFails: true, want: true},
		{name: "the computer is on another login", before: "", deviceAfter: "b@example.com", want: false},
		{name: "the computer is signed out", before: "", deviceAfter: "", want: false},
		{
			name: "the saved account is signed out", before: "", deviceAfter: "a@example.com", want: false,
			savedHome: func(home string, claude *fakeClaude) { delete(claude.signedInAs, home) },
		},
		{
			name: "the saved folder now holds another login", before: "", deviceAfter: "a@example.com", want: false,
			savedHome: func(home string, claude *fakeClaude) { claude.signedInAs[home] = "c@example.com" },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, claude, store, root := newDuplicateFixture(t, tc.before)
			saved := addSaved(t, svc, claude, root, "a@example.com")
			if tc.deviceAfter == "" {
				delete(claude.signedInAs, "")
			} else {
				claude.signedInAs[""] = tc.deviceAfter
			}
			if tc.savedHome != nil {
				tc.savedHome(filepath.Join(root, "claude", saved), claude)
			}
			switch tc.makeDefault {
			case "device":
				store.defaults[domain.AgentAccountProviderClaude] = domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
			case "saved":
				store.defaults[domain.AgentAccountProviderClaude] = saved
			}
			if _, err := svc.List(ctx, true); err != nil {
				t.Fatal(err)
			}
			if tc.deviceFails {
				claude.failing = map[string]bool{"": true}
			}
			views, err := svc.List(ctx, true)
			if err != nil {
				t.Fatal(err)
			}
			device := viewByID(t, views, domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude))
			got := device.SameLoginAs == saved
			if got != tc.want || (!tc.want && device.SameLoginAs != "") {
				t.Fatalf("device SameLoginAs = %q, want duplicate=%v of %q (device %+v)", device.SameLoginAs, tc.want, saved, device)
			}
			if view := viewByID(t, views, saved); view.SameLoginAs != "" {
				t.Fatalf("the saved account is never the folded one: %+v", view)
			}
			if tc.makeDefault == "device" && !device.Default {
				t.Fatal("folding must not hide that the computer's login is the default")
			}
		})
	}
}

func TestListDoesNotFoldAcrossProviders(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{}}
	codex := &fakeCodex{fakeClaude: fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude, codex}, root, fakeTerminals{}, nil)
	saved := addSaved(t, svc, claude, root, "a@example.com")

	views, err := svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if view := viewByID(t, views, domain.DeviceAgentAccountID(domain.AgentAccountProviderCodex)); view.SameLoginAs != "" {
		t.Fatalf("the Codex login folded into Claude account %s: %+v", saved, view)
	}
}

func TestAddRefusesALoginTheComputerSignedInToSinceTheLastReading(t *testing.T) {
	ctx := context.Background()
	svc, claude, store, root := newDuplicateFixture(t, "")
	if _, err := svc.List(ctx, false); err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[""] = "a@example.com"

	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	pending := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[pending] = "a@example.com"
	status, view, err := svc.VerifyLogin(ctx, start.OperationID)
	if err != nil || status != LoginDuplicate || view == nil || !view.Account.Device() {
		t.Fatalf("add a login the computer holds = %q view=%+v err=%v", status, view, err)
	}
	if len(store.accounts) != 0 {
		t.Fatalf("duplicate saved: %+v", store.accounts)
	}
	if _, signedIn := claude.signedInAs[pending]; signedIn {
		t.Fatal("the refused sign-in kept its token")
	}
}

func TestAddRefusesTheLoginOfASignedOutSavedAccount(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name   string
		folder func(home string, claude *fakeClaude)
	}{
		{name: "signed out", folder: func(home string, claude *fakeClaude) { delete(claude.signedInAs, home) }},
		{name: "holds another login", folder: func(home string, claude *fakeClaude) { claude.signedInAs[home] = "c@example.com" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, claude, store, root := newDuplicateFixture(t, "")
			saved := addSaved(t, svc, claude, root, "a@example.com")
			tc.folder(filepath.Join(root, "claude", saved), claude)
			if _, err := svc.List(ctx, true); err != nil {
				t.Fatal(err)
			}

			start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
			if err != nil {
				t.Fatal(err)
			}
			claude.signedInAs[filepath.Join(root, "claude", start.OperationID)] = "A@example.com"
			status, view, err := svc.VerifyLogin(ctx, start.OperationID)
			if err != nil || status != LoginDuplicate || view == nil || view.Account.ID != saved {
				t.Fatalf("re-add a saved account's login = %q view=%+v err=%v", status, view, err)
			}
			if len(store.accounts) != 1 {
				t.Fatalf("accounts = %+v, want only the first", store.accounts)
			}
		})
	}
}

func startAdd(t *testing.T, svc *Service, claude *fakeClaude, root, email, org string) (LoginStatus, *AccountView) {
	t.Helper()
	start, err := svc.StartLogin(context.Background(), domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[home] = email
	claude.orgOf[home] = org
	status, view, err := svc.VerifyLogin(context.Background(), start.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	return status, view
}

func TestSameEmailInAnotherOrganizationIsAnotherLogin(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name                string
		deviceOrg, savedOrg string
		want                bool
	}{
		{name: "same organization", deviceOrg: "org-team", savedOrg: "org-team", want: true},
		{name: "another organization", deviceOrg: "org-personal", savedOrg: "org-team", want: false},
		{name: "the CLI reports no organization", deviceOrg: "", savedOrg: "org-team", want: true},
		{name: "the account reports no organization", deviceOrg: "org-personal", savedOrg: "", want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, claude, _, root := newDuplicateFixture(t, "")
			claude.orgOf = map[string]string{}
			status, view := startAdd(t, svc, claude, root, "a@example.com", tc.savedOrg)
			if status != LoginComplete || view == nil {
				t.Fatalf("add = %q %+v", status, view)
			}
			claude.signedInAs[""] = "a@example.com"
			claude.orgOf[""] = tc.deviceOrg
			views, err := svc.List(ctx, true)
			if err != nil {
				t.Fatal(err)
			}
			device := viewByID(t, views, domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude))
			if got := device.SameLoginAs == view.Account.ID; got != tc.want || (!tc.want && device.SameLoginAs != "") {
				t.Fatalf("device SameLoginAs = %q, want duplicate=%v", device.SameLoginAs, tc.want)
			}
		})
	}
}

func TestComputerLoginDuplicatesTheAccountOfItsOwnOrganizationFirst(t *testing.T) {
	views := []AccountView{
		{Account: domain.AgentAccount{ID: domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude), Provider: domain.AgentAccountProviderClaude, Email: "a@example.com"}, SignedIn: true, OrgID: "org-team"},
		{Account: domain.AgentAccount{ID: "org-unknown", Provider: domain.AgentAccountProviderClaude, Home: "/unknown", Email: "a@example.com"}, SignedIn: true},
		{Account: domain.AgentAccount{ID: "org-team", Provider: domain.AgentAccountProviderClaude, Home: "/team", Email: "a@example.com"}, SignedIn: true, OrgID: "org-team"},
	}
	markSameLogin(views)
	if got := views[0].SameLoginAs; got != "org-team" {
		t.Fatalf("SameLoginAs = %q, want the account of the same organization", got)
	}
}

func TestAddAcceptsTheSameEmailInAnotherOrganization(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name   string
		holder func(t *testing.T, svc *Service, claude *fakeClaude, root string) string
	}{
		{name: "held by the CLI", holder: func(_ *testing.T, _ *Service, claude *fakeClaude, _ string) string {
			claude.signedInAs[""] = "a@example.com"
			claude.orgOf[""] = "org-team"
			return domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
		}},
		{name: "held by a signed-in saved account", holder: func(t *testing.T, svc *Service, claude *fakeClaude, root string) string {
			_, view := startAdd(t, svc, claude, root, "a@example.com", "org-team")
			return view.Account.ID
		}},
		{name: "held by a saved account signed out after a reading", holder: func(t *testing.T, svc *Service, claude *fakeClaude, root string) string {
			_, view := startAdd(t, svc, claude, root, "a@example.com", "org-team")
			delete(claude.signedInAs, view.Account.Home)
			delete(claude.orgOf, view.Account.Home)
			if _, err := svc.List(ctx, true); err != nil {
				t.Fatal(err)
			}
			return view.Account.ID
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, claude, _, root := newDuplicateFixture(t, "")
			claude.orgOf = map[string]string{}
			holder := tc.holder(t, svc, claude, root)

			if status, view := startAdd(t, svc, claude, root, "A@example.com", "org-personal"); status != LoginComplete || view == nil || view.Account.ID == holder {
				t.Fatalf("add in another organization = %q %+v", status, view)
			}
			if status, view := startAdd(t, svc, claude, root, "a@example.com", "org-team"); status != LoginDuplicate || view == nil || view.Account.ID != holder {
				t.Fatalf("add in the same organization = %q %+v, want duplicate of %s", status, view, holder)
			}
		})
	}
}

func TestAddRefusesASignedOutAccountsEmailWhenItsOrganizationIsUnknown(t *testing.T) {
	svc, claude, store, root := newDuplicateFixture(t, "")
	claude.orgOf = map[string]string{}
	home := filepath.Join(root, "claude", "acct-a")
	store.accounts = []domain.AgentAccount{{ID: "acct-a", Provider: domain.AgentAccountProviderClaude, Home: home, Email: "a@example.com"}}

	if status, view := startAdd(t, svc, claude, root, "a@example.com", "org-personal"); status != LoginDuplicate || view == nil || view.Account.ID != "acct-a" {
		t.Fatalf("add = %q %+v, want duplicate of acct-a", status, view)
	}
}

func TestSignInAgainAfterRestartIgnoresSignedOutAccountsOfUnknownOrganization(t *testing.T) {
	ctx := context.Background()
	svc, claude, store, root := newDuplicateFixture(t, "")
	claude.orgOf = map[string]string{}
	_, a := startAdd(t, svc, claude, root, "a@example.com", "org-1")
	_, b := startAdd(t, svc, claude, root, "a@example.com", "org-2")
	if a == nil || b == nil || len(store.accounts) != 2 {
		t.Fatalf("setup: a=%+v b=%+v accounts=%+v", a, b, store.accounts)
	}
	for _, home := range []string{a.Account.Home, b.Account.Home} {
		delete(claude.signedInAs, home)
		delete(claude.orgOf, home)
	}

	restarted := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	if _, err := restarted.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	signInAgain := func(account domain.AgentAccount, org string) (LoginStatus, *AccountView) {
		t.Helper()
		start, err := restarted.StartSignInAgain(ctx, account.ID, LoginRequest{})
		if err != nil {
			t.Fatal(err)
		}
		claude.signedInAs[account.Home] = "a@example.com"
		claude.orgOf[account.Home] = org
		status, view, err := restarted.VerifyLogin(ctx, start.OperationID)
		if err != nil {
			t.Fatal(err)
		}
		return status, view
	}

	if status, view := signInAgain(a.Account, "org-1"); status != LoginComplete || view == nil || view.Account.ID != a.Account.ID || !view.SignedIn {
		t.Fatalf("sign A in again = %q %+v", status, view)
	}
	if _, signedIn := claude.signedInAs[a.Account.Home]; !signedIn {
		t.Fatal("A's fresh sign-in was logged out")
	}
	if status, view := signInAgain(b.Account, "org-1"); status != LoginDuplicate || view == nil || view.Account.ID != a.Account.ID {
		t.Fatalf("sign B in again to A's organization = %q %+v, want duplicate of A", status, view)
	}
	if status, view := signInAgain(b.Account, "org-2"); status != LoginComplete || view == nil || view.Account.ID != b.Account.ID {
		t.Fatalf("sign B in again to its own organization = %q %+v", status, view)
	}
}

func TestListNamesEachAccountsOrganization(t *testing.T) {
	ctx := context.Background()
	svc, claude, _, root := newDuplicateFixture(t, "")
	claude.orgOf, claude.orgNameOf = map[string]string{}, map[string]string{}
	_, team := startAdd(t, svc, claude, root, "a@example.com", "org-team")
	claude.orgNameOf[team.Account.Home] = "Acme"
	_, personal := startAdd(t, svc, claude, root, "a@example.com", "org-personal")
	claude.orgNameOf[personal.Account.Home] = "Personal"
	views, err := svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if v := viewByID(t, views, team.Account.ID); v.OrgID != "org-team" || v.OrgName != "Acme" {
		t.Fatalf("team = %+v", v)
	}
	if v := viewByID(t, views, personal.Account.ID); v.OrgID != "org-personal" || v.OrgName != "Personal" {
		t.Fatalf("personal = %+v", v)
	}

	delete(claude.signedInAs, team.Account.Home)
	views, err = svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if v := viewByID(t, views, team.Account.ID); v.SignedIn || v.OrgID != "org-team" || v.OrgName != "Acme" {
		t.Fatalf("signed-out team keeps its organization: %+v", v)
	}
}

func TestSavedAccountKeepsItsOrganization(t *testing.T) {
	ctx := context.Background()
	t.Run("the folder switches organization outside AO", func(t *testing.T) {
		svc, claude, _, root := newDuplicateFixture(t, "")
		claude.orgOf, claude.orgNameOf = map[string]string{}, map[string]string{}
		_, acme := startAdd(t, svc, claude, root, "a@example.com", "org-1")
		claude.orgNameOf[acme.Account.Home] = "Acme"
		if _, err := svc.List(ctx, true); err != nil {
			t.Fatal(err)
		}
		claude.orgOf[acme.Account.Home], claude.orgNameOf[acme.Account.Home] = "org-2", "Personal"
		views, err := svc.List(ctx, true)
		if err != nil {
			t.Fatal(err)
		}
		v := viewByID(t, views, acme.Account.ID)
		if v.SignedIn || v.IdentityErr == "" || v.IdentityProblem != domain.AgentAccountProblemOtherOrg || v.OrgID != "org-1" || v.OrgName != "Acme" {
			t.Fatalf("a folder now in another organization = %+v", v)
		}
	})
	t.Run("sign in again to another organization is refused", func(t *testing.T) {
		svc, claude, _, root := newDuplicateFixture(t, "")
		claude.orgOf, claude.orgNameOf = map[string]string{}, map[string]string{}
		_, acme := startAdd(t, svc, claude, root, "a@example.com", "org-1")
		home := acme.Account.Home
		delete(claude.signedInAs, home)
		delete(claude.orgOf, home)
		if _, err := svc.List(ctx, true); err != nil {
			t.Fatal(err)
		}
		signInAgain := func(org string) (LoginStatus, *AccountView) {
			t.Helper()
			start, err := svc.StartSignInAgain(ctx, acme.Account.ID, LoginRequest{})
			if err != nil {
				t.Fatal(err)
			}
			claude.signedInAs[home], claude.orgOf[home] = "a@example.com", org
			status, view, err := svc.VerifyLogin(ctx, start.OperationID)
			if err != nil {
				t.Fatal(err)
			}
			return status, view
		}
		if status, _ := signInAgain("org-2"); status != LoginMismatch {
			t.Fatalf("sign in again to another organization = %q", status)
		}
		if _, signedIn := claude.signedInAs[home]; signedIn {
			t.Fatal("the other organization's login stayed in the folder")
		}
		if status, view := signInAgain("org-1"); status != LoginComplete || view == nil || !view.SignedIn || view.OrgID != "org-1" {
			t.Fatalf("sign in again to its own organization = %q %+v", status, view)
		}
	})
	t.Run("an organization not seen since a restart is accepted", func(t *testing.T) {
		svc, claude, store, root := newDuplicateFixture(t, "")
		claude.orgOf = map[string]string{}
		_, acme := startAdd(t, svc, claude, root, "a@example.com", "org-1")
		delete(claude.signedInAs, acme.Account.Home)
		restarted := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
		start, err := restarted.StartSignInAgain(ctx, acme.Account.ID, LoginRequest{})
		if err != nil {
			t.Fatal(err)
		}
		claude.signedInAs[acme.Account.Home], claude.orgOf[acme.Account.Home] = "a@example.com", "org-2"
		if status, _, err := restarted.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
			t.Fatalf("sign in again with no organization on record = %q, %v", status, err)
		}
	})
}

func TestSignInAgainIsNotRefusedOverTheCLIHoldingTheSameLogin(t *testing.T) {
	ctx := context.Background()
	svc, claude, _, root := newDuplicateFixture(t, "")
	claude.orgOf = map[string]string{}
	_, acme := startAdd(t, svc, claude, root, "a@example.com", "org-1")
	home := acme.Account.Home
	delete(claude.signedInAs, home)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[""], claude.orgOf[""] = "a@example.com", "org-1"

	start, err := svc.StartSignInAgain(ctx, acme.Account.ID, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[home], claude.orgOf[home] = "a@example.com", "org-1"
	status, view, err := svc.VerifyLogin(ctx, start.OperationID)
	if err != nil || status != LoginComplete || view == nil || view.Account.ID != acme.Account.ID || !view.SignedIn {
		t.Fatalf("sign in again while the CLI holds the login = %q %+v %v", status, view, err)
	}
	if _, signedIn := claude.signedInAs[home]; !signedIn {
		t.Fatal("the account's fresh sign-in was logged out")
	}
	views, err := svc.List(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if device := viewByID(t, views, domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)); device.SameLoginAs != acme.Account.ID {
		t.Fatalf("the CLI login should fold into the restored account: %+v", device)
	}
}

func TestSignInWithAnAPIKeyIsNotTakenAsWaiting(t *testing.T) {
	ctx := context.Background()
	svc, claude, store, root := newDuplicateFixture(t, "")
	claude.apiKey = map[string]bool{}
	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[home] = ""
	claude.apiKey[home] = true
	if status, view, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginNotSubscription || view != nil {
		t.Fatalf("add with an API key = %q %+v %v", status, view, err)
	}
	if len(store.accounts) != 0 {
		t.Fatalf("an API key was saved as an account: %+v", store.accounts)
	}
	delete(claude.apiKey, home)
	claude.signedInAs[home] = "a@example.com"
	if status, view, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete || view == nil {
		t.Fatalf("the same sign-in, finished with a subscription = %q %+v %v", status, view, err)
	}
}

func TestVerifyLoginOnlyRefreshesPossibleDuplicatesAndTheResult(t *testing.T) {
	svc, claude, store, root := newDuplicateFixture(t, "device@example.com")
	codex := &fakeCodex{fakeClaude: fakeClaude{signedInAs: map[string]string{"": "other@example.com"}}}
	svc.providers[codex.Provider()] = codex
	unrelated := domain.AgentAccount{ID: "older", Home: filepath.Join(root, "claude", "older"), Provider: claude.Provider(), Email: "other@example.com"}
	store.accounts = append(store.accounts, unrelated)
	claude.signedInAs[unrelated.Home] = unrelated.Email
	id := addSaved(t, svc, claude, root, "new@example.com")
	if codex.wasChecked("") || claude.wasChecked(unrelated.Home) || !claude.wasChecked("") {
		t.Errorf("add checked Claude %q, Codex %q", claude.checked, codex.checked)
	}

	store.defaults[claude.Provider()] = id
	claude.checked, codex.checked = nil, nil
	svc = New(store, []ports.AgentAccountProviderCLI{claude, codex}, root, fakeTerminals{}, nil)
	start, err := svc.StartSignInAgain(t.Context(), id, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	status, view, err := svc.VerifyLogin(t.Context(), start.OperationID)
	if err != nil || status != LoginComplete || view == nil || !view.Default || !view.SignedIn || view.Limits == nil || view.Account.ID != id {
		t.Fatalf("re-login = %s %+v, %v", status, view, err)
	}
	if codex.wasChecked("") || !claude.wasChecked("") || len(claude.checked) != 3 || claude.wasChecked(unrelated.Home) {
		t.Errorf("re-login checked Claude %q, Codex %q", claude.checked, codex.checked)
	}
}

func TestVerifyLoginCancelledRequestCanRetry(t *testing.T) {
	svc, claude, store, root := newDuplicateFixture(t, "")
	start, err := svc.StartLogin(t.Context(), claude.Provider(), LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[filepath.Join(root, "claude", start.OperationID)] = "retry@example.com"
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	claude.onIdentity = func(string) { cancel() }
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); !errors.Is(err, context.Canceled) || len(store.accounts) != 0 {
		t.Fatalf("cancelled verification saved %d accounts, error %v", len(store.accounts), err)
	}
	status, view, err := svc.VerifyLogin(t.Context(), start.OperationID)
	if err != nil || status != LoginComplete || view == nil || !view.SignedIn || len(store.accounts) != 1 {
		t.Fatalf("retry saved %d accounts, status %q view %+v error %v", len(store.accounts), status, view, err)
	}
}

func TestCancelWhileCheckingReLoginMismatchKeepsSavedFolder(t *testing.T) {
	svc, claude, store, root := newDuplicateFixture(t, "device@example.com")
	id := addSaved(t, svc, claude, root, "original@example.com")
	svc = New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, err := svc.StartSignInAgain(t.Context(), id, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	home := store.accounts[0].Home
	claude.signedInAs[home] = "different@example.com"
	claude.onLimits = func() {
		claude.onIdentity = func(folder string) {
			if err := svc.CancelLogin(t.Context(), start.OperationID); err != nil || folder != home {
				t.Errorf("cancel checking %q: %v", folder, err)
			}
		}
	}
	_, _, err = svc.VerifyLogin(t.Context(), start.OperationID)
	if !errors.Is(err, ports.ErrAgentAccountLoginUnknown) || claude.signedInAs[home] == "" {
		t.Fatalf("cancelled re-login signed in as %q, verify error %v", claude.signedInAs[home], err)
	}
}

func TestListUnlistsOnlyASpareSignedOutComputerLogin(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name  string
		noAdd bool
		setup func(svc *Service, claude *fakeClaude, store *memStore, saved, home string)
		want  bool
	}{
		{name: "a saved account is signed in and the default", want: true},
		{name: "it is the only account", noAdd: true},
		{name: "it is the default", setup: func(_ *Service, _ *fakeClaude, store *memStore, _, _ string) {
			delete(store.defaults, domain.AgentAccountProviderClaude)
		}},
		{name: "a session is bound to it", setup: func(_ *Service, _ *fakeClaude, store *memStore, _, _ string) {
			store.bindings["s1"] = "device-claude"
		}},
		{name: "a session is bound to the saved account", want: true, setup: func(_ *Service, _ *fakeClaude, store *memStore, saved, _ string) {
			store.bindings["s1"] = saved
		}},
		{name: "session use is unknown", setup: func(_ *Service, _ *fakeClaude, store *memStore, _, _ string) {
			store.openErr = errors.New("database is locked")
		}},
		{name: "its check failed", setup: func(_ *Service, claude *fakeClaude, _ *memStore, _, _ string) {
			claude.failing = map[string]bool{"": true}
		}},
		{name: "it runs on an API key", setup: func(_ *Service, claude *fakeClaude, _ *memStore, _, _ string) {
			claude.apiKey = map[string]bool{"": true}
		}},
		{name: "it is signed in", setup: func(_ *Service, claude *fakeClaude, _ *memStore, _, _ string) {
			claude.signedInAs[""] = "c@example.com"
		}},
		{name: "the saved account is signed out too", setup: func(_ *Service, claude *fakeClaude, _ *memStore, _, home string) {
			delete(claude.signedInAs, home)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, claude, store, root := newDuplicateFixture(t, "")
			if !tc.noAdd {
				saved := addSaved(t, svc, claude, root, "b@example.com")
				store.defaults[domain.AgentAccountProviderClaude] = saved
				if tc.setup != nil {
					tc.setup(svc, claude, store, saved, filepath.Join(root, "claude", saved))
				}
			}
			views, err := svc.List(ctx, true)
			if err != nil {
				t.Fatal(err)
			}
			for _, view := range views {
				if want := tc.want && view.Account.Device(); view.Unlisted != want {
					t.Errorf("%s unlisted = %v, want %v", view.Account.ID, view.Unlisted, want)
				}
			}
		})
	}
}

func TestListDisplayKeepsASpareLoginUnlistedWhileItRefreshes(t *testing.T) {
	ctx := context.Background()
	svc, claude, store, root := newDuplicateFixture(t, "")
	store.defaults[domain.AgentAccountProviderClaude] = addSaved(t, svc, claude, root, "b@example.com")
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Add(time.Hour)
	svc.now = func() time.Time { return now }
	svc.mu.Lock()
	svc.backgroundWaiters["device-claude"] = true
	svc.mu.Unlock()
	views, err := svc.ListDisplay(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if view := viewByID(t, views, "device-claude"); !view.Refreshing || !view.Unlisted {
		t.Fatalf("refreshing device login = %+v, want it still unlisted", view)
	}
}
