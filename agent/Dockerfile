ARG TARGETPLATFORM=linux/arm64
ARG GH_VERSION=2.103.3
ARG GH_SHA256_AMD64=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d
ARG GH_SHA256_ARM64=ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63

# Each digest is a multi-platform index, so `--platform=$TARGETPLATFORM` still
# selects the right architecture.
FROM --platform=$TARGETPLATFORM jdxcode/mise:2026.11.6@sha256:d4de1845114f6d73e90e15f7642885f74f3ca93074491038a2b9c43e4b897f21 AS mise
# uv, as a stage: a `COPY --from=<registry image>` takes the image for the platform the
# build targets, which without `--platform` is the host's and on an x86-64 host is not this
# image's (#1112). As a FROM line Dependabot bumps it; agent-image-pins.test.ts requires its
# tag to equal the `uv` version of mise.toml and agent/mise.toml, so bump the three together.
FROM --platform=$TARGETPLATFORM ghcr.io/astral-sh/uv:0.13.7@sha256:96f40d3904aad8d0bd010539001d36c8e2188b981e1334471a90c4a1d93bb490 AS uv

FROM --platform=$TARGETPLATFORM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90

COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise

RUN apt-get update && \
    apt-get upgrade -y --no-install-recommends && \
    apt-get install -y --no-install-recommends \
        curl \
        git \
        build-essential \
        ca-certificates \
        gnupg && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

# A build of gh from source needs proxy.golang.org: github.com/microsoft/dev-tunnels
# v0.2.0 has no Go tags left, and many corporate networks block the proxy (#1077).
ARG GH_VERSION
ARG GH_SHA256_AMD64
ARG GH_SHA256_ARM64
# The archive is chosen by the architecture of this image (dpkg), not by TARGETARCH:
# without `--platform` that is the build host's, and an x86-64 host then installs an
# x86-64 gh into the arm64 image, where `gh --version` below still passes (#1112).
RUN set -eu; \
    image_arch="$(dpkg --print-architecture)"; \
    case "${image_arch}" in \
        amd64) arch=amd64; sum="${GH_SHA256_AMD64}" ;; \
        arm64) arch=arm64; sum="${GH_SHA256_ARM64}" ;; \
        *) echo "no pinned gh checksum for ${image_arch}" >&2; exit 1 ;; \
    esac; \
    archive="gh_${GH_VERSION}_linux_${arch}.tar.gz"; \
    curl -fsSLo "/tmp/${archive}" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${archive}"; \
    echo "${sum}  /tmp/${archive}" | sha256sum -c -; \
    tar -xzf "/tmp/${archive}" -C /tmp; \
    install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${arch}/bin/gh" /usr/local/bin/gh; \
    rm -rf "/tmp/${archive}" "/tmp/gh_${GH_VERSION}_linux_${arch}"; \
    gh --version

RUN curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && \
    apt-get update && \
    apt-get install -y --no-install-recommends nodejs && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

RUN corepack enable && corepack prepare yarn@stable --activate || corepack enable

# pip of the base image (26.2.2) vendors urllib3 2.7.0 and msgpack 1.1.2, which
# the image scan reports as HIGH (CVE-2026-97687, CVE-2026-97689,
# CVE-2026-114613, GHSA-6v7p-g79w-8964); pip 26.3 vendors the fixed releases.
RUN python -m pip install --no-cache-dir --root-user-action=ignore pip==26.3

# The SDK and the on-PATH CLI must agree on the control protocol: the pin is the CLI
# that claude-agent-sdk bundles (agent/pyproject.toml).
# CLI builds older than 2.1.280 reject the Claude 5.5 models ("does not support
# this model", #953).
# claude-code@2.1.x ships an error-shim at bin/claude.exe that its postinstall
# (install.cjs) replaces with the platform-native ELF binary. That postinstall
# can silently fall back (leaving the shim in place) — the shim then dies at
# runtime with "Exec format error: 'claude'" even though the native binary is
# present as an optional dep, just never wired up.
RUN npm install -g npm@latest && \
    npm install -g @anthropic-ai/claude-code@2.1.319 && \
    CLAUDE_NPM_ROOT="$(npm root -g)/@anthropic-ai/claude-code" && \
    npm --prefix "${CLAUDE_NPM_ROOT}" update tar minimatch glob cross-spawn picomatch && \
    node "${CLAUDE_NPM_ROOT}/install.cjs" && \
    claude --version

