# Kanished image: three stages, final stage scratch (no shell, no package manager).
# Base images are pinned to exact version tags.
# Stages 1 and 2 run on the build machine's own platform, and Go compiles for the image's platform, so an
# image for another platform needs no emulation. BuildKit fills in the BUILD* and TARGET* arguments.
ARG NODE_IMAGE=node:22.23.5-alpine
ARG GO_IMAGE=golang:1.27.5-alpine3.24

# Stage 1: build the web app.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# Stage 2: build the static binary. web/dist comes from stage 1 (go:embed needs it).
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
ARG VERSION=dev
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
COPY --from=web /src/web/dist ./web/dist
# Declared here and not above, so that all platforms share the steps before this line.
ARG TARGETOS
ARG TARGETARCH
# Keep the image under 20 MB by disabling inlining in the standard library only.
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -gcflags=std=-l \
      -ldflags "-s -w -X main.version=${VERSION}" \
      -o /out/kanished ./cmd/kanished \
    && mkdir -p /out/data

# Stage 3: the image is just the binary, the certificate list, the licences and an empty data dir, run as non-root.
FROM scratch
ARG VERSION=dev
LABEL org.opencontainers.image.title="kanished" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.source="https://github.com/VidGuiCode/kanished" \
      org.opencontainers.image.licenses="MIT"
COPY --from=build /out/kanished /kanished
# "kanished mcp" in this image checks the certificate of an https server with it.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY LICENSE THIRD-PARTY-NOTICES /
COPY --from=build --chown=65532:65532 /out/data /data
USER 65532:65532
ENV KANISHED_DATA_DIR=/data \
    KANISHED_ADDR=:8080
EXPOSE 8080
VOLUME ["/data"]
# The image has no curl: the binary checks itself.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["/kanished", "healthcheck"]
ENTRYPOINT ["/kanished"]
CMD ["serve"]
