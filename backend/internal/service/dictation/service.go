// Package dictation owns downloaded speech models and local inference processes.
package dictation

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

//go:embed worker.py
var workerScript string

//go:embed gguf_worker.py
var ggufWorkerScript string

//go:embed gguf-catalog.json
var ggufCatalog []byte

//go:embed tinyasr-catalog.json
var tinyasrCatalog []byte

const runtimeVersion = "0.2.15"

const (
	cancelTimeout = 2500 * time.Millisecond
	loadTimeout   = 2 * time.Minute
)

// Model describes a built-in or downloaded local recognizer.
type Model struct {
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	DownloadBytes     int64    `json:"downloadBytes"`
	Installed         bool     `json:"installed"`
	Available         bool     `json:"available"`
	UnavailableReason string   `json:"unavailableReason,omitempty"`
	Description       string   `json:"description,omitempty"`
	Languages         []string `json:"languages,omitempty"`
	License           string   `json:"license,omitempty"`
	// LanguageControl is true when the engine can be forced to one language.
	// Phonon recognizes its languages on its own; GGUF models take a decoder language.
	LanguageControl bool `json:"languageControl"`
	// Path is the downloaded pack directory for models the desktop helper runs.
	Path string `json:"path,omitempty"`
}

// Status reports model selection and live installation/recording state.
type Status struct {
	Selected           string  `json:"selected"`
	Language           string  `json:"language"`
	LanguageConfigured bool    `json:"languageConfigured,omitempty"`
	Models             []Model `json:"models"`
	Installing         string  `json:"installing"`
	Stage              string  `json:"stage"`
	// ProgressDone runs from 0 to ProgressTotal across the whole installation
	// (runtime, speech engine and model together) and never goes backwards. It
	// follows real bytes where they can be measured and eases toward the end of
	// a step where they cannot. ProgressTotal is zero when nothing is installing.
	ProgressDone  int64  `json:"progressDone"`
	ProgressTotal int64  `json:"progressTotal"`
	Error         string `json:"error"`
	Recording     bool   `json:"recording"`
	// Preparing is true while the selected local model is still loading into memory. Dictation
	// works then, but its first result waits for the load.
	Preparing bool `json:"preparing"`
	// Platform, Arch, Supported and PlatformReason say what this machine can run,
	// so a chooser can explain a limit instead of failing mid-recording.
	Platform       string `json:"platform"`
	Arch           string `json:"arch"`
	Supported      bool   `json:"supported"`
	PlatformReason string `json:"platformReason"`
	// Compute is the accelerator local models use here: "mlx" or "cpu".
	Compute string `json:"compute"`
	// Loaded is true while the selected local model is in memory.
	Loaded bool `json:"loaded"`
	// TinyasrRunnerInstalled reports whether the separate user-installed
	// ao-tinyasr program exists; TinyasrRunnerPath is where it is expected
	// (or the AO_TINYASR_BIN override), for display in Settings.
	TinyasrRunnerInstalled bool   `json:"tinyasrRunnerInstalled"`
	TinyasrRunnerPath      string `json:"tinyasrRunnerPath,omitempty"`
}

// Event carries a local recognizer result to its owning client.
type Event struct {
	Type    string `json:"type"`
	Text    string `json:"text"`
	Message string `json:"message,omitempty"`
}
type modelSpec struct {
	id, name, repo, directory                          string
	bytes                                              int64
	revision, filename, checksum, description, license string
	languages                                          []string
	pack                                               string
}

type tinyasrAsset struct {
	Filename string
	Size     int64
	SHA256   string
}

var tinyasrSourceVersion string
var tinyasrVad, tinyasrPara tinyasrAsset

var models = loadModels()

