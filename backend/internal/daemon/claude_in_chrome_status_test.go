package daemon

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestClaudeInChromeStatusListsProjectOverrides(t *testing.T) {
	projects := []domain.ProjectRecord{
		{ID: "zed", DisplayName: "Zed", Config: domain.ProjectConfig{Env: map[string]string{"CLAUDE_CODE_ENABLE_CFC": "0"}}},
		{ID: "lower", Config: domain.ProjectConfig{Env: map[string]string{"claude_code_enable_cfc": "0"}}},
		{ID: "plain", DisplayName: "Plain", Config: domain.ProjectConfig{Env: map[string]string{"OTHER": "1"}}},
		{ID: "blank", Config: domain.ProjectConfig{Env: map[string]string{"CLAUDE_CODE_ENABLE_CFC": " "}}},
		{ID: "gone", ArchivedAt: time.Unix(1, 0), Config: domain.ProjectConfig{Env: map[string]string{"CLAUDE_CODE_ENABLE_CFC": "1"}}},
		{ID: "landing", Config: domain.ProjectConfig{Env: map[string]string{"CLAUDE_CODE_ENABLE_CFC": "true"}}},
	}
	var asked []domain.ClaudeInChromeMode
	status, err := claudeInChromeStatus{
		mode: func(context.Context) domain.ClaudeInChromeMode { return domain.ClaudeInChromeOff },
		enabled: func(mode domain.ClaudeInChromeMode, _ map[string]string, _ string) bool {
			asked = append(asked, mode)
			return mode != domain.ClaudeInChromeOff
		},
		progress: func() domain.ClaudeInChromeProgress { return domain.ClaudeInChromeProgress{Open: 2, Restarted: 2} },
		projects: func(context.Context) ([]domain.ProjectRecord, error) { return projects, nil },
		signIn:   func(context.Context) domain.ClaudeInChromeSignIn { return domain.ClaudeInChromeSignInAPIKey },
		goos:     "linux",
	}.ClaudeInChromeStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !status.ClaudeSetting || status.Enabled || status.Mode != domain.ClaudeInChromeOff || status.SignIn != domain.ClaudeInChromeSignInAPIKey || status.Progress.Restarted != 2 {
		t.Fatalf("status = %+v", status)
	}
	if !slices.Equal(asked, []domain.ClaudeInChromeMode{domain.ClaudeInChromeFollow, domain.ClaudeInChromeOff}) {
		t.Fatalf("modes asked = %v, want Claude's own setting then the choice", asked)
	}
	want := []domain.ClaudeInChromeOverride{{ProjectID: "landing", Name: "landing", On: true}, {ProjectID: "zed", Name: "Zed", On: false}}
	if !slices.Equal(status.Overrides, want) {
		t.Fatalf("overrides = %+v, want %+v", status.Overrides, want)
	}
}

func TestClaudeInChromeStatusReadsProjectOverridesAsLaunchDoes(t *testing.T) {
	projects := []domain.ProjectRecord{
		{ID: "lower", Config: domain.ProjectConfig{Env: map[string]string{"claude_code_enable_cfc": "0"}}},
		{ID: "both", Config: domain.ProjectConfig{Env: map[string]string{"CLAUDE_CODE_ENABLE_CFC": "0", "claude_code_enable_cfc": "1"}}},
	}
	tests := []struct {
		goos string
		want []domain.ClaudeInChromeOverride
	}{
		{goos: "darwin", want: []domain.ClaudeInChromeOverride{{ProjectID: "both", Name: "both", On: false}}},
		{goos: "linux", want: []domain.ClaudeInChromeOverride{{ProjectID: "both", Name: "both", On: false}}},
		{goos: "windows", want: []domain.ClaudeInChromeOverride{{ProjectID: "both", Name: "both", On: true}, {ProjectID: "lower", Name: "lower", On: false}}},
	}
	for _, tt := range tests {
		t.Run(tt.goos, func(t *testing.T) {
			for range 20 {
				status, err := claudeInChromeStatus{
					mode:     func(context.Context) domain.ClaudeInChromeMode { return domain.ClaudeInChromeOn },
					enabled:  func(domain.ClaudeInChromeMode, map[string]string, string) bool { return true },
					progress: func() domain.ClaudeInChromeProgress { return domain.ClaudeInChromeProgress{} },
					projects: func(context.Context) ([]domain.ProjectRecord, error) { return projects, nil },
					signIn:   func(context.Context) domain.ClaudeInChromeSignIn { return domain.ClaudeInChromeSignInClaude },
					goos:     tt.goos,
				}.ClaudeInChromeStatus(context.Background())
				if err != nil {
					t.Fatal(err)
				}
				if !slices.Equal(status.Overrides, tt.want) {
					t.Fatalf("overrides = %+v, want %+v", status.Overrides, tt.want)
				}
			}
		})
	}
}
