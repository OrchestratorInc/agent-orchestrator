package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type hub chan domain.NotificationEvent

type hit struct {
	auth string
	body Payload
}

type receiver struct {
	mu    sync.Mutex
	hits  []hit
	codes []int
	got   chan struct{}
}

func newReceiver(t *testing.T, codes ...int) (*receiver, *httptest.Server) {
	r := &receiver{codes: codes, got: make(chan struct{}, 16)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		raw, _ := io.ReadAll(req.Body)
		var p Payload
		_ = json.Unmarshal(raw, &p)
		r.mu.Lock()
		r.hits = append(r.hits, hit{auth: req.Header.Get("Authorization"), body: p})
		code := http.StatusOK
		if len(r.codes) > 0 {
			code, r.codes = r.codes[0], r.codes[1:]
		}
		r.mu.Unlock()
		w.WriteHeader(code)
		r.got <- struct{}{}
	}))
	t.Cleanup(srv.Close)
	return r, srv
}

func (r *receiver) wait(t *testing.T, n int) []hit {
	t.Helper()
	for range n {
		select {
		case <-r.got:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for delivery")
		}
	}
	select {
	case <-r.got:
		t.Fatalf("got more than %d deliveries", n)
	case <-time.After(100 * time.Millisecond):
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]hit(nil), r.hits...)
}

func start(t *testing.T, cfg *Config) (*Dispatcher, hub) {
	t.Helper()
	h := make(hub, 8)
	d := NewDispatcher(t.TempDir(), "host-1", nil)
	d.retries = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}
	d.bots = d.client
	if cfg != nil {
		if err := d.Save(*cfg); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go d.Run(ctx, h)
	return d, h
}

func created(id string, typ domain.NotificationType) domain.NotificationEvent {
	return domain.NotificationEvent{Kind: domain.NotificationCreated, Record: domain.NotificationRecord{
		ID: id, Type: typ, Title: "t", SessionID: "s-1", ProjectID: "p", CreatedAt: time.Unix(100, 0),
	}}
}

func TestDeliversEachCreatedNotificationOnce(t *testing.T) {
	r, srv := newReceiver(t)
	_, h := start(t, &Config{URL: srv.URL + "/hook", Key: "k1"})
	h <- domain.NotificationEvent{Kind: domain.NotificationResolved, Record: domain.NotificationRecord{ID: "n0"}}
	h <- created("n1", domain.NotificationNeedsInput)
	hits := r.wait(t, 1)
	if hits[0].auth != "Bearer k1" || hits[0].body.ID != "n1" || hits[0].body.Type != "needs_input" || hits[0].body.HostID != "host-1" || hits[0].body.SessionID != "s-1" {
		t.Fatalf("hit = %+v", hits[0])
	}
}

func TestRetriesServerErrorsWithTheSameIDButNotClientErrors(t *testing.T) {
	r, srv := newReceiver(t, 503, 429, 200, 400)
	_, h := start(t, &Config{URL: srv.URL})
	h <- created("n1", domain.NotificationPRMerged)
	r.wait(t, 3)
	h <- created("n2", domain.NotificationPRMerged)
	hits := r.wait(t, 1)
	ids := []string{}
	for _, x := range hits {
		ids = append(ids, x.body.ID)
		if x.auth != "" {
			t.Fatalf("sent an Authorization header with no key: %q", x.auth)
		}
	}
	if got := strings.Join(ids, ","); got != "n1,n1,n1,n2" {
		t.Fatalf("deliveries = %s", got)
	}
}

func TestSendsNothingWithoutAWebhook(t *testing.T) {
	r, _ := newReceiver(t)
	_, h := start(t, nil)
	h <- created("n1", domain.NotificationNeedsInput)
	r.wait(t, 0)
}

func TestSaveKeepsTheKeyPrivateAndRefusesPlainHTTPElsewhere(t *testing.T) {
	d := NewDispatcher(t.TempDir(), "", nil)
	for _, bad := range []string{"http://example.com/x", "ftp://127.0.0.1/x", "not a url", ""} {
		if err := d.Save(Config{URL: bad}); !errors.Is(err, ErrInvalidURL) {
			t.Fatalf("Save(%q) = %v", bad, err)
		}
	}
	if err := d.Save(Config{URL: "https://x.example/a", Key: "a\nb"}); !errors.Is(err, ErrInvalidKey) {
		t.Fatalf("multi-line key: %v", err)
	}
	if err := d.Save(Config{URL: " https://x.example/routine/secret ", Key: " k "}); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path(d.dataDir))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v", info.Mode().Perm())
	}
	c, ok, err := d.Config()
	if err != nil || !ok || c.URL != "https://x.example/routine/secret" || c.Key != "k" || c.Host() != "x.example" {
		t.Fatalf("Load = %+v %v %v", c, ok, err)
	}
	if err := d.Remove(); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := d.Config(); ok {
		t.Fatal("still set after Remove")
	}
	if err := d.Remove(); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Test(context.Background()); !errors.Is(err, ErrNotSet) {
		t.Fatalf("Test with none set = %v", err)
	}
}

