package modelvariants

import (
	"reflect"
	"testing"
)

func TestSplit(t *testing.T) {
	cases := []struct {
		id, base, effort string
		ok               bool
	}{
		{"gemini-4-neon-high", "gemini-4-neon", "high", true},
		{"gemini-4-neon-xhigh", "gemini-4-neon", "xhigh", true},
		{"gpt-5.5-extra-high", "gpt-5.5", "xhigh", true},
		{"gpt-5.5-extra-high-fast", "gpt-5.5-fast", "xhigh", true},
		{"claude-opus-4-7-thinking-high-fast", "claude-opus-4-7-thinking-fast", "high", true},
		{"claude-4.6-opus-high-thinking", "claude-4.6-opus-thinking", "high", true},
		{"gpt-5.1-codex-max-high", "gpt-5.1-codex-max", "high", true},
		{"gpt-5.1-codex-max", "gpt-5.1-codex-max", "", false},
		{"qwen3-max", "qwen3-max", "", false},
		{"mistral-medium", "mistral-medium", "", false},
		{"claude-opus-4-6-thinking", "claude-opus-4-6-thinking", "", false},
		{"high", "high", "", false},
		{"composer-2.5-fast", "composer-2.5-fast", "", false},
	}
	for _, tc := range cases {
		base, effort, ok := Split(tc.id)
		if base != tc.base || effort != tc.effort || ok != tc.ok {
			t.Errorf("Split(%q) = %q, %q, %v; want %q, %q, %v", tc.id, base, effort, ok, tc.base, tc.effort, tc.ok)
		}
	}
}

func TestCollapseAntigravity(t *testing.T) {
	families := Collapse([]Model{
		{ID: "gemini-4-neon-high", Label: "Gemini 4 Neon (High)", Default: true},
		{ID: "gemini-4-neon-low", Label: "Gemini 4 Neon (Low)"},
		{ID: "gemini-4-neon-xhigh", Label: "Gemini 4 Neon (XHigh)"},
		{ID: "gemini-4-neon-medium", Label: "Gemini 4 Neon (Medium)"},
		{ID: "gemini-9-pro-low", Label: "Gemini 9 Pro (Low)"},
	})
	if len(families) != 2 {
		t.Fatalf("families = %+v", families)
	}
	neon := families[0]
	if neon.ID != "gemini-4-neon" || neon.Label != "Gemini 4 Neon" || !neon.Default || neon.DefaultEffort != "high" ||
		!reflect.DeepEqual(neon.Efforts, []string{"low", "medium", "high", "xhigh"}) {
		t.Fatalf("neon = %+v", neon)
	}
	if id, ok := neon.VariantID("xhigh"); !ok || id != "gemini-4-neon-xhigh" {
		t.Fatalf("VariantID(xhigh) = %q, %v", id, ok)
	}
	if id, ok := neon.VariantID(""); !ok || id != "gemini-4-neon-high" {
		t.Fatalf("VariantID(default) = %q, %v", id, ok)
	}
	pro := families[1]
	if pro.ID != "gemini-9-pro" || pro.Label != "Gemini 9 Pro" || !reflect.DeepEqual(pro.Efforts, []string{"low"}) {
		t.Fatalf("lone parenthesized variant = %+v", pro)
	}
}

