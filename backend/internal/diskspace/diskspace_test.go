package diskspace

import (
	"path/filepath"
	"testing"
)

func TestLowAndCriticalScaleWithTheVolume(t *testing.T) {
	const tib = 1 << 40
	for _, tc := range []struct {
		name          string
		v             Volume
		low, critical bool
	}{
		{"large disk with room", Volume{Total: tib, Free: 6 * gib}, false, false},
		{"large disk getting full", Volume{Total: tib, Free: 4 * gib}, true, false},
		{"large disk full", Volume{Total: tib, Free: 100 * mib}, true, true},
		{"small disk mostly free", Volume{Total: 2 * gib, Free: gib}, false, false},
		{"small disk getting full", Volume{Total: 2 * gib, Free: 150 * mib}, true, false},
		{"small disk full", Volume{Total: 2 * gib, Free: 10 * mib}, true, true},
		{"small APFS disk that refuses writes", Volume{Total: 1500 * mib, Free: 36 * mib}, true, true},
		{"no more files", Volume{Total: tib, Free: tib / 2, NoInodes: true}, true, true},
		{"unknown size", Volume{}, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.v.Low() != tc.low || tc.v.Critical() != tc.critical {
				t.Fatalf("low, critical = %v, %v, want %v, %v", tc.v.Low(), tc.v.Critical(), tc.low, tc.critical)
			}
		})
	}
}

func TestReadUsesTheNearestExistingFolder(t *testing.T) {
	dir := t.TempDir()
	want, err := Read(dir)
	if err != nil || want.Total == 0 || want.ID == "" {
		t.Fatalf("Read = %+v, %v", want, err)
	}
	got, err := Read(filepath.Join(dir, "not", "there"))
	if err != nil || got.ID != want.ID {
		t.Fatalf("Read of a missing folder = %+v, %v, want volume %q", got, err, want.ID)
	}
}