func loadModels() []modelSpec {
	var catalog struct {
		Models []struct {
			ID, Revision, Name, Filename, SHA256, Description, License string
			Size                                                       int64
			Languages                                                  []string
		}
	}
	if err := json.Unmarshal(ggufCatalog, &catalog); err != nil {
		panic(err)
	}
	result := make([]modelSpec, 0, 2+len(catalog.Models))
	result = append(result, []modelSpec{
		{id: "phonon-2.5", name: "Phonon 2.5 · 25 languages", repo: "FermionResearch__Phonon-2.5", directory: "model_phonon25_f25x1_48k_int6", bytes: 156181652, languages: []string{"bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro", "ru", "sk", "sl", "es", "sv", "uk"}},
		{id: "phonon-2.5-en", name: "Phonon 2.5 English", repo: "FermionResearch__Phonon-2.5-English", directory: "model_phonon25_en_pen2u1125_int6", bytes: 157616598, languages: []string{"en"}},
	}...)
	for _, m := range catalog.Models {
		result = append(result, modelSpec{id: m.ID, name: m.Name, bytes: m.Size, revision: m.Revision, filename: m.Filename, checksum: m.SHA256, description: m.Description, license: m.License, languages: m.Languages})
	}
	var tinyasr struct {
		Source        string
		SourceVersion string
		Vad           tinyasrAsset
		Para          tinyasrAsset
		Models        []struct {
			ID, Pack, Name, Filename, SHA256, Description, License string
			Size                                                   int64
			Languages                                              []string
		}
	}
	if err := json.Unmarshal(tinyasrCatalog, &tinyasr); err != nil {
		panic(err)
	}
	tinyasrSourceVersion = tinyasr.SourceVersion
	tinyasrVad, tinyasrPara = tinyasr.Vad, tinyasr.Para
	for _, m := range tinyasr.Models {
		result = append(result, modelSpec{id: m.ID, name: m.Name, repo: tinyasr.Source, bytes: m.Size, revision: tinyasr.SourceVersion, filename: m.Filename, checksum: m.SHA256, description: m.Description, license: m.License, languages: m.Languages, pack: m.Pack})
	}
	return result
}

func (m modelSpec) gguf() bool { return m.filename != "" && m.pack == "" }

func (m modelSpec) tinyasrPack() bool { return m.pack != "" }

func findModel(id string) (modelSpec, bool) {
	for _, m := range models {
		if m.id == id {
			return m, true
		}
	}
	return modelSpec{}, false
}

// InvalidError indicates a client supplied an unknown or invalid dictation target.
type InvalidError string

func (e InvalidError) Error() string { return string(e) }

// ConflictError indicates dictation state does not allow the requested action right now.
type ConflictError string

func (e ConflictError) Error() string { return string(e) }

type tailBuffer struct {
	mu  sync.Mutex
	max int
	buf []byte
}

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(p) >= b.max {
		b.buf = append(b.buf[:0], p[len(p)-b.max:]...)
		return len(p), nil
	}
	b.buf = append(b.buf, p...)
	if len(b.buf) > b.max {
		b.buf = append(b.buf[:0], b.buf[len(b.buf)-b.max:]...)
	}
	return len(p), nil
}

func (b *tailBuffer) lastLine() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	lines := bytes.Split(bytes.TrimSpace(b.buf), []byte("\n"))
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(string(lines[i]))
		if line != "" {
			return line
		}
	}
	return ""
}

// Service serializes model installation and owns the reusable inference worker.
type Service struct {
	mu                                                             sync.Mutex
	host                                                           hostEnv
	root, selected, language, installing, deleting, stage, failure string
	languageSet                                                    bool
	progressDone, progressTotal                                    int64
	stepFrom, stepTo                                               int64
	cancelInstall                                                  context.CancelFunc
	installDone                                                    chan struct{}
	worker                                                         *worker
	recording, closed                                              bool
}

func (s *Service) marker(m modelSpec) string {
	return filepath.Join(s.root, strings.ReplaceAll(m.id, "/", "--")+".ready")
}

