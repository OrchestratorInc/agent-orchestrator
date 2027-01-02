package cli

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

func TestBuildServiceSpec(t *testing.T) {
	env := map[string]string{"PATH": "/usr/bin", "HOME": "/h", "SECRET": "x", "AO_TELEMETRY_REMOTE": "off"}
	spec, err := buildServiceSpec("darwin", "/h", "/opt/ao", env, 4000, "")
	if err != nil {
		t.Fatal(err)
	}
	if spec.Manager != "launchd" || spec.Name != "dev.agent-orchestrator.serve" || spec.File != filepath.Join("/h", "Library", "LaunchAgents", "dev.agent-orchestrator.serve.plist") {
		t.Fatalf("darwin spec = %#v", spec)
	}
	if strings.Join(spec.Args, " ") != "/opt/ao serve --foreground --port 4000" {
		t.Fatalf("args = %v", spec.Args)
	}
	if spec.Env["HOME"] != "/h" {
		t.Fatalf("service env lacks HOME, so launchd would run with another home: %v", spec.Env)
	}
	if spec.Env["PATH"] != "/usr/bin" || spec.Env["AO_TELEMETRY_REMOTE"] != "off" {
		t.Fatalf("service env lost PATH or the analytics choice: %v", spec.Env)
	}
	if _, ok := spec.Env["SECRET"]; ok {
		t.Fatalf("service env carried an unrelated variable: %v", spec.Env)
	}

	spec, err = buildServiceSpec("linux", "/h", "/opt/ao", map[string]string{"AO_DATA_DIR": "/sandbox/data"}, 0, "/sandbox/data\x00")
	if err != nil {
		t.Fatal(err)
	}
	if spec.Manager != "systemd" || !strings.HasPrefix(spec.Name, "agent-orchestrator-serve-") || filepath.Dir(spec.File) != filepath.Join("/h", ".config", "systemd", "user") {
		t.Fatalf("linux spec for a custom data dir = %#v", spec)
	}

	xdg, _ := filepath.Abs("/xdg")
	spec, err = buildServiceSpec("linux", "/h", "/opt/ao", map[string]string{"XDG_CONFIG_HOME": xdg}, 0, "")
	if err != nil {
		t.Fatal(err)
	}
	if spec.File != filepath.Join(xdg, "systemd", "user", "agent-orchestrator-serve.service") {
		t.Fatalf("XDG_CONFIG_HOME ignored: %s", spec.File)
	}

	localAppData := t.TempDir()
	spec, err = buildServiceSpec("windows", "/h", "/opt/ao", map[string]string{"LOCALAPPDATA": localAppData, "HOME": "/h"}, 0, "")
	if err != nil {
		t.Fatal(err)
	}
	if spec.Manager != "scheduler" || spec.Name != "agent-orchestrator-serve" || spec.File != filepath.Join(localAppData, "ao", "service", "agent-orchestrator-serve.xml") {
		t.Fatalf("windows spec = %#v", spec)
	}

	if _, err := buildServiceSpec("freebsd", "/h", "/opt/ao", nil, 0, ""); !errors.Is(err, errServiceUnsupported) {
		t.Fatalf("freebsd err = %v, want errServiceUnsupported", err)
	}
}

func TestRenderServiceFilesEscapeValues(t *testing.T) {
	spec := serviceSpec{Name: "dev.agent-orchestrator.serve", Args: []string{"/Apps/A & B/ao", "serve", "--foreground"}, Env: map[string]string{"PATH": `/a:/b"c%d$e`}}
	plist := renderLaunchdPlist(spec)
	for _, want := range []string{serviceMarker, "<string>/Apps/A &amp; B/ao</string>", "<key>SuccessfulExit</key>\n\t\t<false/>", "<key>RunAtLoad</key>\n\t<true/>", "<key>AbandonProcessGroup</key>\n\t<true/>"} {
		if !strings.Contains(plist, want) {
			t.Fatalf("plist missing %q:\n%s", want, plist)
		}
	}
	unit := renderSystemdUnit(spec)
	for _, want := range []string{"# " + serviceMarker, `ExecStart="/Apps/A & B/ao" "serve" "--foreground"`, `Environment="PATH=/a:/b\"c%%d$e"`, "Restart=on-failure", "KillMode=process", "OOMPolicy=continue", "WantedBy=default.target"} {
		if !strings.Contains(unit, want) {
			t.Fatalf("unit missing %q:\n%s", want, unit)
		}
	}
	nl := renderSystemdUnit(serviceSpec{Name: "x", Args: []string{"/ao"}, Env: map[string]string{"PATH": "/a\nb:/c"}})
	if !strings.Contains(nl, `Environment="PATH=/a\nb:/c"`) || strings.Contains(nl, "/a\nb") {
		t.Fatalf("a line break in a value must be escaped, not written raw:\n%s", nl)
	}
	if strings.Contains(unit, "StandardOutput=") || strings.Contains(unit, "StandardError=") {
		t.Fatalf("unit discards output; journalctl must show early failures:\n%s", unit)
	}
}

type serviceCall struct {
	name string
	args []string
}

func launchdPrint(args []string) []byte {
	home, _ := os.UserHomeDir()
	label := args[len(args)-1]
	label = label[strings.LastIndex(label, "/")+1:]
	return []byte("gui/501/" + label + " = {\n\tpath = " + filepath.Join(home, "Library", "LaunchAgents", label+".plist") + "\n}\n")
}

func serviceTestDeps(calls *[]serviceCall, fail map[string]bool) Deps {
	now := time.Unix(1000, 0)
	bootedOut := map[string]bool{}
	return Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(int) bool { return false },
		// A dead PID is dead: the Linux hidden-PID fallback would otherwise
		// find a fake daemon whose run file a test removed.
		PIDMayBeHidden: func() bool { return false },
		Now:            func() time.Time { return now },
		Sleep:          func(d time.Duration) { now = now.Add(d) },
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			*calls = append(*calls, serviceCall{name, args})
			if fail[name+" "+args[0]] || (len(args) > 1 && fail[name+" "+args[0]+" "+args[1]]) {
				return []byte("refused"), errors.New("exit status 1")
			}
			// The systemd user manager loads a unit from its own default
			// folder (~/.config/systemd/user) when the file is there.
			if name == "systemctl" && len(args) > 1 && args[1] == "show" && slices.Contains(args, "FragmentPath") {
				home, _ := os.UserHomeDir()
				unit := filepath.Join(home, ".config", "systemd", "user", args[len(args)-1])
				if _, err := os.Stat(unit); err == nil {
					return []byte(unit + "\n"), nil
				}
				return nil, nil
			}
			// launchd knows a label while our plist for it is installed and
			// it has not been booted out since.
			if name == "launchctl" {
				label := args[len(args)-1]
				if strings.HasSuffix(label, ".plist") {
					label = strings.TrimSuffix(filepath.Base(label), ".plist")
				}
				label = label[strings.LastIndex(label, "/")+1:]
				switch args[0] {
				case "bootout":
					bootedOut[label] = true
				case "bootstrap":
					delete(bootedOut, label)
				case "print":
					home, _ := os.UserHomeDir()
					if _, err := os.Stat(filepath.Join(home, "Library", "LaunchAgents", label+".plist")); err != nil || bootedOut[label] {
						return []byte("Could not find service"), errors.New("exit status 113")
					}
					return launchdPrint(args), nil
				}
			}
			return nil, nil
		},
	}
}

func TestServiceLaunchdInstallStatusUninstall(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	out, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatalf("decode: %v\n%s", err, out)
	}
	if !st.Installed || !st.Loaded || st.Manager != "launchd" || !strings.HasPrefix(st.Name, "dev.agent-orchestrator.serve-") {
		t.Fatalf("install status = %#v", st)
	}
	data, err := os.ReadFile(st.File)
	if err != nil {
		t.Fatal(err)
	}
	exe, _ := filepath.Abs("/opt/ao/bin/ao") // a native path on every OS
	if !strings.Contains(string(data), "<string>"+xmlEscape(exe)+"</string>") {
		t.Fatalf("plist does not run this ao:\n%s", data)
	}
	last := calls[len(calls)-1]
	if last.name != "launchctl" || last.args[0] != "bootstrap" || last.args[2] != st.File {
		t.Fatalf("last call = %#v, want launchctl bootstrap of the plist", last)
	}

	out, _, err = executeCLI(t, deps, "service", "status")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "installed: true") || !strings.Contains(out, "loaded: true") || !strings.Contains(out, "daemon: stopped") {
		t.Fatalf("status output:\n%s", out)
	}

	calls = nil
	if _, _, err := executeCLI(t, deps, "service", "uninstall"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(st.File); !os.IsNotExist(err) {
		t.Fatalf("uninstall left %s (err %v)", st.File, err)
	}
	if len(calls) < 2 || calls[1].args[0] != "bootout" {
		t.Fatalf("uninstall calls = %#v, want a launchctl bootout", calls)
	}
	// A second uninstall is a no-op.
	if _, _, err := executeCLI(t, deps, "service", "uninstall"); err != nil {
		t.Fatal(err)
	}
}

func TestServiceSystemdInstallAndRollback(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	out, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, c := range calls {
		if c.name == "loginctl" || c.args[1] == "show" {
			continue // linger and servicePID lookups
		}
		got = append(got, c.name+" "+strings.Join(c.args, " "))
	}
	want := []string{"systemctl --user daemon-reload", "systemctl --user enable --no-reload " + st.Name + ".service", "systemctl --user restart " + st.Name + ".service"}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("systemctl calls:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "uninstall"); err != nil {
		t.Fatal(err)
	}

	// No user bus: nothing is left behind.
	calls = nil
	_, _, err = executeCLI(t, serviceTestDeps(&calls, map[string]bool{"systemctl --user daemon-reload": true}), "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "systemd user session") {
		t.Fatalf("err = %v, want a systemd user session hint", err)
	}
	if _, err := os.Stat(st.File); !os.IsNotExist(err) {
		t.Fatalf("failed install left %s", st.File)
	}
}

