package dictation_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/dictation"
)

const loadedFileEnv = "AO_TEST_DICTATION_LOADED_FILE"

func init() {
	loaded := os.Getenv(loadedFileEnv)
	if loaded == "" || len(os.Args) < 2 || os.Args[1] != "-u" {
		return
	}
	for {
		if _, err := os.Stat(loaded); err == nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	fmt.Println(`{"type":"ready"}`)
	commands := bufio.NewScanner(os.Stdin)
	for commands.Scan() {
		switch {
		case strings.Contains(commands.Text(), "start"):
			fmt.Println(`{"type":"listening"}`)
		case strings.Contains(commands.Text(), "cancel"):
			fmt.Println(`{"type":"cancelled"}`)
		case strings.Contains(commands.Text(), "audio"):
			fmt.Fprintln(os.Stderr, "silero_vad: weights memory-mapped")
			os.Exit(1)
		}
	}
	os.Exit(0)
}

func TestCancelledRequestsDoNotTakeTheWorkerFromTheNextRecording(t *testing.T) {
	dir := t.TempDir()
	loaded := filepath.Join(dir, "loaded")
	t.Setenv(loadedFileEnv, loaded)
	svc := dictation.New(dir)
	t.Cleanup(svc.Close)
	engine := dictation.InstallTestModel(t, svc, "phonon-2.5-en")
	copyTestBinary(t, engine)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if err := svc.Select(ctx, "phonon-2.5-en"); err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	(&controllers.DictationController{Svc: svc}).RegisterStreams(router)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	start := func() *websocket.Conn {
		t.Helper()
		conn, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/dictation/stream", nil)
		if err != nil {
			t.Fatal(err)
		}
		if response.Body != nil {
			_ = response.Body.Close()
		}
		t.Cleanup(func() { _ = conn.CloseNow() })
		return conn
	}
	awaitRecording := func(want bool) {
		t.Helper()
		for {
			status, err := svc.Status(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if status.Recording == want {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	first := start()
	awaitRecording(true)
	_ = first.Close(websocket.StatusNormalClosure, "")
	awaitRecording(false)
	var closing sync.WaitGroup
	for range 8 {
		cancelled := start()
		closing.Go(func() { _ = cancelled.Close(websocket.StatusNormalClosure, "") })
	}
	closing.Wait()
	last := start()
	if err := os.WriteFile(loaded, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	_, data, err := last.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var event dictation.Event
	if err := json.Unmarshal(data, &event); err != nil {
		t.Fatal(err)
	}
	if event.Type != "listening" {
		t.Fatalf("last recording got %s", data)
	}

	if err := last.Write(ctx, websocket.MessageBinary, make([]byte, 4)); err != nil {
		t.Fatal(err)
	}
	_, data, err = last.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &event); err != nil {
		t.Fatal(err)
	}
	if event.Type != "error" || event.Message != "Local speech engine stopped. Try again." {
		t.Fatalf("crashed engine sent %s", data)
	}
}

func copyTestBinary(t *testing.T, target string) {
	t.Helper()
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	source, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = source.Close() }()
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	copied, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY, 0o700)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(copied, source); err != nil {
		t.Fatal(err)
	}
	if err := copied.Close(); err != nil {
		t.Fatal(err)
	}
}
