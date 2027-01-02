package dictation

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func installedModel(t *testing.T, s *Service, id string) {
	t.Helper()
	m, ok := findModel(id)
	if !ok {
		t.Fatal("unknown fixture")
	}
	for _, path := range []string{s.python(), filepath.Join(filepath.Dir(filepath.Dir(s.python())), fermionLock.marker), filepath.Join(s.modelPath(m), "config.json"), filepath.Join(s.modelPath(m), "packed_manifest.json"), filepath.Join(s.root, id+".ready")} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("test"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func InstallTestModel(t *testing.T, s *Service, id string) string {
	t.Helper()
	installedModel(t, s, id)
	return s.python()
}

func TestModelsSelectionAndDeletion(t *testing.T) {
	dir := t.TempDir()
	s := New(dir)
	defer s.Close()
	if err := s.Select(context.Background(), "../../other"); err == nil {
		t.Fatal("accepted unknown model")
	}
	if err := s.Select(context.Background(), "phonon-2.5-en"); err == nil {
		t.Fatal("selected absent model")
	}
	installedModel(t, s, "phonon-2.5")
	installedModel(t, s, "phonon-2.5-en")
	if err := s.Select(context.Background(), "phonon-2.5-en"); err != nil {
		t.Fatal(err)
	}
	restored := New(dir)
	defer restored.Close()
	if statusForTest(t, restored).Selected != "phonon-2.5-en" {
		t.Fatal("selection was not persisted")
	}
	if err := s.Delete(context.Background(), "phonon-2.5-en"); err == nil {
		t.Fatal("deleted selected model")
	}
	for _, m := range models[:2] {
		blobs := filepath.Join(s.hubCache(m), "blobs")
		if err := os.MkdirAll(blobs, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(blobs, "archive"), []byte("cached"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Delete(context.Background(), "phonon-2.5"); err != nil {
		t.Fatal(err)
	}
	if s.installed(models[0]) {
		t.Fatal("deleted model still ready")
	}
	if fileExists(s.hubCache(models[0])) || !fileExists(filepath.Join(s.hubCache(models[1]), "blobs", "archive")) || !s.installed(models[1]) {
		t.Fatal("deletion must remove only the requested model and its Hub repository cache")
	}
	s.recording = true
	if err := s.Select(context.Background(), "phonon-2.5-en"); err == nil {
		t.Fatal("switched during recording")
	}
	if err := s.Install(context.Background(), "phonon-2.5"); err == nil {
		t.Fatal("installed during recording")
	}
	if _, err := s.Open(context.Background(), ""); err == nil {
		t.Fatal("opened second recording")
	}
}
func TestModelDownloadsIgnoreTheUsersHuggingFaceToken(t *testing.T) {
	t.Setenv("HF_TOKEN", "expired")
	t.Setenv("HF_HUB_DISABLE_IMPLICIT_TOKEN", "0")
	s := New(t.TempDir())
	defer s.Close()
	disabled := false
	for _, entry := range s.env(false) {
		switch entry {
		case "HF_HUB_DISABLE_IMPLICIT_TOKEN=0":
			disabled = false
		case "HF_HUB_DISABLE_IMPLICIT_TOKEN=1":
			disabled = true
		}
	}
	if !disabled {
		t.Fatal("public model downloads send the user's Hugging Face token")
	}
}

func TestPartialInstallationIsNotReady(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	installedModel(t, s, "phonon-2.5")
	if err := os.Remove(filepath.Join(s.root, "phonon-2.5.ready")); err != nil {
		t.Fatal(err)
	}
	if s.installed(models[0]) {
		t.Fatal("interrupted install is ready")
	}
	if err := s.Select(context.Background(), "phonon-2.5"); err == nil {
		t.Fatal("selected interrupted install")
	}
}
func TestSelectionRejectsNativeOnOtherPlatforms(t *testing.T) {
	if runtime.GOOS == "darwin" {
		t.Skip("native macOS is available")
	}
	s := New(t.TempDir())
	defer s.Close()
	if err := s.Select(context.Background(), "native-macos"); err == nil {
		t.Fatal("accepted native on another platform")
	}
}

type bufferCloser struct{ strings.Builder }

func (*bufferCloser) Close() error { return nil }
func TestAudioAndFinishProtocol(t *testing.T) {
	input := &bufferCloser{}
	session := &Session{worker: &worker{input: input}}
	if err := session.Audio(make([]byte, 3200)); err != nil {
		t.Fatal(err)
	}
	if err := session.Finish(); err != nil {
		t.Fatal(err)
	}
	if err := session.Finish(); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(strings.NewReader(input.String()))
	var audio, stop map[string]string
	if err := decoder.Decode(&audio); err != nil {
		t.Fatal(err)
	}
	if audio["type"] != "audio" {
		t.Fatal(audio)
	}
	if err := decoder.Decode(&stop); err != nil {
		t.Fatal(err)
	}
	if stop["type"] != "stop" {
		t.Fatal(stop)
	}
	if err := decoder.Decode(&stop); err != io.EOF {
		t.Fatal("duplicate finish", err)
	}
	if err := session.Audio(make([]byte, 4)); err == nil {
		t.Fatal("accepted audio after stop")
	}
}
func TestAudioLimits(t *testing.T) {
	for _, size := range []int{0, 3, 64004} {
		t.Run(strconv.Itoa(size), func(t *testing.T) {
			session := &Session{worker: &worker{input: &bufferCloser{}}}
			if session.Audio(make([]byte, size)) == nil {
				t.Fatal("accepted invalid audio")
			}
		})
	}
	session := &Session{worker: &worker{input: &bufferCloser{}}, bytes: 16000 * 4 * 300}
	if session.Audio(make([]byte, 4)) == nil {
		t.Fatal("accepted overlong audio")
	}
}
func TestCancelAndCloseStopOwnedProcesses(t *testing.T) {
	s := New(t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	s.cancelInstall = cancel
	s.CancelInstall()
	if ctx.Err() == nil {
		t.Fatal("installer not cancelled")
	}
	workerCtx, workerCancel := context.WithCancel(context.Background())
	s.worker = &worker{cancel: workerCancel}
	s.Close()
	if workerCtx.Err() == nil {
		t.Fatal("worker not cancelled")
	}
	if err := s.Install(context.Background(), "phonon-2.5"); err == nil {
		t.Fatal("installed after shutdown")
	}
}

func TestPlatformSupportExplainsLimits(t *testing.T) {
	cases := []struct {
		name      string
		env       hostEnv
		supported bool
		reason    string
	}{
		{"macos14-arm64", hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14}, true, ""},
		{"macos11-arm64", hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 11}, true, ""},
		{"macos10-arm64", hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 10}, false, "Needs macOS 11 or later"},
		{"linux-glibc-2.35", hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 35}, true, ""},
		{"linux-glibc-2.27", hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 27}, true, ""},
		{"linux-glibc-2.26", hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 26}, false, "Needs glibc 2.27 or later"},
		{"linux-musl", hostEnv{goos: "linux", goarch: "amd64", musl: true}, false, "Needs glibc Linux (musl is not supported)"},
		{"unsupported-arch", hostEnv{goos: "freebsd", goarch: "amd64"}, false, "Local speech models are not supported on this platform"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			supported, reason := platformSupport(tc.env)
			if supported != tc.supported || reason != tc.reason {
				t.Fatalf("got (%v, %q), want (%v, %q)", supported, reason, tc.supported, tc.reason)
			}
		})
	}
	if got := computeFor(hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14}); got != "mlx" {
		t.Fatalf("apple silicon compute = %q, want mlx", got)
	}
	if got := computeFor(hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 13}); got != "cpu" {
		t.Fatalf("macOS 13 compute = %q, want cpu", got)
	}
	if got := computeFor(hostEnv{goos: "linux", goarch: "amd64"}); got != "cpu" {
		t.Fatalf("linux compute = %q, want cpu", got)
	}
}

