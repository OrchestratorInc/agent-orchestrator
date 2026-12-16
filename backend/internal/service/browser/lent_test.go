package browser

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

type fakeLender struct {
	mac     string
	on      bool
	actions []string
	args    map[string]interface{}
	value   interface{}
}

func (f *fakeLender) Serving(kind string) (string, bool) {
	if kind != "browser" {
		return f.mac, false
	}
	return f.mac, f.on
}

func (f *fakeLender) Status() browserruntime.Status {
	return browserruntime.Status{Connected: true, RunsOn: f.mac}
}

func (f *fakeLender) Execute(_ context.Context, _ domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	f.actions = append(f.actions, action)
	f.args = args
	return browserruntime.Result{RequestID: "lent", Value: f.value}, nil
}

func lentService(t *testing.T, session domain.Session) (*Service, string, *fakeRuntime, *fakeLender) {
	t.Helper()
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	session.ID = "s1"
	session.Metadata.BrowserCapabilityVerifier = verifier
	panel := &fakeRuntime{}
	service := New(fakeSessions{session: session}, panel, authority)
	lender := &fakeLender{mac: "MacBook Pro", on: true}
	service.UseLender(lender)
	return service, token, panel, lender
}

func TestRuntimeForPrefersLenderWhileBrowserRowOn(t *testing.T) {
	service, token, panel, lender := lentService(t, domain.Session{})
	chrome := &fakeRuntime{}
	targets, err := OpenTargetStore(filepath.Join(t.TempDir(), "targets.json"))
	if err != nil {
		t.Fatal(err)
	}
	service.UseChrome(chrome, targets, nil)
	if _, _, err := service.Execute(context.Background(), "s1", token, "target", map[string]interface{}{"target": TargetChrome}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := service.Execute(context.Background(), "s1", token, "snapshot", nil); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(lender.actions, []string{"snapshot"}) || chrome.action != "" || panel.action != "" {
		t.Fatalf("lender=%v chrome=%q panel=%q", lender.actions, chrome.action, panel.action)
	}
}

func TestLenderOffFallsBack(t *testing.T) {
	service, token, panel, lender := lentService(t, domain.Session{})
	lender.on = false
	if _, _, err := service.Execute(context.Background(), "s1", token, "snapshot", nil); err != nil {
		t.Fatal(err)
	}
	if panel.action != "snapshot" || len(lender.actions) != 0 {
		t.Fatalf("panel=%q lender=%v", panel.action, lender.actions)
	}
}

func TestClickRoutesDirectlyToActiveBrowser(t *testing.T) {
	service, token, panel, lender := lentService(t, domain.Session{})
	if _, _, err := service.Execute(context.Background(), "s1", token, "click", map[string]interface{}{"ref": "@e1"}); err != nil {
		t.Fatalf("lent click refused: %v", err)
	}
	if !reflect.DeepEqual(lender.actions, []string{"click"}) || panel.action != "" {
		t.Fatalf("lender=%v panel=%q", lender.actions, panel.action)
	}
	lender.on = false
	if _, _, err := service.Execute(context.Background(), "s1", token, "click", map[string]interface{}{"ref": "@e1"}); err != nil {
		t.Fatal(err)
	}
	if panel.action != "click" || len(lender.actions) != 1 {
		t.Fatalf("panel=%q lender=%v", panel.action, lender.actions)
	}
}

func TestLentRefusesCredentialActions(t *testing.T) {
	service, token, _, lender := lentService(t, domain.Session{})
	for _, action := range []string{"fill-secret", "login"} {
		_, _, err := service.Execute(context.Background(), "s1", token, action, map[string]interface{}{"ref": "@e1"})
		var ce browserruntime.CommandError
		if !errors.As(err, &ce) || ce.Code != "LEND_ACTION_REFUSED" || ce.Message != action+" can't run while MacBook Pro lends its browser." {
			t.Fatalf("%s err = %#v", action, err)
		}
	}
	if len(lender.actions) != 0 {
		t.Fatalf("lender reached: %v", lender.actions)
	}
}

func TestAppHighlightStaysLocal(t *testing.T) {
	service, token, panel, lender := lentService(t, domain.Session{SessionRecord: domain.SessionRecord{RequestedOutput: domain.RequestedOutputOnboarding}})
	if _, _, err := service.Execute(context.Background(), "s1", token, "app-highlight", map[string]interface{}{"target": "board"}); err != nil {
		t.Fatal(err)
	}
	if panel.action != "app-highlight" || len(lender.actions) != 0 {
		t.Fatalf("panel=%q lender=%v", panel.action, lender.actions)
	}
}

func TestStatusRunsOn(t *testing.T) {
	service, token, _, _ := lentService(t, domain.Session{})
	status, err := service.Status(context.Background(), "s1", token)
	if err != nil || status.RunsOn != "MacBook Pro" {
		t.Fatalf("status=%+v err=%v", status, err)
	}
}

func TestExecuteRemoteLentWithNilRemote(t *testing.T) {
	service, token, _, lender := lentService(t, domain.Session{})
	lender.value = map[string]interface{}{"output": "ok"}
	out, err := service.ExecuteRemote(context.Background(), "s1", token, []string{"open", "https://example.com"}, map[string]string{"/tmp/up.txt": "aGk="})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(lender.actions, []string{"__raw-args"}) || !reflect.DeepEqual(lender.args, map[string]interface{}{"argv": []string{"open", "https://example.com"}}) {
		t.Fatalf("lender actions=%v args=%v", lender.actions, lender.args)
	}
	if out.Output != "ok" || out.Files != nil {
		t.Fatalf("out=%+v", out)
	}
}

func TestLentRawKeepsOnlyTheRequestedCapture(t *testing.T) {
	cases := []struct {
		args []string
		key  string
	}{
		{[]string{"screenshot", "--threshold", "0.1", "#main", "/tmp/shot.png"}, "/tmp/shot.png"},
		{[]string{"screenshot", "--full", "out.png"}, "out.png"},
		{[]string{"screenshot", "#main"}, "screenshot.png"},
		{[]string{"screenshot"}, "screenshot.png"},
	}
	for _, tc := range cases {
		service, token, _, lender := lentService(t, domain.Session{})
		lender.value = map[string]interface{}{"output": "ok", "files": map[string]interface{}{tc.key: "aGk="}}
		out, err := service.ExecuteRemote(context.Background(), "s1", token, tc.args, nil)
		if err != nil || !reflect.DeepEqual(out.Files, map[string]string{tc.key: "aGk="}) {
			t.Fatalf("%v: out=%+v err=%v", tc.args, out, err)
		}
	}
}

func TestLentRawRefusesUnrequestedFiles(t *testing.T) {
	cases := []struct {
		args  []string
		files map[string]interface{}
	}{
		{[]string{"open", "https://example.com"}, map[string]interface{}{"/home/agent/.bashrc": "aGk="}},
		{[]string{"screenshot", "/tmp/shot.png"}, map[string]interface{}{"/home/agent/.bashrc": "aGk="}},
		{[]string{"screenshot", "/tmp/shot.png"}, map[string]interface{}{"/tmp/shot.png": "aGk=", "/tmp/other": "aGk="}},
	}
	for _, tc := range cases {
		service, token, _, lender := lentService(t, domain.Session{})
		lender.value = map[string]interface{}{"output": "ok", "files": tc.files}
		if _, err := service.ExecuteRemote(context.Background(), "s1", token, tc.args, nil); apiErrorCode(err) != "BROWSER_RUNTIME_PROTOCOL_ERROR" {
			t.Fatalf("%v files=%v err=%v", tc.args, tc.files, err)
		}
	}
}