// New restores the selection. Open loads the model for the first recording.
func New(dataDir string) *Service {
	s := &Service{host: currentHost, root: filepath.Join(dataDir, "dictation"), selected: "phonon-2.5"}
	if runtime.GOOS == "darwin" {
		s.selected = "native-macos"
	}
	if data, err := os.ReadFile(filepath.Join(s.root, "selected")); err == nil {
		id := strings.TrimSpace(string(data))
		if _, ok := findModel(id); ok || (id == "native-macos" && runtime.GOOS == "darwin") {
			s.selected = id
		}
	}
	if data, err := os.ReadFile(filepath.Join(s.root, "language")); err == nil {
		if lang, err := validateLanguagePreference(string(data)); err == nil {
			s.language = lang
			s.languageSet = true
		}
	}
	return s
}
func (s *Service) hubCache(m modelSpec) string {
	return filepath.Join(s.root, "models", "models--"+strings.ReplaceAll(m.repo, "__", "--"))
}
func (s *Service) modelPath(m modelSpec) string {
	if m.tinyasrPack() {
		return filepath.Join(s.tinyasrPackDir(m), "model.tzf")
	}
	if m.gguf() {
		return filepath.Join(s.root, "models", "gguf", strings.ReplaceAll(m.id, "/", "--"), m.filename)
	}
	return filepath.Join(s.root, "models", "speech", m.repo, m.directory)
}
func (s *Service) python() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(s.root, "runtime-"+runtimeVersion, "Scripts", "python.exe")
	}
	return filepath.Join(s.root, "runtime-"+runtimeVersion, "bin", "python")
}
func (s *Service) downloaded(m modelSpec) bool {
	if !fileExists(s.marker(m)) {
		return false
	}
	if m.tinyasrPack() {
		return fileExists(s.modelPath(m))
	}
	if m.gguf() {
		return fileExists(s.modelPath(m))
	}
	return fileExists(filepath.Join(s.modelPath(m), "config.json")) && fileExists(filepath.Join(s.modelPath(m), "packed_manifest.json"))
}
func (s *Service) installed(m modelSpec) bool {
	if m.tinyasrPack() {
		return s.host.goos == "darwin" && s.downloaded(m) && fileExists(s.tinyasrVadPath()) && s.tinyasrRunnerInstalled()
	}
	py := s.python()
	lock, _ := fermionLockFor(s.host)
	if m.gguf() {
		py, lock = s.ggufPython(), ggufLock
		if !fileExists(s.vadPath()) {
			return false
		}
	}
	return lock.marker != "" && s.downloaded(m) && fileExists(py) && fileExists(filepath.Join(filepath.Dir(filepath.Dir(py)), lock.marker))
}

