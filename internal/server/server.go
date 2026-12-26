// Package server wires Kanished's HTTP server: routing, /healthz, middleware (request log,
// panic recovery) and graceful shutdown. It stores and relays ciphertext, with one exception: /mcp
// decrypts one board in memory for the length of a call (FR-TOKEN-04).
package server

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"math"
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
	"github.com/VidGuiCode/kanished/internal/metrics"
	"github.com/VidGuiCode/kanished/internal/room"
	"github.com/VidGuiCode/kanished/internal/store"
)

// keepAliveInterval is the SSE keep-alive comment period (PROTOCOL.md §7).
const keepAliveInterval = 25 * time.Second

// writeTimeout is the most time a response may take to send writeChunk bytes; a client that stops
// reading is then disconnected.
const writeTimeout = 30 * time.Second

// writeChunk is the largest piece of a response written under one deadline, so a slow client
// needs only about 1 KB/s and a large response has no fixed total time.
const writeChunk = 32 << 10

// maxHeaderBytes bounds a request's headers (net/http's default is 1 MB). An API request needs a
// few hundred bytes; the rest is room for what browsers and proxies add.
const maxHeaderBytes = 16 << 10

// roomWriter is the part of the store that writes room data. The server calls it through this
// interface so tests can inject a store error such as a full disk (P3-15).
type roomWriter interface {
	CreateRoom(ctx context.Context, roomID string, hashes map[store.Role]string, linkVersion int, now int64) error
	AppendEvents(ctx context.Context, roomID string, by store.Credential, evs []store.NewEvent, now int64) ([]store.AppendResult, error)
	PutSnapshot(ctx context.Context, roomID string, by store.Credential, upToSeq int64, blob string, formatVersion int, now int64) (stored bool, err error)
	SetInactivity(ctx context.Context, roomID string, by store.Credential, days int, now int64) error
}

// Server is the HTTP server. Build it with New, get the handler with Handler, run it with Run.
type Server struct {
	daily          *limits.DailyCounter
	cfg            config.Config
	log            *slog.Logger
	assets         map[string]*asset // the web app's files
	st             *store.Store
	writer         roomWriter                                       // st, or a test wrapper
	instance       *store.Instance                                  // instance.db; nil: it could not be opened (SetInstance)
	clockDoubt     atomic.Bool                                      // the clock may be wrong: doubtClock, clock.go
	clockMu        sync.Mutex                                       // guards clockSeen and steadySince
	clockSeen      time.Time                                        // the clock at the last look
	steadySince    time.Time                                        // the start, or when the clock was set last
	clockStep      func(from, to time.Time) time.Duration           // clockStep; tests set another
	lifecycle      *room.Lifecycle                                  // the inactivity timer, and the only way to delete a room
	storage        *storageCache                                    // total size of the data folder and its limit (P3-15)
	createMu       sync.Mutex                                       // serialises the limit checks and the creation of rooms and records (P3-15)
	records        *recordLimits                                    // new sealed records and replaced codes per day
	codes          *codeStore                                       // consents that wait for their AI app (oauth_codes.go)
	steps          *stepTimes                                       // when AI apps that signed in began to use their newest tokens
	now            func() time.Time                                 // unit-testable clock
	hub            *room.Hub                                        // live fan-out to the rooms' open SSE streams (P2-01)
	keepAlive      time.Duration                                    // SSE keep-alive period; tests set a shorter value
	writeTimeout   time.Duration                                    // per-write deadline of every response; tests set a shorter value
	apiBodies      *uploads                                         // memory of request bodies, without snapshots and /mcp (memory.go)
	snapshotBodies *uploads                                         // memory of uploads of snapshots and batches of events
	mcpBodies      *uploads                                         // memory of the bodies of /mcp
	loads          *limits.Budget                                   // memory of snapshots while they are read (api_events.go)
	pieces         *limits.Budget                                   // memory of large pieces of snapshots while they are sent
	boards         *limits.Budget                                   // boards that /mcp has decrypted at the moment (mcp_room.go)
	turns          *limits.Budget                                   // calls of /mcp that have a place in boards or are the next of their connection
	waiting        waitingCalls                                     // calls of /mcp that wait for a place in boards
	answers        *answers                                         // memory of large answers of /mcp while they are sent (answers.go)
	callTime       time.Duration                                    // how long a call of /mcp may work on its board; tests set a shorter value
	stopGrace      time.Duration                                    // how long it may go on when the server stops; tests set a shorter value
	stopping       context.Context                                  // ends when the server begins to stop (stopCalls)
	stopped        context.Context                                  // ends stopGrace later
	stop, end      context.CancelCauseFunc                          // of stopping and stopped
	memoryWait     time.Duration                                    // how long a request waits for memory or for a place in boards; tests set a shorter value
	streamLimits   *streamLimits                                    // open streams
	maxConns       int                                              // open connections of Run; tests set a smaller value
	maxStalled     int64                                            // connections of Run that stall in a request; tests set a smaller value
	formatVersion  int                                              // the format version this server accepts; tests set it
	streams        atomic.Int64                                     // open SSE handlers (tests read it)
	runListener    func(network, addr string) (net.Listener, error) // nil → net.Listen; tests inject a known listener
	rl             *rateLimits                                      // request budgets
	version        string                                           // what /mcp tells AI apps (SetVersion)
	health         healthProbe                                      // the last look at the data directory (/healthz)
	metrics        *metrics.Registry                                // counters, served only at KANISHED_METRICS_ADDR (metrics.go)
	metricsWarned  warnTime                                         // that a number for the metrics cannot be read
	mcpDone        func(*mcpCall)                                   // nil; tests look at a /mcp call that is over
	api            *apiRoutes
	handler        http.Handler

	// How long the clock has to run steadily before Run trusts it and deletes for the first time what is too
	// old, and how often it then deletes expired records and expired rooms; tests set shorter values.
	expireFirst, expireEvery, sweepEvery time.Duration
}

