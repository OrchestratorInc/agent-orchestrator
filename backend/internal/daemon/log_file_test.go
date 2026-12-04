package daemon

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func readLog(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(data)
}

// The desktop app keeps only a small in-memory copy of the daemon's stderr, so
// a field failure was undiagnosable after a restart (#6200). The daemon's own
// log must land in its data dir and survive the process.
func TestNewLoggerPersistsToDataDir(t *testing.T) {
	dataDir := t.TempDir()
	log, openFile := newDaemonLogger()
	log.Info("waiting for another AO process to release the data dir")
	openFile(dataDir)
	log.Error("reconcile: live pass failed, skipping", "sessionID", "mer-1")

	got := readLog(t, filepath.Join(dataDir, daemonLogName))
	if !strings.Contains(got, "reconcile: live pass failed, skipping") || !strings.Contains(got, "sessionID=mer-1") {
		t.Fatalf("daemon.log = %q, want the logged record", got)
	}
	// Before the data-dir lock, a predecessor may still rotate daemon.log.
	if strings.Contains(got, "waiting for another AO process") {
		t.Fatalf("daemon.log = %q, want nothing logged before the file was opened", got)
	}
}

// The daemon logged at DEBUG with no way to turn it down, filling daemon.log and
// the desktop log it is forwarded to (#9621). INFO is the default; AO_LOG_LEVEL
// opts back into DEBUG.
func TestNewLoggerLevelFollowsEnv(t *testing.T) {
	for _, tc := range []struct {
		env       string
		wantDebug bool
		wantWarn  bool
	}{
		{env: "", wantDebug: false},
		{env: "debug", wantDebug: true},
		{env: "DEBUG", wantDebug: true},
		{env: "info", wantDebug: false},
		{env: "verbose", wantDebug: false, wantWarn: true},
	} {
		t.Run("AO_LOG_LEVEL="+tc.env, func(t *testing.T) {
			t.Setenv(daemonLogLevelEnv, tc.env)
			// Read the records from a stderr file this test closes itself:
			// Windows cannot remove a TempDir holding an open daemon.log.
			dir := t.TempDir()
			stderr, err := os.Create(filepath.Join(dir, "stderr"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = stderr.Close() })
			realStderr := os.Stderr
			os.Stderr = stderr
			log, openFile := newDaemonLogger()
			os.Stderr = realStderr
			// A data dir that is a file leaves daemon.log unopened.
			openFile(stderr.Name())
			log.Debug("worktree scan tick")
			log.Info("daemon listening")

			got := readLog(t, stderr.Name())
			if !strings.Contains(got, "daemon listening") {
				t.Fatalf("stderr = %q, want the INFO record", got)
			}
			if strings.Contains(got, "invalid AO_LOG_LEVEL") != tc.wantWarn {
				t.Fatalf("stderr = %q, want invalid-level warning logged = %v", got, tc.wantWarn)
			}
			if strings.Contains(got, "worktree scan tick") != tc.wantDebug {
				t.Fatalf("stderr = %q, want DEBUG record logged = %v", got, tc.wantDebug)
			}
		})
	}
}

func TestDaemonLogLevel(t *testing.T) {
	for _, tc := range []struct {
		raw     string
		want    slog.Level
		wantErr bool
	}{
		{raw: "", want: slog.LevelInfo},
		{raw: "  ", want: slog.LevelInfo},
		{raw: "debug", want: slog.LevelDebug},
		{raw: " Warn ", want: slog.LevelWarn},
		{raw: "ERROR", want: slog.LevelError},
		{raw: "verbose", want: slog.LevelInfo, wantErr: true},
	} {
		got, err := daemonLogLevel(tc.raw)
		if got != tc.want || (err != nil) != tc.wantErr {
			t.Errorf("daemonLogLevel(%q) = %v, %v; want %v, error %v", tc.raw, got, err, tc.want, tc.wantErr)
		}
	}
}

func TestRotatingLogFileBoundsAnOversizedRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), daemonLogName)
	file, err := openRotatingLogFile(path, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, record := range []string{"aaaaaaaaaaaaaaaaaaaa\n", "bbbbbbbbbbbbbbbbbbbb\n"} {
		if n, err := file.Write([]byte(record)); err != nil || n != len(record) {
			t.Fatalf("Write = %d, %v; want %d, nil", n, err, len(record))
		}
	}
	if got := readLog(t, path); got != "bbbbbbbbb\n" {
		t.Fatalf("daemon.log = %q, want the newest record cut to the cap", got)
	}
	if got := readLog(t, path+".1"); got != "aaaaaaaaa\n" {
		t.Fatalf("daemon.log.1 = %q, want the earlier record cut to the cap", got)
	}
}

func TestRotatingLogFileAppendsAcrossOpens(t *testing.T) {
	path := filepath.Join(t.TempDir(), daemonLogName)
	for _, line := range []string{"first boot\n", "second boot\n"} {
		file, err := openRotatingLogFile(path, 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write([]byte(line)); err != nil {
			t.Fatal(err)
		}
		_ = file.file.Close()
	}
	if got := readLog(t, path); got != "first boot\nsecond boot\n" {
		t.Fatalf("daemon.log = %q, want both boots appended", got)
	}
}

func TestRotatingLogFileKeepsOnePreviousFileWithinCap(t *testing.T) {
	path := filepath.Join(t.TempDir(), daemonLogName)
	file, err := openRotatingLogFile(path, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"aaaaaaaa\n", "bbbbbbbb\n", "cccccccc\n"} {
		if _, err := file.Write([]byte(line)); err != nil {
			t.Fatal(err)
		}
	}
	if got := readLog(t, path); got != "cccccccc\n" {
		t.Fatalf("daemon.log = %q, want only the newest record", got)
	}
	if got := readLog(t, path+".1"); got != "bbbbbbbb\n" {
		t.Fatalf("daemon.log.1 = %q, want the record before the last rotation", got)
	}
	if _, err := os.Stat(path + ".2"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("daemon.log.2 exists (err=%v); rotation must keep a single previous file", err)
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("broken pipe") }

func TestTeeLogWriterKeepsEachCopyWhenTheOtherFails(t *testing.T) {
	var file bytes.Buffer
	if _, err := (teeLogWriter{stderr: failingWriter{}, file: &file}).Write([]byte("kept\n")); err != nil {
		t.Fatalf("dead stderr failed the write: %v", err)
	}
	if file.String() != "kept\n" {
		t.Fatalf("file copy = %q, want it written despite a dead stderr", file.String())
	}

	var stderr bytes.Buffer
	if _, err := (teeLogWriter{stderr: &stderr, file: failingWriter{}}).Write([]byte("kept\n")); err != nil {
		t.Fatalf("failing file failed the write: %v", err)
	}
	if stderr.String() != "kept\n" {
		t.Fatalf("stderr copy = %q, want it written despite a failing file", stderr.String())
	}
}