func TestServiceLeavesForeignFileAlone(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(spec.File), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(spec.File, []byte("<plist>mine</plist>"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, sub := range []string{"install", "uninstall"} {
		if _, _, err := executeCLI(t, deps, "service", sub, "--json"); err == nil || !strings.Contains(err.Error(), "not written by `ao service install`") {
			t.Fatalf("%s err = %v, want refusal", sub, err)
		}
	}
	if data, _ := os.ReadFile(spec.File); string(data) != "<plist>mine</plist>" {
		t.Fatalf("foreign file was changed: %s", data)
	}
	if len(calls) != 0 {
		t.Fatalf("service manager was called for a foreign file: %#v", calls)
	}
}

func TestServiceUnsupportedPlatform(t *testing.T) {
	setConfigEnv(t)
	old := serviceGOOS
	serviceGOOS = "freebsd"
	t.Cleanup(func() { serviceGOOS = old })
	for _, sub := range []string{"install", "status", "uninstall"} {
		_, _, err := executeCLI(t, Deps{}, "service", sub)
		if !errors.Is(err, errServiceUnsupported) || ExitCode(err) != 1 {
			t.Fatalf("%s: err = %v (exit %d), want errServiceUnsupported exit 1", sub, err, ExitCode(err))
		}
	}
}

// setServiceHome points os.UserHomeDir at a temp dir on every OS.
func setServiceHome(t *testing.T) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
}

func TestServiceInstallRejectsBadTimeout(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	_, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--timeout", "0s")
	if ExitCode(err) != 2 {
		t.Fatalf("exit = %d (err %v), want 2", ExitCode(err), err)
	}
	if len(calls) != 0 {
		t.Fatalf("service manager called for a bad flag: %#v", calls)
	}
	spec, err := (&commandContext{deps: serviceTestDeps(&calls, nil).withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(spec.File); !os.IsNotExist(err) {
		t.Fatalf("bad flag wrote %s", spec.File)
	}
}

func TestServiceSystemdRollbackDisablesFreshUnit(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	_, _, err := executeCLI(t, serviceTestDeps(&calls, map[string]bool{"systemctl --user restart": true}), "service", "install", "--no-wait")
	if err == nil {
		t.Fatal("install succeeded although restart failed")
	}
	last := calls[len(calls)-1]
	if last.args[1] != "disable" {
		t.Fatalf("last call = %#v, want the fresh unit disabled on rollback", last)
	}
}

func TestServiceSystemdUninstallKeepsUnitWhenStopFails(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	out, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	deps := serviceTestDeps(&calls, map[string]bool{"systemctl --user disable": true})
	deps.CommandOutput = answerFragmentPath(deps.CommandOutput, st.File)
	_, _, err = executeCLI(t, deps, "service", "uninstall")
	if err == nil || !strings.Contains(err.Error(), "stop the service") {
		t.Fatalf("err = %v, want a stop failure", err)
	}
	if _, err := os.Stat(st.File); err != nil {
		t.Fatalf("unit removed although the service could not be stopped: %v", err)
	}
}

func TestServiceSystemdRollbackKeepsUnitWhenDisableFails(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, map[string]bool{"systemctl --user restart": true, "systemctl --user disable": true})
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "kept for `ao service uninstall`") {
		t.Fatalf("err = %v, want the kept-unit rollback error", err)
	}
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(spec.File); err != nil {
		t.Fatalf("unit removed although its enablement could not be undone: %v", err)
	}
}

// launchctl bootout returns before the job is gone, and a bootstrap of the
// same label meanwhile fails; a reinstall must wait it out.
func TestServiceLaunchdReinstallWaitsForBootout(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })

	loaded, gonePrints, bootstrapFails := false, 0, 0
	var log []string
	now := time.Unix(1000, 0)
	deps := Deps{
		Executable:   func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive: func(int) bool { return false },
		Now:          func() time.Time { return now },
		Sleep:        func(d time.Duration) { now = now.Add(d) },
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			log = append(log, args[0])
			switch args[0] {
			case "print":
				if loaded {
					if gonePrints > 0 {
						gonePrints--
						if gonePrints == 0 {
							loaded = false
						}
					}
					return launchdPrint(args), nil
				}
				return []byte("Could not find service"), errors.New("exit status 113")
			case "bootout":
				gonePrints = 3 // still listed for a few polls
			case "bootstrap":
				if loaded || bootstrapFails > 0 {
					if bootstrapFails > 0 {
						bootstrapFails--
					}
					return []byte("Bootstrap failed: 5: Input/output error"), errors.New("exit status 5")
				}
				loaded = true
			}
			return nil, nil
		},
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	log = nil
	bootstrapFails = 1 // and the first bootstrap after teardown is refused once
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err != nil {
		t.Fatalf("reinstall failed: %v (calls %v)", err, log)
	}
	if !loaded {
		t.Fatalf("service not loaded after reinstall (calls %v)", log)
	}
}

func TestServiceInstallReportsExistingDaemon(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	srv := fakeServeDaemon(t, 4242)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	// The service's serve (pid 777) has attached and watches daemon 4242.
	if err := os.WriteFile(serveAttachMarker(cfg.runFile, 777), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.ProcessAlive = func(pid int) bool { return pid == 4242 }
	loaded := false
	deps.CommandOutput = func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch args[0] {
		case "print":
			if !loaded {
				return nil, errors.New("exit status 113")
			}
			return []byte("\tstate = running\n\tpid = 777\n"), nil
		case "bootstrap":
			loaded = true
		}
		return nil, nil
	}
	out, _, err := executeCLI(t, deps, "service", "install")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "a daemon was already running") {
		t.Fatalf("install did not say it watches the existing daemon:\n%s", out)
	}
}

// A reinstall replaces the service's own daemon; that is not an existing one.
func TestServiceReinstallDoesNotReportItsOwnDaemon(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	srv := fakeServeDaemon(t, 4242)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	// A first install, whose job runs daemon 4242 in process.
	first := serviceTestDeps(&calls, nil)
	first.ProcessAlive = func(pid int) bool { return pid == 4242 }
	if _, _, err := executeCLI(t, first, "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps := serviceTestDeps(&calls, nil)
	deps.ProcessAlive = func(pid int) bool { return pid == 4242 }
	deps.CommandOutput = func(_ context.Context, name string, args ...string) ([]byte, error) {
		if args[0] == "print" {
			return append(launchdPrint(args), "\tpid = 4242\n"...), nil // the old job runs daemon 4242 in process
		}
		return nil, nil
	}
	out, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	if st.ExistingDaemon {
		t.Fatal("reinstall reported the service's own daemon as an existing one")
	}
}

func TestServicePIDParsesManagers(t *testing.T) {
	out := map[string]string{"launchctl": "gui/501/x = {\n\tstate = running\n\tpid = 4321\n}", "systemctl": "987\n"}
	c := &commandContext{deps: Deps{CommandOutput: func(_ context.Context, name string, _ ...string) ([]byte, error) {
		return []byte(out[name]), nil
	}}.withDefaults()}
	if got := c.servicePID(context.Background(), serviceSpec{Manager: serviceManagerLaunchd, Name: "x"}); got != 4321 {
		t.Fatalf("launchd pid = %d", got)
	}
	if got := c.servicePID(context.Background(), serviceSpec{Manager: serviceManagerSystemd, Name: "x"}); got != 987 {
		t.Fatalf("systemd pid = %d", got)
	}
}

func systemdDeps(t *testing.T, outputs map[string]string, fails map[string]bool) Deps {
	t.Helper()
	now := time.Unix(1000, 0)
	return Deps{
		PIDMayBeHidden: func() bool { return false },
		Executable:     func() (string, error) { return "/opt/ao/bin/ao", nil },
		ProcessAlive:   func(int) bool { return false },
		Now:            func() time.Time { return now },
		Sleep:          func(d time.Duration) { now = now.Add(d) },
		CommandOutput: func(_ context.Context, name string, args ...string) ([]byte, error) {
			// Match "manager subcommand" (e.g. "loginctl show-user") or, for
			// systemctl, "systemctl --user verb".
			keys := []string{name + " " + args[0]}
			if len(args) > 1 {
				keys = append([]string{name + " " + args[0] + " " + args[1]}, keys...)
			}
			for _, key := range keys {
				if fails[key] {
					return nil, errors.New("exit status 3")
				}
				if out, ok := outputs[key]; ok {
					return []byte(out), nil
				}
			}
			// systemctl answers state queries on stdout.
			if name == "systemctl" && len(args) > 1 {
				switch args[1] {
				case "is-active":
					return []byte("active\n"), nil
				case "is-enabled":
					return []byte("enabled\n"), nil
				}
			}
			return nil, nil
		},
	}
}

func TestServiceSystemdReportsLinger(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })

	deps := systemdDeps(t, map[string]string{"loginctl show-user": "no\n"}, nil)
	out, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	if st.Linger == nil || *st.Linger || !strings.HasPrefix(st.LingerFix, "loginctl enable-linger ") {
		t.Fatalf("linger = %v, fix %q; want false with the enable-linger command", st.Linger, st.LingerFix)
	}
	text, _, err := executeCLI(t, deps, "service", "status")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(text, "linger: false") || !strings.Contains(text, st.LingerFix) {
		t.Fatalf("status does not report lingering:\n%s", text)
	}

	deps = systemdDeps(t, map[string]string{"loginctl show-user": "yes\n"}, nil)
	out, _, err = executeCLI(t, deps, "service", "status", "--json")
	if err != nil {
		t.Fatal(err)
	}
	st = serviceStatus{}
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	if st.Linger == nil || !*st.Linger || st.LingerFix != "" {
		t.Fatalf("linger = %v, fix %q; want true and no fix", st.Linger, st.LingerFix)
	}

	// No logind: lingering is left unreported rather than guessed.
	deps = systemdDeps(t, nil, map[string]bool{"loginctl show-user": true})
	out, _, err = executeCLI(t, deps, "service", "status", "--json")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, `"linger"`) {
		t.Fatalf("linger reported without loginctl:\n%s", out)
	}
}

