package dictation

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// A stand-in for the transcribe_cpp binding: it records the language the worker
// hands to the batch and streaming decoders instead of loading a model.
const fakeTranscribe = `import json

SUPPORTS_STREAMING = %s

class _Text:
    def __init__(self, text):
        self.text = text
        self.full = text

class _Stream:
    def __init__(self, language):
        self.language = language
    def feed(self, pcm):
        pass
    def finalize(self):
        pass
    def text(self):
        return _Text("stream:" + str(self.language))
    def reset(self):
        pass

class _Session:
    def run(self, pcm, language=None):
        return _Text("batch:" + str(language))
    def stream(self, language=None):
        return _Stream(language)
    def close(self):
        pass

class _Vad:
    def stream_reset(self):
        pass
    def stream_feed(self, frame):
        return type("R", (), {"probs": [0.9]})()

class Model:
    def __init__(self, path, backend=None):
        self.capabilities = type("C", (), {"max_audio_ms": 20000, "supports_streaming": SUPPORTS_STREAMING, "languages": ("en", "de")})()
    def vad_session(self, n_threads=1):
        return _Vad()
    def session(self):
        return _Session()

class OutputTruncated(Exception):
    pass

class InputTooLong(Exception):
    pass
`

// Runs the real gguf worker against the stand-in binding: the forced language
// must reach whichever decoder path the model uses.
func TestGGUFWorkerPassesTheForcedLanguageToTheDecoder(t *testing.T) {
	python, err := exec.LookPath("python")
	if err != nil {
		t.Skip("python is not available")
	}
	for _, streaming := range []bool{true, false} {
		t.Run(fmt.Sprintf("streaming=%v", streaming), func(t *testing.T) {
			dir := t.TempDir()
			flag := "False"
			if streaming {
				flag = "True"
			}
			if err := os.WriteFile(filepath.Join(dir, "transcribe_cpp.py"), []byte(fmt.Sprintf(fakeTranscribe, flag)), 0o600); err != nil {
				t.Fatal(err)
			}
			worker := filepath.Join(dir, "worker.py")
			if err := os.WriteFile(worker, []byte(ggufWorkerScript), 0o600); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(python, "-u", worker, "model.gguf", "vad.gguf")
			cmd.Env = append(os.Environ(), "PYTHONPATH="+dir)
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			var out bytes.Buffer
			cmd.Stdout = &out
			cmd.Stderr = &out
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			audio := make([]byte, 8000*4)
			for i := 0; i < 8000; i++ {
				binary.LittleEndian.PutUint32(audio[i*4:], math.Float32bits(0.1))
			}
			fmt.Fprintln(stdin, `{"type":"start","language":"de"}`)
			fmt.Fprintf(stdin, `{"type":"audio","audio":%q}`+"\n", base64.StdEncoding.EncodeToString(audio))
			fmt.Fprintln(stdin, `{"type":"stop"}`)
			_ = stdin.Close()
			if err := cmd.Wait(); err != nil {
				t.Fatalf("worker failed: %v\n%s", err, out.String())
			}
			want := "batch:de"
			if streaming {
				want = "stream:de"
			}
			if !strings.Contains(out.String(), want) {
				t.Fatalf("worker did not pass the language to the decoder, want %q in:\n%s", want, out.String())
			}
		})
	}
}

func TestGGUFCatalogIsPinnedAndPathsAreIsolated(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	seen := map[string]bool{}
	count := 0
	for _, m := range models {
		if seen[m.id] {
			t.Fatalf("duplicate model %s", m.id)
		}
		seen[m.id] = true
		if !m.gguf() {
			continue
		}
		count++
		if len(m.revision) != 40 || len(m.checksum) != 64 || m.bytes <= 0 || m.license == "" {
			t.Fatalf("unpinned model: %s", m.id)
		}
		if filepath.Base(m.filename) != m.filename {
			t.Fatalf("unsafe filename %s", m.filename)
		}
		rel, err := filepath.Rel(s.root, s.modelPath(m))
		if err != nil || strings.HasPrefix(rel, "..") {
			t.Fatal("model escapes root")
		}
		if filepath.Dir(s.marker(m)) != s.root {
			t.Fatal("marker escapes root")
		}
		seenLanguages := map[string]bool{}
		for _, language := range m.languages {
			if language == "" || language != normalizeLanguage(language) {
				t.Fatalf("%s lists %q, which is not a base language code", m.id, language)
			}
			if seenLanguages[language] {
				t.Fatalf("%s lists %s twice", m.id, language)
			}
			seenLanguages[language] = true
			if err := languageSupported(m, language); err != nil {
				t.Fatalf("%s rejects its own language %s: %v", m.id, language, err)
			}
		}
	}
	if count != 10 {
		t.Fatalf("catalog has %d models, expected 10", count)
	}
}