func TestFailedPostDoesNotRevealTheURL(t *testing.T) {
	d := NewDispatcher(t.TempDir(), "", nil)
	if err := d.Save(Config{URL: "http://127.0.0.1:1/routine/secret-path"}); err != nil {
		t.Fatal(err)
	}
	_, err := d.Test(context.Background())
	if err == nil || strings.Contains(err.Error(), "secret-path") {
		t.Fatalf("err = %v", err)
	}
}

func TestSendsAgentEventsWithTheHost(t *testing.T) {
	r, srv := newReceiver(t)
	d, _ := start(t, &Config{URL: srv.URL})
	rec := domain.SessionRecord{ID: "s-1", ProjectID: "p", DisplayName: "fix-login", Activity: domain.Activity{LastActivityAt: time.Unix(200, 0)}}
	d.TurnEnded(rec, false)
	d.TurnEnded(rec, true)
	d.SessionStopped(rec)
	hits := r.wait(t, 3)
	got := map[string]Payload{}
	for _, x := range hits {
		got[x.body.Type] = x.body
	}
	if p := got[typeAgentFinished]; p.Title != "fix-login finished its turn" || p.HostID != "host-1" || p.SessionID != "s-1" || !p.CreatedAt.Equal(time.Unix(200, 0)) {
		t.Fatalf("finished = %+v", p)
	}
	if p := got[typeAgentFailed]; p.Title != "fix-login's turn failed" || p.ID == got[typeAgentFinished].ID {
		t.Fatalf("failed = %+v", p)
	}
	if p := got[typeAgentStopped]; p.Title != "fix-login was stopped" || p.ProjectID != "p" {
		t.Fatalf("stopped = %+v", p)
	}
}

func TestARetryStopsWhenTheWebhookIsRemovedOrReplaced(t *testing.T) {
	for _, change := range []string{"remove", "replace", "remove and save the same values", "save the same values"} {
		t.Run(change, func(t *testing.T) {
			var d *Dispatcher
			var same Config
			var changed sync.Once
			hits := make(chan string, 4)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits <- r.Header.Get("Authorization")
				changed.Do(func() {
					switch change {
					case "remove":
						_ = d.Remove()
					case "replace":
						_ = d.Save(Config{URL: "https://new.example/hook", Key: "new"})
					case "save the same values":
						_ = d.Save(same)
					default:
						_ = d.Remove()
						_ = d.Save(same)
					}
				})
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			t.Cleanup(srv.Close)
			same = Config{URL: srv.URL, Key: "old"}
			d, _ = start(t, &same)
			d.SessionStopped(domain.SessionRecord{ID: "s-1"})
			if got := <-hits; got != "Bearer old" {
				t.Fatalf("first attempt auth = %q", got)
			}
			wait := 200 * time.Millisecond
			if change == "save the same values" {
				wait = 10 * time.Second
			}
			select {
			case got := <-hits:
				if change != "save the same values" {
					t.Fatalf("retried to the old receiver after %s (auth %q)", change, got)
				}
			case <-time.After(wait):
				if change == "save the same values" {
					t.Fatal("saving unchanged values cancelled the retry")
				}
			}
		})
	}
}

func TestSendsAnUnexpectedDeathAsAFailureWithItsReason(t *testing.T) {
	r, srv := newReceiver(t)
	d, _ := start(t, &Config{URL: srv.URL})
	d.SessionDied(domain.SessionRecord{ID: "s-1", ProjectID: "p", DisplayName: "fix-login"})
	p := r.wait(t, 1)[0].body
	if p.Type != typeAgentFailed || p.Title != "fix-login stopped unexpectedly" || !strings.Contains(p.Body, "stopped unexpectedly") || p.SessionID != "s-1" {
		t.Fatalf("death = %+v", p)
	}
}