// loaded follows is-active, so an enabled unit that failed or was stopped is
// not reported as running.
func TestServiceSystemdStatusSeparatesActiveFromEnabled(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	if _, _, err := executeCLI(t, systemdDeps(t, nil, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps := systemdDeps(t, map[string]string{"systemctl --user is-active": "inactive\n"}, nil)
	out, _, err := executeCLI(t, deps, "service", "status", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	if st.Loaded || st.Enabled == nil || !*st.Enabled {
		t.Fatalf("loaded=%t enabled=%v; want loaded false (not active), enabled true", st.Loaded, st.Enabled)
	}
}

func TestServiceSystemdStatusAsksToReinstallOldUnit(t *testing.T) {
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	for _, tc := range []struct {
		name, policy string
		oldUnit      bool
		want         bool
	}{
		{"old unit", "stop\n", true, true},
		{"old unit with a drop-in", "continue\n", true, false},
		{"systemd without the setting", "", true, false},
		{"current unit", "stop\n", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setConfigEnv(t)
			setServiceHome(t)
			t.Setenv("XDG_CONFIG_HOME", "")
			deps := systemdDeps(t, nil, nil)
			inner := deps.CommandOutput
			deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
				if slices.Contains(args, "OOMPolicy") {
					return []byte(tc.policy), nil
				}
				return inner(ctx, name, args...)
			}
			if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err != nil {
				t.Fatal(err)
			}
			spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
			unit, err := os.ReadFile(spec.File)
			if err != nil {
				t.Fatal(err)
			}
			if tc.oldUnit {
				unit = []byte(strings.Replace(string(unit), "OOMPolicy=continue\n", "", 1))
				if err := os.WriteFile(spec.File, unit, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			out, _, err := executeCLI(t, deps, "service", "status")
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Contains(out, "run `ao service install` again"); got != tc.want {
				t.Fatalf("reinstall note = %t, want %t:\n%s", got, tc.want, out)
			}
			if after, _ := os.ReadFile(spec.File); string(after) != string(unit) {
				t.Fatalf("status rewrote the unit:\n%s", after)
			}
		})
	}
}

// writeSelfHostedService installs what scripts/setup-self-hosted.sh would: its
// LaunchAgent and a runner that exports dataDir when it is set.
func writeSelfHostedService(t *testing.T, agents, dataDir string) string {
	t.Helper()
	word := ""
	if dataDir != "" {
		word = shellQuote(dataDir) // a literal shell word, as printf %q would make
	}
	return writeSelfHostedServiceWord(t, agents, word)
}

// writeSelfHostedServiceWord writes the runner's AO_DATA_DIR word exactly as
// given, for a caller that already has printf %q output.
func writeSelfHostedServiceWord(t *testing.T, agents, dataDirWord string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the self-hosted setup script is bash-only; Windows is not a self-hosted host")
	}
	// The setup script may live under a home or install dir with a space.
	dir := filepath.Join(t.TempDir(), "My Host")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	runner := filepath.Join(dir, "run-daemon.sh")
	body := "#!/usr/bin/env bash\nexport PATH=/usr/bin\n"
	if dataDirWord != "" {
		body += "export AO_DATA_DIR=" + dataDirWord + "\n"
	}
	if err := os.WriteFile(runner, []byte(body+"exec /x/ao daemon\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(agents, 0o700); err != nil {
		t.Fatal(err)
	}
	plist := filepath.Join(agents, "dev.aoagents.self-hosted.plist")
	if err := os.WriteFile(plist, []byte("<plist><dict><key>ProgramArguments</key><array><string>"+xmlEscape(runner)+"</string></array></dict></plist>"), 0o600); err != nil {
		t.Fatal(err)
	}
	return plist
}

func TestServiceInstallRefusesSelfHostedServiceOnSameDataDir(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	plist := writeSelfHostedService(t, filepath.Dir(spec.File), cfg.dataDir)
	_, _, err = executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "self-hosted host service") || !strings.Contains(err.Error(), "launchctl bootout") {
		t.Fatalf("err = %v, want a refusal naming the self-hosted service and how to remove it", err)
	}
	if len(calls) != 0 {
		t.Fatalf("service manager called despite the conflict: %#v", calls)
	}
	if _, err := os.Stat(spec.File); !os.IsNotExist(err) {
		t.Fatalf("refused install wrote %s", spec.File)
	}
	if data, _ := os.ReadFile(plist); !strings.Contains(string(data), "run-daemon.sh") {
		t.Fatal("the self-hosted service file was changed")
	}
	out, _, err := executeCLI(t, deps, "service", "status", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var status serviceStatus
	if err := json.Unmarshal([]byte(out), &status); err != nil {
		t.Fatal(err)
	}
	if status.SelfHostedService != plist {
		t.Fatalf("selfHostedService = %q, want %q", status.SelfHostedService, plist)
	}
}

func TestServiceInstallAllowsSelfHostedServiceOnOtherDataDir(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	other := t.TempDir()
	writeSelfHostedService(t, filepath.Dir(spec.File), other)
	if _, got, _ := selfHostedService(spec); got != other {
		t.Fatalf("runner data dir = %q, want %q read from the runner", got, other)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err != nil {
		t.Fatalf("install refused although the self-hosted service uses another data dir: %v", err)
	}
}

// Install checks the run file's daemon serves this data dir before it writes
// anything: the service's serve would refuse it.
func TestServiceInstallRefusesDaemonOfAnotherDataDir(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	srv := fakeServeDaemonIn(t, 4242, t.TempDir())
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.ProcessAlive = func(pid int) bool { return pid == 4242 }
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "serves data dir") {
		t.Fatalf("err = %v, want a data-dir conflict before install", err)
	}
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if _, err := os.Stat(spec.File); !os.IsNotExist(err) {
		t.Fatalf("install wrote %s despite the conflict", spec.File)
	}
}

// A failed reinstall puts the earlier definition back and starts it again.
func TestServiceLaunchdReinstallRestoresPreviousOnFailure(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--port", "4100"); err != nil {
		t.Fatal(err)
	}
	deps := serviceTestDeps(&calls, nil)
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	previous, err := os.ReadFile(spec.File)
	if err != nil {
		t.Fatal(err)
	}
	bootstraps := 0
	fake := deps.CommandOutput
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if args[0] == "bootstrap" {
			bootstraps++
			if bootstraps <= 4 { // every attempt for the new definition
				return []byte("Bootstrap failed: 5: Input/output error"), errors.New("exit status 5")
			}
		}
		return fake(ctx, name, args...)
	}
	_, _, err = executeCLI(t, deps, "service", "install", "--no-wait", "--port", "4200")
	if err == nil || !strings.Contains(err.Error(), "Bootstrap failed") {
		t.Fatalf("err = %v, want the bootstrap failure", err)
	}
	now, _ := os.ReadFile(spec.File)
	if string(now) != string(previous) {
		t.Fatalf("previous definition not restored:\n%s", now)
	}
	if bootstraps != 5 {
		t.Fatalf("bootstraps = %d, want 4 refused + 1 restoring the previous job", bootstraps)
	}
}

// Uninstall keeps the plist when launchd cannot say whether the job is loaded.
func TestServiceLaunchdUninstallKeepsPlistWhenStateUnknown(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps := serviceTestDeps(&calls, map[string]bool{"launchctl print": true})
	_, _, err := executeCLI(t, deps, "service", "uninstall")
	if err == nil || !strings.Contains(err.Error(), "before removing") {
		t.Fatalf("err = %v, want uninstall to stop on an unknown launchd state", err)
	}
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if _, err := os.Stat(spec.File); err != nil {
		t.Fatalf("plist removed although the job may still be loaded: %v", err)
	}
	// A job launchd confirms it does not know is removed as before.
	gone := serviceTestDeps(&calls, nil)
	gone.CommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if args[0] == "print" {
			return []byte("Could not find service"), errors.New("exit status 113")
		}
		return nil, nil
	}
	if _, _, err := executeCLI(t, gone, "service", "uninstall"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(spec.File); !os.IsNotExist(err) {
		t.Fatalf("plist kept after a confirmed absence: %v", err)
	}
}

// Install reports success only while the attached serve is still running.
func TestServiceInstallFailsWhenAttachedServeExits(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	srv := fakeServeDaemon(t, 4242)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	marker := serveAttachMarker(cfg.runFile, 777)
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	loaded := false
	deps.ProcessAlive = func(pid int) bool {
		if loaded { // the first readiness poll after bootstrap: the serve exits meanwhile
			_ = os.Remove(marker)
		}
		return pid == 4242
	}
	deps.CommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch args[0] {
		case "print":
			if !loaded {
				return nil, errors.New("exit status 113")
			}
			if _, statErr := os.Stat(marker); os.IsNotExist(statErr) {
				return []byte("\tstate = not running\n"), nil // the serve exited
			}
			return []byte("\tpid = 777\n"), nil
		case "bootstrap":
			loaded = true
		}
		return nil, nil
	}
	_, _, err := executeCLI(t, deps, "service", "install")
	if err == nil || !strings.Contains(err.Error(), "exited after starting") {
		t.Fatalf("err = %v, want install to fail when its serve is gone", err)
	}
}

func TestShellUnquoteDecodesPrintfQ(t *testing.T) {
	for in, want := range map[string]string{
		`/srv/ao/data`:        "/srv/ao/data",
		`/srv/ao\$state`:      "/srv/ao$state",
		`/opt/AO\ Host/data`:  "/opt/AO Host/data",
		`'/opt/AO Host/data'`: "/opt/AO Host/data",
		`"/srv/ao\$x \"q\""`:  `/srv/ao$x "q"`,
		`$'/srv/a\nb'`:        "/srv/a\nb",
		`/srv/it\'s`:          "/srv/it's",
		`$'/srv/caf\303\251'`: "/srv/café",
		`/srv/ao\ `:           "/srv/ao ",
		`$'/srv/\x41é\t'`:     "/srv/Aé\t",
	} {
		if got := shellUnquote(in); got != want {
			t.Errorf("shellUnquote(%q) = %q, want %q", in, got, want)
		}
	}
}

