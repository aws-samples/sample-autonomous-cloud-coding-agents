ARG TARGETPLATFORM=linux/arm64
ARG GH_VERSION=2.107.0
# SHA-256 of gh_${GH_VERSION}_linux_<arch>.tar.gz, copied from the release's
# gh_${GH_VERSION}_checksums.txt. Bump these with GH_VERSION.
ARG GH_SHA256_AMD64=3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270
ARG GH_SHA256_ARM64=2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f

# Every external image is pinned by DIGEST, not by tag.
#
# A tag is a moving pointer. When one moves, the layer that copies from it changes,
# and so does every layer built after it — here that is the ~400 MB apt install, the
# node install, and the dependency sync. The image is then rebuilt and re-pushed in
# full for a commit that touched only, say, a doc. That is slow everywhere and
# painful on a modest uplink, and it also means two builds of the same commit can
# produce different images, which is the more serious half of the problem.
#
# `mise:latest` was the worst case: a tag with no version at all, republished
# whenever upstream feels like it. Pinning is what makes a rebuild depend on OUR
# changes rather than on upstream's release schedule. The mise stage names a
# release for the same reason: `latest` beside a digest does not say which
# release the digest is, and its age cannot be checked against the cooldown.
#
# Each digest is a multi-platform index, so `--platform=$TARGETPLATFORM` still
# selects the right architecture — verified to include linux/arm64.
#
# To bump: `docker buildx imagetools inspect <image>:<tag>` and copy the Digest.
# Keep the tag alongside the digest; it documents what the digest is meant to be.
FROM --platform=$TARGETPLATFORM jdxcode/mise:2026.12.12@sha256:3119e488a7f5f3b7eee6d31dda8ce7f78709bdc3c84c17619ee8c9dbcc59cd3e AS mise
# uv, as a stage: a `COPY --from=<registry image>` takes the image for the platform the
# build targets, which without `--platform` is the host's and on an x86-64 host is not this
# image's (#1112). As a FROM line Dependabot bumps it; agent-image-pins.test.ts requires its
# tag to equal the `uv` version of mise.toml and agent/mise.toml, so bump the three together.
FROM --platform=$TARGETPLATFORM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv
# Node.js 24 LTS (https://nodejs.org/en/about/previous-releases): the official build, which the
# final stage copies into /usr/local. A bump stays on the 24 line and takes a release that is
# at least 7 days old, tag and digest as described above.
FROM --platform=$TARGETPLATFORM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node

FROM --platform=$TARGETPLATFORM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90

# Install mise (polyglot dev tool manager)
COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise

# Install system dependencies in multiple layers:
#   - Node.js 24 LTS (required by Claude Code CLI)
#   - git (repo operations)
#   - build-essential (native compilation for some repos)
#   - curl (downloads)
RUN apt-get update && \
    # Patch any base-image CVEs that have a fix available in the
    # current Debian point release. Without this, transitive system-
    # library CVEs (e.g. libnghttp2 CVE-2026-27135) ride the base
    # ``python:3.13-slim`` tag until upstream rebuilds, which can be
    # weeks. ``--no-install-recommends`` keeps the upgrade narrow and
    # reproducible — only already-installed packages get bumped.
    apt-get upgrade -y --no-install-recommends && \
    apt-get install -y --no-install-recommends \
        curl \
        git \
        build-essential \
        ca-certificates \
        gnupg && \
    # Cleanup early to keep peak disk usage low during builds.
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

# GitHub CLI from the official release, checked against the SHA-256 pinned above.
# A build from source needs proxy.golang.org: github.com/microsoft/dev-tunnels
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

# Node.js from the `node` stage: the binary, the headers that native add-ons compile against,
# and npm and Corepack. A COPY of a link copies the file it points to, which then cannot find
# its package, so the three commands are linked here.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/include/node /usr/local/include/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx && \
    ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack && \
    node --version && npm --version

# Enable Corepack so ``yarn`` / ``pnpm`` resolve out of the box. Many target
# repos (including ABCA itself) drive installs with ``yarn install`` via their
# build command; without this, ``yarn`` is "command not found" (exit 127) and
# the build-verification GATE runs inert — a green build is reported for a repo
# we never actually built (live-caught 2026-06-29 dogfooding ABCA-on-ABCA: the
# agent had to hand-build a ``~/bin/yarn`` shim every run). Corepack ships with
# Node 24; ``enable`` installs the yarn/pnpm shims onto PATH.
# yarn is named at an exact release. To bump: the release that https://repo.yarnpkg.com/tags
# lists as ``stable``, once it is at least 7 days old.
RUN corepack enable && corepack prepare yarn@4.19.0 --activate || corepack enable