// Status derives readiness from completed installations on disk.
func (s *Service) Status(ctx context.Context) (Status, error) {
	if err := ctx.Err(); err != nil {
		return Status{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	supported, reason := platformSupport(s.host)
	result := Status{
		Selected: s.selected, Language: s.language, LanguageConfigured: s.languageSet, Models: []Model{}, Installing: s.installing, Stage: s.stage,
		ProgressDone: s.progressDone, ProgressTotal: s.progressTotal, Error: s.failure, Recording: s.recording,
		Platform: s.host.goos, Arch: s.host.goarch, Supported: supported, PlatformReason: reason,
		Compute: computeFor(s.host), Loaded: s.worker != nil,
	}
	result.Preparing = s.worker != nil && !s.worker.ready
	result.TinyasrRunnerInstalled = s.tinyasrRunnerInstalled()
	result.TinyasrRunnerPath = s.tinyasrRunnerPath()
	if runtime.GOOS == "darwin" {
		result.Models = append(result.Models, Model{ID: "native-macos", Name: "macOS · on-device", Installed: true, Available: true, LanguageControl: true})
	}
	for _, m := range models {
		available, reason := modelAvailability(m, s.host)
		model := Model{ID: m.id, Name: m.name, DownloadBytes: m.bytes, Installed: s.installed(m), Available: available, UnavailableReason: reason, Description: m.description, Languages: m.languages, License: m.license, LanguageControl: m.gguf() || m.tinyasrPack()}
		// Path is reported whenever the pack is downloaded, even before the
		// runner exists: dictation then fails over to Apple dictation instead
		// of reporting the selected model missing entirely.
		if m.tinyasrPack() && s.downloaded(m) && fileExists(s.tinyasrVadPath()) {
			model.Path = s.tinyasrPackDir(m)
		}
		result.Models = append(result.Models, model)
	}
	return result, nil
}

// Select persists an installed model and unloads the previous worker.
func (s *Service) Select(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.recording || s.installing != "" || s.deleting != "" {
		return ConflictError("wait for dictation or installation to finish")
	}
	m, ok := findModel(id)
	if id != "native-macos" || runtime.GOOS != "darwin" {
		if !ok {
			return InvalidError("unknown model")
		}
		if m.tinyasrPack() {
			if available, reason := modelAvailability(m, s.host); !available {
				return ConflictError(reason)
			}
		}
		if !s.installed(m) {
			return ConflictError("install this model before selecting it")
		}
	}
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return err
	}
	if s.selected == id {
		return nil
	}
	path := filepath.Join(s.root, "selected")
	if err := os.WriteFile(path+".tmp", []byte(id), 0o600); err != nil {
		return err
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		return err
	}
	s.stopWorker()
	s.selected = id
	return nil
}

func validateLanguagePreference(language string) (string, error) {
	language = strings.ReplaceAll(strings.TrimSpace(language), "_", "-")
	if language == "" || strings.EqualFold(language, "system") {
		return "", nil
	}
	if len(language) > 32 {
		return "", InvalidError("invalid dictation language tag")
	}
	prevDash := true
	for i := 0; i < len(language); i++ {
		c := language[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if c == '-' {
			if prevDash {
				return "", InvalidError("invalid dictation language tag")
			}
			prevDash = true
			continue
		}
		if !isAlphaNum {
			return "", InvalidError("invalid dictation language tag")
		}
		prevDash = false
	}
	if prevDash {
		return "", InvalidError("invalid dictation language tag")
	}
	return language, nil
}

// SetLanguage persists the shared dictation language preference. An empty value
// or "system" follows the client locale and leaves recognition automatic.
func (s *Service) SetLanguage(ctx context.Context, language string) error {
	return s.setLanguage(ctx, language, false)
}

// SetLanguageIfUnset persists a legacy preference only when no explicit choice
// (including automatic) has been saved yet.
func (s *Service) SetLanguageIfUnset(ctx context.Context, language string) error {
	return s.setLanguage(ctx, language, true)
}

func (s *Service) setLanguage(ctx context.Context, language string, ifUnset bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	normalized, err := validateLanguagePreference(language)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ConflictError("dictation is shutting down")
	}
	if ifUnset && s.languageSet {
		return nil
	}
	if s.languageSet && s.language == normalized {
		return nil
	}
	path := filepath.Join(s.root, "language")
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(path+".tmp", []byte(normalized), 0o600); err != nil {
		return err
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		return err
	}
	s.language = normalized
	s.languageSet = true
	return nil
}

// Unload releases the selected model from memory. The next recording loads it again.
func (s *Service) Unload(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.recording || s.installing != "" || s.deleting != "" {
		return ConflictError("wait for dictation or installation to finish")
	}
	s.stopWorker()
	return nil
}

func (s *Service) hasOtherInstalledModel(exclude string) bool {
	if runtime.GOOS == "darwin" {
		return true
	}
	for _, m := range models {
		if m.id != exclude && s.installed(m) {
			return true
		}
	}
	return false
}

// Delete removes a downloaded model.
func (s *Service) Delete(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	m, ok := findModel(id)
	if !ok {
		s.mu.Unlock()
		return InvalidError("unknown downloaded model")
	}
	if s.closed || s.recording || s.installing != "" || s.deleting != "" {
		s.mu.Unlock()
		return ConflictError("wait for dictation or installation to finish")
	}
	clearSelected := false
	if s.selected == id {
		if s.hasOtherInstalledModel(id) {
			s.mu.Unlock()
			return ConflictError("choose another model before deleting this one")
		}
		clearSelected = true
		s.stopWorker()
	}
	s.deleting = id
	modelDir := filepath.Dir(s.modelPath(m))
	hubDir := s.hubCache(m)
	markerPath := s.marker(m)
	selectedPath := filepath.Join(s.root, "selected")
	s.mu.Unlock()

	var delErr error
	if err := os.RemoveAll(modelDir); err != nil {
		delErr = err
	} else if !m.gguf() {
		if err := os.RemoveAll(hubDir); err != nil {
			delErr = err
		}
	}
	if delErr == nil {
		if err := os.Remove(markerPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			delErr = err
		}
	}
	if delErr == nil && clearSelected {
		if err := os.Remove(selectedPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			delErr = err
		}
	}

	s.mu.Lock()
	if delErr == nil && clearSelected && s.selected == id {
		s.selected = ""
	}
	s.deleting = ""
	s.mu.Unlock()
	return delErr
}

// CancelInstall cancels the current download and its child processes.
func (s *Service) CancelInstall() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancelInstall != nil {
		s.cancelInstall()
	}
}