// The setup script writes the data dir with bash printf %q, so a dir with $
// or a space is stored escaped; the conflict check must still see it.
func TestServiceInstallRefusesSelfHostedWithShellQuotedDataDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs bash")
	}
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not found")
	}
	setConfigEnv(t)
	dataDir := filepath.Join(t.TempDir(), "ao $state x", "data")
	t.Setenv("AO_DATA_DIR", dataDir)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	quoted, err := exec.Command(bash, "-c", `printf %q "$1"`, "_", dataDir).Output()
	if err != nil {
		t.Fatal(err)
	}
	if string(quoted) == dataDir {
		t.Fatalf("test needs a path printf %%q escapes, got %q", quoted)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	writeSelfHostedServiceWord(t, filepath.Dir(spec.File), string(quoted))
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil || !strings.Contains(err.Error(), "self-hosted host service") {
		t.Fatalf("err = %v, want the conflict seen through %%q quoting (%s)", err, quoted)
	}
}

// Under LC_ALL=C, printf %q writes non-ASCII bytes as octal escapes; the
// decoded value must be the original directory name.
func TestShellUnquoteRoundTripsBashNonASCII(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs bash")
	}
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not found")
	}
	for _, dir := range []string{"/srv/café data", "/srv/ao $state", "/srv/日本", "/srv/tab\there", "/srv/new\nline"} {
		cmd := exec.Command(bash, "-c", `printf %q "$1"`, "_", dir)
		cmd.Env = append(os.Environ(), "LC_ALL=C")
		quoted, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		if got := shellUnquote(string(quoted)); got != dir {
			t.Errorf("printf %%q %q = %s, decoded %q", dir, quoted, got)
		}
	}
}

// A booting daemon (healthz answers, readyz not yet) for another data dir is
// refused before install writes anything.
func TestServiceInstallRefusesBootingDaemonOfAnotherDataDir(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	t.Setenv("AO_DATA_DIR", t.TempDir()) // the daemon below reports this one
	srv := fakeBootingDaemon(t, 4242)
	t.Setenv("AO_DATA_DIR", cfg.dataDir)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.ProcessAlive = func(pid int) bool { return pid == 4242 }
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "serves data dir") {
		t.Fatalf("err = %v, want a data-dir conflict for the booting daemon", err)
	}
}

func TestWriteFileAtomic(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "x.plist")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(path, []byte("new")); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "new" {
		t.Fatalf("content = %q", got)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("left temp files behind: %v", entries)
	}
	if runtime.GOOS == "windows" {
		return
	}
	// A write that cannot happen leaves the old definition intact.
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	if probe, err := os.Create(filepath.Join(dir, "probe")); err == nil {
		_ = probe.Close()
		t.Skip("directory still writable (running as root?)")
	}
	if err := writeFileAtomic(path, []byte("broken")); err == nil {
		t.Fatal("writeFileAtomic succeeded in a directory it cannot create files in; it must not overwrite in place")
	}
	if got, _ := os.ReadFile(path); string(got) != "new" {
		t.Fatalf("failed write damaged the file: %q", got)
	}
}

// systemd expands $ in ExecStart, so an ao path with one is refused up front.
func TestServiceSystemdRefusesDollarInBinaryPath(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.Executable = func() (string, error) { return "/opt/AO$dev/ao", nil }
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "contains a $") {
		t.Fatalf("err = %v, want a refusal for $ in the binary path", err)
	}
	if len(calls) != 0 {
		t.Fatalf("service manager called: %#v", calls)
	}
}

// A failed reinstall of a unit that was disabled undoes the enable it did,
// without stopping a unit that was running.
func TestServiceSystemdRollbackRestoresDisabledState(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	if _, _, err := executeCLI(t, systemdDeps(t, nil, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	// The old unit runs but is disabled. Restarting the replacement stops
	// the unit and fails; the compensating restart of the old one works.
	running, enabled, restarts := true, false, 0
	var got []string
	deps := systemdDeps(t, nil, nil)
	deps.CommandOutput = func(_ context.Context, name string, args ...string) ([]byte, error) {
		got = append(got, name+" "+strings.Join(args, " "))
		if name != "systemctl" || len(args) < 2 {
			return nil, nil
		}
		switch args[1] {
		case "is-active":
			if running {
				return []byte("active\n"), nil
			}
			return []byte("inactive\n"), errors.New("exit status 3")
		case "is-enabled":
			if enabled {
				return []byte("enabled\n"), nil
			}
			return []byte("disabled\n"), errors.New("exit status 1")
		case "enable":
			enabled = true
		case "disable":
			enabled = false
			if strings.Contains(strings.Join(args, " "), "--now") {
				running = false
			}
		case "restart":
			restarts++
			if restarts == 1 {
				running = false
				return []byte("Job failed"), errors.New("exit status 1")
			}
			running = true
		}
		return nil, nil
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil {
		t.Fatal("reinstall succeeded although restart failed")
	}
	if !running || enabled || restarts != 2 {
		t.Fatalf("after rollback: running=%t enabled=%t restarts=%d (calls %v); want the old unit running, disabled, restarted once more", running, enabled, restarts, got)
	}
}

// Install never boots out a label that is loaded from some other file.
func TestServiceLaunchdRefusesForeignLoadedLabel(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.CommandOutput = func(_ context.Context, name string, args ...string) ([]byte, error) {
		calls = append(calls, serviceCall{name, args})
		return nil, nil // every label is loaded, from somewhere else
	}
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "already loaded, but not from") {
		t.Fatalf("err = %v, want a refusal for a foreign loaded label", err)
	}
	for _, c := range calls {
		if c.args[0] == "bootout" || c.args[0] == "bootstrap" {
			t.Fatalf("install touched the foreign job: %#v", c)
		}
	}
}

func TestServiceLaunchdLeavesJobFromAnotherPlistAlone(t *testing.T) {
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	foreign := filepath.Join(t.TempDir(), "other home", "Library", "LaunchAgents", "x.plist")
	for _, tc := range []struct{ name, print, want string }{
		{"another plist", "x = {\n\tpath = " + foreign + "\n}\n", foreign},
		{"no path", "x = {\n\tstate = running\n\tnested = {\n\t\tpath = " + foreign + "\n\t}\n}\n", "does not say which file"},
		{"not a file", "x = {\n\tpath = (submitted by launchctl.1)\n}\n", "does not say which file"},
	} {
		for _, command := range [][]string{{"service", "install", "--no-wait", "--port", "4200"}, {"service", "uninstall"}} {
			t.Run(tc.name+" "+command[1], func(t *testing.T) {
				setConfigEnv(t)
				setServiceHome(t)
				var calls []serviceCall
				deps := serviceTestDeps(&calls, nil)
				if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err != nil {
					t.Fatal(err)
				}
				spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
				before, err := os.ReadFile(spec.File)
				if err != nil {
					t.Fatal(err)
				}
				deps.CommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
					if args[0] != "print" {
						t.Errorf("changed the other job: launchctl %v", args)
					}
					return []byte(tc.print), nil
				}
				_, _, err = executeCLI(t, deps, command...)
				if err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "leaving both alone") {
					t.Fatalf("err = %v, want a refusal naming %q", err, tc.want)
				}
				if after, err := os.ReadFile(spec.File); err != nil || string(after) != string(before) {
					t.Fatalf("plist changed (err %v):\n%s", err, after)
				}
			})
		}
	}
}

func TestServiceLaunchdStatusReportsDisabledJob(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	list := func(lines ...string) string {
		return "\n\tdisabled services = {\n\t\t\"" + spec.Name + "-other\" => disabled\n" + strings.Join(lines, "") + "\t}\n"
	}
	line := func(value string) string { return "\t\t\"" + spec.Name + "\" => " + value + "\n" }
	yes, no := true, false
	inner := deps.CommandOutput
	for _, tc := range []struct {
		name, out string
		err       error
		want      *bool
	}{
		{"disabled", list(line("disabled")), nil, &no},
		{"enabled", list(line("enabled")), nil, &yes},
		{"disabled on older macOS", list(line("true")), nil, &no},
		{"enabled on older macOS", list(line("false")), nil, &yes},
		{"only a longer label is disabled", list(), nil, &yes},
		{"unfamiliar value", list(line("maybe")), nil, nil},
		{"unfamiliar output", "nothing to see", nil, nil},
		{"cut off", "\tdisabled services = {\n", nil, nil},
		{"query failed", "", errors.New("exit status 1"), nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
				if args[0] == "print-disabled" {
					return []byte(tc.out), tc.err
				}
				return inner(ctx, name, args...)
			}
			out, _, err := executeCLI(t, deps, "service", "status", "--json")
			if err != nil {
				t.Fatal(err)
			}
			var st serviceStatus
			if err := json.Unmarshal([]byte(out), &st); err != nil {
				t.Fatal(err)
			}
			if !st.Loaded || (st.Enabled == nil) != (tc.want == nil) || (tc.want != nil && *st.Enabled != *tc.want) {
				t.Fatalf("status = %s", out)
			}
		})
	}
}

