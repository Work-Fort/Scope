# SPDX-License-Identifier: Apache-2.0
# Builds and runs the tests of src-tauri/src/local/rehearsal_tests.rs; see
# .mise/tasks/test-local-engine. The source is mounted at /src.
FROM docker.io/library/debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git pkg-config \
      libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.94.0
ENV PATH=/root/.cargo/bin:$PATH CARGO_TARGET_DIR=/cache/target CARGO_HOME=/cache/cargo
COPY run.sh /run.sh
WORKDIR /build
CMD ["bash", "/run.sh"]
