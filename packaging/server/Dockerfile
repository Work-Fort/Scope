# SPDX-License-Identifier: Apache-2.0
# The Go scope-server with the shell inside. First: mise run build:go-server
#   docker build -f packaging/server/Dockerfile --build-arg TARGETARCH=amd64 -t workfort-server dist/go
#
# It has CA certificates inside (golang.org/x/crypto/x509roots). Mount
# /config/workfort/config.yaml, with "listen: 0.0.0.0:16100" to be reached from outside,
# and a /data that user 65532 can write to. A new image updates it, nothing else does.
#
# /usr/share/workfort/web-shell holds the built web shell. The server doesn't read it: it is
# for other images, which take it with COPY --from=ghcr.io/work-fort/scope:<tag>.
FROM scratch
ARG TARGETARCH
COPY workfort-server-linux-${TARGETARCH} /workfort-server
COPY web-shell /usr/share/workfort/web-shell
USER 65532:65532
ENV HOME=/data XDG_CONFIG_HOME=/config XDG_DATA_HOME=/data
EXPOSE 16100
ENTRYPOINT ["/workfort-server"]
