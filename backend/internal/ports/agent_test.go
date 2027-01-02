package ports_test

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TestMetadataKeyAgentSessionIDMatchesDomainJSONTag pins the hand-maintained
// invariant documented on ports.MetadataKeyAgentSessionID: a silent rename on
// either side would break session restore.
func TestMetadataKeyAgentSessionIDMatchesDomainJSONTag(t *testing.T) {
	field, ok := reflect.TypeOf(domain.SessionMetadata{}).FieldByName("AgentSessionID")
	if !ok {
		t.Fatalf("domain.SessionMetadata has no AgentSessionID field")
	}
	name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
	if name != ports.MetadataKeyAgentSessionID {
		t.Fatalf("json tag %q != ports.MetadataKeyAgentSessionID %q", name, ports.MetadataKeyAgentSessionID)
	}
}

func TestMetadataKeyNativeTranscriptPathMatchesDomainJSONTag(t *testing.T) {
	field, ok := reflect.TypeOf(domain.SessionMetadata{}).FieldByName("NativeTranscriptPath")
	if !ok {
		t.Fatalf("domain.SessionMetadata has no NativeTranscriptPath field")
	}
	name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
	if name != ports.MetadataKeyNativeTranscriptPath {
		t.Fatalf("json tag %q != ports.MetadataKeyNativeTranscriptPath %q", name, ports.MetadataKeyNativeTranscriptPath)
	}
}

func TestCollapseModelEffortVariantsFoldsTheCatalog(t *testing.T) {
	used := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	catalog := ports.CollapseModelEffortVariants(ports.AgentModelCatalog{
		SelectionMode: ports.ModelSelectionCatalog,
		Models: []ports.AgentModelInfo{
			{ID: "gemini-4-neon-low", Label: "Gemini 4 Neon (Low)"},
			{ID: "gemini-4-neon-high", Label: "Gemini 4 Neon (High)", IsDefault: true, LastUsedAt: &used},
			{ID: "gpt-5.5-low", Label: "GPT-5.5 Low", Efforts: []string{"low"}},
			{ID: "qwen3-max", Label: "Qwen3 Max"},
		},
		RunnableModels: []string{"gemini-4-neon-low", "gemini-4-neon-high", "qwen3-max"},
	})
	var ids []string
	for _, model := range catalog.Models {
		ids = append(ids, model.ID)
	}
	if !reflect.DeepEqual(ids, []string{"gemini-4-neon", "gpt-5.5-low", "qwen3-max"}) {
		t.Fatalf("ids = %v", ids)
	}
	neon := catalog.Models[0]
	if neon.Label != "Gemini 4 Neon" || !neon.IsDefault || neon.DefaultEffort != "high" || neon.LastUsedAt == nil ||
		!reflect.DeepEqual(neon.Efforts, []string{"low", "high"}) {
		t.Fatalf("neon = %+v", neon)
	}
	if !reflect.DeepEqual(catalog.RunnableModels, []string{"gemini-4-neon", "qwen3-max"}) {
		t.Fatalf("runnable = %v", catalog.RunnableModels)
	}
	for _, tc := range []struct{ model, effort, id, used string }{
		{"gemini-4-neon", "low", "gemini-4-neon-low", "low"},
		{"gemini-4-neon", "", "gemini-4-neon-high", "high"},
		{"gemini-4-neon-high", "", "gemini-4-neon-high", "high"},
		{"gemini-4-neon-high", "low", "gemini-4-neon-low", "low"},
		{"gemini-4-neon-high", "xhigh", "gemini-4-neon-high", "high"},
	} {
		if id, used, ok := ports.ModelEffortVariant(catalog, tc.model, tc.effort); !ok || id != tc.id || used != tc.used {
			t.Errorf("%q at %q = %q, %q, %v", tc.model, tc.effort, id, used, ok)
		}
	}
	single := ports.CollapseModelEffortVariants(ports.AgentModelCatalog{SelectionMode: ports.ModelSelectionCatalog, Models: []ports.AgentModelInfo{
		{ID: "gemini-4-neon-high", Label: "Gemini 4 Neon (High)"},
	}})
	if len(single.Models) != 1 || single.Models[0].ID != "gemini-4-neon" {
		t.Fatalf("a lone labelled variant = %+v", single.Models)
	}
	defaulted := ports.CollapseModelEffortVariants(ports.AgentModelCatalog{SelectionMode: ports.ModelSelectionCatalog, Models: []ports.AgentModelInfo{
		{ID: "gpt-5.5", Label: "GPT-5.5"}, {ID: "gpt-5.5-medium", Label: "GPT-5.5 Medium"}, {ID: "gpt-5.5-high", Label: "GPT-5.5 High", IsDefault: true},
	}})
	if id, used, _ := ports.ModelEffortVariant(defaulted, "gpt-5.5", ""); id != "gpt-5.5-high" || used != "high" {
		t.Fatalf("default effort = %q, %q; want the designated default over the plain entry", id, used)
	}
}

func TestCollapseModelEffortVariantsLeavesModes(t *testing.T) {
	modes := ports.AgentModelCatalog{SelectionMode: ports.ModelSelectionModeList, Models: []ports.AgentModelInfo{
		{ID: "smart-low", Label: "Smart Low"}, {ID: "smart-high", Label: "Smart High"},
	}}
	if got := ports.CollapseModelEffortVariants(modes); !reflect.DeepEqual(got, modes) {
		t.Fatalf("modes folded: %+v", got)
	}
}

func TestCollapseChatModelEffortVariants(t *testing.T) {
	models := ports.CollapseChatModelEffortVariants([]ports.ChatModel{
		{ID: "gemini-4-neon-medium", DisplayName: "Gemini 4 Neon (Medium)", Default: true},
		{ID: "gemini-4-neon-xhigh", DisplayName: "Gemini 4 Neon (XHigh)"},
		{ID: "gpt-5.5", DisplayName: "GPT-5.5", Efforts: []string{"low", "high"}},
	})
	if len(models) != 2 || models[0].ID != "gemini-4-neon" || models[0].DisplayName != "Gemini 4 Neon" || !models[0].Default ||
		models[0].DefaultEffort != "medium" || !reflect.DeepEqual(models[0].Efforts, []string{"medium", "xhigh"}) ||
		!reflect.DeepEqual(models[1].Efforts, []string{"low", "high"}) {
		t.Fatalf("models = %+v", models)
	}
	folded := ports.CollapseChatModelEffortVariants([]ports.ChatModel{
		{ID: "gpt-5.5-medium", DisplayName: "GPT-5.5", Default: true},
		{ID: "gpt-5.5-extra-high", DisplayName: "GPT-5.5 Extra High"},
	})
	for _, tc := range [][4]string{
		{"gpt-5.5-extra-high", "", "gpt-5.5", "xhigh"},
		{"gpt-5.5-xhigh", "xhigh", "gpt-5.5", "xhigh"},
		{"gpt-5.5", "medium", "gpt-5.5", "medium"},
		{"gpt-5.5-low", "", "gpt-5.5-low", ""},
	} {
		if model, effort := ports.ChatModelEffort(folded, tc[0], tc[1]); model != tc[2] || effort != tc[3] {
			t.Errorf("ChatModelEffort(%q, %q) = %q, %q; want %q, %q", tc[0], tc[1], model, effort, tc[2], tc[3])
		}
	}
}
