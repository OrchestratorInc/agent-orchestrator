package procmem

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestParseIOAcceleratorStats(t *testing.T) {
	out := `"PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=5165400064,"Device Utilization %"=82,"In use system memory"=808894464}
"PerformanceStatistics" = {"Device Utilization %"=12,"In use system memory"=1024}`
	util, used, ok := parseIOAccelerator(out)
	if !ok || util != 82 {
		t.Fatalf("util = %v ok=%v, want busiest accelerator 82", util, ok)
	}
	if used != 808894464+1024 {
		t.Fatalf("used = %d, want summed in-use memory", used)
	}
	if _, _, ok := parseIOAccelerator("nothing here"); ok {
		t.Fatal("missing stats read as supported")
	}
}

func TestParseNvidiaGPU(t *testing.T) {
	util, used, total, name, ok := parseNvidiaGPU("42, 4096, 24576, NVIDIA GeForce RTX 4090\n")
	if !ok || util != 42 || used != 4096*1024*1024 || total != 24576*1024*1024 || name != "NVIDIA GeForce RTX 4090" {
		t.Fatalf("got util=%v used=%d total=%d name=%q ok=%v", util, used, total, name, ok)
	}
	if _, _, _, _, ok := parseNvidiaGPU("N/A, N/A, N/A, N/A\n"); ok {
		t.Fatal("N/A row read as a GPU")
	}
}

func TestParseNvidiaGPUAggregatesDevices(t *testing.T) {
	util, used, total, name, ok := parseNvidiaGPU("5, 1000, 8000, NVIDIA RTX A\n95, 2000, 8000, NVIDIA RTX A\n")
	if !ok || util != 100 {
		t.Fatalf("got util=%v ok=%v, want summed utilization 100", util, ok)
	}
	if used != 3000<<20 || total != 16000<<20 {
		t.Fatalf("got used=%d total=%d, want summed 3000 and 16000 MiB", used, total)
	}
	if name != "NVIDIA RTX A × 2" {
		t.Fatalf("name = %q, want repeated device named once with its count", name)
	}

	util, used, total, name, ok = parseNvidiaGPU("10, 512, 4096, GPU One\n20, 256, 4096, GPU Two\n30, 128, 4096, GPU One\n")
	if !ok || util != 60 || used != 896<<20 || total != 12288<<20 {
		t.Fatalf("got util=%v used=%d total=%d ok=%v, want summed heterogeneous devices", util, used, total, ok)
	}
	if name != "GPU One × 2 + GPU Two" {
		t.Fatalf("name = %q, want each device model in first-seen order", name)
	}
}

func TestParseNvidiaComputeApps(t *testing.T) {
	got := parseNvidiaComputeApps("pid, used_memory [MiB]\n1234, 512\n5678, 256\n")
	if got[1234] != 512*1024*1024 || got[5678] != 256*1024*1024 || len(got) != 2 {
		t.Fatalf("apps = %v", got)
	}
}

func TestParseNvidiaPmon(t *testing.T) {
	table := "# gpu pid type sm mem enc dec jpg ofa\n" +
		"# Idx # C G/M            %   %   %   %   %   %\n" +
		"    0   1234  C    55    10    0    0    0    0\n" +
		"    0   5678  C     -     -    -    -    -    -\n"
	got := parseNvidiaPmon(table)
	if got[1234] != 55 {
		t.Fatalf("pmon = %v, want 1234 at 55", got)
	}
	if _, present := got[5678]; present {
		t.Fatalf("dash row read as measured: %v", got)
	}
	csv := "idx, pid, type, sm, mem, enc, dec, jpg, ofa\n0, 99, C, 12, 3, 0, 0, 0, 0\n"
	if got := parseNvidiaPmon(csv); got[99] != 12 {
		t.Fatalf("csv pmon = %v, want 99 at 12", got)
	}
}

func TestCollectNvidiaWithoutSmiIsUnsupported(t *testing.T) {
	sample := collectNvidia(context.Background(), func(context.Context, string, ...string) ([]byte, error) {
		return nil, errors.New("ran")
	}, func(string) (string, error) { return "", errors.New("no nvidia-smi") })
	if sample.Supported {
		t.Fatal("missing nvidia-smi read as supported")
	}
}

func TestCollectNvidiaMergesPerProcessReadings(t *testing.T) {
	run := func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch {
		case len(args) > 0 && args[0] == "--query-gpu=utilization.gpu,memory.used,memory.total,name":
			return []byte("42, 4096, 24576, NVIDIA GeForce RTX 4090\n"), nil
		case len(args) > 0 && args[0] == "--query-compute-apps=pid,used_memory":
			return []byte("1234, 512\n"), nil
		case len(args) > 0 && args[0] == "pmon":
			return []byte("    0   1234  C    55    10    0    0    0    0\n"), nil
		}
		return nil, errors.New("unexpected command " + strings.Join(args, " "))
	}
	lookPath := func(name string) (string, error) {
		if name == "nvidia-smi" {
			return "/usr/bin/nvidia-smi", nil
		}
		return "", errors.New("not found")
	}
	sample := collectNvidia(context.Background(), run, lookPath)
	if !sample.Supported || sample.UtilPercent != 42 || sample.UsedBytes != 4096*1024*1024 || sample.TotalBytes != 24576*1024*1024 || sample.Name != "NVIDIA GeForce RTX 4090" {
		t.Fatalf("sample = %+v", sample)
	}
	if !sample.PerProcessSupported {
		t.Fatal("pmon answered but per-process utilization read as unsupported")
	}
	entry := sample.PerProcess[1234]
	if !entry.UtilMeasured || entry.UtilPercent != 55 || entry.MemoryBytes != 512*1024*1024 {
		t.Fatalf("per-process = %+v", entry)
	}
}

