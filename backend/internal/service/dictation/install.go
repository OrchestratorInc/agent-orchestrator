package dictation

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type asset struct{ name, checksum string }

func uvAsset() (asset, bool) {
	return uvAssetFor(runtime.GOOS, runtime.GOARCH)
}

func uvAssetFor(goos, goarch string) (asset, bool) {
	assets := map[string]asset{
		"darwin/arm64":  {"uv-aarch64-apple-darwin.tar.gz", "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1"},
		"darwin/amd64":  {"uv-x86_64-apple-darwin.tar.gz", "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45"},
		"linux/arm64":   {"uv-aarch64-unknown-linux-gnu.tar.gz", "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef"},
		"linux/amd64":   {"uv-x86_64-unknown-linux-gnu.tar.gz", "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9"},
		"windows/amd64": {"uv-x86_64-pc-windows-msvc.zip", "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f"},
	}
	a, ok := assets[goos+"/"+goarch]
	return a, ok
}

// Install starts a cancellable, checksum-verified model installation.
func (s *Service) Install(requestCtx context.Context, id string) error {
	if err := requestCtx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := findModel(id)
	if !ok {
		return InvalidError("unknown model")
	}
	if available, reason := modelAvailability(m, s.host); !available {
		return ConflictError(reason)
	}
	if s.closed || s.recording || s.installing != "" || s.deleting != "" {
		return ConflictError("wait for dictation or installation to finish")
	}
	if s.installed(m) {
		return nil
	}
	s.stopWorker()
	// A leftover marker must not claim the model is ready while it is being fetched again.
	if !s.downloaded(m) {
		_ = os.Remove(s.marker(m))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Hour)
	s.cancelInstall = cancel
	s.installing = id
	s.stage, s.progressDone, s.progressTotal, s.stepFrom, s.stepTo = "Preparing runtime", 0, progressScale, 0, 0
	s.failure = ""
	s.installDone = make(chan struct{})
	go func() {
		defer cancel()
		err := s.install(ctx, m)
		s.mu.Lock()
		defer s.mu.Unlock()
		if err != nil {
			switch {
			case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.Is(err, context.DeadlineExceeded):
				s.failure = "Installation timed out. Check your connection and retry."
			case errors.Is(ctx.Err(), context.Canceled):
				s.failure = "Installation cancelled. You can retry."
			default:
				s.failure = err.Error()
			}
		}
		s.installing = ""
		s.stage, s.progressDone, s.progressTotal, s.stepFrom, s.stepTo = "", 0, 0, 0, 0
		s.cancelInstall = nil
		close(s.installDone)
	}()
	return nil
}
func (s *Service) install(ctx context.Context, m modelSpec) error {
	if m.gguf() {
		return s.installGGUF(ctx, m)
	}
	if m.tinyasrPack() {
		return s.installTinyASR(ctx, m)
	}
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return err
	}
	runtimePath := filepath.Dir(filepath.Dir(s.python()))
	lock, cpuTorch := fermionLockFor(s.host)
	marker := filepath.Join(runtimePath, lock.marker)
	needRuntime := !fileExists(marker) || !fileExists(s.python())
	// Only the work still to do counts toward the bar, so a second model starts from zero
	// and finishes at the end instead of skipping ahead.
	weights := make([]int64, 0, 4)
	if needRuntime && !fileExists(s.uvPath()) {
		weights = append(weights, 4)
	}
	if needRuntime {
		weights = append(weights, 8, 38)
	}
	download := !s.downloaded(m)
	if download {
		weights = append(weights, 50)
	}
	step := s.planInstall(weights...)
	if needRuntime {
		if !fileExists(s.uvPath()) {
			step("Downloading installer")
		}
		uv, err := s.ensureUV(ctx)
		if err != nil {
			return err
		}
		// Interrupted dependency installs are rebuilt; no half-installed runtime is used.
		if err := os.RemoveAll(runtimePath); err != nil {
			return err
		}
		step("Installing Python runtime")
		stopEasing := s.easeStep(10 * time.Second)
		err = s.run(ctx, uv, "venv", "--python", "3.12.16", runtimePath)
		stopEasing()
		if err != nil {
			return err
		}
		step("Installing speech engine (first download may take several minutes)")
		stopEasing = s.easeStep(60 * time.Second)
		err = s.installPackages(ctx, uv, s.python(), lock, cpuTorch)
		stopEasing()
		if err != nil {
			return err
		}
		if err := os.WriteFile(marker, []byte(runtimeVersion), 0o600); err != nil {
			return err
		}
	}
	if !download {
		return nil
	}
	step("Downloading and verifying " + m.name)
	// Fermion 0.2.15 pins each model's SHA-256 and verifies unpacked members.
	stopWatching := s.watchBlobs(s.hubCache(m), m.bytes)
	err := s.run(ctx, s.python(), "-c", "from fermion.cli import main; main()", "transcribe", m.id, "--download-only")
	stopWatching()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.WriteFile(s.marker(m), []byte(runtimeVersion), 0o600)
}
func uvName() string {
	if runtime.GOOS == "windows" {
		return "uv.exe"
	}
	return "uv"
}
func (s *Service) uvPath() string { return filepath.Join(s.root, "tools", "uv-0.14.0", uvName()) }
func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
func (s *Service) ensureUV(ctx context.Context) (string, error) {
	a, ok := uvAsset()
	if !ok {
		return "", errors.New("unsupported platform")
	}
	name := uvName()
	dest := s.uvPath()
	if _, err := os.Stat(dest); err == nil {
		return dest, nil
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return "", err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://github.com/astral-sh/uv/releases/download/0.14.0/"+a.name, http.NoBody)
	if err != nil {
		return "", err
	}
	response, err := (&http.Client{Timeout: 10 * time.Minute}).Do(request)
	if err != nil {
		return "", err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return "", errors.Errorf("runtime download returned HTTP %d", response.StatusCode)
	}
	archive, err := os.CreateTemp(filepath.Dir(dest), "download-*")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.Remove(archive.Name()) }()
	defer func() { _ = archive.Close() }()
	hash := sha256.New()
	received := &progressWriter{on: func(n int64) {
		if response.ContentLength > 0 {
			s.stepProgress(float64(n) / float64(response.ContentLength))
		}
	}}
	n, err := io.Copy(io.MultiWriter(archive, hash, received), io.LimitReader(response.Body, 100*1024*1024+1))
	if err != nil {
		return "", err
	}
	if n > 100*1024*1024 || hex.EncodeToString(hash.Sum(nil)) != a.checksum {
		return "", errors.New("runtime download failed checksum verification")
	}
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	output, err := os.OpenFile(dest+".tmp", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o700) //nolint:gosec // The checksum-verified runtime must be executable, accessible only to its owner.
	if err != nil {
		return "", err
	}
	defer func() { _ = os.Remove(dest + ".tmp") }()
	err = extractUV(archive, n, a.name, name, output)
	closeErr := output.Close()
	if err != nil {
		return "", err
	}
	if closeErr != nil {
		return "", closeErr
	}
	if err := os.Rename(dest+".tmp", dest); err != nil {
		return "", err
	}
	return dest, nil
}
func extractUV(archive *os.File, size int64, archiveName, name string, output io.Writer) error {
	copyBinary := func(reader io.Reader) error {
		n, err := io.Copy(output, io.LimitReader(reader, 100*1024*1024+1))
		if n > 100*1024*1024 {
			return errors.New("runtime binary exceeds limit")
		}
		return err
	}
	if strings.HasSuffix(archiveName, ".zip") {
		z, err := zip.NewReader(archive, size)
		if err != nil {
			return err
		}
		for _, file := range z.File {
			if file.Name != name && file.Name != strings.TrimSuffix(archiveName, ".zip")+"/"+name {
				continue
			}
			r, err := file.Open()
			if err != nil {
				return err
			}
			copyErr := copyBinary(r)
			closeErr := r.Close()
			if copyErr != nil {
				return copyErr
			}
			return closeErr
		}
	} else {
		gz, err := gzip.NewReader(archive)
		if err != nil {
			return err
		}
		defer func() { _ = gz.Close() }()
		tr := tar.NewReader(gz)
		for {
			h, err := tr.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return err
			}
			if h.Name == strings.TrimSuffix(archiveName, ".tar.gz")+"/"+name && h.Typeflag == tar.TypeReg {
				return copyBinary(tr)
			}
		}
	}
	return errors.New("runtime archive does not contain uv")
}
