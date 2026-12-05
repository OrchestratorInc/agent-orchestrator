package main

import (
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var (
	installIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,80}$`)
	tokenPattern     = regexp.MustCompile(`^[0-9a-fA-F]{32,200}$`)
	linkPattern      = regexp.MustCompile(`^ao://sessions/[A-Za-z0-9%._~-]+/[A-Za-z0-9%._~-]+$`)
)

const (
	maxTitle   = 80
	maxBody    = 200
	maxAhead   = 48 * time.Hour
	maxBodyLen = 4 << 10
)

type Server struct {
	// TrustProxyHeaders reads the client IP from CF-Connecting-IP / X-Forwarded-For.
	// Only set it when every request arrives through a proxy that overwrites them.
	TrustProxyHeaders bool
	store             *Store
	now               func() time.Time
	logger            *slog.Logger
	limiter           *ipLimiter
}

func NewServer(store *Store, now func() time.Time, logger *slog.Logger) *Server {
	return &Server{store: store, now: now, logger: logger, limiter: newIPLimiter(30, time.Minute, now)}
}

func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("PUT /v1/nudges/{installId}", s.put)
	mux.HandleFunc("DELETE /v1/nudges/{installId}", s.cancel)
	return mux
}

type putRequest struct {
	APNsToken string `json:"apnsToken"`
	SendAt    string `json:"sendAt"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	Link      string `json:"link,omitempty"`
}

func (s *Server) put(w http.ResponseWriter, r *http.Request) {
	if !s.limiter.allow(clientIP(r, s.TrustProxyHeaders)) {
		http.Error(w, "rate limited", http.StatusTooManyRequests)
		return
	}
	installID := r.PathValue("installId")
	var req putRequest
	if !installIDPattern.MatchString(installID) || !decode(w, r, &req) {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	sendAt, err := time.Parse(time.RFC3339, req.SendAt)
	now := s.now()
	switch {
	case err != nil, sendAt.Before(now.Add(-time.Minute)), sendAt.After(now.Add(maxAhead)):
		http.Error(w, "sendAt must be within the next 48 hours", http.StatusBadRequest)
		return
	case !tokenPattern.MatchString(req.APNsToken):
		http.Error(w, "invalid apnsToken", http.StatusBadRequest)
		return
	case !validText(req.Title, maxTitle) || !validText(req.Body, maxBody):
		http.Error(w, "invalid title or body", http.StatusBadRequest)
		return
	case req.Link != "" && !linkPattern.MatchString(req.Link):
		http.Error(w, "invalid link", http.StatusBadRequest)
		return
	}
	n := Nudge{InstallID: installID, Token: strings.ToLower(req.APNsToken), SendAt: sendAt, Title: req.Title, Body: req.Body, Link: req.Link}
	if err := s.store.Put(r.Context(), n, now); err != nil {
		s.logger.Error("store nudge", "error", err)
		http.Error(w, "store failed", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) cancel(w http.ResponseWriter, r *http.Request) {
	if !s.limiter.allow(clientIP(r, s.TrustProxyHeaders)) {
		http.Error(w, "rate limited", http.StatusTooManyRequests)
		return
	}
	installID := r.PathValue("installId")
	var req struct {
		APNsToken string `json:"apnsToken"`
	}
	if !installIDPattern.MatchString(installID) || !decode(w, r, &req) || !tokenPattern.MatchString(req.APNsToken) {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if _, err := s.store.Cancel(r.Context(), installID, strings.ToLower(req.APNsToken)); err != nil {
		s.logger.Error("cancel nudge", "error", err)
		http.Error(w, "store failed", http.StatusInternalServerError)
		return
	}
	// Same answer whether or not one existed: nothing to learn by probing.
	w.WriteHeader(http.StatusNoContent)
}

func decode(w http.ResponseWriter, r *http.Request, into any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyLen))
	dec.DisallowUnknownFields()
	return dec.Decode(into) == nil
}

func validText(s string, limit int) bool {
	s = strings.TrimSpace(s)
	return s != "" && utf8.ValidString(s) && utf8.RuneCountInString(s) <= limit
}

func clientIP(r *http.Request, trustProxy bool) string {
	// Only behind a proxy that overwrites these (Cloudflare, Fly, a load
	// balancer); otherwise a client could pick a new IP per request.
	if trustProxy {
		if ip := r.Header.Get("CF-Connecting-IP"); ip != "" {
			return ip
		}
		if fwd := r.Header.Get("X-Forwarded-For"); fwd != "" {
			return strings.TrimSpace(strings.Split(fwd, ",")[0])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// ipLimiter is a fixed-window request cap per client IP.
type ipLimiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	now    func() time.Time
	start  time.Time
	counts map[string]int
}

func newIPLimiter(limit int, window time.Duration, now func() time.Time) *ipLimiter {
	return &ipLimiter{limit: limit, window: window, now: now, start: now(), counts: map[string]int{}}
}

func (l *ipLimiter) allow(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now := l.now(); now.Sub(l.start) >= l.window {
		l.start, l.counts = now, map[string]int{}
	}
	l.counts[ip]++
	return l.counts[ip] <= l.limit
}