func TestCollectNvidiaAggregatesMultiGPUAndPerProcessConsistently(t *testing.T) {
	run := func(_ context.Context, _ string, args ...string) ([]byte, error) {
		switch {
		case len(args) > 0 && args[0] == "--query-gpu=utilization.gpu,memory.used,memory.total,name":
			return []byte("5, 1000, 8000, NVIDIA RTX A\n95, 2000, 8000, NVIDIA RTX A\n"), nil
		case len(args) > 0 && args[0] == "--query-compute-apps=pid,used_memory":
			return []byte("1234, 512\n1234, 256\n"), nil
		case len(args) > 0 && args[0] == "pmon":
			return []byte("    0   1234  C    55    10    0    0    0    0\n    1   1234  C    20    10    0    0    0    0\n"), nil
		}
		return nil, errors.New("unexpected command " + strings.Join(args, " "))
	}
	lookPath := func(string) (string, error) { return "/usr/bin/nvidia-smi", nil }
	sample := collectNvidia(context.Background(), run, lookPath)
	if !sample.Supported || !sample.PerProcessSupported || sample.UtilPercent != 100 {
		t.Fatalf("sample = %+v, want machine utilization summed across both devices", sample)
	}
	if sample.UsedBytes != 3000<<20 || sample.TotalBytes != 16000<<20 || sample.Name != "NVIDIA RTX A × 2" {
		t.Fatalf("sample = %+v, want summed device memory and combined name", sample)
	}
	entry := sample.PerProcess[1234]
	if !entry.UtilMeasured || entry.UtilPercent != 75 || entry.MemoryBytes != 768<<20 {
		t.Fatalf("per-process = %+v, want per-device shares summed per PID", entry)
	}
	if entry.UtilPercent > sample.UtilPercent {
		t.Fatalf("process utilization %.0f%% exceeds machine %.0f%%", entry.UtilPercent, sample.UtilPercent)
	}
}

func TestCollectNvidiaPerProcessCapabilityTracksPmon(t *testing.T) {
	newRun := func(pmonOut string, pmonErr error) Runner {
		return func(_ context.Context, _ string, args ...string) ([]byte, error) {
			switch {
			case len(args) > 0 && args[0] == "--query-gpu=utilization.gpu,memory.used,memory.total,name":
				return []byte("42, 4096, 8192, NVIDIA RTX 4090\n"), nil
			case len(args) > 0 && args[0] == "--query-compute-apps=pid,used_memory":
				return []byte(""), nil
			case len(args) > 0 && args[0] == "pmon":
				return []byte(pmonOut), pmonErr
			}
			return nil, errors.New("unexpected command " + strings.Join(args, " "))
		}
	}
	lookPath := func(string) (string, error) { return "/usr/bin/nvidia-smi", nil }

	// pmon returned its header only: no process uses the GPU, but the platform
	// does measure per-process use, so zero is measured idle rather than unknown.
	empty := collectNvidia(context.Background(), newRun("# gpu pid type sm mem enc dec jpg ofa\n", nil), lookPath)
	if !empty.Supported || !empty.PerProcessSupported || len(empty.PerProcess) != 0 {
		t.Fatalf("empty pmon sample = %+v, want supported per-process capability with no rows", empty)
	}
	// pmon unavailable: the machine reading stands, but per-process use is unmeasured.
	failed := collectNvidia(context.Background(), newRun("", errors.New("pmon unsupported")), lookPath)
	if !failed.Supported || failed.PerProcessSupported || failed.UtilPercent != 42 || len(failed.PerProcess) != 0 {
		t.Fatalf("failed pmon sample = %+v, want machine reading with per-process unsupported", failed)
	}
}

func TestParseIOAcceleratorZeroUtilizationIsSupported(t *testing.T) {
	out := `"PerformanceStatistics" = {"Device Utilization %"=0,"In use system memory"=2048}`
	util, used, ok := parseIOAccelerator(out)
	if !ok || util != 0 || used != 2048 {
		t.Fatalf("got util=%v used=%d ok=%v, want supported idle reading", util, used, ok)
	}
}

func TestNvidiaParsersAccumulateAcrossDevices(t *testing.T) {
	apps := parseNvidiaComputeApps("1234, 512\n1234, 256\n")
	if apps[1234] != 768*1024*1024 {
		t.Fatalf("apps = %v, want summed memory", apps)
	}
	pmon := parseNvidiaPmon("    0   1234  C    55    10    0    0    0    0\n    1   1234  C    20    10    0    0    0    0\n")
	if pmon[1234] != 75 {
		t.Fatalf("pmon = %v, want summed utilization", pmon)
	}
}
