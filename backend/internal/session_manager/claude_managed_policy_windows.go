//go:build windows

package sessionmanager

import (
	"context"

	"golang.org/x/sys/windows/registry"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

const (
	claudeWindowsPolicySubkey    = `SOFTWARE\Policies\ClaudeCode`
	claudeWindowsPolicyValueName = "Settings"
)

func readOSClaudeManagedPolicy(ctx context.Context) (admin, userPolicy claudeManagedPolicyDoc) {
	if ctx.Err() != nil {
		return claudeManagedPolicyDoc{}, claudeManagedPolicyDoc{}
	}
	admin = readClaudeWindowsPolicyKey(registry.LOCAL_MACHINE)
	if admin.unreadable || admin.hasPolicyContent || ctx.Err() != nil {
		return admin, claudeManagedPolicyDoc{}
	}
	userPolicy = readClaudeWindowsPolicyKey(registry.CURRENT_USER)
	return admin, userPolicy
}

func readClaudeWindowsPolicyKey(root registry.Key) claudeManagedPolicyDoc {
	key, err := registry.OpenKey(root, claudeWindowsPolicySubkey, registry.QUERY_VALUE)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return claudeManagedPolicyDoc{}
		}
		return claudeManagedPolicyDoc{unreadable: true}
	}
	defer func() { _ = key.Close() }()

	size, valType, err := key.GetValue(claudeWindowsPolicyValueName, nil)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return claudeManagedPolicyDoc{}
		}
		return claudeManagedPolicyDoc{unreadable: true}
	}
	if valType != registry.SZ && valType != registry.EXPAND_SZ {
		return claudeManagedPolicyDoc{}
	}
	if size > claudeManagedPolicyMaxBytes*2+2 {
		return claudeManagedPolicyDoc{unreadable: true}
	}
	raw, _, err := key.GetStringValue(claudeWindowsPolicyValueName)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) || errors.Is(err, registry.ErrUnexpectedType) {
			return claudeManagedPolicyDoc{}
		}
		return claudeManagedPolicyDoc{unreadable: true}
	}
	if len(raw) > claudeManagedPolicyMaxBytes {
		return claudeManagedPolicyDoc{unreadable: true}
	}
	return parseClaudeManagedPolicyJSON([]byte(raw), false)
}
