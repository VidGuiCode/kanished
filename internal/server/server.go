// Package server wires Kanished's HTTP server: routing, /healthz, middleware (request log,
// panic recovery) and graceful shutdown. It serves ciphertext only; content handling starts in
// Phase 1.
package server

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/VidGuiCode/kanished/internal/config"
	"github.com/VidGuiCode/kanished/internal/events"
	"github.com/VidGuiCode/kanished/internal/httpx"
	"github.com/VidGuiCode/kanished/internal/limits"
	"github.com/VidGuiCode/kanished/internal/logging"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// keepAliveInterval is the SSE keep-alive comment period (PROTOCOL.md §7).
const keepAliveInterval = 25 * time.Second

// streamWriteTimeout is the most time one SSE write or flush may take; a client that stops
// reading is then disconnected.
const streamWriteTimeout = 30 * time.Second

// roomWriter is the part of the store that writes room data. The server calls it through this
// interface so tests can inject a store error such as a full disk (P3-15).
type roomWriter interface {
	CreateRoom(ctx context.Context, roomID string, hashes map[store.Role]string, linkVersion int, now int64) error
	AppendEvent(ctx context.Context, roomID, eventID, actor, blob string, now int64) (seq, ts int64, existed bool, err error)
	PutSnapshot(ctx context.Context, roomID string, upToSeq int64, blob string, formatVersion int, now int64) error
}

// Server is the HTTP server. Build it with New, get the handler with Handler, run it with Run.
type Server struct {
	daily         *limits.DailyCounter
	cfg           config.Config
	log           *slog.Logger
	webFS         fs.FS
	st            *store.Store
	writer        roomWriter                                       // st, or a test wrapper
	storage       *storageCache                                    // cached total size of the data folder (P3-15)
	createMu      sync.Mutex                                       // serialises the room count check and the creation (P3-15)
	now           func() time.Time                                 // unit-testable clock
	hub           *room.Hub                                        // live fan-out to the rooms' open SSE streams (P2-01)
	keepAlive     time.Duration                                    // SSE keep-alive period; tests set a shorter value
	writeTimeout  time.Duration                                    // SSE per-write deadline; tests set a shorter value
	formatVersion int                                              // the format version this server accepts; tests set it
	streams       atomic.Int64                                     // open SSE handlers (tests read it)
	runListener   func(network, addr string) (net.Listener, error) // nil → net.Listen; tests inject a known listener
	rl            *rateLimits                                      // request budgets
	handler       http.Handler
}

