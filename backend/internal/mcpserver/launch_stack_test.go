package mcpserver

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"runtime"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

// A connector that exits with an error reached Sentry as an ao-mcp helper
// record with no frames (AO-DAEMON-FY). Launch now records where it returned it.
func TestLaunchConnectorExitCarriesOriginStack(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses sh")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"command":"sh","args":["-c","exit 3"]}`))
	}))
	defer srv.Close()
	err := Launch(context.Background(), strings.NewReader(""), &bytes.Buffer{}, &bytes.Buffer{}, srv.URL, "")
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 3 {
		t.Fatalf("error = %v, want exit 3", err)
	}
	errorstest.RequireOriginStack(t, err, "mcpserver")
}