// Close stops owned processes and waits for installer and worker cleanup.
func (s *Service) Close() {
	s.mu.Lock()
	s.closed = true
	if s.cancelInstall != nil {
		s.cancelInstall()
	}
	done := s.installDone
	var workerDone chan struct{}
	if s.worker != nil {
		workerDone = s.worker.done
	}
	s.stopWorker()
	s.mu.Unlock()
	if done != nil {
		<-done
	}
	if workerDone != nil {
		<-workerDone
	}
}
func (s *Service) stopWorker() {
	if s.worker != nil {
		s.worker.cancel()
		s.worker = nil
	}
}
func (s *Service) env(offline bool) []string {
	env := append(os.Environ(), "FERMION_CACHE_DIR="+filepath.Join(s.root, "models"), "HF_HOME="+filepath.Join(s.root, "cache", "hf"), "HF_HUB_DISABLE_IMPLICIT_TOKEN=1", "XDG_CACHE_HOME="+filepath.Join(s.root, "cache"), "UV_CACHE_DIR="+filepath.Join(s.root, "cache", "uv"), "UV_PYTHON_INSTALL_DIR="+filepath.Join(s.root, "python"), "PYTHONNOUSERSITE=1", "UV_PYTHON_PREFERENCE=only-managed")
	if offline {
		env = append(env, "HF_HUB_OFFLINE=1", "HF_DATASETS_OFFLINE=1", "TRANSFORMERS_OFFLINE=1")
	}
	return env
}

type worker struct {
	input     io.WriteCloser
	events    chan Event
	cancel    context.CancelFunc
	done      chan struct{}
	resetting chan struct{}
	// ready is set, under the service lock, once the worker has loaded its model.
	ready bool
}

// Session exclusively owns one recording on the inference worker.
type Session struct {
	svc    *Service
	worker *worker
	mu     sync.Mutex
	ended  bool
	bytes  int
}

func (s *Service) ensureWorker(m modelSpec) error {
	if s.worker != nil {
		return nil
	}
	workerCtx, cancel := context.WithCancel(context.Background())
	python, script := s.python(), workerScript
	if m.gguf() {
		python, script = s.ggufPython(), ggufWorkerScript
	}
	cmd := process.CommandContext(workerCtx, python, "-u", "-c", script, s.modelPath(m), s.vadPath())
	process.ConfigureTreeCancellation(cmd)
	cmd.Env = s.env(true)
	stderr := &tailBuffer{max: 4096}
	cmd.Stderr = stderr
	input, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		_ = input.Close()
		cancel()
		return err
	}
	if err = cmd.Start(); err != nil {
		_ = input.Close()
		cancel()
		return err
	}
	w := &worker{input: input, events: make(chan Event, 32), cancel: cancel, done: make(chan struct{})}
	s.worker = w
	go func() {
		defer close(w.done)
		defer close(w.events)
		scanner := bufio.NewScanner(output)
		scanner.Buffer(make([]byte, 4096), 1024*1024)
		for scanner.Scan() {
			var event Event
			if json.Unmarshal(scanner.Bytes(), &event) == nil {
				if event.Type == "ready" {
					s.mu.Lock()
					w.ready = true
					s.mu.Unlock()
				}
				select {
				case w.events <- event:
				case <-workerCtx.Done():
				}
			}
		}
		if waitErr := cmd.Wait(); waitErr != nil && workerCtx.Err() == nil {
			if msg := stderr.lastLine(); msg != "" {
				select {
				case w.events <- Event{Type: "error", Message: msg}:
				case <-workerCtx.Done():
				default:
				}
			}
		}
		s.mu.Lock()
		if s.worker == w {
			s.worker = nil
		}
		s.mu.Unlock()
	}()
	return nil
}

// normalizeLanguage reduces a BCP-47 tag to the base language the engines name ("de-DE" -> "de").
func normalizeLanguage(language string) string {
	language = strings.TrimSpace(strings.ToLower(language))
	base, _, _ := strings.Cut(language, "-")
	return base
}

