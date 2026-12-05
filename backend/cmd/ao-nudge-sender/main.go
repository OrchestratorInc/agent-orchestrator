// Command ao-nudge-sender delivers the desktop app's next-day nudge on macOS
// over APNs. The app (frontend/src/main/next-day-nudge.ts) PUTs a rendered
// nudge and its device token when a first-day user quits, and DELETEs it on
// every launch; whatever is still stored when it falls due is pushed once.
//
// Configuration (environment):
//
//	AO_NUDGE_ADDR        listen address (default :8080)
//	AO_NUDGE_DB          SQLite file (default ./nudges.db)
//	APNS_KEY_P8          contents of the APNs auth key (.p8), or
//	APNS_KEY_FILE        path to it
//	APNS_KEY_ID          the key's ID
//	APNS_TEAM_ID         Apple team ID
//	APNS_TOPIC           bundle ID (default dev.agent-orchestrator.desktop)
//	APNS_HOST            default https://api.push.apple.com
//	AO_NUDGE_DRY_RUN=1   log instead of pushing
//	AO_NUDGE_TRUST_PROXY_HEADERS=1  rate-limit by CF-Connecting-IP / X-Forwarded-For;
//	                     set only when the listener is reachable solely through a
//	                     proxy that overwrites both headers
package main

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	_ "modernc.org/sqlite"
)

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(logger); err != nil {
		logger.Error("ao-nudge-sender stopped", "error", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	db, err := sql.Open("sqlite", envOr("AO_NUDGE_DB", "nudges.db")+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	db.SetMaxOpenConns(1)
	store := &Store{db: db}
	if err := store.Migrate(ctx); err != nil {
		return err
	}

	var pusher Pusher
	if os.Getenv("AO_NUDGE_DRY_RUN") == "1" {
		pusher = logPusher{logger: logger}
	} else {
		apns, err := NewAPNsFromEnv()
		if err != nil {
			return err
		}
		pusher = apns
	}

	server := NewServer(store, time.Now, logger)
	server.TrustProxyHeaders = os.Getenv("AO_NUDGE_TRUST_PROXY_HEADERS") == "1"
	srv := &http.Server{
		Addr:              envOr("AO_NUDGE_ADDR", ":8080"),
		Handler:           server.Routes(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdown)
	}()
	go (&Dispatcher{Store: store, Pusher: pusher, Now: time.Now, Logger: logger}).Run(ctx, 30*time.Second)

	logger.Info("ao-nudge-sender listening", "addr", srv.Addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
