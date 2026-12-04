package cli

import (
	"strings"
	"testing"
)

// `ao mcp` is what an outside agent's MCP client starts, and the fallback for
// an install without the ao-mcp executable.
func TestMCPCommandServesTheTools(t *testing.T) {
	if help, _, err := executeCLI(t, Deps{}, "--help"); err != nil || !strings.Contains(help, "\n  mcp ") {
		t.Fatalf("ao --help does not list mcp: err=%v", err)
	}
	stdout, stderr, err := executeCLI(t, Deps{In: strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}` + "\n")}, "mcp")
	if err != nil || stderr != "" || !strings.Contains(stdout, `"html_render"`) {
		t.Fatalf("ao mcp: err=%v stderr=%s stdout=%s", err, stderr, stdout)
	}
}
