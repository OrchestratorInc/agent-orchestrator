// Run with go test rbhost_windows_test.go -args -rbhost ... -chrome ... -agent-browser ... -ao ...
package main

import (
	"context"
	"crypto/rand"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

var (
	hostLauncher = flag.String("host-launcher", "", "optional up-host.ps1 for testing the native launcher")
	rbhost       = flag.String("rbhost", "", "built rbhost.exe")
	chrome       = flag.String("chrome", "", "Chrome for Testing executable")
	agent        = flag.String("agent-browser", "", "AO-pinned agent-browser.exe")
	ao           = flag.String("ao", "", "AO CLI")
	node         = flag.String("node", "node", "Node.js 22.4+")
)

func freePort(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return fmt.Sprint(l.Addr().(*net.TCPAddr).Port)
}

func TestMain(m *testing.M) {
	if os.Getenv("RBHOST_TEST_EARLY_EXIT") == "1" {
		fmt.Fprintln(os.Stderr, "private Chromium output")
		os.Exit(23)
	}
	os.Exit(m.Run())
}

func TestWindowsChromeStartupFailure(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("RB_TOKEN", rand.Text())
	t.Setenv("RB_CHROME_LOG", "")
	t.Setenv("RBHOST_TEST_EARLY_EXIT", "1")
	for _, tc := range []struct{ name, exe, want string }{
		{"start failure", filepath.Join(t.TempDir(), "missing.exe"), "start Chromium:"},
		{"early exit", self, "exited with status 0x17"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, *rbhost, "-chrome", tc.exe, "-data", t.TempDir(), "-cdp-port", freePort(t))
			out, err := cmd.CombinedOutput()
			if err == nil || !strings.Contains(string(out), tc.want) || strings.Contains(string(out), "private Chromium output") {
				t.Fatalf("unexpected startup result: %v\n%s", err, out)
			}
		})
	}
}

func TestWindowsBrowser(t *testing.T) {
	if *rbhost == "" || *chrome == "" || *agent == "" || *ao == "" {
		t.Fatal("specify -rbhost, -chrome, -agent-browser and -ao")
	}
	var powershell string
	if *hostLauncher != "" {
		var err error
		powershell, err = exec.LookPath("pwsh")
		if err != nil {
			t.Fatal(err)
		}
		*hostLauncher, err = filepath.Abs(*hostLauncher)
		if err != nil {
			t.Fatal(err)
		}
	}

	// Resolve tools before switching the fixture's working directory.
	for _, tool := range []*string{rbhost, chrome, agent, ao, node} {
		path, err := exec.LookPath(*tool)
		if err != nil {
			t.Fatal(err)
		}
		*tool, err = filepath.Abs(path)
		if err != nil {
			t.Fatal(err)
		}
	}
	smoke, err := filepath.Abs("../smoke.mjs")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	t.Chdir(dir)
	for _, key := range []string{"LOCALAPPDATA", "APPDATA", "USERPROFILE", "AGENT_BROWSER_HOME", "AO_DATA_DIR", "TMP", "TEMP", "TMPDIR"} {
		path := filepath.Join(dir, key)
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv(key, path)
	}
	t.Setenv("AO_RUN_FILE", filepath.Join(dir, "ao-running.json"))
	port, cdp := freePort(t), freePort(t)
	base := "http://127.0.0.1:" + port
	token := rand.Text()
	t.Setenv("AO_AGENT_BROWSER_URL", base)
	t.Setenv("AO_AGENT_BROWSER_TOKEN", token)
	t.Setenv("RB_URL", base)
	t.Setenv("RB_TOKEN", token)

	// A headless test runner can have redirected stdio without an attached
	// console. Ctrl+Break targets only the child process group below.
	kernel := syscall.NewLazyDLL("kernel32.dll")
	if ok, _, _ := kernel.NewProc("AllocConsole").Call(); ok != 0 {
		t.Cleanup(func() { kernel.NewProc("FreeConsole").Call() })
	}
	control := kernel.NewProc("GenerateConsoleCtrlEvent")
	cmdOutput := func(exe string, args ...string) string {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, exe, args...)
		cmd.WaitDelay = 2 * time.Second
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%s %s: %v\n%s", filepath.Base(exe), args[0], err, out)
		}
		return strings.TrimSpace(string(out))
	}
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/set" {
			http.SetCookie(w, &http.Cookie{Name: "marker", Value: "persisted", Path: "/", MaxAge: 3600})
			fmt.Fprint(w, "<title>saved</title>")
			return
		}
		if c, err := r.Cookie("marker"); err == nil && c.Value == "persisted" {
			fmt.Fprint(w, "<title>persisted</title>")
		}
	}))
	defer fixture.Close()

	for _, phase := range []struct{ path, title string }{{"/set", "saved"}, {"/read", "persisted"}} {
		svc := exec.Command(*rbhost, "-addr", "127.0.0.1:"+port, "-cdp-port", cdp,
			"-data", dir, "-chrome", *chrome, "-ab", *agent, "-dsf", "1")
		if *hostLauncher != "" {
			svc = exec.Command(powershell, "-NoProfile", "-File", *hostLauncher,
				"-Port", port, "-CdpPort", cdp, "-DataDir", dir)
		}
		svc.SysProcAttr = &syscall.SysProcAttr{CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP}
		svc.Stderr = os.Stderr
		if err := svc.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = svc.Process.Kill() })
		done := make(chan error, 1)
		go func() { done <- svc.Wait() }()
		ready := false
		client := http.Client{Timeout: time.Second}
		for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); {
			select {
			case err := <-done:
				t.Fatalf("rbhost exited before readiness: %v", err)
			default:
			}
			req, err := http.NewRequest("GET", base+"/stats", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer "+token)
			if res, err := client.Do(req); err == nil {
				res.Body.Close()
				ready = res.StatusCode == 200
				if ready {
					break
				}
			}
			time.Sleep(100 * time.Millisecond)
		}
		if !ready {
			t.Fatal("rbhost readiness timed out")
		}
		if phase.path == "/set" {
			cmdOutput(*node, smoke)
			if title := cmdOutput(*ao, "browser", "get", "title"); title != "Clicked" {
				t.Fatalf("AO title: %q", title)
			}
			cmdOutput(*ao, "browser", "screenshot", "screen.png")
			b, err := os.ReadFile("screen.png")
			if err != nil || len(b) < 8 || string(b[:8]) != "\x89PNG\r\n\x1a\n" {
				t.Fatalf("AO screenshot transfer failed: %v", err)
			}
		}
		cmdOutput(*ao, "browser", "open", fixture.URL+phase.path)
		if title := cmdOutput(*ao, "browser", "get", "title"); title != phase.title {
			t.Fatalf("profile check got %q, want %q", title, phase.title)
		}
		const ctrlBreak = 1
		if ok, _, err := control.Call(ctrlBreak, uintptr(svc.Process.Pid)); ok == 0 {
			t.Fatal(err)
		}
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("rbhost did not gracefully stop")
		}
		for _, p := range []string{port, cdp} {
			l, err := net.Listen("tcp4", "127.0.0.1:"+p)
			if err != nil {
				t.Fatalf("port %s still in use after stop: %v", p, err)
			}
			l.Close()
		}
	}
}
