package pr

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type fakeAdminMerge struct {
	allowed bool
	err     error
	refs    []ports.SCMPRRef
}

func (f *fakeAdminMerge) CanMergeAsAdmin(_ context.Context, ref ports.SCMPRRef) (bool, error) {
	f.refs = append(f.refs, ref)
	return f.allowed, f.err
}

func TestActionServiceMergeAccess(t *testing.T) {
	pr, _ := mergeableActionFixture()
	service := func(admin ports.SCMAdminMergeChecker) *ActionService {
		return NewActionService(ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, AdminMerge: admin})
	}

	admin := &fakeAdminMerge{allowed: true}
	got, err := service(admin).MergeAccess(context.Background(), "42", pr.URL)
	if err != nil || !got.CanMergeAsAdmin {
		t.Fatalf("allowed: got %+v, err %v", got, err)
	}
	if len(admin.refs) != 1 || admin.refs[0].Number != 42 || admin.refs[0].URL != pr.URL {
		t.Fatalf("refs = %#v", admin.refs)
	}

	// A provider that can't tell, or won't say, reads as not allowed.
	for _, providerErr := range []error{ports.ErrSCMUnsupported, ports.ErrSCMForbidden} {
		if got, err := service(&fakeAdminMerge{allowed: true, err: providerErr}).MergeAccess(context.Background(), "42", pr.URL); err != nil || got.CanMergeAsAdmin {
			t.Fatalf("%v: got %+v, err %v", providerErr, got, err)
		}
	}
	if got, err := service(nil).MergeAccess(context.Background(), "42", pr.URL); err != nil || got.CanMergeAsAdmin {
		t.Fatalf("no checker: got %+v, err %v", got, err)
	}

	if _, err := service(admin).MergeAccess(context.Background(), "7", pr.URL); !errors.Is(err, ErrPRNotFound) {
		t.Fatalf("other number: err = %v", err)
	}
	if _, err := service(admin).MergeAccess(context.Background(), "42", ""); !errors.Is(err, ErrInvalidPR) {
		t.Fatalf("no url: err = %v", err)
	}
}
