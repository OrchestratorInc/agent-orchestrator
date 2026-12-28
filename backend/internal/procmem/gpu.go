package procmem

import (
	"context"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// ProcessGPU is one process's GPU reading within a sample.
type ProcessGPU struct {
	UtilPercent  float64
	UtilMeasured bool
	MemoryBytes  uint64
}

// GPUSample is one machine-wide GPU reading. Supported is false where the
// platform offers no reading this process may take. PerProcessSupported says
// the collector can attribute utilization to processes; PerProcess may still
// be empty when no process is using the GPU, or on platforms that report only
// the device (macOS ioreg).
type GPUSample struct {
	Supported           bool
	PerProcessSupported bool
	UtilPercent         float64
	UsedBytes           uint64
	TotalBytes          uint64
	Name                string
	PerProcess          map[int]ProcessGPU
}

// CollectGPU reads one GPU sample on this platform. A nil runner uses exec.
func CollectGPU(ctx context.Context, run Runner) GPUSample {
	if run == nil {
		run = execRunner
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return collectPlatformGPU(ctx, run)
}

var (
	ioAcceleratorUtilPattern = regexp.MustCompile(`"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)`)
	ioAcceleratorMemPattern  = regexp.MustCompile(`"In use system memory"\s*=\s*(\d+)`)
)

// parseIOAccelerator reads device utilization and in-use memory from `ioreg`
// IOAccelerator output: the busiest accelerator's utilization, summed memory.
func parseIOAccelerator(out string) (util float64, used uint64, ok bool) {
	for _, match := range ioAcceleratorUtilPattern.FindAllStringSubmatch(out, -1) {
		value, err := strconv.ParseFloat(match[1], 64)
		if err != nil {
			continue
		}
		ok = true
		if value > util {
			util = value
		}
	}
	for _, match := range ioAcceleratorMemPattern.FindAllStringSubmatch(out, -1) {
		value, err := strconv.ParseUint(match[1], 10, 64)
		if err == nil {
			used += value
		}
	}
	return util, used, ok
}

// parseNvidiaGPU reads every `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,name`
// row. Multi-device machines sum utilization and memory across all devices, the
// same way per-process pmon and compute-app rows are summed per PID, so AO's
// share can never exceed the machine's.
func parseNvidiaGPU(out string) (util float64, used, total uint64, name string, ok bool) {
	var names []string
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Split(line, ",")
		if len(fields) < 4 {
			continue
		}
		utilValue, err := strconv.ParseFloat(strings.TrimSpace(fields[0]), 64)
		if err != nil {
			continue
		}
		usedMiB, err1 := strconv.ParseFloat(strings.TrimSpace(fields[1]), 64)
		totalMiB, err2 := strconv.ParseFloat(strings.TrimSpace(fields[2]), 64)
		if err1 != nil || err2 != nil {
			continue
		}
		rowName := strings.TrimSpace(strings.Join(fields[3:], ","))
		if rowName != "" && rowName != "N/A" {
			names = append(names, rowName)
		}
		util += utilValue
		used += uint64(usedMiB * 1024 * 1024)
		total += uint64(totalMiB * 1024 * 1024)
		ok = true
	}
	if !ok {
		return 0, 0, 0, "", false
	}
	return util, used, total, nvidiaDeviceName(names), true
}

// nvidiaDeviceName names the devices in driver order. Repeated models fold
// into "name × N"; mixed machines name each model once, in first-seen order.
func nvidiaDeviceName(names []string) string {
	type device struct {
		name  string
		count int
	}
	var devices []device
	for _, name := range names {
		found := false
		for i := range devices {
			if devices[i].name == name {
				devices[i].count++
				found = true
				break
			}
		}
		if !found {
			devices = append(devices, device{name: name, count: 1})
		}
	}
	parts := make([]string, 0, len(devices))
	for _, d := range devices {
		if d.count > 1 {
			parts = append(parts, d.name+" × "+strconv.Itoa(d.count))
		} else {
			parts = append(parts, d.name)
		}
	}
	return strings.Join(parts, " + ")
}

// parseNvidiaComputeApps reads `nvidia-smi --query-compute-apps=pid,used_memory` rows.
func parseNvidiaComputeApps(out string) map[int]uint64 {
	result := map[int]uint64{}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Split(line, ",")
		if len(fields) < 2 {
			continue
		}
		pid, err1 := strconv.Atoi(strings.TrimSpace(fields[0]))
		mib, err2 := strconv.ParseFloat(strings.TrimSpace(fields[1]), 64)
		if err1 != nil || err2 != nil || pid <= 0 {
			continue
		}
		result[pid] += uint64(mib * 1024 * 1024)
	}
	return result
}

// parseNvidiaPmon reads per-process SM utilization from `nvidia-smi pmon`
// table or CSV output. Rows whose SM column is "-" carry no reading.
func parseNvidiaPmon(out string) map[int]float64 {
	result := map[int]float64{}
	for _, line := range strings.Split(out, "\n") {
		var fields []string
		if strings.Contains(line, ",") {
			for _, field := range strings.Split(line, ",") {
				fields = append(fields, strings.TrimSpace(field))
			}
		} else {
			fields = strings.Fields(line)
		}
		if len(fields) < 4 {
			continue
		}
		pid, err := strconv.Atoi(fields[1])
		if err != nil || pid <= 0 || fields[3] == "-" {
			continue
		}
		if util, err := strconv.ParseFloat(fields[3], 64); err == nil {
			result[pid] += util
		}
	}
	return result
}

type lookPathFunc func(string) (string, error)

func collectNvidia(ctx context.Context, run Runner, lookPath lookPathFunc) GPUSample {
	path, err := lookPath("nvidia-smi")
	if err != nil {
		return GPUSample{}
	}
	out, err := run(ctx, path, "--query-gpu=utilization.gpu,memory.used,memory.total,name", "--format=csv,noheader,nounits")
	if err != nil {
		return GPUSample{}
	}
	util, used, total, name, ok := parseNvidiaGPU(string(out))
	if !ok {
		return GPUSample{}
	}
	sample := GPUSample{Supported: true, UtilPercent: util, UsedBytes: used, TotalBytes: total, Name: name, PerProcess: map[int]ProcessGPU{}}
	if appsOut, err := run(ctx, path, "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"); err == nil {
		for pid, memory := range parseNvidiaComputeApps(string(appsOut)) {
			entry := sample.PerProcess[pid]
			entry.MemoryBytes = memory
			sample.PerProcess[pid] = entry
		}
	}
	if pmonOut, err := run(ctx, path, "pmon", "-c", "1", "-s", "u"); err == nil {
		// pmon answered, even if empty: this platform measures per-process use,
		// so a process absent from it used none rather than being unmeasured.
		sample.PerProcessSupported = true
		for pid, processUtil := range parseNvidiaPmon(string(pmonOut)) {
			entry := sample.PerProcess[pid]
			entry.UtilPercent = processUtil
			entry.UtilMeasured = true
			sample.PerProcess[pid] = entry
		}
	}
	return sample
}
