package chat_test

import (
	"context"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

type agyModeConversation struct {
	*fakeConversation
	mode string
}

func (c *agyModeConversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	return c.catalog(), nil
}

func (c *agyModeConversation) SetConfigOption(_ context.Context, id string, value ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	if id == "mode" {
		c.mode = value.Select
	}
	return c.catalog(), nil
}

func (c *agyModeConversation) catalog() []ports.ChatConfigOption {
	return []ports.ChatConfigOption{{
		ID: "mode", Current: ports.ChatConfigOptionValue{Select: c.mode},
		Choices: []ports.ChatConfigOptionChoice{
			{Value: "default"}, {Value: "accept-edits"},
			{Value: "auto_edit"}, {Value: "yolo"},
		},
	}}
}

func TestSetConfigOptionHonorsAgyAcceptEditsSelection(t *testing.T) {
	for _, tc := range []struct {
		name     string
		previous domain.PermissionMode
		configID string
		value    string
		want     domain.PermissionMode
		reported string
	}{
		{"explicit from auto", domain.PermissionModeAuto, "mode", "accept-edits", domain.PermissionModeAcceptEdits, "accept-edits"},
		{"explicit from bypass", domain.PermissionModeBypassPermissions, "mode", "accept-edits", domain.PermissionModeAcceptEdits, "accept-edits"},
		{"passive echo keeps auto", domain.PermissionModeAuto, "model", "model-pick", domain.PermissionModeAuto, "accept-edits"},
		{"passive echo keeps bypass", domain.PermissionModeBypassPermissions, "model", "model-pick", domain.PermissionModeBypassPermissions, "accept-edits"},
		{"AO auto-approve from accept-edits", domain.PermissionModeAcceptEdits, "mode", "ao-auto-approve", domain.PermissionModeAuto, "accept-edits"},
		{"AO auto-approve from default", domain.PermissionModeDefault, "mode", "ao-auto-approve", domain.PermissionModeAuto, "default"},
		{"AO auto-approve keeps bypass", domain.PermissionModeBypassPermissions, "mode", "ao-auto-approve", domain.PermissionModeBypassPermissions, "accept-edits"},
		{"default echo keeps auto", domain.PermissionModeAuto, "model", "model-pick", domain.PermissionModeAuto, "default"},
		{"explicit default from auto", domain.PermissionModeAuto, "mode", "default", domain.PermissionModeDefault, "accept-edits"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			created, err := st.CreateSession(ctx, domain.SessionRecord{
				ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessAgy,
				Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
			})
			if err != nil {
				t.Fatal(err)
			}
			id := created.ID
			conv := &agyModeConversation{fakeConversation: newFakeConversation(), mode: tc.reported}
			svc := chatsvc.New(chatsvc.Options{
				Store: st, Sessions: st,
				Drivers: fakeRegistry{driver: fakeDriver{conv: conv}},
				Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
			})
			t.Cleanup(func() { _ = svc.Stop(ctx, id) })
			if _, err := svc.Start(ctx, chatsvc.StartConfig{
				SessionID: id, ProjectID: testProject, Harness: domain.HarnessAgy,
				WorkspacePath: t.TempDir(), Permissions: tc.previous,
			}); err != nil {
				t.Fatal(err)
			}
			if _, err := svc.SetConfigOption(ctx, id, tc.configID, ports.ChatConfigOptionValue{Select: tc.value}); err != nil {
				t.Fatal(err)
			}
			stored, err := st.ConversationForSession(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if stored.Settings.ApprovalMode != tc.want {
				t.Fatalf("stored approval = %q, want %q", stored.Settings.ApprovalMode, tc.want)
			}
			if tc.value == "ao-auto-approve" && conv.mode != tc.reported {
				t.Fatalf("agy mode = %q, want AO's choice kept from Antigravity", conv.mode)
			}
		})
	}
}

// agyCatalogConversation reports a fixed agy mode list beside a model option.
type agyCatalogConversation struct {
	*fakeConversation
	modes []string
	mode  string
}

func (c *agyCatalogConversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	return c.catalog(), nil
}

func (c *agyCatalogConversation) SetConfigOption(context.Context, string, ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	return c.catalog(), nil
}

func (c *agyCatalogConversation) catalog() []ports.ChatConfigOption {
	modes := make([]ports.ChatConfigOptionChoice, 0, len(c.modes))
	for _, mode := range c.modes {
		modes = append(modes, ports.ChatConfigOptionChoice{Value: mode})
	}
	return []ports.ChatConfigOption{
		{ID: "model", Category: "model", Current: ports.ChatConfigOptionValue{Select: "gemini"}, Choices: []ports.ChatConfigOptionChoice{{Value: "gemini"}}},
		{ID: "mode", Category: "mode", Current: ports.ChatConfigOptionValue{Select: c.mode}, Choices: modes},
	}
}

// `agy acp` runs AO's Auto as accept-edits and also offers its own auto, so its
// mode list would replace the Auto-approve picker with Accept edits once the chat
// opens. The composer keeps AO's picker; the separate server keeps its list.
func TestAgyACPModeListStaysOutOfTheComposer(t *testing.T) {
	for _, tc := range []struct {
		name     string
		modes    []string
		current  string
		wantMode bool
	}{
		{"agy acp", []string{"default", "accept-edits", "auto", "plan"}, "accept-edits", false},
		{"separate server", []string{"default", "auto_edit", "yolo"}, "yolo", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			created, err := st.CreateSession(ctx, domain.SessionRecord{
				ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessAgy,
				Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
			})
			if err != nil {
				t.Fatal(err)
			}
			id := created.ID
			conv := &agyCatalogConversation{fakeConversation: newFakeConversation(), modes: tc.modes, mode: tc.current}
			svc := chatsvc.New(chatsvc.Options{
				Store: st, Sessions: st,
				Drivers: fakeRegistry{driver: fakeDriver{conv: conv}},
				Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
			})
			t.Cleanup(func() { _ = svc.Stop(ctx, id) })
			if _, err := svc.Start(ctx, chatsvc.StartConfig{
				SessionID: id, ProjectID: testProject, Harness: domain.HarnessAgy,
				WorkspacePath: t.TempDir(), Permissions: domain.PermissionModeAuto,
			}); err != nil {
				t.Fatal(err)
			}
			hasMode := func(options []ports.ChatConfigOption) bool {
				for _, option := range options {
					if option.ID == "mode" {
						return true
					}
				}
				return false
			}
			listed, err := svc.ConfigOptions(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if hasMode(listed) != tc.wantMode || len(listed) == 0 || listed[0].ID != "model" {
				t.Fatalf("listed options = %+v, want mode list %v and the model option", listed, tc.wantMode)
			}
			set, err := svc.SetConfigOption(ctx, id, "model", ports.ChatConfigOptionValue{Select: "gemini"})
			if err != nil {
				t.Fatal(err)
			}
			if hasMode(set) != tc.wantMode {
				t.Fatalf("options after a model pick = %+v, want mode list %v", set, tc.wantMode)
			}
			stored, err := st.ConversationForSession(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			// agy acp's accept-edits echo and the separate server's yolo both keep Auto.
			if stored.Settings.ApprovalMode != domain.PermissionModeAuto {
				t.Fatalf("stored approval = %q, want auto", stored.Settings.ApprovalMode)
			}
		})
	}
}

type claudeRootConversation struct {
	*fakeConversation
	mode string
}

func (c *claudeRootConversation) ProviderModeFor(mode ports.PermissionMode) string {
	if mode == ports.PermissionModeBypassPermissions {
		return "acceptEdits"
	}
	return string(mode)
}

func (c *claudeRootConversation) ListConfigOptions(context.Context) ([]ports.ChatConfigOption, error) {
	return []ports.ChatConfigOption{{
		ID: "mode", Current: ports.ChatConfigOptionValue{Select: c.mode},
		Choices: []ports.ChatConfigOptionChoice{{Value: "default"}, {Value: "acceptEdits"}, {Value: "plan"}},
	}}, nil
}

func (c *claudeRootConversation) SetConfigOption(ctx context.Context, id string, value ports.ChatConfigOptionValue) ([]ports.ChatConfigOption, error) {
	if id == "mode" {
		c.mode = value.Select
	}
	return c.ListConfigOptions(ctx)
}

func TestSetConfigOptionKeepsFullAccessThatClaudeRunsAsAcceptEdits(t *testing.T) {
	for _, tc := range []struct {
		name, configID, value, reported string
		want                            domain.PermissionMode
	}{
		{"Plan keeps it", "mode", "plan", "acceptEdits", domain.PermissionModeBypassPermissions},
		{"leaving Plan returns to it", "mode", "bypass-permissions", "plan", domain.PermissionModeBypassPermissions},
		{"picked Manual in Plan", "mode", "default", "plan", domain.PermissionModeDefault},
		{"picked accept-edits in Plan", "mode", "acceptEdits", "plan", domain.PermissionModeAcceptEdits},
		{"model change", "model", "sonnet", "acceptEdits", domain.PermissionModeBypassPermissions},
		{"picked accept-edits", "mode", "acceptEdits", "acceptEdits", domain.PermissionModeAcceptEdits},
		{"provider left the mode", "model", "haiku", "default", domain.PermissionModeDefault},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			created, err := st.CreateSession(ctx, domain.SessionRecord{
				ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
				Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
			})
			if err != nil {
				t.Fatal(err)
			}
			conv := &claudeRootConversation{fakeConversation: newFakeConversation(), mode: tc.reported}
			svc := chatsvc.New(chatsvc.Options{
				Store: st, Sessions: st,
				Drivers: fakeRegistry{driver: fakeDriver{conv: conv}},
				Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
			})
			t.Cleanup(func() { _ = svc.Stop(ctx, created.ID) })
			if _, err := svc.Start(ctx, chatsvc.StartConfig{
				SessionID: created.ID, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
				WorkspacePath: t.TempDir(), Permissions: domain.PermissionModeBypassPermissions,
			}); err != nil {
				t.Fatal(err)
			}
			offered := func(options []ports.ChatConfigOption) bool {
				return slices.ContainsFunc(options[0].Choices, func(choice ports.ChatConfigOptionChoice) bool {
					return choice.PermissionMode == domain.PermissionModeBypassPermissions
				})
			}
			listed, err := svc.ConfigOptions(ctx, created.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got := offered(listed); got != (tc.reported == "plan") {
				t.Fatalf("Full access offered = %v in mode %q", got, tc.reported)
			}
			after, err := svc.SetConfigOption(ctx, created.ID, tc.configID, ports.ChatConfigOptionValue{Select: tc.value})
			if err != nil {
				t.Fatal(err)
			}
			if got := offered(after); got != (tc.value == "plan") {
				t.Fatalf("Full access offered = %v after picking %q", got, tc.value)
			}
			if tc.value == "bypass-permissions" && conv.mode != "acceptEdits" {
				t.Fatalf("provider mode = %q, want acceptEdits", conv.mode)
			}
			stored, err := st.ConversationForSession(ctx, created.ID)
			if err != nil {
				t.Fatal(err)
			}
			if stored.Settings.ApprovalMode != tc.want {
				t.Fatalf("saved approval = %q, want %q", stored.Settings.ApprovalMode, tc.want)
			}
		})
	}
}