func TestGGUFCatalogCoversTheCoreLanguages(t *testing.T) {
	core := []string{"hi", "bn", "ta", "te", "mr", "ur", "ar", "es", "fr", "de", "pt", "ru", "ja", "ko", "zh", "vi", "id", "tr", "it"}
	for _, language := range core {
		if !slices.ContainsFunc(models, func(m modelSpec) bool {
			return m.gguf() && slices.Contains(m.languages, language)
		}) {
			t.Fatalf("no GGUF model supports %s", language)
		}
	}
}

func TestVerifiedDownloadRejectsCorruptionAndPreservesExistingFile(t *testing.T) {
	payload := "verified model"
	hash := sha256.Sum256([]byte(payload))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(payload)) }))
	defer server.Close()
	for _, tc := range []struct {
		name, checksum string
		size           int64
		valid          bool
	}{
		{"valid", hex.EncodeToString(hash[:]), int64(len(payload)), true},
		{"checksum", strings.Repeat("0", 64), int64(len(payload)), false},
		{"truncated", hex.EncodeToString(hash[:]), int64(len(payload) + 1), false},
		{"oversize", hex.EncodeToString(hash[:]), int64(len(payload) - 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			dest := filepath.Join(dir, "model.gguf")
			if err := os.WriteFile(dest, []byte("old model"), 0o600); err != nil {
				t.Fatal(err)
			}
			err := downloadVerified(context.Background(), server.URL, dest, tc.size, tc.checksum, nil)
			if (err == nil) != tc.valid {
				t.Fatalf("download error: %v", err)
			}
			data, err := os.ReadFile(dest)
			if err != nil {
				t.Fatal(err)
			}
			expected := "old model"
			if tc.valid {
				expected = payload
			}
			if string(data) != expected {
				t.Fatalf("content %q", data)
			}
			files, err := os.ReadDir(dir)
			if err != nil || len(files) != 1 {
				t.Fatal("temporary download leaked")
			}
		})
	}
}

func TestCancelledModelDownloadLeavesNoInstallation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dest := filepath.Join(t.TempDir(), "model.gguf")
	if err := downloadVerified(ctx, "http://127.0.0.1:1", dest, 10, strings.Repeat("0", 64), nil); err == nil {
		t.Fatal("ignored cancellation")
	}
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatal("cancelled model installed")
	}
}

func TestInterruptedModelDownloadCleansPartialFile(t *testing.T) {
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("partial"))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		close(started)
		<-r.Context().Done()
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dir := t.TempDir()
	done := make(chan error, 1)
	go func() {
		done <- downloadVerified(ctx, server.URL, filepath.Join(dir, "model.gguf"), 100, strings.Repeat("0", 64), nil)
	}()
	<-started
	cancel()
	if err := <-done; err == nil {
		t.Fatal("interrupted download succeeded")
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 0 {
		t.Fatal("partial model was retained")
	}
}

