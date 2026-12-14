// Package web embeds the built web app (web/dist) into the binary. dist/.gitkeep is committed,
// so a fresh clone compiles before the first web build; in that case / answers 503 web_not_built.
package web

import "embed"

// Dist holds the files of web/dist.
//
//go:embed all:dist
var Dist embed.FS
