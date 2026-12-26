// Package loadtest measures a running Kanished server: tool calls over /mcp, tool calls through the local
// bridge, and how fast a change reaches the open boards of others (PRD §5). It makes rooms of its own and
// is only a client: it never opens a room that it did not make. cmd/kanished-load is its command.
package loadtest
