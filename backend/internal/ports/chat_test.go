package ports

import (
	"errors"
	"reflect"
	"testing"
)

func TestChatProviderFailureNormalizesProviderCopy(t *testing.T) {
	for _, tc := range []struct {
		name, title, detail, wantMessage string
	}{
		{"title and detail", " Access denied ", " Choose a plan. ", "Access denied\n\nChoose a plan."},
		{"detail only", "", "Connection closed", "Connection closed"},
		{"duplicate detail", "Quota reached", " Quota reached ", "Quota reached"},
		{"empty", "", "", "Provider error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			failure := NewChatProviderFailure(tc.title, tc.detail, ErrChatAuthRequired)
			if failure.Error() != tc.wantMessage {
				t.Fatalf("failure = %#v / %q", failure, failure.Error())
			}
			if !errors.Is(failure, ErrChatAuthRequired) || errors.Is(NewChatProviderFailure(tc.title, tc.detail, nil), ErrChatAuthRequired) {
				t.Fatal("authentication must follow the typed cause, not provider prose")
			}
		})
	}
}

func TestMissingCapabilitiesForPermissions(t *testing.T) {
	caps := ChatCapabilities{
		ChatCapabilityStreaming: true,
		ChatCapabilityInterrupt: true,
		ChatCapabilityResume:    true,
	}

	if got := MissingCapabilitiesForPermissions(caps, PermissionModeDefault); !reflect.DeepEqual(
		got, []ChatCapability{ChatCapabilityApprovals},
	) {
		t.Fatalf("default missing = %v, want approvals", got)
	}
	if got := MissingCapabilitiesForPermissions(caps, PermissionModeBypassPermissions); len(got) != 0 {
		t.Fatalf("bypass missing = %v, want none", got)
	}
	if got := MissingCapabilitiesForPermissions(caps, PermissionModeAuto); !reflect.DeepEqual(
		got, []ChatCapability{ChatCapabilityApprovals},
	) {
		t.Fatalf("auto missing = %v, want approvals", got)
	}

	caps[ChatCapabilityAutoApproves] = true
	if got := MissingCapabilitiesForPermissions(caps, PermissionModeAuto); len(got) != 0 {
		t.Fatalf("auto-approving auto missing = %v, want none", got)
	}
	for _, mode := range []PermissionMode{PermissionModeDefault, PermissionModeAcceptEdits} {
		if got := MissingCapabilitiesForPermissions(caps, mode); !reflect.DeepEqual(
			got, []ChatCapability{ChatCapabilityApprovals},
		) {
			t.Fatalf("auto-approving %s missing = %v, want approvals", mode, got)
		}
	}

	delete(caps, ChatCapabilityInterrupt)
	if got := MissingCapabilitiesForPermissions(caps, PermissionModeBypassPermissions); !reflect.DeepEqual(
		got, []ChatCapability{ChatCapabilityInterrupt},
	) {
		t.Fatalf("bypass missing = %v, want interrupt", got)
	}
}
