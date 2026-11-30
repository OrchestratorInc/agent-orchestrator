package codexappserver

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
)

func TestCodexAppKeepsOnlyChatGPTPages(t *testing.T) {
	yes, catalog := true, openAICatalogChannel
	for raw, want := range map[string]string{
		"https://chatgpt.com/apps/gmail/connector_1": "https://chatgpt.com/apps/gmail/connector_1",
		"http://chatgpt.com/apps/gmail":              "",
		"https://evil.example/apps/gmail":            "",
		"https://user@chatgpt.com/apps/gmail":        "",
		"javascript:alert(1)":                        "",
	} {
		link := raw
		app := codexApp(codexproto.AppInfo{ID: "a", Name: "Gmail", InstallURL: &link, IsAccessible: &yes, DistributionChannel: &catalog})
		if app.InstallURL != want {
			t.Fatalf("%q → %q, want %q", raw, app.InstallURL, want)
		}
		if !app.Accessible || !app.Enabled || !app.OpenAICatalog {
			t.Fatalf("app = %+v, want accessible, enabled by default, OpenAI catalog", app)
		}
	}
	if app := codexApp(codexproto.AppInfo{ID: "b", Name: "Other"}); app.Accessible || !app.Enabled || app.OpenAICatalog || app.InstallURL != "" {
		t.Fatalf("bare app = %+v", app)
	}
}