func TestGGUFDeletePreservesOtherModelsAndRuntime(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	first, _ := findModel("handy-computer/whisper-small-gguf")
	second, _ := findModel("handy-computer/parakeet-unified-en-0.6b-gguf")
	for _, path := range []string{s.ggufPython(), filepath.Join(filepath.Dir(filepath.Dir(s.ggufPython())), ggufLock.marker), s.vadPath(), s.modelPath(first), s.marker(first), s.modelPath(second), s.marker(second)} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("test"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if !s.installed(first) || !s.installed(second) {
		t.Fatal("models not recognized as installed")
	}
	s.selected = first.id
	if err := s.Delete(context.Background(), first.id); err == nil {
		t.Fatal("deleted selected model")
	}
	if err := s.Delete(context.Background(), second.id); err != nil {
		t.Fatal(err)
	}
	if !s.installed(first) || s.installed(second) {
		t.Fatal("delete affected another model or retained deleted model")
	}
	if err := s.Select(context.Background(), second.id); err == nil {
		t.Fatal("selected deleted model")
	}
}

func TestDownloadVerifiedReportsByteProgress(t *testing.T) {
	payload := strings.Repeat("speech", 4096)
	hash := sha256.Sum256([]byte(payload))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(payload)) }))
	defer server.Close()
	var last int64
	calls := 0
	err := downloadVerified(context.Background(), server.URL, filepath.Join(t.TempDir(), "model.gguf"), int64(len(payload)), hex.EncodeToString(hash[:]), func(done int64) {
		if done < last {
			t.Fatalf("progress went backwards: %d after %d", done, last)
		}
		last = done
		calls++
	})
	if err != nil {
		t.Fatal(err)
	}
	if calls == 0 || last != int64(len(payload)) {
		t.Fatalf("progress ended at %d of %d after %d reports", last, len(payload), calls)
	}
}