func TestStatusReportsPlatformAndUnload(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	s.host = hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 26}
	status := statusForTest(t, s)
	if status.Platform != "linux" || status.Arch != "amd64" || status.Supported ||
		status.PlatformReason != "Needs glibc 2.27 or later" || status.Compute != "cpu" || status.Loaded {
		t.Fatalf("unexpected platform status: %+v", status)
	}
	cancelled := false
	s.worker = &worker{cancel: func() { cancelled = true }}
	if !statusForTest(t, s).Loaded {
		t.Fatal("a loaded worker is not reported")
	}
	if err := s.Unload(context.Background()); err != nil {
		t.Fatal(err)
	}
	if s.worker != nil || !cancelled || statusForTest(t, s).Loaded {
		t.Fatal("unload did not release the worker")
	}
	s.recording = true
	if err := s.Unload(context.Background()); err == nil {
		t.Fatal("unloaded during a recording")
	}
}

func TestLanguageIsValidatedPerEngine(t *testing.T) {
	phonon, _ := findModel("phonon-2.5")
	english, _ := findModel("phonon-2.5-en")
	whisper, ok := findModel("handy-computer/whisper-small-gguf")
	if !ok {
		t.Fatal("missing whisper fixture")
	}
	qwen, ok := findModel("handy-computer/Qwen3-ASR-0.6B-gguf")
	if !ok {
		t.Fatal("missing Qwen3 fixture")
	}
	cases := []struct {
		name     string
		model    modelSpec
		language string
		want     string
	}{
		{"automatic", phonon, "", ""},
		{"phonon cannot force a language", phonon, "de-DE", "cannot be forced"},
		{"english phonon cannot force one either", english, "de", "cannot be forced"},
		{"whisper takes a language", whisper, "de-DE", ""},
		{"whisper refuses an unknown one", whisper, "xx", "does not support"},
		{"Qwen3 takes Hindi", qwen, "hi-IN", ""},
		{"Qwen3 does not cover Bengali", qwen, "bn", "does not support"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := languageSupported(tc.model, normalizeLanguage(tc.language))
			if tc.want == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want an error containing %q", err, tc.want)
			}
		})
	}
}