// languageSupported checks a forced language against what the selected engine can do.
// An empty language means automatic and is always allowed.
func languageSupported(m modelSpec, language string) error {
	if language == "" {
		return nil
	}
	if !m.gguf() {
		return InvalidError("Phonon recognizes its languages automatically and cannot be forced to one: leave the language automatic, or choose a Whisper or Parakeet model")
	}
	if len(m.languages) > 0 && !slices.Contains(m.languages, language) {
		return InvalidError("this model does not support " + language + "; it supports: " + strings.Join(m.languages, ", "))
	}
	return nil
}

// startCommand is the first line of the worker protocol, carrying the forced language when there is one.
func startCommand(language string) string {
	if language == "" {
		return "{\"type\":\"start\"}\n"
	}
	data, _ := json.Marshal(struct {
		Type     string `json:"type"`
		Language string `json:"language"`
	}{"start", language})
	return string(data) + "\n"
}

func (s *Service) resolveOpenLanguage(m modelSpec, language string, explicit bool) (string, error) {
	if explicit {
		language = normalizeLanguage(language)
		return language, languageSupported(m, language)
	}
	if s.language == "" || !m.gguf() {
		return "", nil
	}
	base := normalizeLanguage(s.language)
	if base != "" && len(m.languages) > 0 && !slices.Contains(m.languages, base) {
		base = ""
	}
	return base, nil
}

// Open reserves the selected worker for one streaming recording. An empty
// language leaves the engine's own detection in place.
func (s *Service) Open(ctx context.Context, language string) (*Session, error) {
	return s.open(ctx, language, true)
}

// OpenStream reserves the selected worker for a stream request. When explicit
// is false, the shared language preference is applied only if the active engine
// reports language control and supports that language.
func (s *Service) OpenStream(ctx context.Context, language string, explicit bool) (*Session, error) {
	return s.open(ctx, language, explicit)
}

func (s *Service) open(ctx context.Context, language string, explicit bool) (*Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	for s.worker != nil && s.worker.resetting != nil {
		done := s.worker.resetting
		s.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		s.mu.Lock()
	}
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m, ok := findModel(s.selected)
	if s.closed || s.recording || s.installing != "" || s.deleting != "" {
		return nil, ConflictError("dictation is busy")
	}
	if s.selected == "native-macos" {
		return nil, errors.New("macOS on-device dictation runs only in the desktop app; choose a downloaded model in Settings → Dictation")
	}
	if !ok || !s.installed(m) {
		return nil, errors.New("select an installed local model in Settings → Dictation")
	}
	language, err := s.resolveOpenLanguage(m, language, explicit)
	if err != nil {
		return nil, err
	}
	if err := s.ensureWorker(m); err != nil {
		return nil, err
	}

	s.recording = true
	session := &Session{svc: s, worker: s.worker}
	if _, err := io.WriteString(s.worker.input, startCommand(language)); err != nil {
		s.recording = false
		s.stopWorker()
		return nil, err
	}
	return session, nil
}

// Events returns ordered partial and final recognition results.
func (s *Session) Events() <-chan Event { return s.worker.events }

// Audio accepts bounded 16 kHz mono little-endian float32 samples.
func (s *Session) Audio(data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended {
		return errors.New("recording has finished")
	}
	if len(data) == 0 || len(data)%4 != 0 || len(data) > 64000 {
		return errors.New("invalid audio chunk")
	}
	if s.bytes+len(data) > 16000*4*300 {
		return errors.New("dictation is limited to five minutes")
	}
	s.bytes += len(data)
	return json.NewEncoder(s.worker.input).Encode(map[string]string{"type": "audio", "audio": base64.StdEncoding.EncodeToString(data)})
}

// Finish ends audio input and requests a final transcript exactly once.
func (s *Session) Finish() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended {
		return nil
	}
	s.ended = true
	_, err := io.WriteString(s.worker.input, "{\"type\":\"stop\"}\n")
	return err
}

// Close clears cancelled recordings while retaining the loaded model.
func (s *Session) Close(completed bool) {
	s.svc.mu.Lock()
	defer s.svc.mu.Unlock()
	s.svc.recording = false
	if completed || s.svc.worker != s.worker || s.worker.resetting != nil {
		return
	}
	done := make(chan struct{})
	s.worker.resetting = done
	go s.reset(done, s.worker.ready)
}

