package pilotupdate

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var (
	goModVersion = regexp.MustCompile(`(?m)^go\s+(\d+(?:\.\d+){1,2})\s*$`)
	goOutput     = regexp.MustCompile(`go version go(\d+(?:\.\d+){1,2})`)
)

// parseVersion reads "1.27.4" as numbers. A missing part is 0.
func parseVersion(v string) [3]int {
	var out [3]int
	for i, part := range strings.SplitN(v, ".", 3) {
		out[i], _ = strconv.Atoi(part)
	}
	return out
}

// versionAtLeast reports whether have >= want.
func versionAtLeast(have, want string) bool {
	h, w := parseVersion(have), parseVersion(want)
	for i := range h {
		if h[i] != w[i] {
			return h[i] > w[i]
		}
	}
	return true
}

// CheckToolchain checks the tools that a build needs. It stops with a clear
// message when a tool is missing or too old. The Go minimum comes from the
// go.mod of the commit that is built.
func CheckToolchain(ctx context.Context, run Exec, src string) error {
	if _, err := run(ctx, Cmd{Name: "git", Args: []string{"--version"}}); err != nil {
		return errorf("git is missing or does not run. Install git and run the update again")
	}
	mod, err := os.ReadFile(filepath.Join(src, "backend", "go.mod"))
	if err != nil {
		return errorf("cannot read backend/go.mod of the source: %w", err)
	}
	m := goModVersion.FindSubmatch(mod)
	if m == nil {
		return errorf("backend/go.mod has no go version line")
	}
	need := string(m[1])
	out, err := run(ctx, Cmd{Name: "go", Args: []string{"version"}})
	if err != nil {
		return errorf("Go %s or newer is required, but go does not run. Install Go from https://go.dev/dl/", need)
	}
	have := goOutput.FindStringSubmatch(out)
	if have == nil {
		return errorf("Go %s or newer is required, but `go version` printed %q", need, out)
	}
	if !versionAtLeast(have[1], need) {
		return errorf("Go %s or newer is required, but go %s is installed. Upgrade Go from https://go.dev/dl/", need, have[1])
	}
	return nil
}
