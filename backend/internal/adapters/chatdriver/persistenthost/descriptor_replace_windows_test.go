//go:build windows

package persistenthost

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func writeTestRecord(t *testing.T, dataDir string, pid int) string {
	t.Helper()
	if err := writeDescriptor(dataDir, Descriptor{Version: ProtocolVersion, SessionID: "s1", Protocol: ProtocolACP, PID: pid}); err != nil {
		t.Fatal(err)
	}
	dir, err := hostDir(dataDir, "s1")
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, "host.json")
}

// The T-31 dev-app failure: a starter read the stale host.json while the new
// host replaced it. On Windows the rename over an open file fails with
// "access denied", so the new host exited before it published its record.
func TestWriteDescriptorWaitsForAReaderOfTheOldRecord(t *testing.T) {
	dataDir := t.TempDir()
	path := writeTestRecord(t, dataDir, 1)
	reader, err := os.Open(path) // The same share mode as os.ReadFile.
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(100 * time.Millisecond)
		_ = reader.Close()
	}()

	if err := writeDescriptor(dataDir, Descriptor{Version: ProtocolVersion, SessionID: "s1", Protocol: ProtocolACP, PID: 2}); err != nil {
		t.Fatalf("writeDescriptor while a reader holds the old record: %v", err)
	}
	raw, err := os.ReadFile(path)
	var d Descriptor
	if err == nil {
		err = json.Unmarshal(raw, &d)
	}
	if err != nil || d.PID != 2 {
		t.Fatalf("record = %s, %v; want pid 2", raw, err)
	}
}

func TestWriteDescriptorStopsRetryingAfterTheLimit(t *testing.T) {
	old := descriptorReplaceLimit
	t.Cleanup(func() { descriptorReplaceLimit = old })
	descriptorReplaceLimit = 100 * time.Millisecond
	dataDir := t.TempDir()
	path := writeTestRecord(t, dataDir, 1)
	reader, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reader.Close() }()

	start := time.Now()
	err = writeDescriptor(dataDir, Descriptor{Version: ProtocolVersion, SessionID: "s1", Protocol: ProtocolACP, PID: 2})
	if !isDescriptorReplaceBusy(err) {
		t.Fatalf("writeDescriptor error = %v, want the sharing error", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("retry took %v, want about the 100ms limit", elapsed)
	}
	tmps, _ := filepath.Glob(filepath.Join(filepath.Dir(path), ".host.json.tmp-*"))
	if len(tmps) != 0 {
		t.Fatalf("temporary record left behind: %v", tmps)
	}
}

// A starter polls the stale record every 5ms while it waits. This reader polls
// faster, so each write meets an open handle often.
func TestWriteDescriptorSurvivesAPollingStarter(t *testing.T) {
	dataDir := t.TempDir()
	writeTestRecord(t, dataDir, 1)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				_, _ = readDescriptorOnce(dataDir, "s1")
				time.Sleep(time.Millisecond)
			}
		}
	}()
	defer func() { close(stop); wg.Wait() }()

	for pid := 2; pid < 52; pid++ {
		if err := writeDescriptor(dataDir, Descriptor{Version: ProtocolVersion, SessionID: "s1", Protocol: ProtocolACP, PID: pid}); err != nil {
			t.Fatalf("write %d while a starter polls: %v", pid, err)
		}
	}
}

func TestDescriptorReplaceRetryIsOnlyForWindowsSharingErrors(t *testing.T) {
	for _, err := range []error{
		&os.LinkError{Op: "rename", Err: windows.ERROR_ACCESS_DENIED},
		&os.LinkError{Op: "rename", Err: windows.ERROR_SHARING_VIOLATION},
	} {
		if !isDescriptorReplaceBusy(err) {
			t.Fatalf("isDescriptorReplaceBusy(%v) = false", err)
		}
	}
	for _, err := range []error{
		nil,
		errors.New("other"),
		&os.LinkError{Op: "rename", Err: windows.ERROR_PATH_NOT_FOUND},
		&os.LinkError{Op: "rename", Err: windows.ERROR_DISK_FULL},
	} {
		if isDescriptorReplaceBusy(err) {
			t.Fatalf("isDescriptorReplaceBusy(%v) = true", err)
		}
	}
}