func TestStartCommandCarriesTheLanguage(t *testing.T) {
	if got := startCommand(""); got != "{\"type\":\"start\"}\n" {
		t.Fatalf("automatic start = %q", got)
	}
	if got := startCommand("de"); got != "{\"type\":\"start\",\"language\":\"de\"}\n" {
		t.Fatalf("forced start = %q", got)
	}
}

func TestOpenRefusesAForcedLanguagePhononCannotHonor(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	installedModel(t, s, "phonon-2.5")
	s.selected = "phonon-2.5"
	if _, err := s.Open(context.Background(), "de"); err == nil || !strings.Contains(err.Error(), "cannot be forced") {
		t.Fatalf("got %v", err)
	}
	if s.worker != nil {
		t.Fatal("started a worker for a refused language")
	}
}

func TestStatusReportsLanguageControlPerModel(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	for _, m := range statusForTest(t, s).Models {
		wants := m.ID == "native-macos" || strings.Contains(m.ID, "/")
		if m.LanguageControl != wants {
			t.Fatalf("%s language control = %v, want %v", m.ID, m.LanguageControl, wants)
		}
	}
}

func TestStatusReportsPhononLanguages(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	wants := map[string]int{"phonon-2.5": 25, "phonon-2.5-en": 1}
	for _, m := range statusForTest(t, s).Models {
		want, ok := wants[m.ID]
		if !ok {
			continue
		}
		delete(wants, m.ID)
		if len(m.Languages) != want || !slices.Contains(m.Languages, "en") || slices.Contains(m.Languages, "hi") {
			t.Fatalf("%s languages = %v, want %d with English and without Hindi", m.ID, m.Languages, want)
		}
	}
	if len(wants) > 0 {
		t.Fatalf("status is missing %v", wants)
	}
}

