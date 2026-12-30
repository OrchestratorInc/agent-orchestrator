package sessiondesktop

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type sessions struct{ ended atomic.Bool }

func (s *sessions) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	return domain.SessionRecord{ID: id, IsTerminated: s.ended.Load() && id == "a"}, true, nil
}

func TestLinuxDesktop(t *testing.T) {
	if os.Getenv("AO_TEST_LINUX_DESKTOP") != "1" {
		t.Skip("requires Xvfb, xdotool, xauth, openbox, ImageMagick and xterm")
	}
	t.Setenv(DeviceEnv, "fixture")
	t.Setenv("GH_TOKEN", "dummy-github")
	t.Setenv("CODEX_HOME", "dummy-codex")
	t.Setenv("CLAUDE_CONFIG_DIR", "dummy-claude")
	data, err := os.MkdirTemp("", "screen-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(data)
	store := &sessions{}
	var revoked atomic.Bool
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	view, stop := New(ctx, data, store)
	defer stop()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { view(w, r, func() bool { return !revoked.Load() }) }))
	defer server.Close()
	request := func(c *websocket.Conn, a action) []byte {
		t.Helper()
		if err := wsjson.Write(ctx, c, a); err != nil {
			t.Fatal(err)
		}
		kind, out, err := c.Read(ctx)
		if err != nil || (kind == websocket.MessageText && strings.Contains(string(out), "error")) {
			t.Fatalf("%v %.100s", err, out)
		}
		return out
	}
	agent := func(id string, args ...string) result {
		t.Helper()
		key := AgentKey(domain.SessionID(id))
		c, err := net.Dial("unix", Socket(data, key))
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		if err = json.NewEncoder(c).Encode(call{key, id, args}); err != nil {
			t.Fatal(err)
		}
		var out result
		if err = json.NewDecoder(c).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	run := func(id string, args ...string) {
		t.Helper()
		if r := agent(id, args...); r.Error != "" {
			t.Fatal(r.Error)
		}
	}
	viewers := map[string]*websocket.Conn{}
	for _, id := range []string{"a", "b"} {
		c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"?session="+id, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer c.CloseNow()
		c.SetReadLimit(2 << 20)
		viewers[id] = c
		if err = wsjson.Write(ctx, c, action{Type: "start"}); err != nil {
			t.Fatal(err)
		}
		request(c, action{Type: "status"})
		if agent(id, "screenshot").Error == "" {
			t.Fatal("missing permission")
		}
		request(c, action{Type: "allow"})
		if agent(id, "launch", "xterm").Error == "" {
			t.Fatal("accepted PATH lookup for agent launch")
		}
		run(id, "launch", "/usr/bin/xterm", "-fa", "DejaVu Sans Mono", "-fs", "16", "-geometry", "70x18+100+100", "-title", "Linux session "+id, "-e", "/bin/sh", "-c", fmt.Sprintf("env > %s/env-%s; echo 'Linux session %s'; read line; echo \"$line\" > %s/input-%s; sleep 20", data, id, id, data, id))
	}
	for id, reason := range map[string]string{"a": "desktop busy", "c": "two running desktops"} {
		c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"?session="+id, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err = wsjson.Write(ctx, c, action{Type: "start"}); err != nil {
			t.Fatal(err)
		}
		var response result
		if err = wsjson.Read(ctx, c, &response); err != nil || !strings.Contains(response.Error, reason) {
			t.Fatalf("unexpected desktop admission for %s: %v %s", id, err, response.Error)
		}
		_ = c.CloseNow()
	}
	wait := func(path string) string {
		t.Helper()
		for range 100 {
			content, err := os.ReadFile(filepath.Join(data, path))
			if err == nil && len(content) > 0 {
				return string(content)
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatal("missing " + path)
		return ""
	}
	if wait("env-a") == wait("env-b") {
		t.Fatal("same env")
	}
	for _, id := range []string{"a", "b"} {
		env := wait("env-" + id)
		if strings.Contains(env, "dummy-") || !strings.Contains(env, "HOME="+data+"/screens/display-") {
			t.Fatal("unexpected GUI environment")
		}
		for _, entry := range strings.Split(env, "\n") {
			if strings.HasPrefix(entry, "DISPLAY=") {
				denied := exec.CommandContext(ctx, "/usr/bin/xdotool", "getdisplaygeometry")
				denied.Env = []string{entry, "XAUTHORITY=/dev/null", "HOME=" + data}
				if denied.Run() == nil {
					t.Fatal("display accepted a client without its cookie")
				}
			}
		}
		run(id, "click", "225", "225")
		run(id, "type", "agent-"+id)
	}
	cross, e := net.Dial("unix", Socket(data, AgentKey("a")))
	if e != nil {
		t.Fatal(e)
	}
	_ = cross.SetDeadline(time.Now().Add(time.Second))
	if e = json.NewEncoder(cross).Encode(call{AgentKey("b"), "a", []string{"screenshot"}}); e != nil {
		t.Fatal(e)
	}
	if e = json.NewDecoder(cross).Decode(&result{}); e == nil {
		t.Fatal("cross-session request accepted")
	}
	_ = cross.Close()
	c := viewers["a"]
	request(c, action{Type: "take"})
	if r := agent("a", "key", "Return"); r.Error != "DESKTOP_HELD_BY_PERSON" {
		t.Fatal(r.Error)
	}
	if r := agent("a", "screenshot"); r.Error != "DESKTOP_HELD_BY_PERSON" || len(r.JPEG) != 0 {
		t.Fatal("agent could still see the display")
	}
	request(c, action{Type: "type", Text: "-human"})
	request(c, action{Type: "key", Text: "Return"})
	run("b", "key", "Return")
	if wait("input-a") != "agent-a-human\n" || wait("input-b") != "agent-b\n" {
		t.Fatal("misrouted input")
	}
	for _, c := range viewers {
		frame := request(c, action{Type: "frame"})
		if len(frame) < 1000 {
			t.Fatal("empty frame")
		}
	}
	request(c, action{Type: "release"})
	if agent("a", "screenshot").Error == "" {
		t.Fatal("agent automatically resumed")
	}
	request(c, action{Type: "allow"})
	if len(agent("a", "screenshot").JPEG) < 1000 {
		t.Fatal("missing screenshot")
	}
	if err = c.Close(websocket.StatusNormalClosure, ""); err != nil {
		t.Fatal(err)
	}
	if agent("a", "screenshot").Error == "" {
		t.Fatal("agent access survived disconnect")
	}
	reopened, _, e := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"?session=a", nil)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.CloseNow()
	if err = wsjson.Write(ctx, reopened, action{Type: "start"}); err != nil {
		t.Fatal(err)
	}
	state := request(reopened, action{Type: "status"})
	if !strings.Contains(string(state), `"agent":false`) {
		t.Fatal("reconnect restored control")
	}
	store.ended.Store(true)
	time.Sleep(1500 * time.Millisecond)
	if _, err = os.Stat(Socket(data, AgentKey("a"))); !os.IsNotExist(err) {
		t.Fatal("session socket remains")
	}
	run("b", "key", "Return")
	revoked.Store(true)
	for range 80 {
		entries, _ := os.ReadDir(filepath.Join(data, "screens"))
		if len(entries) == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("desktop not cleaned up after revoke")
}
