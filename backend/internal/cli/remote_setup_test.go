package cli

import (
	"cmp"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// remoteMachineScript stands in for ssh and for every tool that remote_setup.sh uses on the machine, so the real script runs
// against a home directory of the test. Files in $MACHINE are the machine's state.
const remoteMachineScript = `#!/bin/bash
say() { printf '%s\n' "$*"; }
has() { [[ -e "$MACHINE/$1" ]]; }
args=" $* "
case "${0##*/}" in
ssh)
	say "$*" >>"$MACHINE/ssh.log"
	while [[ $# -gt 0 && "$1" != -- ]]; do [[ "$1" != -O ]] || exit 0; shift; done
	has unreachable && { cat "$MACHINE/unreachable" >&2; exit 255; }
	say "${3//$'\n'/ }" >>"$MACHINE/commands"
	cd "$MACHINE/home" && HOME="$MACHINE/home" exec bash -c "$3" ;;
id) [[ "$1" == -u ]] && say 1000 || say dev ;;
sudo)
	if has sudo-asks && [[ "$1" == -n ]]; then exit 1; fi
	[[ "$1" != -n ]] || shift
	case "$args" in
	*" test -e /etc/docker/daemon.json "*) has daemon.json; exit ;;
	*" /etc/docker/daemon.json "*) cp "${*: -2:1}" "$MACHINE/daemon.json"; exit ;;
	esac
	exec "$@" ;;
usermod) touch "$MACHINE/docker-group" ;;
systemctl)
	unit="${*: -1}"
	case "$args" in
	*" is-active ao-self-hosted"*) [[ -d "$HOME/.ao/host" ]] ;;
	*" is-active "* | *" show "*)
		pid="$(cat "$MACHINE/$unit.pid" 2>/dev/null)" && kill -0 "$pid" 2>/dev/null || pid=0
		[[ "$args" != *" show "* ]] || say "$pid"
		[[ "$args" == *" show "* || "$pid" != 0 ]] ;;
	*" restart user@1000.service "*) touch "$MACHINE/manager-restarted" ;;
	esac ;;
systemd-run)
	if [[ "$args" == *" --pipe "* ]]; then
		has docker-group && has manager-restarted || exit 1
		while [[ "$1" == --* ]]; do shift; done
		exec "$@"
	fi
	while [[ "$1" == -* ]]; do
		[[ "$1" == --unit=* ]] && unit="${1#--unit=}"
		[[ "$1" == -p ]] && { shift; out="${1#*append:}"; }
		shift
	done
	[[ "$args" != *" --wait "* ]] || exec "$@"
	"$@" >>"$out" 2>&1 </dev/null 3>&- 4>&- 9>&- &
	echo $! >"$MACHINE/$unit.pid" ;;
docker) has docker-installed || exit 127; [[ "$1" == info ]] && say 29.1.3 || say 5.8.1 ;;
curl)
	has no-network && { say "curl: (6) Could not resolve host" >&2; exit 6; }
	out="${*: -1}"
	case "$args" in
	*get.docker.com*) say 'touch "$MACHINE/docker-installed"' >"$out" ;;
	*api.github.com*) cat "$MACHINE/releases" >"$out"; say "$args" >>"$MACHINE/asked" ;;
	*setup-self-hosted*) say 'echo "$@" >"$MACHINE/update-args"; [[ ! -e "$MACHINE/update-fails" ]] || { echo "No space left" >&2; exit 1; }
		cp "$MACHINE/new-version" "$MACHINE/version"' >"$out" ;;
	*bootstrap-self-hosted*) say 'mkdir -p "$HOME/.ao/host/current/resources/daemon"; ln -s "$MACHINE/bin/ssh" "$HOME/.ao/host/current/resources/daemon/ao"
		echo "Pairing code: PAIR-SECRET"; echo "Password: pass-secret"' >"$out" ;;
	esac ;;
google-chrome-stable)
	has no-browser && exit 1
	[[ "$args" == *" --version "* ]] && say "Google Chrome 150.0" || say '<html></html>' ;;
agent-browser) say "agent-browser 0.45.1" ;;
gh)
	case "$args" in
	*" auth status "*) has github ;;
	*" auth login "*)
		say "! First copy your one-time code: GHUB-1234"
		say "Open this URL to continue in your web browser: $(cat "$MACHINE/github-page" 2>/dev/null || echo https://github.com/login/device)"
		read -r <"$MACHINE/approve-github" && touch "$MACHINE/github" ;;
	*" auth setup-git "*) git config --global credential.https://github.com.helper '!gh auth git-credential' ;;
	*" api user "*) say octo ;;
	esac ;;
ao)
	case "$args" in
	" status --json ") say '{ "state": "ready" }' ;;
	" version ") has version && cat "$MACHINE/version" || say 1.2.3 ;;
	" session ls --json ") has idle && say '{"data": [], "meta": {"hiddenOrchestratorCount": 0}}' || say '{"data": [{"id": "calc-1"}], "meta": {"hiddenOrchestratorCount": 0}}' ;;
	" remote --json ") has account && say '{ "enabled": true, "accountLinked": true }' || say '{ "enabled": true, "accountLinked": false }' ;;
	" remote on --no-qr ")
		has saved-login && {
			has remote-off && { say "Pairing code: PAIR-SECRET"; say "Your Orchestrator could not be reached"; exit 1; }
			touch "$MACHINE/account"; say "Remote access is on: https://calm-fox.tunnel.example"; say "Pairing code: PAIR-SECRET"; exit; }
		printf 'To sign in, open this link:\n\n  %s?user_code=ACCT-1234\n\nCheck that the page shows the code ACCT-1234.\n' "$(cat "$MACHINE/account-page" 2>/dev/null || echo https://example.com/device)"
		read -r <"$MACHINE/approve-account" && touch "$MACHINE/account"
		say "Pairing code: PAIR-SECRET" ;;
	" call project.list ") has project && say '{"projects":[{"id":"calc","repoKey":"github.com/example/calc"}]}' || say '{"projects":[]}' ;;
	" project add "*)
		has registered && { say "already registered (PATH_ALREADY_REGISTERED)" >&2; exit 1; }
		git -C "${*: -1}" rev-parse && touch "$MACHINE/project" ;;
	" config import --help ") ;;
	" config import - --json ")
		cat >"$MACHINE/imported"
		has settings && changed='' || changed='"skillSharing"'
		touch "$MACHINE/settings"
		say "{\"changed\":[$changed],\"notCopied\":[\"Connectors, which hold sign-ins: tracker\"]}" ;;
	" agent ls --refresh --json ") say '{"installed":[]}' ;;
	esac ;;
esac
`

type remoteMachine struct {
	t   *testing.T
	dir string
}

// newRemoteMachine puts the machine's tools first in PATH and makes a repository on this computer to work in.
func newRemoteMachine(t *testing.T) *remoteMachine {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("remote_setup.sh runs on Linux machines only")
	}
	t.Setenv(testSuiteEnv, "1")
	m := &remoteMachine{t: t, dir: t.TempDir()}
	bin := filepath.Join(m.dir, "bin")
	for _, dir := range []string{bin, filepath.Join(m.dir, "home")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	tool := filepath.Join(bin, "ssh")
	if err := os.WriteFile(tool, []byte(remoteMachineScript), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"id", "sudo", "usermod", "systemctl", "systemd-run", "docker", "curl", "gh", "agent-browser", "ffmpeg", "google-chrome-stable"} {
		if err := os.Symlink("ssh", filepath.Join(bin, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"approve-account", "approve-github"} {
		if out, err := exec.Command("mkfifo", filepath.Join(m.dir, name)).CombinedOutput(); err != nil {
			t.Fatalf("mkfifo: %v %s", err, out)
		}
	}
	daemon := configDaemon{settings: map[string]any{"skillSharing": true}, config: map[string]any{"env": map[string]any{"KEY": "env-secret"},
		"postCreate": []any{"npm ci", "sudo -n docker run --user app:app image", "docker run --user app:app image"}, "agentRules": "docker login " + "-u docker -p " + "user-secret registry.example.test", "preRemove": []any{"sudo -n docker login " + "-u ci -p " + "docker-secret registry.example.test"}, "symlinks": []any{"curl " + "-u 123:" + "curl-secret https://example.test/"}}}
	daemon.serve(t)
	workos := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"device_code":"d","user_code":"HERE-1234","verification_uri":"https://example.com/device"}`)
	}))
	t.Cleanup(workos.Close)
	previous := workOSAPIBase
	workOSAPIBase = workos.URL
	t.Cleanup(func() { workOSAPIBase = previous })

	home, repo := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("MACHINE", m.dir)
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	source := filepath.Join(t.TempDir(), "Example", "Calc.git")
	for _, args := range [][]string{
		{"config", "--global", "user.name", "Dev"}, {"config", "--global", "user.email", "dev@example.com"},
		{"init", "-q", "--bare", source}, {"init", "-q", repo}, {"-C", repo, "remote", "add", "origin", "git@github.com:Example/Calc.git"},
		{"config", "--file", filepath.Join(m.dir, "home", ".gitconfig"), "url." + filepath.Dir(filepath.Dir(source)) + "/.insteadOf", "https://github.com/"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	t.Chdir(repo)
	return m
}

func (m *remoteMachine) set(name, content string) {
	m.t.Helper()
	if err := os.WriteFile(filepath.Join(m.dir, name), []byte(content), 0o600); err != nil {
		m.t.Fatal(err)
	}
}

func (m *remoteMachine) unset(name string) {
	m.t.Helper()
	if err := os.Remove(filepath.Join(m.dir, name)); err != nil {
		m.t.Fatal(err)
	}
}

func (m *remoteMachine) read(name string) string {
	data, _ := os.ReadFile(filepath.Join(m.dir, name))
	return string(data)
}

func (m *remoteMachine) setup(args ...string) (string, error) {
	m.t.Helper()
	_ = os.Remove(filepath.Join(m.dir, "commands"))
	out, _, err := executeCLI(m.t, Deps{In: strings.NewReader(""), ProcessAlive: func(int) bool { return true }}, append([]string{"remote", "setup", "dev@machine"}, args...)...)
	if err != nil {
		out += err.Error()
	}
	for _, secret := range []string{"PAIR-SECRET", "pass-secret", "env-secret", "docker-secret", "user-secret", "curl-secret"} {
		if strings.Contains(out+m.read("imported")+m.read("commands"), secret) {
			m.t.Errorf("%s left its machine:\n%s", secret, out)
		}
	}
	return out, err
}

func (m *remoteMachine) wants(out string, parts ...string) {
	m.t.Helper()
	for _, part := range parts {
		if !strings.Contains(out, part) {
			m.t.Errorf("output does not say %q:\n%s", part, out)
		}
	}
}

func TestRemoteSetupOfFreshMachineWithoutTerminal(t *testing.T) {
	m := newRemoteMachine(t)
	key := filepath.Join(m.dir, "key.pem")
	m.set("key.pem", "key-content")
	out, err := m.setup("-i", key, "--port", "2222")
	if ExitCode(err) != setupExitNeedsHuman {
		t.Fatalf("exit code = %d, want %d: %v\n%s", ExitCode(err), setupExitNeedsHuman, err, out)
	}
	m.wants(out, "equals root on that machine", "Docker: 29.1.3, with Compose 5.8.1", "Orchestrator: 1.2.3",
		"to sign in dev@machine, open https://example.com/device?user_code=ACCT-1234", "to sign in dev@machine, open https://github.com/login/device", "GHUB-1234", "run the same command again")
	m.wants(m.read("ssh.log"), "BatchMode=yes", "-i "+key, "-p 2222", "-- dev@machine")
	m.wants(m.read("daemon.json"), `"ip": "127.0.0.1"`, `"com.docker.network.bridge.host_binding_ipv4": "127.0.0.1"`)

	// The sign-ins still wait: the same links come back instead of new sign-ins.
	pid := m.read("ao-setup-github.pid")
	if out, err := m.setup(); ExitCode(err) != setupExitNeedsHuman || !strings.Contains(out, "GHUB-1234") || m.read("ao-setup-github.pid") != pid {
		t.Errorf("a second run while the sign-ins wait: %v\n%s", err, out)
	}

	m.approve("account", "github")
	out, err = m.setup()
	if err != nil {
		t.Fatalf("after the sign-ins: %v\n%s", err, out)
	}
	m.wants(out, "GitHub: signed in as octo", "Project Calc: cloned to ~/ao/projects/Calc", "Settings: copied, 1 changed", "Sign in to a coding agent", "tracker",
		"Test only code there that you trust", "Setup commands copied", "\n  Calc: 3\n")
	if strings.Contains(out, "npm ci") || strings.Contains(out, "app:app") {
		t.Errorf("the setup commands are repeated:\n%s", out)
	}
	m.wants(m.read("imported"), `"skillSharing":true`, "github.com/example/calc", `"postCreate":["npm ci","sudo -n docker run --user app:app image","docker run --user app:app image"]`)
	m.wants(m.read("home/.gitconfig"), "dev@example.com", "gh auth git-credential")
	if _, err := os.Stat(filepath.Join(m.dir, "home", ".ao", "setup")); !os.IsNotExist(err) {
		t.Errorf("the setup folder is still on the machine: %v", err)
	}

	out, err = m.setup("--json")
	if err != nil {
		t.Fatalf("a run on a finished machine: %v\n%s", err, out)
	}
	m.wants(out, `"machine": "dev@machine"`, "Settings: the same", `"Calc: 3"`)
	if strings.Contains(out, "npm ci") {
		t.Errorf("the setup commands are repeated:\n%s", out)
	}
	if commands := m.read("commands"); strings.Contains(commands, "'do'") {
		t.Errorf("a finished machine was changed:\n%s", commands)
	}
}

// approve finishes the sign-ins that wait on the machine, and returns when their
// commands have ended: until then they write to its folder.
func (m *remoteMachine) approve(units ...string) {
	m.t.Helper()
	for _, unit := range units {
		m.set("approve-"+unit, "\n")
		if out, err := exec.Command("tail", "--pid="+strings.TrimSpace(m.read("ao-setup-"+unit+".pid")), "-f", "/dev/null").CombinedOutput(); err != nil {
			m.t.Fatalf("wait for %s: %v %s", unit, err, out)
		}
	}
}

func TestRemoteSetupShowsOnlyKnownSignInPages(t *testing.T) {
	for step, page := range map[string]string{"account": "https://example.com.login.test/device", "github": "https://github.com/login/oauth/authorize"} {
		t.Run(step, func(t *testing.T) {
			m := newRemoteMachine(t)
			for _, state := range []string{"docker-installed", "docker-group", "manager-restarted"} {
				m.set(state, "")
			}
			if step == "github" {
				m.set("account", "")
			}
			m.set(step+"-page", page)
			out, err := m.setup()
			if ExitCode(err) != 1 || !strings.Contains(out, "Do not sign in there") || strings.Contains(out, "to sign in dev@machine") {
				t.Errorf("a sign-in at %s: %v\n%s", page, err, out)
			}
			m.approve(step)
		})
	}
}

func TestRemoteSetupUpdatesAnOlderOrchestrator(t *testing.T) {
	const stable = `{"tag_name":"v0.16.3","prerelease":false,"draft":false,"published_at":"2026-12-28T21:32:33Z"}`
	const nightlies = `[{"tag_name":"v0.16.4-pr9.1","prerelease":true,"draft":false,"published_at":"2027-01-01T20:00:00Z"},` +
		`{"tag_name":"v0.16.4-nightly.20270101","prerelease":true,"draft":false,"published_at":"2027-01-01T13:58:10Z"},` +
		`{"tag_name":"v0.16.4-nightly.20261231","prerelease":true,"draft":false,"published_at":"2026-12-31T14:01:56Z"},` + stable + `]`
	for name, test := range map[string]struct {
		here, there, releases string
		fails                 bool
		args, says            string
	}{
		"an older release":               {there: "0.16.2 commit a built 2026-12-19T14:00:00Z", releases: stable, args: "--upgrade", says: "updating it to 0.16.3"},
		"the newest release":             {there: "0.16.3 commit a built 2026-12-28T21:00:00Z", releases: stable},
		"a newer build from source":      {there: "0.16.2 commit a built 2026-12-30T10:34:39Z", releases: stable},
		"an older nightly":               {there: "0.16.4-nightly.20261231 commit a built 2026-12-31T13:30:00Z", releases: nightlies, args: "--upgrade --nightly", says: "updating it to 0.16.4-nightly.20270101"},
		"the newest nightly":             {there: "0.16.4-nightly.20270101 commit a built 2027-01-01T13:31:00Z", releases: nightlies},
		"a release beside a nightly":     {here: "0.16.4-nightly.20261231", there: "0.16.3 commit a built 2026-12-28T21:00:00Z", releases: nightlies, args: "--upgrade --nightly", says: "updating it to 0.16.4-nightly.20270101"},
		"an update that does not work":   {there: "0.16.2 commit a built 2026-12-19T14:00:00Z", releases: stable, fails: true, args: "--upgrade", says: "No space left"},
		"releases that cannot be listed": {there: "0.16.2 commit a built 2026-12-19T14:00:00Z", releases: "rate limit", says: "Update Orchestrator there"},
	} {
		t.Run(name, func(t *testing.T) {
			m := newRemoteMachine(t)
			previous := Version
			Version = cmp.Or(test.here, "0.16.3")
			t.Cleanup(func() { Version = previous })
			for _, state := range []string{"docker-installed", "docker-group", "manager-restarted", "account", "github", "project", "settings"} {
				m.set(state, "")
			}
			m.set("version", test.there+"\n")
			m.set("new-version", "9.9.9\n")
			m.set("releases", test.releases)
			if test.fails {
				m.set("update-fails", "")
			}
			host := filepath.Join(m.dir, "home", ".ao", "host")
			unit := filepath.Join(m.dir, "home", ".config", "systemd", "user", "ao-self-hosted.service")
			for _, dir := range []string{filepath.Join(host, "releases", "one", "resources", "daemon"), filepath.Dir(unit)} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			if err := errors.Join(os.Symlink(filepath.Join(host, "releases", "one"), filepath.Join(host, "current")), os.WriteFile(unit, nil, 0o600),
				os.Symlink(filepath.Join(m.dir, "bin", "ssh"), filepath.Join(host, "current", "resources", "daemon", "ao"))); err != nil {
				t.Fatal(err)
			}
			out, err := m.setup()
			if err != nil {
				t.Fatalf("setup: %v\n%s", err, out)
			}
			if got := strings.TrimSpace(m.read("update-args")); got != test.args {
				t.Errorf("the update ran with %q, want %q\n%s", got, test.args, out)
			}
			m.wants(out, test.says)
			if updated := test.args != "" && !test.fails; strings.Contains(out, "Orchestrator: 9.9.9") != updated {
				t.Errorf("updated = %v\n%s", updated, out)
			}
		})
	}
}

func TestRemoteSetupNamesTheStepThatFailed(t *testing.T) {
	m := newRemoteMachine(t)
	m.set("no-network", "")
	if out, err := m.setup(); ExitCode(err) != 1 || !strings.Contains(out, "Docker failed: curl: (6) Could not resolve host") || !strings.Contains(out, "same command again") {
		t.Errorf("without a network: %v\n%s", err, out)
	}
	m.unset("no-network")
	m.set("account", "")
	m.set("github", "")
	if out, err := m.setup(); err != nil {
		t.Errorf("the run after the failure: %v\n%s", err, out)
	}
	// The connection dropped after the machine added the project.
	m.unset("project")
	m.set("registered", "")
	if out, err := m.setup(); err != nil || !strings.Contains(out, "Project Calc: cloned") {
		t.Errorf("a project that was added meanwhile: %v\n%s", err, out)
	}

	m.set("unreachable", "Host key verification failed.\n")
	out, err := m.setup()
	if ExitCode(err) != 1 {
		t.Errorf("an unknown host key: %v", err)
	}
	m.wants(out, "Connecting to dev@machine failed", "`ssh dev@machine` once in a terminal")
}

func TestRemoteSetupGoesOnWithoutABrowser(t *testing.T) {
	m := newRemoteMachine(t)
	for _, name := range []string{"account", "github"} {
		m.set(name, "")
	}
	out, err := m.setup()
	if err != nil {
		t.Fatal(err)
	}
	m.wants(out, "Browser for test videos: Google Chrome 150.0, with agent-browser 0.45.1")
	for _, name := range []string{"no-browser", "no-network"} {
		m.set(name, "")
	}
	if out, err = m.setup(); err != nil {
		t.Fatalf("setup: %v\n%s", err, out)
	}
	m.wants(out, "Tests there make no video yet", "Settings:")
}

func TestRemoteSetupKeepsRunningAgentsWhenDockerIsNew(t *testing.T) {
	m := newRemoteMachine(t)
	for _, name := range []string{"account", "github"} {
		m.set(name, "")
	}
	if _, err := m.setup(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"docker-installed", "docker-group", "manager-restarted"} {
		m.unset(name)
	}
	out, err := m.setup()
	if err != nil {
		t.Fatalf("setup: %v\n%s", err, out)
	}
	m.wants(out, "until the machine restarts", "That stops the agents", "Settings:")
	if _, err := os.Stat(filepath.Join(m.dir, "manager-restarted")); err == nil {
		t.Error("the service manager was restarted under running agents")
	}

	m.set("idle", "")
	out, err = m.setup()
	if err != nil {
		t.Fatalf("setup with no agent running: %v\n%s", err, out)
	}
	m.wants(out, "Docker: 29.1.3")
	if strings.Contains(out, "until the machine restarts") {
		t.Errorf("asks for a restart with no agent running:\n%s", out)
	}
}

func TestRemoteSetupAtATerminal(t *testing.T) {
	m := newRemoteMachine(t)
	m.set("sudo-asks", "")
	if out, err := m.setup(); ExitCode(err) != setupExitNeedsHuman || !strings.Contains(out, "sudo asks for a password") || strings.Contains(m.read("commands"), "'do'") {
		t.Errorf("a password without a terminal: %v\n%s", err, out)
	}

	saved := remoteSetupTerminal
	t.Cleanup(func() { remoteSetupTerminal = saved })
	remoteSetupTerminal = func(io.Reader) bool { return true }
	browser := func(script string) {
		cmd := exec.Command("sh", "-c", script)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Wait() })
	}
	browser(`: >"$MACHINE/approve-account"`)
	if out, err := m.setup(); ExitCode(err) != 1 || !strings.Contains(out, "GHUB-1234") || !strings.Contains(out, "Orchestrator account failed: the sign-in was declined or its link expired") {
		t.Errorf("a declined sign-in: %v\n%s", err, out)
	}
	browser(`echo >"$MACHINE/approve-account"; echo >"$MACHINE/approve-github"`)
	out, err := m.setup()
	if err != nil {
		t.Fatalf("setup: %v\n%s", err, out)
	}
	m.wants(out, "ACCT-1234", "Waiting for you", "Orchestrator account: linked", "GitHub: signed in as octo", "Project Calc: cloned")
	calls := strings.Split(m.read("ssh.log"), "\n")
	if !slices.ContainsFunc(calls, func(call string) bool {
		return strings.Contains(call, " -t -- dev@machine") && strings.Contains(call, "'do' 'docker'")
	}) {
		t.Errorf("sudo cannot ask for the password:\n%s", strings.Join(calls, "\n"))
	}
	if last := calls[len(calls)-2]; strings.Contains(last, "BatchMode") {
		t.Errorf("ssh may not ask at a terminal: %s", last)
	}
}

func TestRemoteSetupRefusesMisuseBeforeItConnects(t *testing.T) {
	m := newRemoteMachine(t)
	for _, args := range [][]string{
		{"--", "-oProxyCommand=x"}, {"dev@machine", "-i", filepath.Join(m.dir, "missing.pem")}, {"dev@machine", "--project", t.TempDir()}, {},
	} {
		if _, _, err := executeCLI(t, Deps{}, append([]string{"remote", "setup"}, args...)...); ExitCode(err) != 2 {
			t.Errorf("%v: exit code %d, want 2: %v", args, ExitCode(err), err)
		}
	}
	if calls := m.read("ssh.log"); calls != "" {
		t.Errorf("it connected:\n%s", calls)
	}
}

// A machine whose sign-in is saved needs no person: neither its own address nor
// its pairing code is a sign-in to open.
func TestRemoteSetupUsesASavedSignIn(t *testing.T) {
	m := newRemoteMachine(t)
	for _, name := range []string{"saved-login", "remote-off", "github"} {
		m.set(name, "")
	}
	out, err := m.setup()
	if ExitCode(err) != 1 || !strings.Contains(out, "could not be reached") {
		t.Fatalf("when it cannot be turned on: %v\n%s", err, out)
	}
	m.unset("remote-off")
	if out, err = m.setup(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	m.wants(out, "linked to your Orchestrator account")
	if strings.Contains(out, "calm-fox") {
		t.Errorf("the machine's address is shown as a sign-in:\n%s", out)
	}
}