func TestSharedLanguagePreferencePersistenceAndResolution(t *testing.T) {
	dir := t.TempDir()
	s := New(dir)
	defer s.Close()
	if got := statusForTest(t, s).Language; got != "" {
		t.Fatalf("initial language = %q, want empty", got)
	}
	if err := s.SetLanguage(context.Background(), "it_IT"); err != nil {
		t.Fatal(err)
	}
	if got := statusForTest(t, s).Language; got != "it-IT" {
		t.Fatalf("language = %q, want it-IT", got)
	}
	restored := New(dir)
	defer restored.Close()
	if got := statusForTest(t, restored).Language; got != "it-IT" {
		t.Fatalf("restored language = %q, want it-IT", got)
	}
	phonon, _ := findModel("phonon-2.5")
	whisper, _ := findModel("handy-computer/whisper-small-gguf")
	parakeetEn, _ := findModel("handy-computer/parakeet-unified-en-0.6b-gguf")
	if got, err := restored.resolveOpenLanguage(phonon, "", false); err != nil || got != "" {
		t.Fatalf("phonon implicit language = (%q, %v), want (\"\", nil)", got, err)
	}
	if got, err := restored.resolveOpenLanguage(whisper, "", false); err != nil || got != "it" {
		t.Fatalf("whisper implicit language = (%q, %v), want (\"it\", nil)", got, err)
	}
	if got, err := restored.resolveOpenLanguage(parakeetEn, "", false); err != nil || got != "" {
		t.Fatalf("english-only parakeet implicit language = (%q, %v), want (\"\", nil)", got, err)
	}
	if _, err := restored.resolveOpenLanguage(phonon, "it", true); err == nil {
		t.Fatal("explicit forced language on phonon must fail")
	}
	if err := restored.SetLanguage(context.Background(), "system"); err != nil {
		t.Fatal(err)
	}
	cleared := statusForTest(t, restored)
	if cleared.Language != "" || !cleared.LanguageConfigured {
		t.Fatalf("cleared status = (%q, %v), want (\"\", true)", cleared.Language, cleared.LanguageConfigured)
	}
	if err := restored.SetLanguageIfUnset(context.Background(), "de"); err != nil {
		t.Fatal(err)
	}
	if got := statusForTest(t, restored).Language; got != "" {
		t.Fatalf("ifUnset overwrote explicit automatic choice: got %q, want empty", got)
	}
	if err := restored.SetLanguage(context.Background(), "fr"); err != nil {
		t.Fatal(err)
	}
	if err := restored.SetLanguageIfUnset(context.Background(), "it"); err != nil {
		t.Fatal(err)
	}
	if got := statusForTest(t, restored).Language; got != "fr" {
		t.Fatalf("ifUnset overwrote saved language: got %q, want fr", got)
	}
	for _, bad := range []string{"../etc/passwd", "en;rm", "-de", "de-", "de--DE", strings.Repeat("a", 33)} {
		if err := restored.SetLanguage(context.Background(), bad); err == nil {
			t.Fatalf("accepted invalid language %q", bad)
		}
	}
}

func TestModelAvailabilityAndDarwinFallbackLock(t *testing.T) {
	phonon, ok := findModel("phonon-2.5")
	if !ok {
		t.Fatal("missing phonon-2.5")
	}
	parakeet, ok := findModel("handy-computer/parakeet-tdt-0.6b-v3-gguf")
	if !ok {
		t.Fatal("missing parakeet")
	}

	mlxLock, mlxCPU := fermionLockFor(hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14})
	cpuLock, armCPU := fermionLockFor(hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 13})
	if mlxCPU || !armCPU || mlxLock.marker == "" || cpuLock.marker == "" || mlxLock.marker == cpuLock.marker {
		t.Fatalf("expected distinct MLX and CPU-torch locks for macOS 14 vs 13 arm64 (mlxCPU=%v armCPU=%v)", mlxCPU, armCPU)
	}

	cases := []struct {
		name              string
		env               hostEnv
		phononAvailable   bool
		phononReason      string
		parakeetAvailable bool
		parakeetReason    string
	}{
		{"macos14-arm64", hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14}, true, "", true, ""},
		{"macos13-arm64", hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 13}, true, "", true, ""},
		{"macos12-arm64", hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 12}, true, "", true, ""},
		{"macos11-arm64", hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 11}, false, "Needs macOS 12 or later", true, ""},
		{"linux-glibc-2.35", hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 35}, true, "", true, ""},
		{"linux-glibc-2.27", hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 27}, false, "Needs glibc 2.28 or later", true, ""},
		{"linux-glibc-2.26", hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 26}, false, "Needs glibc 2.28 or later", false, "Needs glibc 2.27 or later"},
		{"linux-musl", hostEnv{goos: "linux", goarch: "amd64", musl: true}, false, "Needs glibc Linux (musl is not supported)", false, "Needs glibc Linux (musl is not supported)"},
		{"unsupported-arch", hostEnv{goos: "freebsd", goarch: "amd64"}, false, "Local speech models are not supported on this platform", false, "Local speech models are not supported on this platform"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pAvail, pReason := modelAvailability(phonon, tc.env)
			if pAvail != tc.phononAvailable || pReason != tc.phononReason {
				t.Fatalf("phonon: got (%v, %q), want (%v, %q)", pAvail, pReason, tc.phononAvailable, tc.phononReason)
			}
			gAvail, gReason := modelAvailability(parakeet, tc.env)
			if gAvail != tc.parakeetAvailable || gReason != tc.parakeetReason {
				t.Fatalf("parakeet: got (%v, %q), want (%v, %q)", gAvail, gReason, tc.parakeetAvailable, tc.parakeetReason)
			}
		})
	}

	s := New(t.TempDir())
	s.host = hostEnv{goos: "linux", goarch: "amd64", glibcMajor: 2, glibcMinor: 27}
	status, err := s.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var seenPhonon, seenParakeet bool
	for _, m := range status.Models {
		if m.ID == phonon.id {
			seenPhonon = true
			if m.Available || m.UnavailableReason != "Needs glibc 2.28 or later" {
				t.Fatalf("unexpected phonon status: %+v", m)
			}
		}
		if m.ID == parakeet.id {
			seenParakeet = true
			if !m.Available || m.UnavailableReason != "" {
				t.Fatalf("unexpected parakeet status: %+v", m)
			}
		}
	}
	if !seenPhonon || !seenParakeet {
		t.Fatal("missing expected catalog models in Status")
	}
	if err := s.Install(context.Background(), phonon.id); err == nil || !strings.Contains(err.Error(), "glibc 2.28") {
		t.Fatalf("expected glibc error from Install, got %v", err)
	}
}

