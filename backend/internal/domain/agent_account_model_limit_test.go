package domain

import "testing"

func TestAgentAccountLimitsModelLimited(t *testing.T) {
	window := func(scope string, used float64) AgentAccountLimitWindow {
		return AgentAccountLimitWindow{Scope: scope, UsedPercent: used}
	}
	for _, tc := range []struct {
		name   string
		limits AgentAccountLimits
		model  string
		want   bool
	}{
		{"model meter full", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("", 30), window("Fable", 100)}}, "fable", true},
		{"full model id", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("", 10), window("opus", 100)}}, "claude-opus-5-5", true},
		{"reached scope", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("", 10)}, ReachedScopes: []string{"fable"}}, "fable", true},
		{"no account-wide reading", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("opus", 100)}}, "opus", false},
		{"reached scope alone", AgentAccountLimits{ReachedScopes: []string{"fable"}}, "fable", false},
		{"account meter full too", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("", 100), window("Fable", 100)}}, "fable", false},
		{"another model full", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("sonnet", 100)}}, "fable", false},
		{"room left", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("Fable", 99)}}, "fable", false},
		{"incomplete reading", AgentAccountLimits{Incomplete: true, Windows: []AgentAccountLimitWindow{window("Fable", 100)}}, "fable", false},
		{"no model", AgentAccountLimits{Windows: []AgentAccountLimitWindow{window("Fable", 100)}}, "", false},
	} {
		if got := tc.limits.ModelLimited(tc.model); got != tc.want {
			t.Errorf("%s: ModelLimited(%q) = %t, want %t", tc.name, tc.model, got, tc.want)
		}
	}
}
