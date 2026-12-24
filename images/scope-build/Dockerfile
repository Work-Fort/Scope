# SPDX-License-Identifier: Apache-2.0
# ghcr.io/work-fort/scope-build: runs Scope's web tests and screenshots as
# Nexus jobs. Public, so nothing secret goes in here. See README.md.
#
#   docker build -f images/scope-build/Dockerfile -t scope-build .

# The same Ubuntu as the ubuntu-latest runners, so Playwright installs the same
# system libraries and fonts as in ci.yml.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

ARG MISE_VERSION=2026.12.16
ARG MISE_SHA256=18b1203efc742337a38bac69d0ad0e083ac1209c1f0f5ba63d69cce79d5cc3c5

# A Nexus pool job passes on only these; other settings are in mise.toml here.
ENV HOME=/root \
    LANG=C.UTF-8 \
    PATH=/root/.local/share/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Inter and JetBrains Mono are the first choice of Voidable's theme. Without them
# screenshots show whichever font Playwright's packages bring.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl fonts-inter fonts-jetbrains-mono git libatomic1 xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /usr/local/bin/mise \
      "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64" \
 && echo "${MISE_SHA256}  /usr/local/bin/mise" | sha256sum -c - \
 && chmod 755 /usr/local/bin/mise

COPY images/scope-build/mise.toml /etc/mise/config.toml

WORKDIR /opt/scope-build

# Node LTS and pnpm 10, as mise.toml says.
COPY mise.toml ./
RUN mise install \
 && node --version \
 && pnpm --version

# The warm pnpm store, and the browsers of the locked Playwright version.
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml web/
COPY web/shell/package.json web/shell/
RUN cd web \
 && pnpm install --frozen-lockfile \
 && cd shell \
 && pnpm exec playwright install --with-deps chromium webkit \
 && cd /opt/scope-build \
 && rm -rf web /var/lib/apt/lists/* /tmp/*

# No ENTRYPOINT: a cloud job runs Nexus's stager as the command, and an
# entrypoint would get it as arguments.
CMD ["bash"]
