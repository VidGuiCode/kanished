#!/usr/bin/env bash
# Builds one kanished binary (server and MCP bridge) for a release and prints its path.
# Usage: bash scripts/build-binary.sh <goos> <goarch> <version> <outdir>   (outdir from the repository root)
# The web app is part of the binary: run the web build first.
set -euo pipefail

if [ "$#" -ne 4 ]; then
    echo "usage: bash scripts/build-binary.sh <goos> <goarch> <version> <outdir>" >&2
    exit 2
fi
goos="$1" goarch="$2" version="$3" outdir="$4"
cd "$(git rev-parse --show-toplevel)"

# The version becomes part of a linker flag and of a file name.
if ! [[ "$version" =~ ^[0-9][0-9A-Za-z.-]*$ ]]; then
    echo "build-binary: '${version}' is not a version like 1.2.3" >&2
    exit 1
fi
if [ ! -f web/dist/index.html ]; then
    echo "build-binary: web/dist/index.html is missing: run the web build first (cd web && npm ci && npm run build)" >&2
    exit 1
fi

out="${outdir}/kanished_${version}_${goos}_${goarch}"
if [ "$goos" = windows ]; then
    out="${out}.exe"
fi
mkdir -p "$outdir"
CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath \
    -ldflags "-s -w -X main.version=${version}" -o "$out" ./cmd/kanished
echo "$out"
