package daemon

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

// isolateSCMCredentials keeps a test that builds the real GitHub and GitLab
// adapters off the developer's credentials and the network: token variables
// are cleared, PATH holds only logged-out gh and glab stand-ins, and
// http.DefaultTransport (which the adapters' clients use) fails the test on any
// request. The returned function counts runs of the named stand-in.
func isolateSCMCredentials(t *testing.T) (cliCalls func(cli string) int) {
	t.Helper()
	for _, name := range []string{
		"AO_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
		"AO_GITLAB_TOKEN", "GITLAB_TOKEN", "GL_TOKEN",
	} {
		t.Setenv(name, "")
	}

	bin := t.TempDir()
	log := filepath.Join(bin, "calls.log")
	for _, cli := range []string{"gh", "glab"} {
		writeLoggedOutCLI(t, bin, cli, log)
	}
	t.Setenv("PATH", bin)

	guard := &outboundGuard{t: t}
	previous := http.DefaultTransport
	http.DefaultTransport = guard
	t.Cleanup(func() { http.DefaultTransport = previous })

	return func(cli string) int {
		data, err := os.ReadFile(log)
		if errors.Is(err, os.ErrNotExist) {
			return 0
		}
		if err != nil {
			t.Fatalf("read stand-in CLI log: %v", err)
		}
		calls := 0
		for _, line := range strings.Split(string(data), "\n") {
			if strings.HasPrefix(line, cli+" ") {
				calls++
			}
		}
		return calls
	}
}

// writeLoggedOutCLI writes a stand-in that logs each run and exits like a logged-out CLI.
func writeLoggedOutCLI(t *testing.T, dir, name, log string) {
	t.Helper()
	path := filepath.Join(dir, name)
	script := "#!/bin/sh\necho \"" + name + " $*\" >> '" + log + "'\necho 'not logged in' >&2\nexit 1\n"
	if runtime.GOOS == "windows" {
		path += ".bat"
		script = "@echo " + name + " %*>> \"" + log + "\"\r\n@echo not logged in 1>&2\r\n@exit /b 1\r\n"
	}
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatalf("write stand-in %s: %v", name, err)
	}
}

type outboundGuard struct {
	t    *testing.T
	once sync.Once
}

var errOutboundBlocked = errors.New("outbound request blocked by test")

func (g *outboundGuard) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Body != nil {
		_ = req.Body.Close()
	}
	g.once.Do(func() { g.t.Errorf("test made an outbound request to %s", req.URL.Redacted()) })
	return nil, errOutboundBlocked
}
