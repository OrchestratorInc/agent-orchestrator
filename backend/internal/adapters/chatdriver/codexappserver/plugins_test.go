package codexappserver

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A local marketplace plugin is found by name in its file. OpenAI's remote
// catalog answers "Plugin not found" to a name, so a remote plugin goes by its
// remote ID.
func TestPluginRefParamsAddressLocalAndRemotePlugins(t *testing.T) {
	local := pluginRefParams(ports.CodexPluginRef{Name: "browser", MarketplaceName: "openai-bundled", MarketplacePath: "/codex/bundled/marketplace.json"})
	if local["pluginName"] != "browser" || local["marketplacePath"] != "/codex/bundled/marketplace.json" {
		t.Errorf("local params = %v", local)
	}
	if _, ok := local["remoteMarketplaceName"]; ok {
		t.Errorf("local params name a remote marketplace: %v", local)
	}

	remote := pluginRefParams(ports.CodexPluginRef{Name: "linear", MarketplaceName: "openai-curated-remote", RemoteID: "plugin_asdk_app_1"})
	if remote["pluginName"] != "plugin_asdk_app_1" || remote["remoteMarketplaceName"] != "openai-curated-remote" {
		t.Errorf("remote params = %v", remote)
	}
	if _, ok := remote["marketplacePath"]; ok {
		t.Errorf("remote params carry a marketplace path: %v", remote)
	}
}

func TestPluginFromSummaryKeepsTheRemoteID(t *testing.T) {
	remoteID := "plugin_asdk_app_1"
	name := "Linear"
	plugin := pluginFromSummary(codexproto.PluginSummary{
		ID:             "linear@openai-curated-remote",
		Name:           "linear",
		RemotePluginID: &remoteID,
		Interface:      &codexproto.PluginInterface{DisplayName: &name},
	}, "openai-curated-remote", "")
	if plugin.RemoteID != remoteID || plugin.DisplayName != "Linear" || plugin.Availability != "AVAILABLE" {
		t.Errorf("plugin = %+v", plugin)
	}
}