// New builds the Server and its handler. webFS is the embedded web app (cmd passes web.Dist,
// tests pass an fstest.MapFS); files are served from its "dist" folder. st is the room store.
func New(cfg config.Config, log *slog.Logger, webFS fs.FS, st *store.Store) *Server {
	s := &Server{
		cfg:           cfg,
		log:           log,
		webFS:         webFS,
		st:            st,
		now:           time.Now,
		hub:           room.NewHub(room.DefaultBuffer),
		keepAlive:     keepAliveInterval,
		writeTimeout:  streamWriteTimeout,
		formatVersion: events.FormatVersion,
	}
	s.writer = st
	if st != nil {
		st.SetLimits(cfg.MaxRoomSize)
	}
	s.daily = limits.NewDailyCounter(cfg.RoomsPerIPPerDay, 24*time.Hour, func() time.Time { return s.now() })
	s.rl = &rateLimits{
		ip:       limits.NewLimiter(cfg.RateLimit, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		link:     limits.NewLimiter(cfg.RateLimitLink, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		address:  limits.NewLimiter(cfg.RateLimitAddress, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		presence: limits.NewLimiter(cfg.RateLimitPresence, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		token:    limits.NewLimiter(cfg.RateLimitToken, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		trusted:  cfg.TrustedProxies,
	}
	s.storage = newStorageCache(storageCacheTTL, func() time.Time { return s.now() }, st.TotalSize)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	// API routes (PROTOCOL.md §6.1, Phase 1; stream and presence are Phase 2). "GET /api/" is more
	// specific than "GET /" and answers unknown GET API paths with a JSON 404 instead of index.html.
	mux.HandleFunc("POST /api/v1/rooms", s.handleCreateRoom)
	mux.HandleFunc("GET /api/v1/rooms/{id}", s.handleRoomInfo)
	mux.HandleFunc("POST /api/v1/rooms/{id}/events", s.handlePostEvent)
	mux.HandleFunc("GET /api/v1/rooms/{id}/events", s.handleListEvents)
	mux.HandleFunc("GET /api/v1/rooms/{id}/snapshot", s.handleGetSnapshot)
	mux.HandleFunc("PUT /api/v1/rooms/{id}/snapshot", s.handlePutSnapshot)
	mux.HandleFunc("POST /api/v1/rooms/{id}/links/{role}", s.handleReplaceLink)
	mux.HandleFunc("GET /api/v1/rooms/{id}/stream", s.handleStream)
	mux.HandleFunc("POST /api/v1/rooms/{id}/presence", s.handlePresence)
	mux.HandleFunc("GET /api/v1/rooms/{id}/tokens", s.handleListTokens)
	mux.HandleFunc("POST /api/v1/rooms/{id}/tokens", s.handleCreateToken)
	mux.HandleFunc("DELETE /api/v1/rooms/{id}/tokens/{tokenId}", s.handleRevokeToken)
	mux.HandleFunc("GET /api/", s.apiNotFound)
	s.registerStatic(mux)
	s.handler = securityHeaders(s.requestLog(s.recover(s.rateLimitIP(noStoreAPI(mux)))))
	return s
}

// Handler returns the root handler with all middleware applied.
func (s *Server) Handler() http.Handler {
	return s.handler
}

// handleHealthz reports OK when the data directory is writable: it creates and deletes a probe
// file there (FR-OPS-02).
func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	f, err := os.CreateTemp(s.cfg.DataDir, ".healthz-*")
	if err != nil {
		s.log.Error("healthz: data directory not writable", "error", err)
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", "data directory is not writable")
		return
	}
	name := f.Name()
	// In the error paths below, cleanup is best effort: the probe itself already failed.
	if _, err := f.WriteString("ok"); err != nil {
		_ = f.Close()
		_ = os.Remove(name)
		s.log.Error("healthz: data directory not writable", "error", err)
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", "data directory is not writable")
		return
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		s.log.Error("healthz: data directory not writable", "error", err)
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", "data directory is not writable")
		return
	}
	if err := os.Remove(name); err != nil {
		s.log.Error("healthz: data directory not writable", "error", err)
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", "data directory is not writable")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// statusWriter captures the response status for the request log. Unwrap and Flush pass through
// to the wrapped writer, so http.NewResponseController (SSE flush, read deadline) works through
// the wrapper (AGENTS.md §10 gotcha).
type statusWriter struct {
	http.ResponseWriter
	status int
}

// Unwrap returns the wrapped ResponseWriter so ResponseController can reach it.
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Flush implements http.Flusher.
func (w *statusWriter) Flush() {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// requestLog logs method, path (never the query string, never a link secret), status and duration of every request.
func (s *Server) requestLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		status := sw.status
		if status == 0 {
			status = http.StatusOK
		}
		s.log.Info("request",
			"method", r.Method,
			"path", logging.Path(r.URL.Path),
			"status", status,
			"duration", time.Since(start).String(),
		)
	})
}

// recover turns a panic in a handler into a 500 JSON error and keeps the server running. The
// panic value is never logged: it may hold request data — only its type and the path are logged.
func (s *Server) recover(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				s.log.Error("panic recovered", "type", fmt.Sprintf("%T", rec), "path", logging.Path(r.URL.Path))
				// If a status was already sent, writing the error would corrupt the response.
				if sw, ok := w.(*statusWriter); !ok || sw.status == 0 {
					httpx.WriteError(w, http.StatusInternalServerError, "internal", "internal server error")
				}
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// Run listens on cfg.Addr and serves until ctx is cancelled, then shuts down gracefully with a
// 10 s timeout. It returns nil on a clean shutdown. Open SSE streams are ended by Shutdown via
// RegisterOnShutdown(hub.CloseAll), so shutdown does not wait out the timeout on them.
func (s *Server) Run(ctx context.Context) error {
	srv := &http.Server{
		Addr:              s.cfg.Addr,
		Handler:           s.handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       120 * time.Second,
		// No WriteTimeout: Server-Sent Events (Phase 2) need long-lived responses.
	}
	srv.RegisterOnShutdown(s.hub.CloseAll)
	listen := s.runListener
	if listen == nil {
		listen = net.Listen
	}
	ln, err := listen("tcp", s.cfg.Addr)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	errCh := make(chan error, 1)
	go func() {
		errCh <- srv.Serve(ln)
	}()
	pruneCtx, stopPrune := context.WithCancel(ctx)
	defer stopPrune()
	go s.pruneLimits(pruneCtx, pruneInterval)
	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("shutdown: %w", err)
		}
		return nil
	}
}