// The setup script writes its unit under ~/.config/systemd/user even when
// XDG_CONFIG_HOME points elsewhere; the conflict check must still find it.
func TestServiceSystemdFindsSelfHostedUnitOutsideXDG(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the self-hosted setup script is bash-only; Windows is not a self-hosted host")
	}
	cfg := setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	home, _ := os.UserHomeDir()
	runner := filepath.Join(t.TempDir(), "run-daemon.sh")
	if err := os.WriteFile(runner, []byte("#!/usr/bin/env bash\nexport AO_DATA_DIR="+shellQuote(cfg.dataDir)+"\nexec /x/ao daemon\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	unitDir := filepath.Join(home, ".config", "systemd", "user")
	if err := os.MkdirAll(unitDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unitDir, "ao-self-hosted.service"), []byte("[Service]\nExecStart=\""+runner+"\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, err := executeCLI(t, systemdDeps(t, nil, nil), "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "self-hosted host service") {
		t.Fatalf("err = %v, want the script's unit found under ~/.config", err)
	}
}

// Install reports failure when the daemon is no longer ready at the end.
func TestServiceInstallFailsWhenDaemonNotReadyAtEnd(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	srv := fakeServeDaemon(t, 4242)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(serveAttachMarker(cfg.runFile, 777), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	loaded, afterBootstrap := false, 0
	deps.ProcessAlive = func(pid int) bool {
		if loaded {
			afterBootstrap++
			if afterBootstrap >= 2 { // the desktop daemon exits after readiness
				_ = runfile.Remove(cfg.runFile)
				return false
			}
		}
		return pid == 4242
	}
	deps.CommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch args[0] {
		case "print":
			if !loaded {
				return []byte("Could not find service"), errors.New("exit status 113")
			}
			return []byte("\tpid = 777\n"), nil
		case "bootstrap":
			loaded = true
		}
		return nil, nil
	}
	_, _, err := executeCLI(t, deps, "service", "install")
	if err == nil || !strings.Contains(err.Error(), "service installed, but the daemon is") {
		t.Fatalf("err = %v, want install to report the daemon is no longer ready", err)
	}
}

// Uninstall returns only once launchd has removed the job, so an install
// right after does not see the label as loaded from somewhere else.
func TestServiceLaunchdUninstallWaitsForJobToGo(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps := serviceTestDeps(&calls, nil)
	inner := deps.CommandOutput
	lingering, confirmedGone := 0, false
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if args[0] == "bootout" {
			lingering = 3 // launchd still lists the job for a few polls
		}
		if args[0] == "print" && lingering > 0 {
			lingering--
			return nil, nil
		}
		out, err := inner(ctx, name, args...)
		if args[0] == "print" && err != nil && strings.Contains(string(out), "Could not find service") {
			confirmedGone = true
		}
		return out, err
	}
	if _, _, err := executeCLI(t, deps, "service", "uninstall"); err != nil {
		t.Fatal(err)
	}
	if lingering != 0 || !confirmedGone {
		t.Fatalf("uninstall returned before launchd confirmed the job absent (lingering=%d, confirmed=%t)", lingering, confirmedGone)
	}
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatalf("install right after uninstall failed: %v", err)
	}
}

// The default data dir and run file, however they are spelled, name the main
// service; symlinked spellings of one path name one service.
func TestServiceNameForDefaultAndSymlinkedPaths(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	home, _ := os.UserHomeDir()
	var calls []serviceCall
	c := &commandContext{deps: serviceTestDeps(&calls, nil).withDefaults()}
	t.Setenv("AO_DATA_DIR", filepath.Join(home, ".ao", "data"))
	t.Setenv("AO_RUN_FILE", filepath.Join(home, ".ao", "running.json"))
	spec, err := c.currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	if spec.Name != serviceLaunchdLabel {
		t.Fatalf("default paths gave %q, want the main %q", spec.Name, serviceLaunchdLabel)
	}
	// The explicit override stays: AO_DATA_DIR also moves the state dir.
	if spec.Env["AO_DATA_DIR"] != canonicalPath(filepath.Join(home, ".ao", "data")) {
		t.Fatalf("explicit default AO_DATA_DIR dropped from the unit: %v", spec.Env)
	}
	if runtime.GOOS == "windows" {
		return
	}
	target := filepath.Join(t.TempDir(), "state")
	if err := os.MkdirAll(target, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_RUN_FILE", "")
	t.Setenv("AO_DATA_DIR", target)
	a, _ := c.currentServiceSpec(0)
	t.Setenv("AO_DATA_DIR", link)
	b, _ := c.currentServiceSpec(0)
	if a.Name != b.Name || a.Name == serviceLaunchdLabel {
		t.Fatalf("one data dir via a symlink gave %q and %q", a.Name, b.Name)
	}
}

// Install refuses a daemon that does not report its data dir, as serve does.
func TestServiceInstallRefusesDaemonWithUnknownDataDir(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	srv := fakeServeDaemonIn(t, 4242, "")
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.ProcessAlive = func(pid int) bool { return pid == 4242 }
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "does not report its data dir") {
		t.Fatalf("err = %v, want the same refusal as ao serve", err)
	}
}

// A reinstall whose earlier unit state cannot be read stops before replacing
// anything, instead of restoring a guessed state later.
func TestServiceSystemdReinstallStopsOnUnknownState(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	if _, _, err := executeCLI(t, systemdDeps(t, nil, nil), "service", "install", "--no-wait", "--port", "4100"); err != nil {
		t.Fatal(err)
	}
	spec, _ := (&commandContext{deps: systemdDeps(t, nil, nil).withDefaults()}).currentServiceSpec(4100)
	before, _ := os.ReadFile(spec.File)
	deps := systemdDeps(t, map[string]string{"systemctl --user is-enabled": "Failed to connect to bus\n"}, nil)
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--port", "4200")
	if err == nil || !strings.Contains(err.Error(), "cannot tell the state") {
		t.Fatalf("err = %v, want the reinstall stopped on an unknown state", err)
	}
	if after, _ := os.ReadFile(spec.File); string(after) != string(before) {
		t.Fatal("the unit was replaced although its earlier state was unknown")
	}
}

// plistlib XML-escapes the runner path (& as &amp;), and bash can end the
// data dir with an escaped space; both must still be read exactly.
func TestServiceSelfHostedRunnerWithXMLEscapesAndTrailingSpace(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the self-hosted setup script is bash-only; Windows is not a self-hosted host")
	}
	setConfigEnv(t)
	dataDir := filepath.Join(t.TempDir(), "ao ")
	t.Setenv("AO_DATA_DIR", dataDir)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "AO & Host")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	runner := filepath.Join(dir, "run-daemon.sh")
	escapedDir := strings.ReplaceAll(dataDir, " ", `\ `)
	if err := os.WriteFile(runner, []byte("#!/usr/bin/env bash\nexport AO_DATA_DIR="+escapedDir+"\nexec /x/ao daemon\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	agents := filepath.Dir(spec.File)
	if err := os.MkdirAll(agents, 0o700); err != nil {
		t.Fatal(err)
	}
	plist := filepath.Join(agents, "dev.aoagents.self-hosted.plist")
	if err := os.WriteFile(plist, []byte("<plist><dict><key>ProgramArguments</key><array><string>"+xmlEscape(runner)+"</string></array></dict></plist>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, got, _ := selfHostedService(spec); got != dataDir {
		t.Fatalf("runner data dir = %q, want %q", got, dataDir)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil || !strings.Contains(err.Error(), "self-hosted host service") {
		t.Fatalf("err = %v, want the conflict found", err)
	}
}

// A missing data dir below a symlinked ancestor names the same service
// before and after the daemon creates it.
func TestCanonicalPathResolvesNearestExistingAncestor(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs symlinks")
	}
	target := t.TempDir()
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(link, "a", "b", "data")
	before := canonicalPath(missing)
	if err := os.MkdirAll(missing, 0o700); err != nil {
		t.Fatal(err)
	}
	if after := canonicalPath(missing); before != after {
		t.Fatalf("canonicalPath changed once the dir existed: %q then %q", before, after)
	}
	if want, _ := filepath.EvalSymlinks(missing); before != want {
		t.Fatalf("canonicalPath = %q, want %q", before, want)
	}
}

// A failed enable may already have created its link, so a fresh-install
// rollback disables before it removes the unit.
func TestServiceSystemdRollbackDisablesAfterFailedEnable(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	deps := systemdDeps(t, nil, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	link := false
	inner := deps.CommandOutput
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 {
			switch args[1] {
			case "enable":
				link = true // the link is made, then the implicit reload fails
				return []byte("Failed to reload"), errors.New("exit status 1")
			case "disable":
				if _, err := os.Stat(spec.File); err != nil {
					t.Errorf("rollback disabled after removing the unit file: %v", err)
				}
				link = false
				return nil, nil
			}
		}
		return inner(ctx, name, args...)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil {
		t.Fatal("install succeeded although enable failed")
	}
	if link {
		t.Fatal("rollback left the enablement link")
	}
	if _, err := os.Stat(spec.File); !os.IsNotExist(err) {
		t.Fatalf("rollback left the unit file: %v", err)
	}
}

func TestShellQuoteIsLiteral(t *testing.T) {
	if got := shellQuote(`/x/$HOME/it's`); got != `'/x/$HOME/it'\''s'` {
		t.Fatalf("shellQuote = %s", got)
	}
}

// A failed fresh install removes only the file it wrote: a concurrent
// install that replaced it keeps its unit.
func TestServiceRollbackKeepsUnitReplacedConcurrently(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	deps := systemdDeps(t, nil, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	other := "# " + serviceMarker + "\n# written by a concurrent install\n"
	inner := deps.CommandOutput
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 && args[1] == "daemon-reload" {
			// Another install replaces the unit, then this one's reload fails.
			_ = os.WriteFile(spec.File, []byte(other), 0o600)
			return []byte("Failed to connect to bus"), errors.New("exit status 1")
		}
		return inner(ctx, name, args...)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil {
		t.Fatal("install succeeded although daemon-reload failed")
	}
	if got, err := os.ReadFile(spec.File); err != nil || string(got) != other {
		t.Fatalf("the concurrent install's unit was removed or changed (err %v): %q", err, got)
	}
}

// A manager query that fails is reported as an error, not as "not loaded".
func TestServiceStatusReportsUnknownState(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	if _, _, err := executeCLI(t, systemdDeps(t, nil, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps := systemdDeps(t, map[string]string{"systemctl --user is-active": "Failed to connect to bus\n"}, nil)
	if _, _, err := executeCLI(t, deps, "service", "status", "--json"); err == nil || !strings.Contains(err.Error(), "cannot tell whether") {
		t.Fatalf("err = %v, want an unknown-state error", err)
	}
}

// A dangling symlink at the service path is someone else's entry.
func TestServiceInstallRefusesDanglingSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs symlinks")
	}
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err := os.MkdirAll(filepath.Dir(spec.File), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(t.TempDir(), "unmounted", "x.plist"), spec.File); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil || !strings.Contains(err.Error(), "not written by `ao service install`") {
		t.Fatalf("err = %v, want the dangling symlink left alone", err)
	}
	if fi, err := os.Lstat(spec.File); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("the symlink was replaced: %v", err)
	}
}

// A unit of the same name that systemd resolves elsewhere is not taken over.
func TestServiceSystemdRefusesUnitElsewhere(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	deps := systemdDeps(t, map[string]string{"systemctl --user show": "/etc/systemd/user/agent-orchestrator-serve.service\n"}, nil)
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "already exists at /etc/systemd/user/") {
		t.Fatalf("err = %v, want a refusal for the unit elsewhere", err)
	}
}

// A self-hosted definition or runner that exists but cannot be read is not
// "no conflict".
func TestServiceSelfHostedDiscoveryErrorsPropagate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the self-hosted setup script is bash-only; Windows is not a self-hosted host")
	}
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	plist := writeSelfHostedService(t, filepath.Dir(spec.File), t.TempDir())

	// The runner is gone: the default data dir must not be assumed.
	data, _ := os.ReadFile(plist)
	if err := os.WriteFile(plist, []byte(strings.Replace(string(data), "run-daemon.sh", "gone/run-daemon.sh", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil || !strings.Contains(err.Error(), "runner") {
		t.Fatalf("err = %v, want the unreadable runner reported", err)
	}
	// The definition itself cannot be read.
	if err := os.Chmod(plist, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(plist, 0o600) })
	if _, err := os.ReadFile(plist); err == nil {
		t.Skip("file still readable (running as root?)")
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil || !strings.Contains(err.Error(), "read self-hosted host service") {
		t.Fatalf("err = %v, want the unreadable definition reported", err)
	}
}

// A failed fresh install whose restart systemd may have accepted stops the
// unit before it removes the definition.
func TestServiceSystemdRollbackStopsBeforeRemoving(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	deps := systemdDeps(t, nil, map[string]bool{"systemctl --user restart": true})
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	stopped := false
	inner := deps.CommandOutput
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 && args[1] == "stop" {
			if _, err := os.Stat(spec.File); err != nil {
				t.Errorf("unit file removed before the stop: %v", err)
			}
			stopped = true
		}
		return inner(ctx, name, args...)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil {
		t.Fatal("install succeeded although restart failed")
	}
	if !stopped {
		t.Fatal("rollback did not stop the unit")
	}
	if _, err := os.Stat(spec.File); !os.IsNotExist(err) {
		t.Fatalf("unit file left after rollback: %v", err)
	}
}

// Uninstall honours cancellation while it waits for launchd, keeping the
// plist for a retry.
func TestServiceLaunchdUninstallHonoursCancellation(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps := serviceTestDeps(&calls, nil)
	ctx, cancel := context.WithCancel(context.Background())
	deps.CommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if args[0] == "bootout" {
			cancel() // the user interrupts right after the bootout
		}
		return launchdPrint(args), nil // launchd keeps listing the job
	}
	c := &commandContext{deps: deps.withDefaults()}
	_, err := c.serviceUninstall(ctx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the cancellation", err)
	}
	spec, _ := c.currentServiceSpec(0)
	if _, err := os.Stat(spec.File); err != nil {
		t.Fatalf("plist removed although uninstall was interrupted: %v", err)
	}
}

// With AO_RUN_FILE behind a symlink, install looks for the serve's marker
// beside the canonical run file, where the service's serve writes it.
func TestServiceInstallFindsMarkerBesideCanonicalRunFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs symlinks")
	}
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	// The run file itself is a symlink into another directory.
	realDir := t.TempDir()
	link := filepath.Join(t.TempDir(), "running.json")
	if err := os.Symlink(filepath.Join(realDir, "running.json"), link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_RUN_FILE", link)
	srv := fakeServeDaemon(t, 4242)
	if err := runfile.Write(filepath.Join(realDir, "running.json"), runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	canonical, _ := filepath.EvalSymlinks(realDir)
	if err := os.WriteFile(serveAttachMarker(filepath.Join(canonical, "running.json"), 777), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.ProcessAlive = func(pid int) bool { return pid == 4242 }
	loaded := false
	deps.CommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch args[0] {
		case "print":
			if !loaded {
				return []byte("Could not find service"), errors.New("exit status 113")
			}
			return []byte("\tpid = 777\n"), nil
		case "bootstrap":
			loaded = true
		}
		return nil, nil
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--timeout", "5s"); err != nil {
		t.Fatalf("install did not find the marker beside the canonical run file: %v", err)
	}
}

// A failed unit-identity query stops install before it writes anything.
func TestServiceSystemdStopsWhenUnitQueryFails(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	deps := systemdDeps(t, nil, map[string]bool{"systemctl --user show": true})
	spec, _ := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait"); err == nil || !strings.Contains(err.Error(), "check for an existing") {
		t.Fatalf("err = %v, want the failed query reported", err)
	}
	if _, err := os.Stat(spec.File); !os.IsNotExist(err) {
		t.Fatalf("install wrote %s although it could not check the name", spec.File)
	}
}

// answerFragmentPath makes a fake systemd user manager resolve every unit
// name to frag.
func answerFragmentPath(inner func(context.Context, string, ...string) ([]byte, error), frag string) func(context.Context, string, ...string) ([]byte, error) {
	return func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 && args[1] == "show" && slices.Contains(args, "FragmentPath") {
			return []byte(frag + "\n"), nil
		}
		return inner(ctx, name, args...)
	}
}

