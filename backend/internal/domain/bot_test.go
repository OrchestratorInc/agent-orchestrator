package domain

import (
	"errors"
	"strings"
	"testing"
)

func validBot() Bot {
	return Bot{Name: "Bot 1", Color: "violet", Settings: BotSettings{}.Normalize()}
}

func TestBotValidate(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*Bot)
		want   error
	}{
		{name: "valid", mutate: func(*Bot) {}},
		{name: "empty name", mutate: func(b *Bot) { b.Name = "  " }, want: ErrInvalidBotName},
		{name: "padded name", mutate: func(b *Bot) { b.Name = " Bot" }, want: ErrInvalidBotName},
		{name: "long name", mutate: func(b *Bot) { b.Name = strings.Repeat("a", MaxBotNameLength+1) }, want: ErrInvalidBotName},
		{name: "empty color", mutate: func(b *Bot) { b.Color = "" }, want: ErrInvalidBotColor},
		{name: "color with spaces", mutate: func(b *Bot) { b.Color = "light blue" }, want: ErrInvalidBotColor},
		{name: "long objective", mutate: func(b *Bot) { b.Objective = strings.Repeat("a", MaxBotObjectiveLength+1) }, want: ErrInvalidBotObjective},
		{name: "future settings version", mutate: func(b *Bot) { b.Settings.Version = BotSettingsVersion + 1 }, want: ErrInvalidBotSettings},
		{name: "negative ask", mutate: func(b *Bot) { b.Settings.AskBeforeSessions = -1 }, want: ErrInvalidBotSettings},
		{name: "long rules", mutate: func(b *Bot) { b.Settings.Rules = strings.Repeat("a", MaxBotRulesLength+1) }, want: ErrInvalidBotSettings},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			b := validBot()
			tt.mutate(&b)
			err := b.Validate()
			if tt.want == nil && err != nil {
				t.Fatalf("Validate() = %v, want nil", err)
			}
			if tt.want != nil && !errors.Is(err, tt.want) {
				t.Fatalf("Validate() = %v, want %v", err, tt.want)
			}
		})
	}
}

func TestBotRepoValidate(t *testing.T) {
	ok := BotRepo{Name: "api.v2_x-y", Path: "/src/api"}
	if err := ok.Validate(); err != nil {
		t.Fatalf("valid repo: %v", err)
	}
	for _, repo := range []BotRepo{
		{Name: "", Path: "/src"},
		{Name: "-api", Path: "/src"},
		{Name: "my repo", Path: "/src"},
		{Name: "a/b", Path: "/src"},
		{Name: strings.Repeat("a", MaxBotRepoNameLength+1), Path: "/src"},
		{Name: "api", Path: " "},
	} {
		if err := repo.Validate(); !errors.Is(err, ErrInvalidBotRepo) {
			t.Fatalf("Validate(%+v) = %v, want ErrInvalidBotRepo", repo, err)
		}
	}
}

func TestBotSettingsNormalizeStampsVersion(t *testing.T) {
	if got := (BotSettings{}).Normalize().Version; got != BotSettingsVersion {
		t.Fatalf("Normalize().Version = %d, want %d", got, BotSettingsVersion)
	}
}

func TestBotSettingsRole(t *testing.T) {
	long := strings.Repeat("x", MaxBotRoleDetailLength+1)
	cases := []struct {
		name string
		s    BotSettings
		ok   bool
	}{
		{"unset", BotSettings{}, true},
		{"orchestrator", BotSettings{Role: BotRoleOrchestrator}, true},
		{"specialist without job", BotSettings{Role: BotRoleSpecialist}, true},
		{"specialist with job", BotSettings{Role: BotRoleSpecialist, RoleDetail: "Fix flaky tests"}, true},
		{"quick", BotSettings{Role: BotRoleQuick}, true},
		{"custom", BotSettings{Role: BotRoleCustom, RoleDetail: "Review every PR"}, true},
		{"custom without text", BotSettings{Role: BotRoleCustom, RoleDetail: "  "}, false},
		{"unknown", BotSettings{Role: "manager"}, false},
		{"detail too long", BotSettings{Role: BotRoleSpecialist, RoleDetail: long}, false},
	}
	for _, tc := range cases {
		err := tc.s.Validate()
		if (err == nil) != tc.ok || (err != nil && !errors.Is(err, ErrInvalidBotSettings)) {
			t.Errorf("%s: err = %v, want ok=%v", tc.name, err, tc.ok)
		}
	}
	got := BotSettings{Role: " specialist ", RoleDetail: "  Fix flaky tests\n"}.Normalize()
	if got.Role != BotRoleSpecialist || got.RoleDetail != "Fix flaky tests" {
		t.Fatalf("normalized = %+v", got)
	}
}
