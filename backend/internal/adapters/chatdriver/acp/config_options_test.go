package acp

import (
	"context"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func selectOption(id, name, current string, values ...string) acpsdk.SessionConfigOption {
	if len(values) == 0 {
		values = []string{current}
	}
	ungrouped := make(acpsdk.SessionConfigSelectOptionsUngrouped, 0, len(values))
	for _, value := range values {
		ungrouped = append(ungrouped, acpsdk.SessionConfigSelectOption{
			Value: acpsdk.SessionConfigValueId(value),
			Name:  value,
		})
	}
	return acpsdk.SessionConfigOption{
		Select: &acpsdk.SessionConfigOptionSelect{
			Id:           acpsdk.SessionConfigId(id),
			Name:         name,
			CurrentValue: acpsdk.SessionConfigValueId(current),
			Options:      acpsdk.SessionConfigSelectOptions{Ungrouped: &ungrouped},
		},
	}
}

func boolOption(id, name string, current bool) acpsdk.SessionConfigOption {
	return acpsdk.SessionConfigOption{
		Boolean: &acpsdk.SessionConfigOptionBoolean{
			Id:           acpsdk.SessionConfigId(id),
			Name:         name,
			CurrentValue: current,
		},
	}
}

// The session/update notification documents itself as a complete replacement
// "including removing an option", so an empty catalog from that channel is a
// real statement about the session and must apply verbatim. Swallowing it would
// leave a picker offering options the agent has withdrawn.
func TestReplaceConfigOptionsAppliesEmptyCatalogVerbatim(t *testing.T) {
	c := &conversation{capabilities: make(ports.ChatCapabilities)}
	c.replaceConfigOptions([]acpsdk.SessionConfigOption{selectOption("model", "Model", "sonnet")})
	if got := len(c.configOptions); got != 1 {
		t.Fatalf("seed catalog: got %d options, want 1", got)
	}

	c.replaceConfigOptions(nil)

	if got := len(c.configOptions); got != 0 {
		t.Fatalf("authoritative empty replacement was ignored: got %d options, want 0", got)
	}
}

// A non-empty replacement is authoritative too: switching models can add,
// change, or remove the other controls, so the new catalog replaces the old one
// wholesale rather than merging into it.
func TestReplaceConfigOptionsReplacesWholesale(t *testing.T) {
	c := &conversation{capabilities: make(ports.ChatCapabilities)}
	c.replaceConfigOptions([]acpsdk.SessionConfigOption{
		selectOption("model", "Model", "sonnet"),
		selectOption("effort", "Effort", "high"),
	})

	c.replaceConfigOptions([]acpsdk.SessionConfigOption{selectOption("model", "Model", "opus")})

	if got := len(c.configOptions); got != 1 {
		t.Fatalf("got %d options, want 1 — a non-empty update is a full replacement", got)
	}
	if got := c.configOptions[0].Current.Select; got != "opus" {
		t.Fatalf("current value not updated: got %q, want %q", got, "opus")
	}
	if !c.capabilities[ports.ChatCapabilityConfigOptions] {
		t.Fatal("config-options capability should be set by a non-empty catalog")
	}
}

// The bug this guards: an agent accepts session/set_config_option but answers
// without the rebuilt catalog. Wiping made the picker vanish; returning the
// pre-change catalog would show the old value for a change the agent already
// applied. Neither is acceptable — record the accepted value and keep the rest.
func TestApplyAcceptedConfigOptionRecordsSelectWithoutLosingCatalog(t *testing.T) {
	c := &conversation{capabilities: make(ports.ChatCapabilities)}
	c.replaceConfigOptions([]acpsdk.SessionConfigOption{
		selectOption("model", "Model", "sonnet", "sonnet", "opus"),
		selectOption("effort", "Effort", "high", "high", "low"),
	})

	c.applyAcceptedConfigOption("model", ports.ChatConfigOptionValue{Select: "opus"})

	if got := len(c.configOptions); got != 2 {
		t.Fatalf("catalog lost entries: got %d options, want 2", got)
	}
	if got := c.configOptions[0].Current.Select; got != "opus" {
		t.Fatalf("accepted value not recorded: got %q, want %q", got, "opus")
	}
	if got := c.configOptions[1].Current.Select; got != "high" {
		t.Fatalf("unrelated option was disturbed: got %q, want %q", got, "high")
	}
	if got := len(c.configOptions[0].Choices); got != 2 {
		t.Fatalf("choices dropped: got %d, want 2", got)
	}
}

func TestApplyAcceptedConfigOptionRecordsBoolean(t *testing.T) {
	c := &conversation{capabilities: make(ports.ChatCapabilities)}
	c.replaceConfigOptions([]acpsdk.SessionConfigOption{boolOption("fast", "Fast mode", false)})

	c.applyAcceptedConfigOption("fast", ports.ChatConfigOptionValue{Boolean: boolPtr(true)})

	current := c.configOptions[0].Current.Boolean
	if current == nil || !*current {
		t.Fatalf("accepted boolean not recorded: got %v, want true", current)
	}
}

// An id with no matching entry must leave the catalog untouched rather than
// inventing a row for an option the session never advertised.
func TestApplyAcceptedConfigOptionIgnoresUnknownID(t *testing.T) {
	c := &conversation{capabilities: make(ports.ChatCapabilities)}
	c.replaceConfigOptions([]acpsdk.SessionConfigOption{selectOption("model", "Model", "sonnet")})

	c.applyAcceptedConfigOption("nope", ports.ChatConfigOptionValue{Select: "whatever"})

	if got := len(c.configOptions); got != 1 {
		t.Fatalf("got %d options, want 1", got)
	}
	if got := c.configOptions[0].Current.Select; got != "sonnet" {
		t.Fatalf("catalog mutated by unknown id: got %q, want %q", got, "sonnet")
	}
}

func boolPtr(v bool) *bool { return &v }

// pi-acp sends its thinking levels as a config option and again as legacy
// session modes; the modes are not offered a second time as a "mode" option.
func TestNormalizeSessionOptionsSkipsModesThatRepeatAnOption(t *testing.T) {
	thinking := selectOption("thought_level", "Thinking", "low", "minimal", "low", "high")
	modes := &acpsdk.SessionModeState{CurrentModeId: "low", AvailableModes: []acpsdk.SessionMode{
		{Id: "minimal", Name: "Thinking: minimal"}, {Id: "low", Name: "Thinking: low"}, {Id: "high", Name: "Thinking: high"},
	}}
	for _, option := range normalizeSessionOptions([]acpsdk.SessionConfigOption{thinking}, nil, modes) {
		if option.ID == "mode" {
			t.Fatalf("mode option %+v repeats the thinking levels", option)
		}
	}
	// Modes of their own are still offered.
	modes.AvailableModes = []acpsdk.SessionMode{{Id: "ask", Name: "Ask"}, {Id: "code", Name: "Code"}}
	if got := normalizeSessionOptions([]acpsdk.SessionConfigOption{thinking}, nil, modes); len(got) != 2 {
		t.Fatalf("options = %+v, want the thinking option and the mode", got)
	}
}

// An agent can leave a mode itself and report only current_mode_update. The
// picker follows it there and nowhere else, keeping the mode's choices and the
// other options as they were.
func TestCurrentModeUpdateMovesOnlyTheModeOption(t *testing.T) {
	effort := selectOption("effort", "Effort", "high", "high", "low")
	sessionModes := &acpsdk.SessionModeState{CurrentModeId: "plan", AvailableModes: []acpsdk.SessionMode{
		{Id: "plan", Name: "Plan"}, {Id: "build", Name: "Build"},
	}}
	ownMode := selectOption("mode", "Mode", "plan", "plan", "build")
	for _, tc := range []struct {
		name    string
		options []acpsdk.SessionConfigOption
		modes   *acpsdk.SessionModeState
		mode    string
		want    string
	}{
		{name: "mode built from session modes", options: []acpsdk.SessionConfigOption{effort}, modes: sessionModes, mode: "build", want: "build"},
		{name: "agent's own mode option", options: []acpsdk.SessionConfigOption{effort, ownMode}, modes: sessionModes, mode: "build", want: "build"},
		{name: "mode not offered", options: []acpsdk.SessionConfigOption{effort}, modes: sessionModes, mode: "review", want: "plan"},
		{name: "no session modes", options: []acpsdk.SessionConfigOption{effort, ownMode}, mode: "build", want: "plan"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv := newTestConversation()
			conv.sessionID = "session-1"
			conv.legacyMode = tc.modes != nil
			conv.configOptions = normalizeSessionOptions(tc.options, nil, tc.modes)

			if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{SessionId: "session-1", Update: acpsdk.SessionUpdate{
				CurrentModeUpdate: &acpsdk.SessionCurrentModeUpdate{SessionUpdate: "current_mode_update", CurrentModeId: acpsdk.SessionModeId(tc.mode)},
			}}); err != nil {
				t.Fatal(err)
			}

			options, err := conv.ListConfigOptions(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if len(options) != 2 || options[0].ID != "effort" || options[0].Current.Select != "high" ||
				options[1].ID != "mode" || options[1].Current.Select != tc.want || len(options[1].Choices) != 2 {
				t.Fatalf("options = %+v, want effort high and mode %s with both choices", options, tc.want)
			}
			announced := false
			for len(conv.events) > 0 {
				announced = announced || (<-conv.events).Kind == ports.ChatEventConfigOptions
			}
			if announced != (tc.want != "plan") {
				t.Fatalf("config options event sent = %v, want it only when the mode moved", announced)
			}
		})
	}
}
