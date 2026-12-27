#!/usr/bin/env bash
# Prints the size of an image in bytes: its files, as one tar archive. "docker image inspect" is no measure for the
# 20 MB of the product: what it counts depends on the version of Docker and on how it keeps its images.
# Usage: bash scripts/image-size.sh <image>
set -euo pipefail

if [ "$#" -ne 1 ]; then
    echo "usage: bash scripts/image-size.sh <image>" >&2
    exit 2
fi
# Never started: only a container can be exported.
container="$(docker create "$1")"
trap 'docker rm -v "$container" >/dev/null' EXIT
bytes="$(docker export "$container" | wc -c)"
echo "$((bytes))" # some wc print spaces before the number