func (s *Session) reset(done chan struct{}, ready bool) {
	limit := cancelTimeout
	if !ready {
		limit = loadTimeout
	}
	// Killing a stuck worker also interrupts a blocked pipe write.
	timeout := time.AfterFunc(limit, s.worker.cancel)
	s.mu.Lock()
	s.ended = true
	_, err := io.WriteString(s.worker.input, "{\"type\":\"cancel\"}\n")
	s.mu.Unlock()
	reset := false
	if err == nil {
		for event := range s.worker.events {
			if event.Type == "ready" && timeout.Stop() {
				timeout = time.AfterFunc(cancelTimeout, s.worker.cancel)
			}
			if event.Type == "cancelled" {
				reset = true
				break
			}
			if event.Type == "error" {
				break
			}
		}
	}
	timely := timeout.Stop()
	s.svc.mu.Lock()
	defer s.svc.mu.Unlock()
	if s.svc.worker == s.worker {
		s.worker.resetting = nil
		if !reset || !timely {
			s.svc.stopWorker()
		}
	}
	close(done)
}

// progressScale is the whole installation: ProgressDone runs from 0 up to it.
const progressScale = 1000

// planInstall splits the installation into steps sized by weight. The returned
// func starts the next step, so progress moves through one continuous range
// instead of restarting for each download.
func (s *Service) planInstall(weights ...int64) func(stage string) {
	var sum int64
	for _, w := range weights {
		sum += w
	}
	if len(weights) == 0 || sum <= 0 {
		return func(stage string) {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.stage = stage
		}
	}
	bounds := make([]int64, 1, len(weights)+1)
	var acc int64
	for _, w := range weights {
		acc += w
		bounds = append(bounds, acc*progressScale/sum)
	}
	next := 0
	return func(stage string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		i := min(next, len(weights)-1)
		next++
		s.stage, s.stepFrom, s.stepTo = stage, bounds[i], bounds[i+1]
		s.progressDone, s.progressTotal = max(s.progressDone, s.stepFrom), progressScale
	}
}

// stepProgress moves the current step to the given fraction. It never moves back.
func (s *Service) stepProgress(fraction float64) {
	fraction = min(max(fraction, 0), 1)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stepTo == 0 {
		return
	}
	s.progressDone = max(s.progressDone, s.stepFrom+int64(fraction*float64(s.stepTo-s.stepFrom)))
}

// every runs fn on a timer until the returned func is called.
func every(interval time.Duration, fn func()) func() {
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				fn()
			}
		}
	}()
	return func() { close(stop); <-done }
}

// easeStep advances a step that has nothing to measure. It slows as it nears
// the end of the step and never reaches it, so the bar keeps moving without
// claiming to be done before the work is.
func (s *Service) easeStep(tau time.Duration) func() {
	start := time.Now()
	return every(250*time.Millisecond, func() {
		s.stepProgress(0.95 * (1 - math.Exp(-float64(time.Since(start))/float64(tau))))
	})
}

// watchBlobs reports how much of total has landed in dir while a helper process
// downloads into it. The returned func stops the watcher.
func (s *Service) watchBlobs(dir string, total int64) func() {
	baseline := dirSize(dir)
	return every(500*time.Millisecond, func() {
		if total > 0 {
			s.stepProgress(float64(max(dirSize(dir)-baseline, 0)) / float64(total))
		}
	})
}

func dirSize(dir string) int64 {
	var size int64
	_ = filepath.WalkDir(dir, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil //nolint:nilerr // A file vanishing mid-walk only makes the estimate smaller.
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() {
			size += info.Size()
		}
		return nil
	})
	return size
}
func (s *Service) run(ctx context.Context, name string, args ...string) error {
	cmd := process.CommandContext(ctx, name, args...)
	process.ConfigureTreeCancellation(cmd)
	cmd.Env = s.env(false)
	stderr := &tailBuffer{max: 4096}
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		if msg := stderr.lastLine(); msg != "" {
			return errors.Errorf("%s failed: %s (%w)", filepath.Base(name), msg, err)
		}
		return errors.Errorf("%s failed: %w", filepath.Base(name), err)
	}
	return nil
}
