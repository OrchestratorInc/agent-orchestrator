// ao-pilot runs an enrolled multi-project queue home or supervises one
// native worker with a private loopback adapter for the existing ao task CLI.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/pilotupdate"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/team"
	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
)

type config struct {
	Project string
	Address string
	Session string
	Workers []team.PilotWorker
}

func main() {
	if len(os.Args) >= 2 && os.Args[1] == "version" {
		fmt.Println(pilotupdate.VersionString())
		return
	}
	if len(os.Args) >= 2 && os.Args[1] == "update" {
		os.Exit(pilotupdate.Main(context.Background(), os.Args[2:], os.Stdout, os.Stderr))
	}
	if len(os.Args) < 3 {
		log.Fatal("expected home CONFIG or run CONFIG PROGRAM [args]")
	}
	if err := start(os.Args[1], os.Args[2], os.Args[3:]); err != nil {
		log.Fatal(err)
	}
}

func start(mode, path string, args []string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var cfg config
	if err = json.Unmarshal(data, &cfg); err != nil {
		return err
	}
	addr, err := netip.ParseAddrPort(cfg.Address)
	if err != nil || addr.Port() == 0 || (!addr.Addr().IsLoopback() && !netip.MustParsePrefix("100.64.0.0/10").Contains(addr.Addr())) {
		return errors.New("expected a Tailscale or loopback address")
	}
	if !regexp.MustCompile("^[a-z][a-z0-9_-]{0,63}$").MatchString(cfg.Project) {
		return errors.New("invalid project")
	}
	dir := filepath.Dir(path)
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return errors.New("invalid pilot CA")
	}
	if mode == "home" && len(args) == 0 {
		home, err := team.OpenPilot(context.Background(), dir, cfg.Project, cfg.Workers)
		if err != nil {
			return err
		}
		server := http.Server{Addr: cfg.Address, Handler: homeHandler(cfg.Project, home), ReadTimeout: 10 * time.Second, WriteTimeout: 45 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192,
			TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: roots}}
		return server.ListenAndServeTLS(filepath.Join(dir, "home.pem"), filepath.Join(dir, "home.key"))
	}
	if mode == "run-project" {
		if len(args) < 2 || (args[0] != cfg.Project && !team.SharedProject.MatchString(args[0])) {
			return errors.New("invalid shared project")
		}
		cfg.Project, args, mode = args[0], args[1:], "run"
	}
	if mode != "run" || len(args) == 0 || cfg.Session == "" {
		return errors.New("expected run CONFIG PROGRAM [args]")
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "worker.pem"), filepath.Join(dir, "worker.key"))
	if err != nil {
		return err
	}
	transport := &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS13, RootCAs: roots, Certificates: []tls.Certificate{cert}}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 40 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return supervise(cfg, client, args)
}

func homeHandler(project string, home *team.PilotHome) http.Handler {
	mux := http.NewServeMux()
	slots := make(chan struct{}, 8)
	handler := func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil || len(r.TLS.VerifiedChains) == 0 {
			http.Error(w, "worker certificate required", 403)
			return
		}
		peer, _, _ := net.SplitHostPort(r.RemoteAddr)
		digest := sha256.Sum256(r.TLS.PeerCertificates[0].Raw)
		execute := home.Worker(peer, hex.EncodeToString(digest[:]))
		label := r.URL.Query().Get("label")
		if provider := r.PathValue("provider"); provider != "" {
			native := home.NativeWorker
			if r.PathValue("operation") == "prs" {
				native = home.NativePullRequestSync
			}
			execute = native(peer, hex.EncodeToString(digest[:]), provider, r.PathValue("session"), label)
		}
		if execute == nil {
			envelope.WriteAPIError(w, r, 403, "forbidden", "TASK_FORBIDDEN", "Worker enrollment denied", nil)
			return
		}
		if id := r.PathValue("project"); id != project {
			current, err := home.Project(r.Context(), id, peer, hex.EncodeToString(digest[:]))
			if err != nil {
				envelope.WriteAPIError(w, r, 404, "not_found", "PROJECT_UNKNOWN", "Shared project unavailable", nil)
				return
			}
			execute = current.Worker(peer, hex.EncodeToString(digest[:]))
			if provider := r.PathValue("provider"); provider != "" {
				native := current.NativeWorker
				if r.PathValue("operation") == "prs" {
					native = current.NativePullRequestSync
				}
				execute = native(peer, hex.EncodeToString(digest[:]), provider, r.PathValue("session"), label)
			}
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			http.Error(w, "busy", 503)
			return
		}
		b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 200000))
		if err != nil || !json.Valid(b) || !bytes.HasPrefix(bytes.TrimSpace(b), []byte("{")) {
			http.Error(w, "invalid arguments", 400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 38*time.Second)
		defer cancel()
		result, err := execute(ctx, b)
		if err != nil {
			envelope.WriteErrorWithCode(w, r, err, "QUEUE_FAILED", "Worker action failed")
			return
		}
		envelope.WriteJSON(w, 200, map[string]json.RawMessage{"result": result})
	}
	mux.HandleFunc("POST /worker/v1/{project}/queue", handler)
	mux.HandleFunc("POST /worker/v1/{project}/sessions/{provider}/{session}/{operation}", func(w http.ResponseWriter, r *http.Request) {
		switch r.PathValue("operation") {
		case "queue", "prs":
			handler(w, r)
		default:
			http.NotFound(w, r)
		}
	})
	return mux
}

