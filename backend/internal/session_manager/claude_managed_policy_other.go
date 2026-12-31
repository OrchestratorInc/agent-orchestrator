//go:build !darwin && !windows

package sessionmanager

import "context"

func readOSClaudeManagedPolicy(context.Context) (admin, userPolicy claudeManagedPolicyDoc) {
	return claudeManagedPolicyDoc{}, claudeManagedPolicyDoc{}
}