func systemctlVerbs(calls []serviceCall) []string {
	var verbs []string
	for _, c := range calls {
		if c.name == "systemctl" && len(c.args) > 1 {
			verbs = append(verbs, c.args[1])
		}
	}
	return verbs
}

// Our own unit file existing does not prove the user manager loads it: it
// may read another XDG_CONFIG_HOME. Reinstall and uninstall then leave the
// unit the manager resolves alone, since both change it by name.
func TestServiceSystemdOwnFileButManagerResolvesElsewhere(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	out, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	const elsewhere = "/etc/systemd/user/other.service"
	for _, cmd := range []string{"install", "uninstall"} {
		calls = nil
		deps := serviceTestDeps(&calls, nil)
		deps.CommandOutput = answerFragmentPath(deps.CommandOutput, elsewhere)
		args := []string{"service", cmd}
		if cmd == "install" {
			args = append(args, "--no-wait")
		}
		_, _, err := executeCLI(t, deps, args...)
		if err == nil || !strings.Contains(err.Error(), "already exists at "+elsewhere) {
			t.Fatalf("%s: err = %v, want a refusal naming the other unit", cmd, err)
		}
		for _, verb := range systemctlVerbs(calls) {
			if verb != "show" {
				t.Fatalf("%s ran systemctl %s on a unit that is not ours (calls %v)", cmd, verb, systemctlVerbs(calls))
			}
		}
		if _, err := os.Stat(st.File); err != nil {
			t.Fatalf("%s removed our unit file although nothing was stopped: %v", cmd, err)
		}
	}
}

// When the user manager knows no unit of that name, uninstall still removes
// our file, without stopping anything by that name.
func TestServiceSystemdUninstallWithNoUnitLoadedRemovesTheFile(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	out, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	calls = nil
	deps := serviceTestDeps(&calls, nil)
	deps.CommandOutput = answerFragmentPath(deps.CommandOutput, "")
	if _, _, err := executeCLI(t, deps, "service", "uninstall"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(st.File); !os.IsNotExist(err) {
		t.Fatalf("unit file kept: %v", err)
	}
	if verbs := strings.Join(systemctlVerbs(calls), " "); strings.Contains(verbs, "disable") {
		t.Fatalf("systemctl %s: nothing should be disabled", verbs)
	}

	// The manager query failing keeps the file, so a retry can still stop it.
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps = serviceTestDeps(&calls, map[string]bool{"systemctl --user show": true})
	if _, _, err := executeCLI(t, deps, "service", "uninstall"); err == nil || !strings.Contains(err.Error(), "check which unit") {
		t.Fatalf("err = %v, want the failed manager query reported", err)
	}
	if _, err := os.Stat(st.File); err != nil {
		t.Fatalf("unit file removed although the manager could not be asked: %v", err)
	}
}

// Install and uninstall for one data dir's service run one at a time.
func TestServiceInstallWaitsForAnotherServiceChange(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	oldWait := serviceLockWait
	serviceLockWait = 0
	t.Cleanup(func() { serviceLockWait = oldWait })
	held, err := datadirlock.AcquireNamed(context.Background(), cfg.dataDir, "service.lock", 0)
	if err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	for _, cmd := range []string{"install", "uninstall"} {
		args := []string{"service", cmd}
		if cmd == "install" {
			args = append(args, "--no-wait")
		}
		if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), args...); err == nil || !strings.Contains(err.Error(), "is running for") {
			t.Fatalf("%s: err = %v, want a busy error while another change holds the lock", cmd, err)
		}
	}
	if len(calls) != 0 {
		t.Fatalf("the service manager was called while locked: %v", calls)
	}
	_ = held.Release()
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatalf("install after the lock was released: %v", err)
	}
}