func TestSendsAnOwnedSessionsEventsToItsBotsWebhookToo(t *testing.T) {
	user, userSrv := newReceiver(t)
	bot, botSrv := newReceiver(t)
	d, h := start(t, &Config{URL: userSrv.URL, Key: "user-key"})
	if err := d.SaveBot("key-1", Config{URL: botSrv.URL, Key: "bot-key"}); err != nil {
		t.Fatal(err)
	}
	d.SetOwners(func(_ context.Context, id string) (string, string) {
		if id == "s-1" {
			return "key-1", ""
		}
		return "", ""
	})
	h <- created("n1", domain.NotificationNeedsInput)
	d.TurnEnded(domain.SessionRecord{ID: "s-2", DisplayName: "other"}, false)
	d.TurnEnded(domain.SessionRecord{ID: "s-1", DisplayName: "fix"}, false)
	botHits := bot.wait(t, 2)
	user.wait(t, 3)
	for _, x := range botHits {
		if x.auth != "Bearer bot-key" || x.body.SessionID != "s-1" || x.body.HostID != "host-1" {
			t.Fatalf("bot hit = %+v", x)
		}
	}
}

func TestARepeatedQuestionReachesOnlyTheBot(t *testing.T) {
	user, userSrv := newReceiver(t)
	bot, botSrv := newReceiver(t)
	d, h := start(t, &Config{URL: userSrv.URL})
	if err := d.SaveBot("key-1", Config{URL: botSrv.URL}); err != nil {
		t.Fatal(err)
	}
	childBot, childSrv := newReceiver(t)
	if err := d.SaveBot("key-2", Config{URL: childSrv.URL}); err != nil {
		t.Fatal(err)
	}
	d.SetOwners(func(_ context.Context, id string) (string, string) {
		if id == "s-1" {
			return "key-1", ""
		}
		if id == "child" {
			return "", "s-1"
		}
		if id == "grandchild" {
			return "", "claimed-child"
		}
		if id == "claimed-child" {
			return "key-2", ""
		}
		return "", ""
	})
	repeated := created("n2", domain.NotificationNeedsInput).Record
	repeated.ChatRequestID = "b"
	d.QuestionRepeated(repeated)
	if hits := bot.wait(t, 1); hits[0].body.RequestID != "b" || hits[0].body.ID != "n2" || hits[0].body.Type != "needs_input" || hits[0].body.SessionID != "s-1" {
		t.Fatalf("bot hits = %+v", hits)
	}
	next := created("n3", domain.NotificationNeedsInput)
	next.Record.ChatRequestID, next.Record.ChatRequestSessionID = "c", "child"
	h <- next
	if hits := bot.wait(t, 1); hits[1].body.SessionID != "child" || hits[1].body.RequestID != "c" || hits[1].body.ID != "n3" {
		t.Fatalf("bot hits = %+v", hits)
	}
	if hits := user.wait(t, 1); len(hits) != 1 || hits[0].body.SessionID != "s-1" || hits[0].body.RequestID != "" || hits[0].body.ID != "n3" {
		t.Fatalf("person hits = %+v", hits)
	}
	repeated.ChatRequestID, repeated.ChatRequestSessionID = "d", "claimed-child"
	d.QuestionRepeated(repeated)
	if hits := childBot.wait(t, 1); hits[0].body.SessionID != "claimed-child" || hits[0].body.RequestID != "d" {
		t.Fatalf("child bot hits = %+v", hits)
	}
	repeated.ChatRequestID, repeated.ChatRequestSessionID = "e", "grandchild"
	d.QuestionRepeated(repeated)
	if hits := childBot.wait(t, 1); hits[1].body.SessionID != "grandchild" || hits[1].body.RequestID != "e" {
		t.Fatalf("nested hits = %+v", hits)
	}
	if hits := bot.wait(t, 0); len(hits) != 2 {
		t.Fatalf("parent bot hits = %+v", hits)
	}
}

func TestBotWebhookNeedsAnOwnerWithASavedWebhook(t *testing.T) {
	bot, botSrv := newReceiver(t)
	d, h := start(t, nil)
	if err := d.SaveBot("key-1", Config{URL: botSrv.URL}); err != nil {
		t.Fatal(err)
	}
	d.SetOwners(func(_ context.Context, id string) (string, string) {
		return map[string]string{"s-1": "key-2", "s-3": "key-1"}[id], ""
	})
	h <- created("n1", domain.NotificationNeedsInput)
	other := created("n2", domain.NotificationNeedsInput)
	other.Record.SessionID = "s-3"
	h <- other
	if hits := bot.wait(t, 1); hits[0].body.ID != "n2" {
		t.Fatalf("hits = %+v", hits)
	}
}

func TestSaveBotValidatesAndKeepsThePrivateFile(t *testing.T) {
	d := NewDispatcher(t.TempDir(), "h", nil)
	if err := d.SaveBot("key-1", Config{URL: "http://example.com/hook"}); !errors.Is(err, ErrInvalidURL) {
		t.Fatalf("plain http to another host: %v", err)
	}
	if err := d.SaveBot("key-1", Config{URL: "https://example.com/hook", Key: "a\nb"}); !errors.Is(err, ErrInvalidKey) {
		t.Fatalf("two-line key: %v", err)
	}
	if err := d.SaveBot("", Config{URL: "https://example.com/hook"}); err == nil {
		t.Fatal("saved a webhook with no owner id")
	}
	if err := d.SaveBot("key-1", Config{URL: "https://example.com/hook", Key: "k"}); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(d.dataDir + "/" + botsFileName)
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("mode = %v, %v", info, err)
		}
	}
}