// New builds the Server and its handler. webFS is the embedded web app (cmd passes web.Dist,
// tests pass an fstest.MapFS); files are served from its "dist" folder. st is the room store.
func New(cfg config.Config, log *slog.Logger, webFS fs.FS, st *store.Store) *Server {
	s := &Server{
		cfg:            cfg,
		log:            log,
		assets:         loadAssets(webFS),
		st:             st,
		now:            time.Now,
		hub:            room.NewHub(room.DefaultBuffer),
		codes:          newCodeStore(),
		steps:          newStepTimes(time.Now()),
		keepAlive:      keepAliveInterval,
		expireFirst:    expireFirst,
		expireEvery:    expireInterval,
		sweepEvery:     room.DefaultSweepInterval,
		clockStep:      clockStep,
		writeTimeout:   writeTimeout,
		apiBodies:      newUploads(apiBodyMemory, apiBodyMemoryPerClient),
		snapshotBodies: newUploads(snapshotBodyMemory, snapshotBodyMemory),
		mcpBodies:      newUploads(mcpBodyMemory, mcpBodyMemoryPerClient),
		loads:          limits.NewBudget(loadMemory, loadMemory),
		pieces:         limits.NewBudget(pieceMemory, pieceMemoryPerClient),
		boards:         limits.NewBudget(maxOpenBoards, maxOpenBoardsPerConnection),
		turns:          limits.NewBudget(math.MaxInt64, 1),
		waiting:        newWaitingCalls(),
		answers:        newAnswers(answerMemory, answerMemoryPerConnection),
		callTime:       maxCallTime,
		stopGrace:      stopGrace,
		memoryWait:     memoryWait,
		streamLimits:   newStreamLimits(maxStreams, maxStreamsPerAddress, maxStreamsPerCredential),
		maxConns:       maxConnections,
		maxStalled:     maxStalled,
		formatVersion:  events.FormatVersion,
	}
	s.metrics = metrics.New(func() time.Time { return s.now() })
	s.stopping, s.stop = context.WithCancelCause(context.Background())
	s.stopped, s.end = context.WithCancelCause(context.Background())
	s.writer = st
	if st != nil {
		st.SetLimits(cfg.MaxRoomSize)
		st.SetClock(func() time.Time { return s.now() })
	}
	s.lifecycle = room.NewLifecycle(st, s.hub, cfg.UnusedRoomTTL, log, func() time.Time { return s.now() })
	s.lifecycle.OnBurned(s.countBurned)
	s.daily = limits.NewDailyCounter(cfg.RoomsPerIPPerDay, 24*time.Hour, func() time.Time { return s.now() })
	s.records = newRecordLimits(func() time.Time { return s.now() })
	s.rl = &rateLimits{
		ip:       limits.NewLimiter(cfg.RateLimit, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		link:     limits.NewLimiter(cfg.RateLimitLink, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		address:  limits.NewLimiter(cfg.RateLimitAddress, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		presence: limits.NewLimiter(cfg.RateLimitPresence, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		token:    limits.NewLimiter(cfg.RateLimitToken, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		mcp:      limits.NewLimiter(cfg.RateLimit, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		oauth:    limits.NewLimiter(cfg.RateLimitAddress, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		lists:    limits.NewLimiter(listBoardsRate, limits.DefaultMaxKeys, func() time.Time { return s.now() }),
		trusted:  cfg.TrustedProxies,
	}
	s.storage = newStorageCache(storageCacheTTL, func() time.Time { return s.now() }, st.TotalSize, st.UsedSize, st.EmptyWALs)
	mux := http.NewServeMux()
	s.api = newAPIRoutes(mux)
	s.api.HandleFunc("GET /healthz", s.handleHealthz)
	// API routes (PROTOCOL.md §6.1, Phase 1; stream and presence are Phase 2). "GET /api/" is more
	// specific than "GET /" and answers unknown GET API paths with a JSON 404 instead of index.html.
	s.api.HandleFunc("POST /api/v1/rooms", s.handleCreateRoom)
	s.api.HandleFunc("GET /api/v1/rooms/{id}", s.handleRoomInfo)
	s.api.HandleFunc("PATCH /api/v1/rooms/{id}", s.handlePatchRoom)
	s.api.HandleFunc("DELETE /api/v1/rooms/{id}", s.handleDeleteRoom)
	s.api.HandleFunc("POST /api/v1/rooms/{id}/events", s.handlePostEvent)
	s.api.HandleFunc("POST /api/v1/rooms/{id}/events/batch", s.handlePostEventsBatch)
	s.api.HandleFunc("GET /api/v1/rooms/{id}/events", s.handleListEvents)
	s.api.HandleFunc("GET /api/v1/rooms/{id}/snapshot", s.handleGetSnapshot)
	s.api.HandleFunc("PUT /api/v1/rooms/{id}/snapshot", s.handlePutSnapshot)
	s.api.HandleFunc("POST /api/v1/rooms/{id}/links/{role}", s.handleReplaceLink)
	s.api.HandleFunc("GET "+streamPath, s.handleStream)
	s.api.HandleFunc("POST /api/v1/rooms/{id}/presence", s.handlePresence)
	s.api.HandleFunc("GET /api/v1/rooms/{id}/tokens", s.handleListTokens)
	s.api.HandleFunc("POST /api/v1/rooms/{id}/tokens", s.handleCreateToken)
	s.api.HandleFunc("PATCH /api/v1/rooms/{id}/tokens/{tokenId}", s.handleTokenRights)
	s.api.HandleFunc("DELETE /api/v1/rooms/{id}/tokens/{tokenId}", s.handleRevokeToken)
	s.registerRecords()
	mcp := s.registerMCP(mux)
	mux.HandleFunc("GET /api/", s.api.refuse)
	mux.HandleFunc("GET "+metricsPath, s.api.refuse)
	s.registerStatic(mux, mcp)
	s.handler = s.securityHeaders(s.requestLog(s.recover(closeAfterSecret(noStoreAPI(s.rateLimitIP(refuseDotSegments(s.shareMemory(mux))))))))
	return s
}

// SetVersion sets the version of the program that /mcp tells AI apps. Call it before Handler or Run is
// used.
func (s *Server) SetVersion(version string) { s.version = version }

// Handler returns the root handler with all middleware applied.
func (s *Server) Handler() http.Handler {
	return s.handler
}

// healthEvery is how long the result of a look at the data directory is used again.
const healthEvery = time.Second

// healthProbe is the last look at the data directory. Anybody can ask for /healthz without a limit, so not
// every request may write to the disk (P3-REVIEW).
type healthProbe struct {
	mu   sync.Mutex
	at   time.Time // when it was; zero: never
	fail bool
}

// handleHealthz reports OK when the data directory is writable (FR-OPS-02).
func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	if !s.dataWritable() {
		httpx.WriteError(w, http.StatusServiceUnavailable, "storage_unavailable", "data directory is not writable")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// dataWritable reports whether the data directory was writable within the last healthEvery. Requests that
// come during a look wait for its result: on a disk that hangs, none may say that all is well.
func (s *Server) dataWritable() bool {
	s.health.mu.Lock()
	defer s.health.mu.Unlock()
	if age := s.now().Sub(s.health.at); s.health.at.IsZero() || age < 0 || age >= healthEvery {
		err := probeDir(s.cfg.DataDir)
		if err != nil {
			s.log.Error("healthz: data directory not writable", "error", err)
		}
		s.health.at, s.health.fail = s.now(), err != nil // the time after it: those that waited need no other look
	}
	return !s.health.fail
}

// probeDir creates and deletes a file in dir.
func probeDir(dir string) error {
	f, err := os.CreateTemp(dir, ".healthz-*")
	if err != nil {
		return err
	}
	_, err = f.WriteString("ok")
	return errors.Join(err, f.Close(), os.Remove(f.Name()))
}

// statusWriter captures the response status for the request log and sets a write deadline before
// every write and flush: http.Server.WriteTimeout would end every stream, and without a deadline a
// client that stops reading holds the handler and its data for good. Unwrap and FlushError pass
// through to the wrapped writer, so http.NewResponseController (SSE flush, read deadline) works
// through the wrapper (AGENTS.md §10 gotcha).
type statusWriter struct {
	http.ResponseWriter
	status  int
	timeout time.Duration // 0: no deadline
	conn    *limitedConn
	body    *requestBody // nil: the request has none
}

// unreadBodyWait is how long the server still waits for a body that no handler reads any more.
const unreadBodyWait = time.Second

// dropBody shortens the wait for the rest of the request's body. net/http reads it before it sends
// the headers, so without this a refused request would keep its connection until the ReadTimeout.
func (w *statusWriter) dropBody() {
	if w.body != nil && !w.body.done {
		w.body.done = true
		// Without support for deadlines (tests) nothing waits.
		_ = http.NewResponseController(w.ResponseWriter).SetReadDeadline(time.Now().Add(unreadBodyWait))
	}
}

// beforeSend prepares a write or flush: the server then waits for the client.
func (w *statusWriter) beforeSend() error {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	w.dropBody()
	w.conn.stall(time.Now())
	return w.arm()
}

// arm sets the write deadline. A writer without deadline support (http.ErrNotSupported, e.g.
// httptest.ResponseRecorder) is not an error.
func (w *statusWriter) arm() error {
	if w.timeout <= 0 {
		return nil
	}
	err := http.NewResponseController(w.ResponseWriter).SetWriteDeadline(time.Now().Add(w.timeout))
	if err != nil && !errors.Is(err, http.ErrNotSupported) {
		return fmt.Errorf("set write deadline: %w", err)
	}
	return nil
}

// Unwrap returns the wrapped ResponseWriter so ResponseController can reach it.
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Flush implements http.Flusher.
func (w *statusWriter) Flush() { _ = w.FlushError() } // http.Flusher has no error to return

// FlushError is the flush that http.ResponseController calls.
func (w *statusWriter) FlushError() error {
	defer w.conn.busy()
	if err := w.beforeSend(); err != nil {
		return err
	}
	return http.NewResponseController(w.ResponseWriter).Flush()
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.dropBody()
	// The headers go out with the first write, or after the handler returned. A connection that
	// takes no deadline is broken, and that write fails.
	_ = w.arm()
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	defer w.conn.busy()
	written := 0
	for {
		if err := w.beforeSend(); err != nil {
			return written, err
		}
		part := b[written:min(written+writeChunk, len(b))]
		n, err := w.ResponseWriter.Write(part)
		written += n
		if err != nil || written >= len(b) {
			return written, err
		}
	}
}

// serveWatched runs a handler with the deadlines of statusWriter and returns the status of the answer. The
// listener knows meanwhile whether the server works for the connection or waits for its client.
func (s *Server) serveWatched(next http.Handler, w http.ResponseWriter, r *http.Request) (status int) {
	sw := &statusWriter{ResponseWriter: w, timeout: s.writeTimeout, conn: connOf(r)}
	if r.Body != nil && r.Body != http.NoBody {
		sw.body = &requestBody{ReadCloser: r.Body, conn: sw.conn, start: time.Now()}
		r.Body = sw.body
	}
	sw.conn.busy()
	next.ServeHTTP(sw, r)
	sw.dropBody()
	// What is left is the client's part: take the rest of the answer, send the next request.
	sw.conn.waiting(time.Now())
	return cmp.Or(sw.status, http.StatusOK)
}

// requestLog logs method, path (never the query string, never a link secret), status and duration of every request.
func (s *Server) requestLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		status := s.serveWatched(next, w, r)
		s.countRequest(r, status)
		s.log.Info("request",
			"method", logging.Method(r.Method),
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

// newSweeper returns what burns the expired rooms, once the clock can be trusted.
func (s *Server) newSweeper() *room.Sweeper {
	return room.NewSweeper(s.lifecycle, s.st, s.sweepEvery, s.clockTrusted, s.log, s.now)
}

// httpServer returns the HTTP server of Run with its timeouts and limits.
func (s *Server) httpServer() *http.Server {
	return &http.Server{
		Addr:              s.cfg.Addr,
		Handler:           s.handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    maxHeaderBytes,
		ConnContext:       connContext,
		// net/http would answer "OPTIONS *" by itself, without our headers.
		DisableGeneralOptionsHandler: true,
		// No WriteTimeout: Server-Sent Events (Phase 2) need long-lived responses. statusWriter
		// sets a deadline for every write instead.
	}
}

// Run listens on cfg.Addr, and for the metrics on cfg.MetricsAddr when it is set. It serves until ctx is
// cancelled, then shuts down gracefully with a 10 s timeout. It returns nil on a clean shutdown. Open SSE
// streams are ended by Shutdown via RegisterOnShutdown(hub.CloseAll), so shutdown does not wait out the
// timeout on them.
func (s *Server) Run(ctx context.Context) error {
	s.startClock()
	srv := s.httpServer()
	srv.RegisterOnShutdown(s.hub.CloseAll)
	srv.RegisterOnShutdown(s.stopCalls)
	listen := s.runListener
	if listen == nil {
		listen = net.Listen
	}
	ln, err := listen("tcp", s.cfg.Addr)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	ln = newLimitListener(ln, s.maxConns, s.maxStalled)
	metricsSrv, err := s.startMetrics(listen)
	if err != nil {
		return errors.Join(err, ln.Close())
	}
	defer metricsSrv.Close()
	errCh := make(chan error, 1)
	go func() {
		errCh <- srv.Serve(ln)
	}()
	backgroundCtx, stopBackground := context.WithCancel(ctx)
	var background sync.WaitGroup
	// The caller closes the databases when Run is over, so nothing may use them any more.
	defer func() {
		stopBackground()
		background.Wait()
	}()
	background.Go(func() { s.pruneLimits(backgroundCtx, pruneInterval) })
	background.Go(func() { s.watchClock(backgroundCtx) })
	background.Go(func() { s.expireRecords(backgroundCtx) })
	background.Go(func() { s.newSweeper().Run(backgroundCtx) })
	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		metricsErr := make(chan error, 1)
		go func() { metricsErr <- metricsSrv.Shutdown(shutdownCtx) }()
		if err := errors.Join(srv.Shutdown(shutdownCtx), <-metricsErr); err != nil {
			return fmt.Errorf("shutdown: %w", err)
		}
		return nil
	}
}