func relay(cfg config, client *http.Client, token string) http.Handler {
	mux := http.NewServeMux()
	path := "/api/v1/projects/" + cfg.Project
	mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
		envelope.WriteJSON(w, 200, map[string]any{"project": map[string]string{"id": cfg.Project, "name": cfg.Project}})
	})
	mux.HandleFunc("POST "+path+"/team", func(w http.ResponseWriter, r *http.Request) {
		var req team.Request
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 200000))
		dec.DisallowUnknownFields()
		if subtle.ConstantTimeCompare([]byte(token), []byte(r.Header.Get(teamcredential.Header))) != 1 ||
			dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || req.SessionID != cfg.Session || req.Operation != "queue" {
			envelope.WriteAPIError(w, r, 403, "forbidden", "TASK_FORBIDDEN", "Expected the enrolled task session", nil)
			return
		}
		upstream, err := http.NewRequestWithContext(r.Context(), http.MethodPost, "https://"+cfg.Address+"/worker/v1/"+cfg.Project+"/queue", bytes.NewReader(req.Arguments))
		if err != nil {
			http.Error(w, "invalid home", 500)
			return
		}
		upstream.Header.Set("Content-Type", "application/json")
		response, err := client.Do(upstream)
		if err != nil {
			log.Printf("pilot home: %v", err)
			envelope.WriteAPIError(w, r, 503, "unavailable", "TASK_HOME_UNAVAILABLE", "Cannot reach the enrolled home. Retry with the same request ID.", nil)
			return
		}
		defer response.Body.Close()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(response.StatusCode)
		_, _ = io.Copy(w, response.Body)
	})
	return mux
}

func supervise(cfg config, client *http.Client, args []string) error {
	dir, err := os.MkdirTemp("", "ao-task-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer ln.Close()
	path := filepath.Join(dir, "running.json")
	if err = runfile.Write(path, runfile.Info{PID: os.Getpid(), Port: ln.Addr().(*net.TCPAddr).Port, StartedAt: time.Now().UTC()}); err != nil {
		return err
	}
	key := make([]byte, 32)
	if _, err = rand.Read(key); err != nil {
		return err
	}
	token := hex.EncodeToString(key)
	server := http.Server{Handler: relay(cfg, client, token), ReadTimeout: 10 * time.Second, WriteTimeout: 45 * time.Second, IdleTimeout: 30 * time.Second}
	defer server.Close()
	go func() {
		if err := server.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			log.Print(err)
		}
	}()
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Env = append(os.Environ(), "AO_RUN_FILE="+path, "AO_DATA_DIR="+dir, "AO_PROJECT_ID="+cfg.Project, "AO_SESSION_ID="+cfg.Session, teamcredential.AgentEnv+"="+token)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("native worker: %w", err)
	}
	return nil
}
