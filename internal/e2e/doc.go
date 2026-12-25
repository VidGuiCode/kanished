// Package e2e holds the end-to-end tests of the MCP transports. They build the kanished program and
// use it from outside only, as people and AI apps do: `kanished serve` and `kanished mcp` as processes,
// the HTTP API, /mcp, the sign-in of an AI app, and the files in the data folder.
package e2e
