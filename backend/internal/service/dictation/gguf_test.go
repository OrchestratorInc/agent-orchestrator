package dictation

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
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
import os
import sys
import time

# Each pass takes FAKE_SECONDS on a clock only the fake moves.
clock = 0.0
time.monotonic = lambda: clock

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
        global clock
        clock += float(os.environ.get("FAKE_SECONDS", "0"))
        return _Text("batch:" + str(language))
    def stream(self, language=None):
        return _Stream(language)
    def close(self):
        pass

class _Vad:
    def stream_reset(self):
        self.frames = 0
    def stream_feed(self, frame):
        self.frames += 1
        if self.frames == 20000 // 512:
            print("heard", file=sys.stderr, flush=True)
        return type("R", (), {"probs": [0.9]})()

class Model:
    def __init__(self, path, backend=None):
        self.backend = os.environ.get("FAKE_BACKEND", "Vulkan0")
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

// A model that cannot stream shows text while the speaker is still talking, unless
// the machine is too slow to transcribe the open segment again and again.
func TestGGUFWorkerShowsLiveTextWithoutStreamingSupport(t *testing.T) {
	python, err := exec.LookPath("python")
	if err != nil {
		t.Skip("python is not available")
	}
	for _, test := range []struct {
		name, backend, seconds string
		live                   []bool // whether each recording in turn shows text before it stops
	}{
		{"gpu", "Vulkan0", "0.5", []bool{true, true}},
		{"slow gpu stops after measuring", "Vulkan0", "6", []bool{true, false}},
		{"fast cpu starts after measuring", "CPU", "0.5", []bool{false, true}},
		{"slow cpu", "CPU", "6", []bool{false, false}},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "transcribe_cpp.py"), []byte(fmt.Sprintf(fakeTranscribe, "False")), 0o600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, python, "-u", "-c", ggufWorkerScript, "model.gguf", "vad.gguf")
			cmd.Env = append(os.Environ(), "PYTHONPATH="+dir, "FAKE_BACKEND="+test.backend, "FAKE_SECONDS="+test.seconds)
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			stdout, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			stderr, err := cmd.StderrPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = stdin.Close(); _ = cmd.Wait() }()
			// The fake reports the last full frame of each recording, which the worker
			// reaches only after any live text that recording shows.
			heard := make(chan struct{}, len(test.live))
			go func() {
				defer close(heard)
				scanner := bufio.NewScanner(stderr)
				for scanner.Scan() {
					if scanner.Text() == "heard" {
						heard <- struct{}{}
					}
				}
			}()
			events := make(chan Event, 32)
			go func() {
				defer close(events)
				scanner := bufio.NewScanner(stdout)
				for scanner.Scan() {
					var event Event
					if json.Unmarshal(scanner.Bytes(), &event) == nil {
						events <- event
					}
				}
			}()
			until := func(kind string) (text bool) {
				t.Helper()
				for event := range events {
					if event.Type == kind {
						return text
					}
					text = text || event.Type == "text"
					if event.Type == "error" {
						t.Fatalf("worker failed: %s", event.Message)
					}
				}
				t.Fatalf("worker ended before %q", kind)
				return false
			}
			audio := make([]byte, 20000*4)
			for i := 0; i < 20000; i++ {
				binary.LittleEndian.PutUint32(audio[i*4:], math.Float32bits(0.1))
			}
			for i, live := range test.live {
				fmt.Fprintln(stdin, `{"type":"start"}`)
				until("listening")
				fmt.Fprintf(stdin, `{"type":"audio","audio":%q}`+"\n", base64.StdEncoding.EncodeToString(audio))
				<-heard
				fmt.Fprintln(stdin, `{"type":"stop"}`)
				if got := until("finishing"); got != live {
					t.Fatalf("recording %d showed live text: %v, want %v", i+1, got, live)
				}
				until("end")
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
