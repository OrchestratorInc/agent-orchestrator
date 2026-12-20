package sessionmanager

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestDatashardMCPServersUsesManagedWorktreeBinding(t *testing.T) {
	workspace := t.TempDir()
	executable := filepath.Join(t.TempDir(), "datashard-mcp")
	root := t.TempDir()
	t.Setenv("AO_DATASHARD_MCP", executable)
	t.Setenv("DATASHARD_MEMORY_ROOT", root)
	managed := map[string]string{"AO_TEAM_MANAGED": "1"}
	if got := datashardMCPServers(workspace, managed); len(got) != 0 {
		t.Fatalf("unbound workspace got MCP servers: %+v", got)
	}
	if err := os.WriteFile(filepath.Join(workspace, ".llmwiki.json"), []byte(`{"schema":2,"project_id":"fixture"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if got := datashardMCPServers(workspace, nil); len(got) != 0 {
		t.Fatalf("unmanaged session got MCP servers: %+v", got)
	}
	got := datashardMCPServers(workspace, managed)
	if len(got) != 1 || got[0].Name != "datashard" || got[0].Command != executable ||
		!reflect.DeepEqual(got[0].Args, []string{"--project", workspace, "--memory-root", root}) {
		t.Fatalf("unexpected MCP configuration: %+v", got)
	}
}
