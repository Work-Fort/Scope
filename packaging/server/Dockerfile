# SPDX-License-Identifier: Apache-2.0
# The Go scope-server with the shell inside. First: mise run build:go-server
#   docker build -f packaging/server/Dockerfile --build-arg TARGETARCH=amd64 -t workfort-server dist/go
#
# It has CA certificates inside (golang.org/x/crypto/x509roots). Its configuration is
# <config>/config.yaml, which must listen on 0.0.0.0 to be reached from outside.
FROM scratch
ARG TARGETARCH
COPY workfort-server-linux-${TARGETARCH} /workfort-server
USER 65532:65532
ENV HOME=/data XDG_CONFIG_HOME=/config XDG_STATE_HOME=/data
ENTRYPOINT ["/workfort-server"]