# pip of the base image (26.2.2) vendors urllib3 2.7.0 and msgpack 1.1.2, which
# the image scan reports as HIGH (CVE-2026-97687, CVE-2026-97689,
# CVE-2026-114613, GHSA-6v7p-g79w-8964); pip 26.3 vendors the fixed releases.
# Delete this line when the base image ships pip 26.3 or later.
RUN python -m pip install --no-cache-dir --root-user-action=ignore pip==26.3

# Install Claude Code CLI (the Python SDK requires this binary)
# Then update known vulnerable transitive packages where fixed versions exist.
# Pinned 2.1.319 to match the CLI bundled by claude-agent-sdk 0.2.179 (see
# agent/pyproject.toml) — the SDK and the on-PATH CLI must agree on the control
# protocol. The Claude 5.5 models the platform defaults to (#953) are rejected
# by CLI builds older than 2.1.280 ("does not support this model"), so this pin
# is also what makes the default model invocable at all. It also keeps the
# awsCredentialExport behavior #215 needs (present since 2.1.176): returned
# creds are cached until 5 min before the JSON's `Expiration`, so an
# 8 h task re-assumes the 1 h-capped SessionRole before expiry. Older builds
# only refreshed hourly on a timer, racing the role-chaining cap.
# claude-code@2.1.x ships an error-shim at bin/claude.exe that its postinstall
# (install.cjs) replaces with the platform-native ELF binary. That postinstall
# can silently fall back (leaving the shim in place) — the shim then dies at
# runtime with "Exec format error: 'claude'" even though the native binary is
# present as an optional dep, just never wired up. Re-run install.cjs explicitly
# after the install so the native binary is placed at build time, and hard-verify
# it exec's (``claude --version`` fails the build if the shim is still on PATH).
# npm is named at an exact release too. To bump: what ``npm view npm dist-tags.latest`` prints,
# once that release is at least 7 days old. agent/.trivyignore names the findings that wait
# for an npm release.
#
# npm bundles its own copy of node-tar (npm/node_modules/tar) and has no command that updates a
# bundled dependency. npm 12.2.3, the latest release on 2026-12-15, bundles tar 7.5.22. tar 7.5.24
# is inside the range npm declares (^7.5.22) and fixes CVE-2026-140242, so while the bundled copy
# is older than the release pinned here it is replaced by that release, checked against the
# SHA-512 pinned here (the registry's `dist.integrity` for it, in hex). npm's own later installs
# in this file and in a task then run on it. Once npm bundles this release or a later one the
# replacement is skipped: remove it and the two ARGs then. tar 8 is not an option here: npm
# 12.2.3 fails every install with it.
ARG NPM_TAR_VERSION=7.5.24
ARG NPM_TAR_SHA512=b68fcec6e0a4e4379538d7238ce0d3eda7a846ae4d20f3e57cf734b4d30bfb02e59dfeaee41709cfded4ba4bf7a53de3ce8ae416151ebf296402206bf99995db
RUN npm install -g npm@12.2.3 && \
    NPM_TAR="$(npm root -g)/npm/node_modules/tar" && \
    if node -e 'const [dir, pinned] = process.argv.slice(1); process.exit(require(dir + "/../semver").lt(require(dir + "/package.json").version, pinned) ? 0 : 1)' "${NPM_TAR}" "${NPM_TAR_VERSION}"; then \
        curl -fsSLo /tmp/npm-tar.tgz "https://registry.npmjs.org/tar/-/tar-${NPM_TAR_VERSION}.tgz" && \
        echo "${NPM_TAR_SHA512}  /tmp/npm-tar.tgz" | sha512sum -c - && \
        rm -rf "${NPM_TAR}" && mkdir "${NPM_TAR}" && \
        tar -xzf /tmp/npm-tar.tgz -C "${NPM_TAR}" --strip-components=1 --no-same-owner && \
        rm /tmp/npm-tar.tgz; \
    fi && \
    echo "npm $(npm --version) runs on tar $(node -p 'require(process.argv[1] + "/package.json").version' "${NPM_TAR}")" && \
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