func statusForTest(t *testing.T, s *Service) Status {
	t.Helper()
	status, err := s.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return status
}

func TestSelectedModelLoadsOnFirstRecordingAndStaysWarm(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX worker fixture")
	}
	dir := t.TempDir()
	s := New(dir)
	installedModel(t, s, "phonon-2.5-en")
	script := `#!/bin/sh
echo '{"type":"ready"}'
while IFS= read -r command; do
  case "$command" in
    *start*) echo '{"type":"listening"}' ;;
    *cancel*) echo '{"type":"text","text":"discard me"}'; echo '{"type":"cancelled"}' ;;
    *stop*) echo '{"type":"end","text":""}' ;;
  esac
done
`
	if err := os.WriteFile(s.python(), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(s.python(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := s.Select(context.Background(), "phonon-2.5-en"); err != nil {
		t.Fatal(err)
	}
	awaitEvent := func(w *worker, kind string) {
		t.Helper()
		select {
		case event := <-w.events:
			if event.Type != kind {
				t.Fatalf("got %q, want %q", event.Type, kind)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("waiting for %s", kind)
		}
	}
	if s.worker != nil || statusForTest(t, s).Preparing {
		t.Fatal("selection loaded the model before recording")
	}
	s.Close()
	s = New(dir)
	defer s.Close()
	if s.worker != nil || statusForTest(t, s).Preparing {
		t.Fatal("startup loaded the model before recording")
	}
	var prepared *worker
	for attempt := range 4 {
		session, err := s.Open(context.Background(), "")
		if err != nil {
			t.Fatal(err)
		}
		if attempt == 0 {
			prepared = session.worker
			awaitEvent(prepared, "ready")
		} else if session.worker != prepared {
			t.Fatal("reloaded warm model")
		}
		awaitEvent(prepared, "listening")
		if attempt < 2 {
			session.Close(false)
			continue
		}
		if err := session.Finish(); err != nil {
			t.Fatal(err)
		}
		awaitEvent(prepared, "end")
		session.Close(true)
	}
}

func TestOpenCanCancelWhileWorkerResets(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	s.worker = &worker{resetting: make(chan struct{}), cancel: func() {}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := s.Open(ctx, ""); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Open returned %v", err)
	}
}

func TestCancelledWorkerTimeoutReleasesWaiters(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	reader, writer := io.Pipe()
	events := make(chan Event)
	var once sync.Once
	w := &worker{input: writer, events: events, ready: true, cancel: func() {
		once.Do(func() { _ = reader.Close(); close(events) })
	}}
	s.worker = w
	s.recording = true
	session := &Session{svc: s, worker: w}
	session.Close(false)
	s.mu.Lock()
	done := w.resetting
	s.mu.Unlock()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("stuck reset blocked future recordings")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.worker != nil {
		t.Fatal("retained unresponsive worker")
	}
}

func TestCancellingWhileTheModelLoadsKeepsTheWorker(t *testing.T) {
	s := New(t.TempDir())
	reader, writer := io.Pipe()
	go func() { _, _ = io.Copy(io.Discard, reader) }()
	events := make(chan Event, 3)
	killed := make(chan struct{})
	var once sync.Once
	w := &worker{input: writer, events: events, done: make(chan struct{}), cancel: func() {
		once.Do(func() { close(killed); close(events); _ = reader.Close() })
	}}
	s.worker = w
	s.recording = true
	(&Session{svc: s, worker: w}).Close(false)
	s.mu.Lock()
	done := w.resetting
	s.mu.Unlock()
	select {
	case <-killed:
		t.Fatal("killed the worker while its model was still loading")
	case <-time.After(cancelTimeout + 200*time.Millisecond):
	}
	events <- Event{Type: "ready"}
	events <- Event{Type: "listening"}
	events <- Event{Type: "cancelled"}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("reset did not finish once the model was ready")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.worker != w {
		t.Fatal("discarded the loaded model")
	}
	s.stopWorker()
}

func TestModelIsNotInstalledUntilItsRuntimeIsFullyBuilt(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	installedModel(t, s, "phonon-2.5")
	m, _ := findModel("phonon-2.5")
	if !s.installed(m) {
		t.Fatal("fixture should be installed")
	}
	// A rebuild in progress leaves the interpreter and old model files but no runtime marker.
	if err := os.Remove(filepath.Join(filepath.Dir(filepath.Dir(s.python())), fermionLock.marker)); err != nil {
		t.Fatal(err)
	}
	if s.installed(m) {
		t.Fatal("half-built runtime reported as installed")
	}
}

func TestTinyASRInstallsAndTranscribes(t *testing.T) {
	clip := os.Getenv("AO_TINYASR_TEST_WAV")
	if clip == "" {
		t.Skip("set AO_TINYASR_TEST_WAV to a 16 kHz mono PCM16 clip; see .github/workflows/tinyasr.yml")
	}
	const id = "tinyasr/en-ru-uk"
	ctx := context.Background()
	s := New(t.TempDir())
	defer s.Close()
	if err := s.Install(ctx, id); err != nil {
		t.Fatal(err)
	}
	<-s.installDone
	if status := statusForTest(t, s); status.Error != "" {
		t.Fatal(status.Error)
	}
	if err := s.Select(ctx, id); err != nil {
		t.Fatal(err)
	}
	wav, err := os.ReadFile(clip)
	if err != nil {
		t.Fatal(err)
	}
	pcm := wav[bytes.Index(wav, []byte("data"))+8:]
	audio := make([]byte, 0, len(pcm)*2)
	for ; len(pcm) >= 2; pcm = pcm[2:] {
		sample := float32(int16(binary.LittleEndian.Uint16(pcm))) / 32768
		audio = binary.LittleEndian.AppendUint32(audio, math.Float32bits(sample))
	}
	session, err := s.Open(ctx, "en")
	if err != nil {
		t.Fatal(err)
	}
	for chunk := range slices.Chunk(audio, 3200) {
		if err := session.Audio(chunk); err != nil {
			t.Fatal(err)
		}
	}
	if err := session.Finish(); err != nil {
		t.Fatal(err)
	}
	for event := range session.Events() {
		if event.Type == "error" {
			t.Fatal(event.Message)
		}
		if event.Type == "end" {
			session.Close(true)
			t.Log(event.Text)
			if !strings.Contains(event.Text, "my fellow Americans") || !strings.Contains(event.Text, "what you can do for your country") {
				t.Fatalf("unexpected transcript %q", event.Text)
			}
			return
		}
	}
	t.Fatal("the engine stopped without a transcript")
}
