//go:build darwin

package procmem

import (
	"errors"
	"os"
	"syscall"
	"testing"
	"unsafe"
)

func TestFootprintReadsThisProcess(t *testing.T) {
	if size := unsafe.Sizeof(rusageInfoV0{}); size != 96 {
		t.Fatalf("rusage_info_v0 is 96 bytes in <sys/resource.h>, mirror is %d", size)
	}
	got, err := Footprint(os.Getpid())
	if err != nil {
		t.Fatalf("Footprint(self): %v", err)
	}
	if got < 1<<20 {
		t.Fatalf("Footprint(self) = %d bytes, want at least 1 MiB", got)
	}
	if _, err := Footprint(0); err == nil {
		t.Fatal("Footprint(0) succeeded")
	}
	if os.Geteuid() != 0 {
		if _, err := Footprint(1); !errors.Is(err, syscall.EPERM) {
			t.Fatalf("Footprint(1) err = %v, want EPERM", err)
		}
	}
}
