package dictation

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

//go:embed requirements/*.txt
var requirements embed.FS

type pythonLock struct {
	content []byte
	marker  string
}

type hostEnv struct {
	goos       string
	goarch     string
	macOSMajor int
	glibcMajor int
	glibcMinor int
	musl       bool
}

var glibcVersionPattern = regexp.MustCompile(`(?m)(\d+)\.(\d+)\s*$`)

func parseMacOSMajor(version string) int {
	major, _, _ := strings.Cut(strings.TrimSpace(version), ".")
	n, err := strconv.Atoi(major)
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

func parseLddOutput(out string) (glibcMajor, glibcMinor int, musl bool) {
	lower := strings.ToLower(out)
	if strings.Contains(lower, "musl") {
		return 0, 0, true
	}
	firstLine, _, _ := strings.Cut(strings.TrimSpace(out), "\n")
	if m := glibcVersionPattern.FindStringSubmatch(firstLine); len(m) == 3 {
		maj, err1 := strconv.Atoi(m[1])
		minor, err2 := strconv.Atoi(m[2])
		if err1 == nil && err2 == nil {
			return maj, minor, false
		}
	}
	return 0, 0, false
}

func detectHostEnv() hostEnv {
	env := hostEnv{goos: runtime.GOOS, goarch: runtime.GOARCH}
	switch env.goos {
	case "darwin":
		if out, err := process.Command("sysctl", "-n", "kern.osproductversion").Output(); err == nil {
			env.macOSMajor = parseMacOSMajor(string(out))
		}
	case "linux":
		if out, err := process.Command("ldd", "--version").CombinedOutput(); err == nil || len(out) > 0 {
			env.glibcMajor, env.glibcMinor, env.musl = parseLddOutput(string(out))
		}
		if !env.musl && env.glibcMajor == 0 {
			if matches, _ := filepath.Glob("/lib/ld-musl-*.so.1"); len(matches) > 0 {
				env.musl = true
			}
		}
	}
	return env
}

func readLock(name string) pythonLock {
	content, err := requirements.ReadFile("requirements/" + name + ".txt")
	if err != nil {
		panic(err)
	}
	digest := sha256.Sum256(content)
	return pythonLock{content: content, marker: "ao-ready-" + hex.EncodeToString(digest[:])}
}

func fermionLockFor(env hostEnv) (lock pythonLock, cpuTorch bool) {
	if _, supported := uvAssetFor(env.goos, env.goarch); !supported {
		return pythonLock{}, false
	}
	switch env.goos {
	case "linux":
		return readLock("fermion-linux"), true
	case "windows":
		return readLock("fermion-" + env.goos + "-" + env.goarch), true
	case "darwin":
		if env.goarch == "arm64" && env.macOSMajor > 0 && env.macOSMajor < 14 {
			return readLock("fermion-darwin-arm64-cpu"), true
		}
		return readLock("fermion-" + env.goos + "-" + env.goarch), false
	default:
		return pythonLock{}, false
	}
}

// platformSupport reports whether this machine can run any local speech model,
// with the reason a chooser can show when none can run. Engines have different
// minimums (GGUF needs glibc 2.27 or macOS 11, Phonon 2.28 or 12), so it follows
// the least demanding one that is actually available.
func platformSupport(env hostEnv) (supported bool, reason string) {
	if _, ok := uvAssetFor(env.goos, env.goarch); !ok {
		return false, "Local speech models are not supported on this platform"
	}
	for _, m := range models {
		if available, _ := modelAvailability(m, env); available {
			return true, ""
		}
	}
	switch env.goos {
	case "linux":
		if env.musl {
			return false, "Needs glibc Linux (musl is not supported)"
		}
		if env.glibcMajor > 0 {
			return false, "Needs glibc 2.27 or later"
		}
	case "darwin":
		if env.macOSMajor > 0 {
			return false, "Needs macOS 11 or later"
		}
	}
	return false, "Local speech models are not supported on this platform"
}

// computeFor names the accelerator local models use here: MLX on Apple
// silicon with macOS 14 or later, the CPU everywhere else.
func computeFor(env hostEnv) string {
	if env.goos == "darwin" && env.goarch == "arm64" && (env.macOSMajor == 0 || env.macOSMajor >= 14) {
		return "mlx"
	}
	return "cpu"
}

func modelAvailability(m modelSpec, env hostEnv) (available bool, reason string) {
	if m.tinyasrPack() {
		if env.goos != "darwin" {
			return false, "TinyASR dictation is available on macOS"
		}
		if env.macOSMajor > 0 && env.macOSMajor < 11 {
			return false, "Needs macOS 11 or later"
		}
		return true, ""
	}
	if _, supported := uvAssetFor(env.goos, env.goarch); !supported {
		return false, "Local speech models are not supported on this platform"
	}
	switch env.goos {
	case "linux":
		if env.musl {
			return false, "Needs glibc Linux (musl is not supported)"
		}
		if env.glibcMajor > 0 {
			minMinor := 28
			if m.gguf() {
				minMinor = 27
			}
			if env.glibcMajor < 2 || (env.glibcMajor == 2 && env.glibcMinor < minMinor) {
				return false, "Needs glibc 2." + strconv.Itoa(minMinor) + " or later"
			}
		}
	case "darwin":
		if env.macOSMajor > 0 {
			minMajor := 12
			if m.gguf() {
				minMajor = 11
			}
			if env.macOSMajor < minMajor {
				return false, "Needs macOS " + strconv.Itoa(minMajor) + " or later"
			}
		}
	}
	return true, ""
}

var currentHost = detectHostEnv()
var ggufLock = readLock("gguf")
var fermionLock, _ = fermionLockFor(currentHost)

func (s *Service) installPackages(ctx context.Context, uv, python string, lock pythonLock, cpuTorch bool) error {
	path := filepath.Join(filepath.Dir(filepath.Dir(python)), "requirements.txt")
	if err := os.WriteFile(path, lock.content, 0o600); err != nil {
		return err
	}
	args := []string{"pip", "install", "--python", python, "--require-hashes", "--only-binary", ":all:", "--no-deps", "-r", path}
	if cpuTorch {
		args = append(args, "--torch-backend", "cpu")
	}
	return s.run(ctx, uv, args...)
}