// A unit written outside ~/.config/systemd/user is enabled by its path, and
// the manager reloads before the restart.
func TestServiceSystemdEnablesUnitOutsideDefaultDirByPath(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	out, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, c := range calls {
		if c.name == "systemctl" && len(c.args) > 1 && c.args[1] != "show" {
			got = append(got, strings.Join(c.args[1:], " "))
		}
	}
	want := []string{"daemon-reload", "enable --no-reload " + st.File, "daemon-reload", "restart " + st.Name + ".service"}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("systemctl calls:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// A failed reinstall over an inactive unit stops the replacement the accepted
// restart may have started, then puts the earlier definition back.
func TestServiceSystemdReinstallRollbackStopsReplacementWhenOldWasInactive(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	deps := systemdDeps(t, map[string]string{"systemctl --user is-active": "inactive\n", "systemctl --user is-enabled": "enabled\n"}, map[string]bool{"systemctl --user restart": true})
	var verbs []string
	inner := deps.CommandOutput
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 {
			verbs = append(verbs, args[1])
		}
		return inner(ctx, name, args...)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--port", "3999", "--no-wait"); err == nil {
		t.Fatal("reinstall with a failing restart succeeded")
	}
	joined := strings.Join(verbs, " ")
	i := strings.LastIndex(joined, "restart")
	if i < 0 || !strings.Contains(joined[i:], "stop") {
		t.Fatalf("systemctl verbs %q: the rollback must stop the replacement after the failed restart", joined)
	}
}

// The enable step follows the manager's view, not this shell's: a unit in
// ~/.config/systemd/user that a manager with another XDG_CONFIG_HOME does not
// load is enabled by its path, then reloaded before restart.
func TestServiceSystemdEnablesByPathWhenManagerDoesNotLoadTheFile(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	deps.CommandOutput = answerFragmentPath(deps.CommandOutput, "")
	out, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, c := range calls {
		if c.name == "systemctl" && c.args[1] != "show" && c.args[1] != "is-active" {
			got = append(got, strings.Join(c.args[1:], " "))
		}
	}
	want := []string{"daemon-reload", "enable --no-reload " + st.File, "daemon-reload", "restart " + st.Name + ".service"}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("systemctl calls:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// Status does not report another file's unit state as ours.
func TestServiceSystemdStatusReportsConflictingUnit(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	if _, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait"); err != nil {
		t.Fatal(err)
	}
	const elsewhere = "/etc/systemd/user/other.service"
	calls = nil
	deps := systemdDeps(t, map[string]string{"systemctl --user show": elsewhere + "\n"}, nil)
	out, _, err := executeCLI(t, deps, "service", "status", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	if st.ConflictingUnit != elsewhere || st.Loaded || st.Enabled != nil {
		t.Fatalf("status = %+v, want the conflict reported and no state from the other unit", st)
	}
	text, _, err := executeCLI(t, deps, "service", "status")
	if err != nil || !strings.Contains(text, "conflict: the systemd user manager loads") {
		t.Fatalf("text status = %q (err %v)", text, err)
	}
}

// Install checks supervision again after its final daemon observation: a
// serve that exits during that probe is not reported as supervising.
func TestServiceInstallFailsWhenAttachedServeExitsDuringFinalProbe(t *testing.T) {
	cfg := setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "darwin"
	t.Cleanup(func() { serviceGOOS = old })
	srv := fakeServeDaemon(t, 4242)
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: 4242, Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC()}); err != nil {
		t.Fatal(err)
	}
	marker := serveAttachMarker(cfg.runFile, 777)
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	loaded := false
	lastWasAttachedPrint := false
	transitions := 0
	deps.ProcessAlive = func(pid int) bool {
		if lastWasAttachedPrint {
			lastWasAttachedPrint = false
			transitions++
			// 1: the attach wait handing over to the readiness wait.
			// 2: the supervision check handing over to the final probe:
			// the serve exits while the daemon is being probed.
			if transitions == 2 {
				_ = os.Remove(marker)
			}
		}
		return pid == 4242
	}
	deps.CommandOutput = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch args[0] {
		case "print":
			if !loaded {
				return nil, errors.New("exit status 113")
			}
			if _, statErr := os.Stat(marker); os.IsNotExist(statErr) {
				return []byte("\tstate = not running\n"), nil
			}
			lastWasAttachedPrint = true
			return []byte("\tpid = 777\n"), nil
		case "bootstrap":
			loaded = true
		}
		return nil, nil
	}
	_, _, err := executeCLI(t, deps, "service", "install")
	if err == nil || !strings.Contains(err.Error(), "exited after starting") {
		t.Fatalf("err = %v, want install to fail when its serve exits during the final probe", err)
	}
	if transitions < 2 {
		t.Fatalf("only %d print→probe transitions; the test did not reach the final probe", transitions)
	}
}

// A fresh install that finds, after its reload, that the manager loads the
// name from another file rolls back without disabling that unit: this
// attempt never enabled anything.
func TestServiceSystemdConflictAfterReloadLeavesForeignUnitEnabled(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	deps := serviceTestDeps(&calls, nil)
	inner := deps.CommandOutput
	shows := 0
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 && args[1] == "show" && slices.Contains(args, "FragmentPath") {
			calls = append(calls, serviceCall{name, args})
			shows++
			if shows == 1 {
				return []byte("\n"), nil // preflight: no unit yet
			}
			return []byte("/etc/systemd/user/other.service\n"), nil
		}
		return inner(ctx, name, args...)
	}
	_, _, err := executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "already exists at /etc/systemd/user/other.service") {
		t.Fatalf("err = %v, want the conflict reported", err)
	}
	for _, verb := range systemctlVerbs(calls) {
		if verb == "disable" || verb == "enable" || verb == "restart" || verb == "stop" {
			t.Fatalf("systemctl %s ran on a unit this install never enabled (calls %v)", verb, systemctlVerbs(calls))
		}
	}
}

// The same conflict on a reinstall puts our earlier file back without
// disabling or restarting the unit the manager loads from elsewhere.
func TestServiceSystemdReinstallConflictAfterReloadLeavesForeignUnitAlone(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	out, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(st.File)
	if err != nil {
		t.Fatal(err)
	}
	// The earlier service was stopped and disabled, so a full restore would
	// disable the unit by name.
	calls = nil
	deps := systemdDeps(t, map[string]string{"systemctl --user is-active": "inactive\n", "systemctl --user is-enabled": "disabled\n"}, nil)
	inner := deps.CommandOutput
	shows := 0
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 {
			calls = append(calls, serviceCall{name, args})
			if args[1] == "show" && slices.Contains(args, "FragmentPath") {
				shows++
				if shows == 1 {
					return []byte(st.File + "\n"), nil // preflight: ours
				}
				return []byte("/etc/systemd/user/other.service\n"), nil
			}
		}
		return inner(ctx, name, args...)
	}
	_, _, err = executeCLI(t, deps, "service", "install", "--no-wait", "--port", "39123")
	if err == nil || !strings.Contains(err.Error(), "already exists at /etc/systemd/user/other.service") {
		t.Fatalf("err = %v, want the conflict reported", err)
	}
	for _, verb := range systemctlVerbs(calls) {
		if verb == "disable" || verb == "enable" || verb == "restart" || verb == "stop" {
			t.Fatalf("systemctl %s ran on a unit the manager loads from elsewhere (calls %v)", verb, systemctlVerbs(calls))
		}
	}
	if after, err := os.ReadFile(st.File); err != nil || string(after) != string(before) {
		t.Fatalf("earlier unit file not restored: %v", err)
	}
}

// A failed reload while putting the earlier file back is reported along with
// the failure that caused the rollback.
func TestServiceSystemdReinstallRestoreReportsFailedReload(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	old := serviceGOOS
	serviceGOOS = "linux"
	t.Cleanup(func() { serviceGOOS = old })
	var calls []serviceCall
	out, _, err := executeCLI(t, serviceTestDeps(&calls, nil), "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatal(err)
	}
	calls = nil
	deps := systemdDeps(t, map[string]string{"systemctl --user is-active": "inactive\n", "systemctl --user is-enabled": "disabled\n"}, nil)
	inner := deps.CommandOutput
	shows, reloads := 0, 0
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "systemctl" && len(args) > 1 {
			calls = append(calls, serviceCall{name, args})
			switch {
			case args[1] == "show" && slices.Contains(args, "FragmentPath"):
				shows++
				if shows == 1 {
					return []byte(st.File + "\n"), nil // preflight: ours
				}
				return []byte("query boom"), errors.New("exit status 1")
			case args[1] == "daemon-reload":
				reloads++
				if reloads > 1 {
					return []byte("reload boom"), errors.New("exit status 1")
				}
			}
		}
		return inner(ctx, name, args...)
	}
	_, _, err = executeCLI(t, deps, "service", "install", "--no-wait", "--port", "39123")
	if err == nil || !strings.Contains(err.Error(), "query boom") || !strings.Contains(err.Error(), "reload boom") {
		t.Fatalf("err = %v, want both the query failure and the restore reload failure", err)
	}
	for _, verb := range systemctlVerbs(calls) {
		if verb == "disable" || verb == "enable" || verb == "restart" || verb == "stop" {
			t.Fatalf("systemctl %s ran during a name-free restore (calls %v)", verb, systemctlVerbs(calls))
		}
	}
}

func TestScheduledTaskDefinitionAndWrapper(t *testing.T) {
	spec := serviceSpec{
		Manager: serviceManagerScheduler,
		Name:    "agent-orchestrator-serve",
		File:    filepath.Join("l", "ao", "service", "agent-orchestrator-serve.xml"),
		Args:    []string{`C:\Program Files\ao\ao.exe`, "serve", "--foreground", "--port", "3001"},
		Env:     map[string]string{"PATH": `C:\a%20b`, "AO_DATA_DIR": `C:\data & more`},
	}
	definition := scheduledTaskDefinition(spec)
	for _, want := range []string{
		serviceMarker,
		"<LogonTrigger>",
		"<Command>cmd.exe</Command>",
		`<Arguments>/c ""` + scheduledTaskWrapper(spec) + `""</Arguments>`,
		"<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
		"<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
		"<RestartOnFailure>",
		"<RunLevel>LeastPrivilege</RunLevel>",
	} {
		if !strings.Contains(definition, want) {
			t.Fatalf("definition missing %q:\n%s", want, definition)
		}
	}
	script := scheduledTaskWrapperScript(spec)
	for _, want := range []string{
		serviceMarker,
		"chcp 65001",
		`set "AO_DATA_DIR=C:\data & more"`,
		`set "PATH=C:\a%%20b"`,
		`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`,
		`-FilePath 'C:\Program Files\ao\ao.exe'`,
		`-ArgumentList 'serve','--foreground','--port','3001'`,
		`-LiteralPath '` + scheduledTaskPIDFile(spec) + `'`,
	} {
		if !strings.Contains(script, want) {
			t.Fatalf("wrapper missing %q:\n%s", want, script)
		}
	}

	encoded := utf16LE(definition)
	if len(encoded) < 2 || encoded[0] != 0xFF || encoded[1] != 0xFE {
		t.Fatalf("definition is not UTF-16LE with a byte-order mark: % x", encoded)
	}
	units := make([]uint16, 0, (len(encoded)-2)/2)
	for i := 2; i+1 < len(encoded); i += 2 {
		units = append(units, binary.LittleEndian.Uint16(encoded[i:]))
	}
	if got := string(utf16.Decode(units)); got != definition {
		t.Fatalf("UTF-16 round trip changed the definition")
	}
}