func TestABotRetryStopsWhenTheSessionIsReleasedOrItsWebhookReplacedOrItsKeyRevoked(t *testing.T) {
	for _, change := range []string{"release", "replace", "revoke"} {
		t.Run(change, func(t *testing.T) {
			var d *Dispatcher
			var owner atomic.Value
			owner.Store("key-1")
			var revoked atomic.Bool
			var changed sync.Once
			hits := make(chan string, 4)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits <- r.Header.Get("Authorization")
				changed.Do(func() {
					switch change {
					case "release":
						owner.Store("")
					case "replace":
						_ = d.SaveBot("key-1", Config{URL: "https://new.example/hook", Key: "new"})
					case "revoke":
						revoked.Store(true)
					}
				})
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			t.Cleanup(srv.Close)
			d, _ = start(t, nil)
			if err := d.SaveBot("key-1", Config{URL: srv.URL, Key: "old"}); err != nil {
				t.Fatal(err)
			}
			d.SetOwners(func(context.Context, string) (string, string) { return owner.Load().(string), "" })
			d.SetBotActive(func(_ context.Context, id string) bool { return id == "key-1" && !revoked.Load() })
			d.SessionStopped(domain.SessionRecord{ID: "s-1"})
			if got := <-hits; got != "Bearer old" {
				t.Fatalf("first attempt auth = %q", got)
			}
			select {
			case got := <-hits:
				t.Fatalf("retried to the old receiver after %s (auth %q)", change, got)
			case <-time.After(200 * time.Millisecond):
			}
		})
	}
}

func TestSaveBotKeepsAnUnreadableFile(t *testing.T) {
	d := NewDispatcher(t.TempDir(), "h", nil)
	path := filepath.Join(d.dataDir, botsFileName)
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.SaveBot("key-2", Config{URL: "https://example.com/hook", Key: "k"}); err == nil {
		t.Fatal("saved over a file it could not read")
	}
	if raw, _ := os.ReadFile(path); string(raw) != "{not json" {
		t.Fatalf("file = %q", raw)
	}
}

func TestABotEventReleasedBeforeTheFirstPostIsNotSent(t *testing.T) {
	hits := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits <- struct{}{} }))
	t.Cleanup(srv.Close)
	d, _ := start(t, nil)
	if err := d.SaveBot("key-1", Config{URL: srv.URL, Key: "k"}); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	d.SetOwners(func(context.Context, string) (string, string) {
		if calls.Add(1) == 1 {
			return "key-1", ""
		}
		return "", ""
	})
	d.SessionStopped(domain.SessionRecord{ID: "s-1"})
	select {
	case <-hits:
		t.Fatal("sent the event to a bot that released the session")
	case <-time.After(200 * time.Millisecond):
	}
	if calls.Load() < 2 {
		t.Fatalf("owner checked %d times, want a check before the first POST", calls.Load())
	}
}

func TestABotWebhookReachesOnlyPublicAddresses(t *testing.T) {
	for addr, public := range map[string]bool{
		"127.0.0.1:443": false, "10.0.0.5:443": false, "192.168.1.10:443": false, "172.16.0.1:443": false,
		"169.254.169.254:80": false, "100.100.1.1:443": false, "0.0.0.0:443": false, "[::1]:443": false,
		"[fd00::1]:443": false, "[fe80::1]:443": false, "[::ffff:192.168.1.10]:443": false,
		"8.8.8.8:443": true, "[2606:4700::1111]:443": true,
	} {
		if err := publicOnly("tcp", addr, nil); (err == nil) != public {
			t.Errorf("%s: err = %v, want public %v", addr, err, public)
		}
	}
	hits := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits <- struct{}{} }))
	t.Cleanup(srv.Close)
	d := NewDispatcher(t.TempDir(), "h", nil)
	if code, err := post(context.Background(), d.bots, Config{URL: srv.URL}, []byte("{}")); err == nil || !strings.Contains(err.Error(), "not public") {
		t.Fatalf("bot post to a loopback receiver = %d, %v", code, err)
	}
	if code, err := post(context.Background(), d.client, Config{URL: srv.URL}, []byte("{}")); err != nil || code != http.StatusOK {
		t.Fatalf("user webhook to the same receiver = %d, %v", code, err)
	}
	if len(hits) != 1 {
		t.Fatalf("receiver hits = %d, want only the user webhook's", len(hits))
	}
}
