package process

import (
	"errors"
	"sync"
	"testing"
	"time"
)

func TestTreeKillDoesNotBlockTheCaller(t *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	closeRelease := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(closeRelease)

	started := make(chan struct{})
	direct := make(chan struct{}, 1)
	returned := make(chan struct{})
	go func() {
		releaseTreeKill(func() error {
			close(started)
			<-release
			return errors.New("taskkill failed")
		}, func() { direct <- struct{}{} }, time.Hour)
		close(returned)
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("tree kill did not start")
	}
	select {
	case <-returned:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("tree kill blocked the caller")
	}
	select {
	case <-direct:
		t.Fatal("direct kill ran while the tree kill was still running")
	default:
	}
	closeRelease()
	select {
	case <-direct:
	case <-time.After(2 * time.Second):
		t.Fatal("direct kill did not run after the tree kill failed")
	}

	stalledRelease := make(chan struct{})
	var stalledOnce sync.Once
	closeStalled := func() { stalledOnce.Do(func() { close(stalledRelease) }) }
	t.Cleanup(closeStalled)
	stalledDirect := make(chan struct{}, 1)
	start := time.Now()
	releaseTreeKill(func() error {
		<-stalledRelease
		return nil
	}, func() { stalledDirect <- struct{}{} }, 30*time.Millisecond)
	select {
	case <-stalledDirect:
	case <-time.After(2 * time.Second):
		t.Fatal("direct kill did not run when the tree kill stalled")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("direct kill waited %s", elapsed)
	}
}