func TestWatchBlobsReportsGrowthCappedAtTotal(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	dir := filepath.Join(t.TempDir(), "blobs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	s.planInstall(1)("Downloading")
	stop := s.watchBlobs(dir, 100)
	if err := os.WriteFile(filepath.Join(dir, "abc.incomplete"), make([]byte, 250), 0o600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if status, err := s.Status(context.Background()); err == nil && status.ProgressTotal == progressScale && status.ProgressDone == progressScale {
			stop()
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	stop()
	t.Fatal("watcher never reported the capped progress")
}

func TestInstallProgressIsOneRangeThatNeverGoesBackwards(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	step := s.planInstall(1, 3)
	read := func() int64 {
		status, err := s.Status(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return status.ProgressDone
	}
	step("first")
	s.stepProgress(1)
	if got := read(); got != progressScale/4 {
		t.Fatalf("end of the first step = %d, want %d", got, progressScale/4)
	}
	step("second")
	if got := read(); got != progressScale/4 {
		t.Fatalf("starting the second step moved progress to %d", got)
	}
	s.stepProgress(0.5)
	half := read()
	s.stepProgress(0.1)
	if got := read(); got != half {
		t.Fatalf("progress went backwards from %d to %d", half, got)
	}
	s.stepProgress(1)
	if got := read(); got != progressScale {
		t.Fatalf("end of the last step = %d, want %d", got, progressScale)
	}
}

func TestTinyASRCatalogIsPinnedAndPathsAreIsolated(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	count := 0
	first := ""
	for _, m := range models {
		if !m.tinyasrPack() {
			continue
		}
		if first == "" {
			first = m.id
		}
		count++
		if len(m.revision) != 40 || len(m.checksum) != 64 || m.bytes <= 0 || m.license == "" {
			t.Fatalf("unpinned model: %s", m.id)
		}
		if got := strings.Join(m.languages, "-"); got != m.pack {
			t.Fatalf("model %s languages = %v, want pack %s", m.id, m.languages, m.pack)
		}
		rel, err := filepath.Rel(s.root, s.modelPath(m))
		if err != nil || strings.HasPrefix(rel, "..") {
			t.Fatal("model escapes root")
		}
	}
	if count != 38 || first != "tinyasr/en-ru-uk" {
		t.Fatalf("tinyasr catalog has %d models starting %q, want 38 starting tinyasr/en-ru-uk", count, first)
	}
	if tinyasrSourceVersion == "" || tinyasrVad.Size <= 0 || len(tinyasrVad.SHA256) != 64 || tinyasrPara.Size <= 0 || len(tinyasrPara.SHA256) != 64 {
		t.Fatalf("unpinned tinyasr shared assets: revision %q vad %+v para %+v", tinyasrSourceVersion, tinyasrVad, tinyasrPara)
	}
}

func TestTinyASRAvailabilityIsMacOSOnly(t *testing.T) {
	m, ok := findModel("tinyasr/en-ru-uk")
	if !ok {
		t.Fatal("tinyasr/en-ru-uk not in catalog")
	}
	for _, env := range []hostEnv{
		{goos: "linux", goarch: "arm64", glibcMajor: 2, glibcMinor: 35},
		{goos: "windows", goarch: "amd64"},
	} {
		if available, reason := modelAvailability(m, env); available || !strings.Contains(reason, "macOS") {
			t.Fatalf("%s: available=%v reason=%q, want macOS-only refusal", env.goos, available, reason)
		}
	}
	if available, reason := modelAvailability(m, hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14}); !available {
		t.Fatalf("darwin: unavailable (%s)", reason)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestTinyASRInstallDownloadsAndUnpacks(t *testing.T) {
	m := stubTinyASRDownloads(t)
	s := New(t.TempDir())
	defer s.Close()
	s.host = hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14}
	if err := s.installTinyASR(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(s.modelPath(m))
	if err != nil || string(data) != "fake pack model" {
		t.Fatalf("pack = %q, %v", data, err)
	}
	vad, err := os.ReadFile(s.tinyasrVadPath())
	if err != nil || string(vad) != "fake vad" {
		t.Fatalf("vad = %q, %v", vad, err)
	}
	if !s.downloaded(m) {
		t.Fatal("model not downloaded after install")
	}
}

// stubTinyASRDownloads replaces the pinned TinyASR assets and the HTTP client
// with small gzip fixtures served from memory for the life of the test.
func stubTinyASRDownloads(t *testing.T) modelSpec {
	t.Helper()
	gzipped := func(payload string) []byte {
		var buf bytes.Buffer
		w := gzip.NewWriter(&buf)
		_, _ = w.Write([]byte(payload))
		_ = w.Close()
		return buf.Bytes()
	}
	assetOf := func(b []byte) tinyasrAsset {
		sum := sha256.Sum256(b)
		return tinyasrAsset{Size: int64(len(b)), SHA256: hex.EncodeToString(sum[:])}
	}
	packGz, vadGz, paraGz := gzipped("fake pack model"), gzipped("fake vad"), gzipped("fake para")

	origVad, origPara, origClient := tinyasrVad, tinyasrPara, downloadClient
	t.Cleanup(func() { tinyasrVad, tinyasrPara, downloadClient = origVad, origPara, origClient })
	tinyasrVad = assetOf(vadGz)
	tinyasrVad.Filename = "silero_vad.onnx.gz"
	tinyasrPara = assetOf(paraGz)
	tinyasrPara.Filename = "tinypar.tpar.gz"
	index := slices.IndexFunc(models, func(m modelSpec) bool { return m.id == "tinyasr/en-ru-uk" })
	if index < 0 {
		t.Fatal("tinyasr/en-ru-uk not in catalog")
	}
	orig := models[index]
	t.Cleanup(func() { models[index] = orig })
	models[index].bytes = int64(len(packGz))
	models[index].checksum = assetOf(packGz).SHA256

	downloadClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var body []byte
		switch {
		case strings.HasSuffix(r.URL.Path, "/silero_vad.onnx.gz"):
			body = vadGz
		case strings.HasSuffix(r.URL.Path, "/tinypar.tpar.gz"):
			body = paraGz
		case strings.HasSuffix(r.URL.Path, "/en-ru-uk.tzf.gz"):
			body = packGz
		default:
			return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("")), Header: make(http.Header)}, nil
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(body)), ContentLength: int64(len(body)), Header: make(http.Header)}, nil
	})}
	return models[index]
}

func TestTinyASRInstallThroughService(t *testing.T) {
	m := stubTinyASRDownloads(t)
	s := New(t.TempDir())
	defer s.Close()
	s.host = hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14}
	if err := s.Install(context.Background(), m.id); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	done := s.installDone
	s.mu.Unlock()
	if done == nil {
		t.Fatal("install did not start")
	}
	<-done
	s.mu.Lock()
	failure, installing := s.failure, s.installing
	s.mu.Unlock()
	if failure != "" || installing != "" {
		t.Fatalf("install failure %q, still installing %q", failure, installing)
	}
	for path, want := range map[string]string{
		s.modelPath(m):      "fake pack model",
		s.tinyasrVadPath():  "fake vad",
		s.tinyasrParaPath(): "fake para",
	} {
		data, err := os.ReadFile(path)
		if err != nil || string(data) != want {
			t.Fatalf("%s = %q, %v; want %q", path, data, err, want)
		}
	}
	if !s.downloaded(m) {
		t.Fatal("TinyASR pack not marked downloaded after Service.Install")
	}
	if fileExists(s.uvPath()) {
		t.Fatal("TinyASR install must not download the Phonon/Python runtime")
	}
	if s.installed(m) {
		t.Fatal("pack reported installed before the user-installed runner exists")
	}
	if err := os.MkdirAll(filepath.Dir(s.tinyasrRunnerPath()), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.tinyasrRunnerPath(), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !s.installed(m) {
		t.Fatal("pack not installed once the runner is in place")
	}
}