func serviceSchedulerDeps(calls *[]serviceCall, registered map[string]bool, fail map[string]bool) Deps {
	deps := serviceTestDeps(calls, nil)
	inner := deps.CommandOutput
	created := map[string]bool{}
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name != "schtasks" {
			return inner(ctx, name, args...)
		}
		*calls = append(*calls, serviceCall{name, args})
		task := ""
		for i := 0; i+1 < len(args); i++ {
			if args[i] == "/tn" {
				task = args[i+1]
			}
		}
		if fail[name+" "+args[0]] {
			return []byte("refused"), errors.New("exit status 1")
		}
		switch args[0] {
		case "/create":
			registered[task] = true
			created[task] = true
		case "/delete":
			delete(registered, task)
			delete(created, task)
		case "/query":
			if !registered[task] {
				return []byte("ERROR: The system cannot find the file specified."), errors.New("exit status 1")
			}
			if slices.Contains(args, "/xml") {
				definition := "<Task><RegistrationInfo><Description>someone else</Description></RegistrationInfo></Task>"
				if created[task] {
					definition = "<Task><!-- " + serviceMarker + " --></Task>"
				}
				return []byte(definition), nil
			}
			return []byte("FolderName: \\\r\nHostName: HOST\r\nTaskName: \\" + task + "\r\nNext Run Time: N/A\r\nStatus: Ready\r\n"), nil
		}
		return nil, nil
	}
	return deps
}

func TestServiceSchedulerInstallStatusUninstall(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "windows"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	registered := map[string]bool{}
	deps := serviceSchedulerDeps(&calls, registered, nil)
	out, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var st serviceStatus
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		t.Fatalf("decode: %v\n%s", err, out)
	}
	if !st.Installed || !st.Loaded || st.Manager != "scheduler" || !strings.HasPrefix(st.Name, "agent-orchestrator-serve") {
		t.Fatalf("install status = %#v", st)
	}
	definition, err := os.ReadFile(st.File)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(definition), serviceMarker) || !strings.Contains(string(definition), "<Command>cmd.exe</Command>") {
		t.Fatalf("definition on disk:\n%s", definition)
	}
	spec := serviceSpec{File: st.File}
	wrapper, err := os.ReadFile(scheduledTaskWrapper(spec))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(wrapper), "serve") || !strings.Contains(string(wrapper), serviceMarker) {
		t.Fatalf("wrapper on disk:\n%s", wrapper)
	}
	if _, err := os.Stat(strings.TrimSuffix(st.File, ".xml") + ".task.xml"); !os.IsNotExist(err) {
		t.Fatalf("the UTF-16 copy schtasks reads was left behind: %v", err)
	}
	if !registered[st.Name] {
		t.Fatalf("task was not registered: %v", registered)
	}
	var verbs []string
	for _, c := range calls {
		if c.name == "schtasks" {
			verbs = append(verbs, c.args[0])
		}
	}
	if strings.Join(verbs, " ") != "/query /create /run" {
		t.Fatalf("schtasks calls = %v, want a query, a create and a run", verbs)
	}

	out, _, err = executeCLI(t, deps, "service", "status")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "installed: true") || !strings.Contains(out, "loaded: true") || !strings.Contains(out, "daemon: stopped") {
		t.Fatalf("status output:\n%s", out)
	}

	calls = nil
	if _, _, err := executeCLI(t, deps, "service", "uninstall"); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{st.File, scheduledTaskWrapper(spec), scheduledTaskPIDFile(spec)} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("uninstall left %s (err %v)", path, err)
		}
	}
	if registered[st.Name] {
		t.Fatalf("uninstall left the task registered: %v", registered)
	}
	var removed bool
	for _, c := range calls {
		if c.name == "schtasks" && c.args[0] == "/delete" {
			removed = true
		}
	}
	if !removed {
		t.Fatalf("uninstall did not delete the task: %#v", calls)
	}
}

func TestServiceSchedulerUnknownLocalizedStatusDoesNotTrustPID(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "windows"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	registered := map[string]bool{}
	deps := serviceSchedulerDeps(&calls, registered, nil)
	ctx := &commandContext{deps: deps.withDefaults()}
	spec, err := ctx.currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	registered[spec.Name] = true
	if err := os.MkdirAll(filepath.Dir(scheduledTaskPIDFile(spec)), 0o700); err != nil {
		t.Fatal(err)
	}
	// A live process holds the saved PID, the way a recycled PID would. The old
	// PID fallback reported that as a running service.
	pid := os.Getpid()
	if err := os.WriteFile(scheduledTaskPIDFile(spec), []byte(strconv.Itoa(pid)), 0o600); err != nil {
		t.Fatal(err)
	}
	deps.ProcessAlive = func(p int) bool { return p == pid }
	inner := deps.CommandOutput
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "powershell" {
			return nil, errors.New("exit status 1")
		}
		if name == "schtasks" && args[0] == "/query" && !slices.Contains(args, "/xml") {
			return []byte("Estado: En ejecución\r\n"), nil
		}
		return inner(ctx, name, args...)
	}
	ctx.deps = deps.withDefaults()
	if got := ctx.servicePID(context.Background(), spec); got != pid {
		t.Fatalf("servicePID = %d, want the saved live PID %d; the test needs a live PID to cover a recycled one", got, pid)
	}
	if running, _, err := ctx.serviceState(context.Background(), spec); err == nil || running {
		t.Fatalf("serviceState = (%v, %v), want unknown status error", running, err)
	}
}

func TestServiceSchedulerLocalizedStatusStillWorks(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "windows"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	registered := map[string]bool{}
	deps := serviceSchedulerDeps(&calls, registered, nil)
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json"); err != nil {
		t.Fatal(err)
	}
	ctx := &commandContext{deps: deps.withDefaults()}
	spec, err := ctx.currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	// A German or Spanish Windows localizes schtasks' field names, so the state
	// comes from the Task Scheduler module, which answers in English.
	inner := deps.CommandOutput
	askedPowerShell := false
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		switch {
		case name == "powershell":
			askedPowerShell = true
			return []byte("Running\r\n"), nil
		case name == "schtasks" && args[0] == "/query" && !slices.Contains(args, "/xml"):
			return []byte("Estado: En ejecución\r\n"), nil
		}
		return inner(ctx, name, args...)
	}
	ctx.deps = deps.withDefaults()
	running, enabled, err := ctx.serviceState(context.Background(), spec)
	if err != nil || !running || !enabled {
		t.Fatalf("serviceState = (%v, %v, %v), want a running, enabled task on a localized Windows", running, enabled, err)
	}
	if !askedPowerShell {
		t.Fatal("serviceState did not ask the Task Scheduler module, so a localized schtasks decides the state")
	}
	if _, _, err := executeCLI(t, deps, "service", "status"); err != nil {
		t.Fatalf("service status on a localized Windows: %v", err)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json"); err != nil {
		t.Fatalf("reinstall on a localized Windows: %v", err)
	}
}

func TestServiceSchedulerQueuedTaskCountsAsRunning(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "windows"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	registered := map[string]bool{}
	deps := serviceSchedulerDeps(&calls, registered, nil)
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json"); err != nil {
		t.Fatal(err)
	}
	ctx := &commandContext{deps: deps.withDefaults()}
	spec, err := ctx.currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	// Between logon and the first start Get-ScheduledTask answers Queued, not
	// Running. The task is enabled and about to run, so a reinstall at that
	// moment must treat it as the service's own task.
	inner := deps.CommandOutput
	deps.CommandOutput = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		switch {
		case name == "powershell":
			return []byte("Queued\r\n"), nil
		case name == "schtasks" && args[0] == "/query" && !slices.Contains(args, "/xml"):
			return []byte("Estado: En cola\r\n"), nil
		}
		return inner(ctx, name, args...)
	}
	ctx.deps = deps.withDefaults()
	running, enabled, err := ctx.serviceState(context.Background(), spec)
	if err != nil || !running || !enabled {
		t.Fatalf("serviceState = (%v, %v, %v), want a queued task reported as running and enabled", running, enabled, err)
	}
	if _, _, err := executeCLI(t, deps, "service", "status"); err != nil {
		t.Fatalf("service status with a queued task: %v", err)
	}
	if _, _, err := executeCLI(t, deps, "service", "install", "--no-wait", "--json"); err != nil {
		t.Fatalf("reinstall with a queued task: %v", err)
	}
}

func TestServiceSchedulerLeavesForeignTaskAlone(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "windows"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	registered := map[string]bool{}
	deps := serviceSchedulerDeps(&calls, registered, nil)
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	registered[spec.Name] = true
	_, _, err = executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil || !strings.Contains(err.Error(), "already registered") {
		t.Fatalf("err = %v, want a refusal naming the existing task", err)
	}
	for _, c := range calls {
		if c.name == "schtasks" && (c.args[0] == "/create" || c.args[0] == "/delete") {
			t.Fatalf("install changed a task it does not own: %#v", c)
		}
	}
	if !registered[spec.Name] {
		t.Fatalf("the foreign task was removed: %v", registered)
	}
}

func TestServiceSchedulerRollbackDeletesTask(t *testing.T) {
	setConfigEnv(t)
	setServiceHome(t)
	old := serviceGOOS
	serviceGOOS = "windows"
	t.Cleanup(func() { serviceGOOS = old })

	var calls []serviceCall
	registered := map[string]bool{}
	deps := serviceSchedulerDeps(&calls, registered, map[string]bool{"schtasks /run": true})
	spec, err := (&commandContext{deps: deps.withDefaults()}).currentServiceSpec(0)
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = executeCLI(t, deps, "service", "install", "--no-wait")
	if err == nil {
		t.Fatal("install succeeded although the task would not start")
	}
	if registered[spec.Name] {
		t.Fatalf("a failed install left the task registered: %v", registered)
	}
	for _, path := range []string{spec.File, scheduledTaskWrapper(spec), scheduledTaskPIDFile(spec)} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("a failed install left %s (err %v)", path, err)
		}
	}
}
