package server

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"path"
	"strings"

	"github.com/VidGuiCode/kanished/internal/metrics"
	"github.com/VidGuiCode/kanished/internal/room"
)

// metricsPath is the address of the metrics on their own listener. The public one answers 404 there, where
// other unknown addresses get the start page.
const metricsPath = "/metrics"

// maxMetricsConnections bounds the connections of the listener for metrics.
const maxMetricsConnections = 16

// metricsServer returns the server for KANISHED_METRICS_ADDR, with the limits of the public one.
func (s *Server) metricsServer() *http.Server {
	mux := http.NewServeMux()
	mux.Handle(metricsPath, s.metrics.Handler(metrics.GaugeFuncs{
		Rooms: func(ctx context.Context) (int64, error) {
			n, err := s.st.CountRooms(ctx)
			return int64(n), s.warnMetrics(ctx, err)
		},
		StorageBytes: func(ctx context.Context) (int64, error) {
			n, err := s.storage.Get(ctx)
			return n, s.warnMetrics(ctx, err)
		},
		OpenStreams: s.streams.Load,
	}))
	srv := s.httpServer()
	srv.Addr, srv.WriteTimeout = s.cfg.MetricsAddr, writeTimeout
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { s.serveWatched(mux, w, r) })
	return srv
}

// startMetrics serves the metrics when they are on. The caller stops the returned server in any case.
func (s *Server) startMetrics(listen func(network, addr string) (net.Listener, error)) (*http.Server, error) {
	srv := s.metricsServer()
	ln, err := s.listenMetrics(listen)
	if err != nil || ln == nil {
		return srv, err
	}
	go func() {
		if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			s.log.Error("the metrics are not available any more", "error", err) // the boards do not need them
		}
	}()
	return srv, nil
}

// listenMetrics opens the listener for the metrics, or returns nil when they are off.
func (s *Server) listenMetrics(listen func(network, addr string) (net.Listener, error)) (net.Listener, error) {
	if s.cfg.MetricsAddr == "" {
		return nil, nil
	}
	ln, err := listen("tcp", s.cfg.MetricsAddr)
	if err != nil {
		return nil, fmt.Errorf("KANISHED_METRICS_ADDR: %w", err)
	}
	return newLimitListener(ln, maxMetricsConnections, maxMetricsConnections), nil
}

// warnMetrics logs why a number is missing in the metrics, at most once per warnEvery, and returns err.
func (s *Server) warnMetrics(ctx context.Context, err error) error {
	if err != nil && ctx.Err() == nil && s.metricsWarned.due(s.now()) {
		s.log.Warn("metrics: a number cannot be read", "error", err)
	}
	return err
}

// countBurned counts a room that was deleted.
func (s *Server) countBurned(reason room.BurnReason) {
	if reason == room.ReasonExpired {
		s.metrics.RoomsExpired.Inc()
	} else {
		s.metrics.RoomsBurned.Inc()
	}
}

// countRequest counts an answered request by its group of addresses, never by its path.
func (s *Server) countRequest(r *http.Request, status int) {
	s.metrics.Request(s.routeClass(r.Method, r.URL.Path), status)
	if status == http.StatusTooManyRequests {
		s.metrics.RateLimited.Inc()
	}
}

// routeClass returns the group of a request. Static are the files of the web app and the addresses that
// answer with its page.
func (s *Server) routeClass(method, p string) metrics.Route {
	switch {
	case strings.HasPrefix(p, "/api/"):
		if id, ok := strings.CutPrefix(p, "/api/v1/rooms/"); ok {
			if id, ok = strings.CutSuffix(id, "/stream"); ok && id != "" && !strings.Contains(id, "/") {
				return metrics.RouteStream
			}
		}
		return metrics.RouteAPI
	case p == mcpPath:
		return metrics.RouteMCP
	case isOAuthPath(p):
		return metrics.RouteOAuth
	case p == "/healthz":
		return metrics.RouteHealth
	case p == metricsPath || method != http.MethodGet && method != http.MethodHead:
		return metrics.RouteOther
	case s.assets["dist"+p] != nil || !strings.Contains(path.Base(p), "."):
		return metrics.RouteStatic
	}
	return metrics.RouteOther
}