# Install Python dependencies via uv. Build context is repo root (set in
# ``cdk/src/stacks/agent.ts``) so source paths are prefixed with ``agent/``.
COPY agent/pyproject.toml agent/uv.lock /app/
RUN uv sync --frozen --no-dev --directory /app

# Copy agent code (ARG busts cache so file edits are always picked up)
ARG CACHE_BUST=0
COPY agent/src/ /app/src/
# Cedar HITL built-in policy files (hard_deny.cedar + soft_deny.cedar).
# ``agent/src/policy.py::_POLICIES_DIR`` resolves to ``/app/policies``
# at import time; without these files the PolicyEngine init raises
# ``missing built-in hard-deny policies`` and every task fails at 0
# turns before the agent even connects to the CLI. Discovered during
# Chunk 10 E2E T2.2 — the Dockerfile previously only copied ``src/``.
COPY agent/policies/ /app/policies/
# Cross-language constants (S9). ``agent/src/policy.py`` reads
# ``/app/contracts/constants.json`` at import; the same file is consumed
# by ``cdk/src/handlers/shared/types.ts`` at synth time. See
# ``contracts/README.md`` for the contract.
COPY contracts/ /app/contracts/
# First-party workflow files (#248). ``agent/src/workflow/loader.py`` resolves
# ``_WORKFLOWS_ROOT`` to ``/app/workflows`` (parents[2] of /app/src/workflow/)
# and loads ``<domain>/<name>-vN.yaml`` plus ``schema/workflow.schema.json`` at
# task time; without these files every workflow load fails with
# ``WorkflowValidationError: workflow '...' not found at /app/workflows/...``.
COPY agent/workflows/ /app/workflows/
COPY agent/prepare-commit-msg.sh /app/
# Claude Code managed settings (#215). The highest-precedence settings layer —
# loaded regardless of setting_sources and unoverridable by the untrusted cloned
# repo's project .claude/settings.json. Carries awsCredentialExport so Bedrock
# calls use session-tagged credentials for cost attribution. For MicroVM workers,
# the helper returns no exported keys: the parent's scoped container provider
# handles renewal without Claude's stale awsCredentialExport cache.
# Placing awsCredentialExport (an arbitrary command) anywhere the target repo
# can influence would be RCE with the compute role, so it lives ONLY here.
COPY agent/managed-settings.json /etc/claude-code/managed-settings.json

# Create non-root user (Claude Code CLI refuses bypassPermissions as root)
RUN useradd -m -s /bin/bash agent && \
    mkdir -p /workspace && \
    chown agent:agent /workspace /app

USER agent
ENV PATH="/app/.venv/bin:/home/agent/.local/share/mise/shims:/home/agent/.local/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    MISE_YES=1

# The server starts under `opentelemetry-instrument` (CMD below), which loads every
# installed OpenTelemetry instrumentation. Those of `requests` and `urllib3` copy
# the trace context and the task's correlation baggage (session id, user id,
# repository) into the headers of every request they send, also to hosts outside
# the platform: the agent calls Linear and Atlassian with `requests`. The AWS
# distro switches the two off only in its agent observability mode
# (AGENT_OBSERVABILITY_ENABLED=true). No backend of this repository sets that flag,
# so without this line the Lambda MicroVM backend and a local `run.sh --server` load
# both, and AgentCore does unless the service sets the flag itself.
#
# An explicit value replaces the list the distro applies in that mode, so this is
# that list, whole: a runtime that sets the flag loads what it loaded before.
# boto3 and the tool gateway client are not in it and stay instrumented.
# agent/tests/test_image_instrumentation.py fails when the list loses `requests`
# or `urllib3`, or is no longer the list of the pinned aws-opentelemetry-distro.
ENV OTEL_PYTHON_DISABLED_INSTRUMENTATIONS="http,sqlalchemy,psycopg2,pymysql,sqlite3,aiopg,asyncpg,mysql_connector,urllib3,requests,system_metrics,google-genai,jinja2"

WORKDIR /workspace

EXPOSE 8080

CMD ["opentelemetry-instrument", "uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8080", "--app-dir", "/app/src", "--loop", "asyncio"]