# Install uv (fast Python package manager) from the `uv` stage at the top of the file,
# where it is pinned by digest and to this image's platform. This COPY sits above the
# dependency sync, so a silent move of that pin invalidates it.
COPY --from=uv /uv /usr/local/bin/uv

# Safety net for the two installs above and for whatever is added later: gh and uv must be
# in /usr/local/bin, and every binary there must be built for the image's own architecture. Running a binary here
# proves nothing, since a host of the other architecture executes it natively (that is how
# an x86-64 gh passed `gh --version` in an arm64 image, #1112). So compare the ELF machine
# field (bytes 18-19) of each with that of the image's own shell.
RUN set -eu; \
    want="$(od -An -tx1 -j18 -N2 "$(readlink -f /bin/sh)" | tr -d ' \n')"; \
    [ -n "$want" ] || { echo "cannot read the ELF header of /bin/sh (is od installed?)" >&2; exit 1; }; \
    for f in /usr/local/bin/gh /usr/local/bin/uv; do \
        [ -f "$f" ] || { echo "$f is not there: point this check at where it is installed" >&2; exit 1; }; \
    done; \
    checked=0; \
    for f in /usr/local/bin/*; do \
        f="$(readlink -f "$f")"; \
        [ -f "$f" ] || continue; \
        [ "$(od -An -tx1 -N4 "$f" | tr -d ' \n')" = "7f454c46" ] || continue; \
        got="$(od -An -tx1 -j18 -N2 "$f" | tr -d ' \n')"; \
        if [ "$got" != "$want" ]; then \
            echo "$f is built for another architecture (ELF machine $got, image $want)" >&2; \
            exit 1; \
        fi; \
        checked=$((checked + 1)); \
    done; \
    [ "$checked" -gt 0 ] || { echo "found no ELF binary in /usr/local/bin to check" >&2; exit 1; }

COPY agent/pyproject.toml agent/uv.lock /app/
RUN uv sync --frozen --no-dev --directory /app

ARG CACHE_BUST=0
COPY agent/src/ /app/src/
COPY agent/policies/ /app/policies/
COPY contracts/ /app/contracts/
COPY agent/workflows/ /app/workflows/
COPY agent/prepare-commit-msg.sh /app/
# Claude Code managed settings (#215). The highest-precedence settings layer —
# loaded regardless of setting_sources and unoverridable by the untrusted cloned
# repo's project .claude/settings.json.
COPY agent/managed-settings.json /etc/claude-code/managed-settings.json

# Claude Code CLI refuses bypassPermissions as root.
RUN useradd -m -s /bin/bash agent && \
    mkdir -p /workspace && \
    chown agent:agent /workspace /app

USER agent
ENV PATH="/app/.venv/bin:/home/agent/.local/share/mise/shims:/home/agent/.local/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    MISE_YES=1

# The server starts under `opentelemetry-instrument` (CMD below), which loads every
# installed OpenTelemetry instrumentation. Those of `requests` and `urllib3` copy
# the trace context and the baggage into the headers of every request they send,
# also to hosts outside the platform. The AWS distro switches the two off only in
# its agent observability mode (AGENT_OBSERVABILITY_ENABLED=true), and an explicit
# value replaces the list the distro applies in that mode.
ENV OTEL_PYTHON_DISABLED_INSTRUMENTATIONS="http,sqlalchemy,psycopg2,pymysql,sqlite3,aiopg,asyncpg,mysql_connector,urllib3,requests,system_metrics,google-genai,jinja2"

WORKDIR /workspace

EXPOSE 8080

CMD ["opentelemetry-instrument", "uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8080", "--app-dir", "/app/src", "--loop", "asyncio"]