func TestCollapseCursor(t *testing.T) {
	families := Collapse([]Model{
		{ID: "auto", Label: "Auto", Default: true},
		{ID: "gpt-5.5", Label: "GPT-5.5"},
		{ID: "gpt-5.5-high", Label: "GPT-5.5 High"},
		{ID: "gpt-5.5-extra-high", Label: "GPT-5.5 Extra High"},
		{ID: "claude-opus-4-7-thinking-high", Label: "Claude Opus 4.7 High Thinking"},
		{ID: "claude-opus-4-7-thinking-low", Label: "Claude Opus 4.7 Low Thinking"},
		{ID: "claude-opus-4-7-thinking-high-fast", Label: "Claude Opus 4.7 High Thinking Fast"},
		{ID: "gpt-5.1-codex-max", Label: "GPT-5.1 Codex Max"},
		{ID: "qwen3-max", Label: "Qwen3 Max"},
		{ID: "qwen3-medium", Label: "Qwen3 Medium"},
	})
	got := map[string]Family{}
	var order []string
	for _, family := range families {
		got[family.ID] = family
		order = append(order, family.ID)
	}
	wantOrder := []string{"auto", "gpt-5.5", "claude-opus-4-7-thinking", "claude-opus-4-7-thinking-fast", "gpt-5.1-codex-max", "qwen3-max", "qwen3-medium"}
	if !reflect.DeepEqual(order, wantOrder) {
		t.Fatalf("order = %v", order)
	}
	gpt := got["gpt-5.5"]
	if gpt.Label != "GPT-5.5" || gpt.DefaultEffort != "medium" || !reflect.DeepEqual(gpt.Efforts, []string{"medium", "high", "xhigh"}) {
		t.Fatalf("gpt = %+v", gpt)
	}
	if id, _ := gpt.VariantID("medium"); id != "gpt-5.5" {
		t.Fatalf("plain variant = %q", id)
	}
	if id, _ := gpt.VariantID("xhigh"); id != "gpt-5.5-extra-high" {
		t.Fatalf("xhigh variant = %q", id)
	}
	thinking := got["claude-opus-4-7-thinking"]
	if thinking.Label != "Claude Opus 4.7 Thinking" || thinking.DefaultEffort != "high" {
		t.Fatalf("thinking = %+v", thinking)
	}
	if fast := got["claude-opus-4-7-thinking-fast"]; fast.Label != "Claude Opus 4.7 Thinking Fast" || fast.DefaultEffort != "high" {
		t.Fatalf("a lone variant its label confirms folds: %+v", fast)
	}
	for _, id := range []string{"auto", "gpt-5.1-codex-max", "qwen3-max", "qwen3-medium"} {
		if got[id].Folded || len(got[id].Efforts) != 0 {
			t.Fatalf("%s folded: %+v", id, got[id])
		}
	}
}

func TestCollapseDefaultsToTheVariantNamedWithoutEffort(t *testing.T) {
	families := Collapse([]Model{
		{ID: "claude-opus-4-7-xhigh", Label: "Claude Opus 4.7 1M"},
		{ID: "claude-opus-4-7-high", Label: "Claude Opus 4.7 1M High"},
		{ID: "claude-opus-4-7-low", Label: "Claude Opus 4.7 1M Low"},
		{ID: "glm-5.2-high", Label: "GLM 5.2"},
		{ID: "glm-5.2-max", Label: "GLM 5.2 Max"},
	})
	if len(families) != 2 || families[0].DefaultEffort != "xhigh" || families[0].Label != "Claude Opus 4.7 1M" ||
		families[1].DefaultEffort != "high" || !reflect.DeepEqual(families[1].Efforts, []string{"high", "max"}) {
		t.Fatalf("families = %+v", families)
	}
}

func TestCollapseLeavesReportedEffortsAndModes(t *testing.T) {
	families := Collapse([]Model{
		{ID: "low", Label: "Low"}, {ID: "medium", Label: "Medium", Default: true}, {ID: "high", Label: "High"},
		{ID: "gpt-5.5-low", Label: "GPT-5.5 Low", HasEfforts: true},
		{ID: "gpt-5.5-high", Label: "GPT-5.5 High", HasEfforts: true},
	})
	for _, family := range families {
		if family.Folded {
			t.Fatalf("folded %+v", family)
		}
	}
	if len(families) != 5 {
		t.Fatalf("families = %+v", families)
	}
}

func TestCompose(t *testing.T) {
	cases := map[[2]string]string{
		{"gemini-4-neon", "high"}:     "gemini-4-neon-high",
		{"gemini-4-neon-high", "low"}: "gemini-4-neon-high",
		{"gpt-5.5-fast", "xhigh"}:     "gpt-5.5-xhigh-fast",
		{"gemini-4-neon", ""}:         "gemini-4-neon",
	}
	for in, want := range cases {
		if got := Compose(in[0], in[1]); got != want {
			t.Errorf("Compose(%q, %q) = %q; want %q", in[0], in[1], got, want)
		}
	}
}