func TestTinyASRInstallRejectsOtherPlatforms(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	s.host = hostEnv{goos: "linux", goarch: "arm64", glibcMajor: 2, glibcMinor: 35}
	err := s.Install(context.Background(), "tinyasr/en-ru-uk")
	if err == nil {
		t.Fatal("installed a TinyASR pack on Linux")
	}
	var conflict ConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("install error = %v, want ConflictError", err)
	}
	if !strings.Contains(err.Error(), "macOS") {
		t.Fatalf("install error = %v, want the availability reason", err)
	}
}

func TestTinyASRRunnerPathResolution(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	wantDefault := filepath.Join(s.root, "tinyasr", "ao-tinyasr")
	if got := s.tinyasrRunnerPath(); got != wantDefault {
		t.Fatalf("default runner path = %q, want %q", got, wantDefault)
	}
	if s.tinyasrRunnerInstalled() {
		t.Fatal("runner reported installed before any runner exists")
	}
	t.Setenv("AO_TINYASR_BIN", "relative/ao-tinyasr")
	if got := s.tinyasrRunnerPath(); got != wantDefault {
		t.Fatalf("relative AO_TINYASR_BIN = %q, want default %q", got, wantDefault)
	}
	runner := filepath.Join(t.TempDir(), "ao-tinyasr")
	if err := os.WriteFile(runner, []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_TINYASR_BIN", runner)
	if got := s.tinyasrRunnerPath(); got != runner {
		t.Fatalf("absolute AO_TINYASR_BIN = %q, want %q", got, runner)
	}
	if s.tinyasrRunnerInstalled() {
		t.Fatal("non-executable file reported as an installed runner")
	}
	if err := os.Chmod(runner, 0o700); err != nil {
		t.Fatal(err)
	}
	if !s.tinyasrRunnerInstalled() {
		t.Fatal("executable runner not reported installed")
	}
	status, err := s.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !status.TinyasrRunnerInstalled || status.TinyasrRunnerPath != runner {
		t.Fatalf("status runner = installed %v path %q, want true/%q", status.TinyasrRunnerInstalled, status.TinyasrRunnerPath, runner)
	}
}

func TestTinyASRSelectRequiresAvailability(t *testing.T) {
	s := New(t.TempDir())
	defer s.Close()
	m, ok := findModel("tinyasr/en-ru-uk")
	if !ok {
		t.Fatal("tinyasr/en-ru-uk not in catalog")
	}
	for _, path := range []string{s.modelPath(m), s.tinyasrVadPath(), s.marker(m)} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	s.host = hostEnv{goos: "linux", goarch: "arm64", glibcMajor: 2, glibcMinor: 35}
	err := s.Select(context.Background(), m.id)
	if err == nil {
		t.Fatal("selected an unavailable TinyASR pack")
	}
	var conflict ConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("select error = %v, want ConflictError", err)
	}
	if !strings.Contains(err.Error(), "macOS") {
		t.Fatalf("select error = %v, want the availability reason", err)
	}
	// The separate runner program must also be installed (it is not shipped
	// with Orchestrator); a dummy executable stands in for ao-tinyasr here.
	if err := os.MkdirAll(filepath.Dir(s.tinyasrRunnerPath()), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.tinyasrRunnerPath(), []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	s.host = hostEnv{goos: "darwin", goarch: "arm64", macOSMajor: 14}
	if err := s.Select(context.Background(), m.id); err != nil {
		t.Fatalf("select on macOS: %v", err)
	}
	if s.selected != m.id {
		t.Fatalf("selected = %q, want %s", s.selected, m.id)
	}
}
