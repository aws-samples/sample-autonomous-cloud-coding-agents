#!/usr/bin/env bash
# abca-onboard.sh — guided onboarding for ABCA (aws-samples/sample-autonomous-cloud-coding-agents) on macOS.
#
# Usage, from the checkout root (`mise run onboard -- <flags>` does the same once mise is installed):
#   ./scripts/abca-onboard.sh               # full guided install (deps → build → deploy via bgagent setup → smoke test)
#   ./scripts/abca-onboard.sh --no-aws      # dependency checks + install + compile only; never touches AWS
#   ./scripts/abca-onboard.sh --dry-run     # read-only checks; prints every changing command instead of running it
#   ./scripts/abca-onboard.sh --teardown    # destroy a deployed stack (with confirmation)
#
# Options:
#   --dir PATH          checkout location (default: the ABCA checkout you run this from, else
#                       a new clone in ~/abca/sample-autonomous-cloud-coding-agents)
#   --profile NAME      AWS profile to use (default: ask — pick a profile or add a new account)
#   --region REGION     AWS Region (default: ask, suggesting us-east-1)
#   --stack-name NAME   CloudFormation stack name (default: backgroundagent-dev). Must be backgroundagent-dev
#                       or start with backgroundagent-dev-, the names the least-privilege bootstrap allows.
#                       Not remembered: pass it again for --teardown and every re-run of a non-default stack.
#   --repo OWNER/REPO   GitHub repo the agent may work on (default: ask; suggests a fork of awslabs/agent-plugins)
#   --email EMAIL       Cognito user to create for yourself (default: ask)
#   --container-engine finch|docker   builds the agent image (default: one that is already running
#                       and can run containers, else Finch if installed, else Docker)
#   --no-console        skip the operator web console stack (<stack-name>-console); it is
#                       skipped anyway in checkouts that do not include it
#   --full-build        run the full CI build (lint + every test + synth) instead of compile-only;
#                       the deploy itself is the same either way
#   --yes               answer routine questions with their default so a re-run needs no typing (also
#                       ABCA_AUTO_YES=1). Still asks: warnings that something is wrong, a target
#                       (account/Region/stack) other than the last successful deploy, and anything with
#                       no remembered answer. Never pulls new commits. The deploy itself is never
#                       automatic: bgagent setup always asks (features, changes, data loss). Skips the
#                       smoke test. Every automatic answer is printed.
#   --local-dev         also allow console sign-in from a local dev server (http://localhost:5173,
#                       for `mise //web:dev:live`); remembered until --no-local-dev
#   --verbose           stream every step's full output live (and answer any prompt yourself)
#
# Safe to re-run: every step checks current state first, and your answers (profile, Region, repo, email) are
# remembered in ~/.abca-onboard/settings so a re-run only asks you to confirm them.
# Secrets are never printed or written by this script;
# the GitHub token is entered into the ABCA CLI's own prompt and stored in AWS Secrets Manager.
# Requires the macOS default bash (3.2) or newer.

set -euo pipefail

REPO_URL="https://github.com/aws-samples/sample-autonomous-cloud-coding-agents.git"
SAMPLE_REPO="awslabs/agent-plugins"
MIN_FREE_GB=25          # matches the threshold used by the repo's cdk clean:disk task
IDLE_COST="~\$140-150/month"

DIR=""                  # --dir; empty = current ABCA checkout, else DEFAULT_DIR
DEFAULT_DIR="$HOME/abca/sample-autonomous-cloud-coding-agents"
PROFILE=""
REGION=""
STACK_NAME="backgroundagent-dev"
TARGET_REPO=""
EMAIL=""
CONTAINER_ENGINE=""     # finch | docker; empty = auto-detect
VERBOSE=0
FULL_BUILD=0            # --full-build; default compiles only (tests are CI's job, not a deploy prerequisite)
DRY_RUN=0
NO_AWS=0
TEARDOWN=0
CONSOLE=1               # --no-console; deploys the operator web console as <stack>-console
LOCAL_DEV=""            # --local-dev / --no-local-dev; empty = as last time (default off)
AUTO_YES="${ABCA_AUTO_YES:-0}"  # --yes

STATE_DIR="$HOME/.abca-onboard"
LOG_DIR="$STATE_DIR/logs"
SETTINGS_FILE="$STATE_DIR/settings"
PROGRESS_FILE="$STATE_DIR/progress"   # lines: step|code-fingerprint|epoch
SAVED_PROFILE=""; SAVED_REGION=""; SAVED_DEPLOY_DIR=""; SAVED_ACCOUNT_ID=""; SAVED_TARGET=""
RUN_ID="$(date +%Y%m%d-%H%M%S)"

# ---------- output helpers ----------
if [ -t 1 ]; then
  B=$'\033[1m'; R=$'\033[31m'; G=$'\033[32m'; Y=$'\033[33m'; C=$'\033[36m'; N=$'\033[0m'
else
  B=""; R=""; G=""; Y=""; C=""; N=""
fi
step()  { printf '\n%s==> %s%s\n' "$B$C" "$*" "$N"; }
ok()    { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn()  { printf '  %s!%s %s\n' "$Y" "$N" "$*"; }
fail()  { printf '  %s✗%s %s\n' "$R" "$N" "$*"; }
die()   { printf '\n%sERROR:%s %s\n' "$R$B" "$N" "$*" >&2; exit 1; }
have()  { command -v "$1" >/dev/null 2>&1; }

# action "Title" "step 1" "step 2" ... → a highlighted, numbered block for things only YOU can do.
# Lines starting with "$ " are commands to copy; they are shown indented and bold.
action() {
  local title="$1" i=1 line; shift
  printf '\n  %s┏━━ ACTION NEEDED: %s%s\n' "$Y$B" "$title" "$N"
  for line in "$@"; do
    case "$line" in
      '$ '*) printf '  %s┃%s        %s%s%s\n' "$Y" "$N" "$B" "${line#\$ }" "$N" ;;
      *)     printf '  %s┃%s  %s%d.%s %s\n' "$Y" "$N" "$B" "$i" "$N" "$line"; i=$((i + 1)) ;;
    esac
  done
  printf '  %s┗━━%s\n' "$Y" "$N"
}

TODO_FILE=""  # filled in once LOG_DIR exists; one line per queued to-do
todo() { [ -n "$TODO_FILE" ] && printf '%s\n' "$*" >>"$TODO_FILE"; }

auto_answer() {  # auto_answer "question" "answer" → prints what --yes chose
  printf '  %s %s(--yes: %s)%s\n' "$1" "$C" "$2" "$N"
}

confirm() {  # confirm "question" → 0 if yes
  local ans
  [ "$AUTO_YES" = 1 ] && { auto_answer "$1" yes; return 0; }
  read -r -p "  $1 [y/N] " ans </dev/tty || return 1
  case "$ans" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

confirm_no() {  # default-no question where "no" is harmless; --yes takes the default (no)
  [ "$AUTO_YES" = 1 ] && { auto_answer "$1" no; return 1; }
  confirm "$@"
}

# A question asked because something is WRONG ("continue anyway?"). Never auto-answered.
confirm_warning() {
  local ans
  read -r -p "  $1 [y/N] " ans </dev/tty || return 1
  case "$ans" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

confirm_yes() {  # like confirm, but Enter means yes — only for non-billable, reversible choices
  local ans
  [ "$AUTO_YES" = 1 ] && { auto_answer "$1" yes; return 0; }
  read -r -p "  $1 [Y/n] " ans </dev/tty || return 1
  case "$ans" in n|N|no|NO) return 1 ;; *) return 0 ;; esac
}

ask() {  # ask "prompt" default → echoes answer
  local ans
  # --yes keeps a remembered/suggested answer; with no default there is nothing to assume.
  if [ "$AUTO_YES" = 1 ] && [ -n "${2:-}" ]; then auto_answer "$1" "$2" >&2; printf '%s' "$2"; return; fi
  read -r -p "  $1${2:+ [$2]}: " ans </dev/tty || true
  printf '%s' "${ans:-$2}"
}

run() {  # run a state-changing command (printed instead under --dry-run)
  if [ "$DRY_RUN" = 1 ]; then
    printf '  %s[dry-run]%s %s\n' "$Y" "$N" "$*"
    return 0
  fi
  "$@"
}

run_logged() {  # run_logged name cmd... → full output to a log file, short summary on screen
  local name="$1"; shift
  local log="$LOG_DIR/$RUN_ID-$name.log"
  if [ "$DRY_RUN" = 1 ]; then
    printf '  %s[dry-run]%s %s\n' "$Y" "$N" "$*"
    return 0
  fi
  printf '  running: %s\n  log: %s\n' "$*" "$log"
  local status=0 start=$SECONDS
  if [ "$VERBOSE" = 1 ]; then
    # Full output on screen (and in the log); prompts reach you. pipefail keeps the command's exit status.
    printf '  %s──── %s output ────%s\n' "$C" "$name" "$N"
    "$@" </dev/tty 2>&1 | tee "$log" || status=$?
    printf '  %s──── end of %s output ────%s\n' "$C" "$name" "$N"
  elif [ -t 1 ]; then
    printf '  %sTo watch the full output, open a new terminal tab and run:  tail -f "%s"%s\n' "$Y" "$log" "$N"
    _live_progress "$name" "$log" "$@" || status=$?
  else
    "$@" </dev/null >"$log" 2>&1 || status=$?
  fi
  if [ "$status" = 0 ]; then
    ok "$name succeeded ($(( SECONDS - start ))s)"
  else
    fail "$name failed (exit $status). Last 30 log lines:"
    tail -n 30 "$log" | sed 's/^/    /'
    # Hidden steps get no keyboard input, so a step that stops to ask something fails instead of hanging.
    # The installer never answers those questions for you.
    warn "If the log ends with a question, re-run with --verbose to see it and answer it yourself."
    die "$name failed — see $log"
  fi
}

_live_progress() {  # _live_progress name log cmd... → runs cmd, showing one self-updating status line
  local name="$1" log="$2"; shift 2
  local frames='|/-\' i=0 width line esc pid status=0
  esc="$(printf '\033')"
  width=$(( $(tput cols 2>/dev/null || echo 100) - ${#name} - 16 ))
  [ "$width" -gt 20 ] || width=20
  "$@" </dev/null >"$log" 2>&1 &
  pid=$!
  # Ctrl-C stops the step too, not just this script.
  trap 'kill "$pid" 2>/dev/null; printf "\r%s[K\n" "$esc"; exit 130' INT TERM
  while kill -0 "$pid" 2>/dev/null; do
    # Last output line, without colour codes or carriage-return progress noise, cut to fit.
    line="$(tail -n 1 "$log" 2>/dev/null | tr '\r' '\n' | tail -n 1 | sed "s/${esc}\[[0-9;]*[A-Za-z]//g" | cut -c1-"$width" || true)"
    printf '\r%s[K  %s%s%s %s %ss  %s' "$esc" "$C" "${frames:$i:1}" "$N" "$name" "$(( SECONDS - ${start:-$SECONDS} ))" "$line"
    i=$(( (i + 1) % 4 ))
    sleep 0.2
  done
  wait "$pid" || status=$?
  trap - INT TERM
  printf '\r%s[K' "$esc"
  return "$status"
}

# ---------- argument parsing ----------
need_value() {  # need_value "$@" → stops if the option has no value, or the next word is another option
  [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value (see --help)"
  case "$2" in -*) die "$1 needs a value, got the option '$2' (see --help)" ;; esac
}
while [ $# -gt 0 ]; do
  case "$1" in
    --dir)        need_value "$@"; DIR="$2"; shift 2 ;;
    --profile)    need_value "$@"; PROFILE="$2"; shift 2 ;;
    --region)     need_value "$@"; REGION="$2"; shift 2 ;;
    --stack-name) need_value "$@"; STACK_NAME="$2"; shift 2 ;;
    --repo)       need_value "$@"; TARGET_REPO="$2"; shift 2 ;;
    --email)      need_value "$@"; EMAIL="$2"; shift 2 ;;
    --container-engine) need_value "$@"; CONTAINER_ENGINE="$2"; shift 2 ;;
    --verbose)    VERBOSE=1; shift ;;
    --full-build) FULL_BUILD=1; shift ;;
    --dry-run)    DRY_RUN=1; shift ;;
    --no-aws)     NO_AWS=1; shift ;;
    --teardown)   TEARDOWN=1; shift ;;
    --no-console) CONSOLE=0; shift ;;
    --local-dev)  LOCAL_DEV=1; shift ;;
    --no-local-dev) LOCAL_DEV=0; shift ;;
    --yes|-y)     AUTO_YES=1; shift ;;
    -h|--help)    awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *)            die "unknown option: $1 (see --help)" ;;
  esac
done
stack_name_problem() {  # stack_name_problem NAME TEARDOWN → prints why NAME can't be used (nothing if it can)
  if ! printf '%s' "$1" | grep -Eq '^[A-Za-z][A-Za-z0-9-]{0,127}$'; then
    printf "%s" "--stack-name '$1' is not a valid CloudFormation stack name (letters, digits and hyphens, starting with a letter)"
  elif [ "$2" = 0 ]; then
    # Deploys only: a stack an older version of this script created under another name must still be removable.
    case "$1" in
      backgroundagent-dev|backgroundagent-dev-*) ;;
      *) printf "%s" "--stack-name must be 'backgroundagent-dev' or start with 'backgroundagent-dev-' (got '$1'): the least-privilege CDK bootstrap only lets CloudFormation manage resources with that prefix, so any other name fails part-way and can leave a ROLLBACK_FAILED stack." ;;
    esac
  fi
}
_problem="$(stack_name_problem "$STACK_NAME" "$TEARDOWN")"; [ -z "$_problem" ] || die "$_problem"; unset _problem
# Private: the logs and settings describe your account. Only this directory: a global
# umask would also tighten files the build writes into the checkout (and the agent image copies).
(umask 077; mkdir -p "$LOG_DIR")
chmod 700 "$STATE_DIR" "$LOG_DIR" 2>/dev/null || true  # also tightens a directory an older version left 0755

# One run at a time: two runs would share the progress file, the checkout and the stack.
# The lock is a symlink whose target is the holder's pid: `ln -s` creates it and records the
# pid in one atomic step, so there is no moment where the lock exists without an owner.
LOCK_FILE="$STATE_DIR/lock"
lock_holder_alive() {  # lock_holder_alive PID → 0 if PID's command line mentions abca-onboard (any live pid, without a working ps)
  [ -n "$1" ] || return 1
  if ps -p "$$" >/dev/null 2>&1; then ps -p "$1" -o command= 2>/dev/null | grep -q 'abca-onboard'
  else kill -0 "$1" 2>/dev/null  # no working ps (slim containers, sandboxes): any live pid counts as the holder
  fi
}
take_lock() {
  if ! ln -s "$$" "$LOCK_FILE" 2>/dev/null; then
    local holder; holder="$(readlink "$LOCK_FILE" 2>/dev/null || true)"
    if lock_holder_alive "$holder"; then
      die "another run of this script is in progress (pid $holder). Wait for it to finish, or stop it first. (If pid $holder is not this script, remove the lock: rm $(printf %q "$LOCK_FILE"))"
    fi
    # The previous run ended without cleaning up (killed, or the Mac restarted). Move its lock
    # aside under a name only we use, and check it is still the stale one we looked at: if
    # another run took over in between, we moved *its* lock, so put it back and stop.
    local aside="$LOCK_FILE.stale.$$"
    mv "$LOCK_FILE" "$aside" 2>/dev/null || die "another run of this script is starting; try again in a moment"
    if [ "$(readlink "$aside" 2>/dev/null || true)" != "$holder" ]; then
      mv "$aside" "$LOCK_FILE" 2>/dev/null || true
      die "another run of this script is starting; try again in a moment"
    fi
    rm -f "$aside"
    ln -s "$$" "$LOCK_FILE" 2>/dev/null || die "another run of this script is starting; try again in a moment"
  fi
  trap cleanup EXIT
}
CLEAR_CLIPBOARD=0  # 1 while a copied one-time password may be on the clipboard
cleanup() {  # the single EXIT handler: release our lock, and clear a password we put on the clipboard
  if [ "$CLEAR_CLIPBOARD" = 1 ]; then printf '' | pbcopy 2>/dev/null || true; fi
  if [ "$(readlink "$LOCK_FILE" 2>/dev/null)" = "$$" ]; then rm -f "$LOCK_FILE"; fi
  return 0
}
[ -d "$STATE_DIR/lock" ] && rm -rf "$STATE_DIR/lock"  # the directory lock of earlier versions of this script

# The CDK arguments for teardown (and the deploy step's resume key): all stacks (app + console) with
# the same context. The app reads its stack name only from context, so --stack-name must be passed
# on, or CDK would work on backgroundagent-dev while this script checks and tears down another stack.
set_cdk_args() {  # the one place CDK_ARGS is built, from STACK_NAME, CONSOLE and LOCAL_DEV
  CDK_ARGS=(--all -c "stackName=$STACK_NAME")
  if [ "$CONSOLE" = 1 ]; then
    CDK_ARGS+=(-c operatorConsole=true)
    [ "$LOCAL_DEV" = 1 ] && CDK_ARGS+=(-c operatorConsoleDevOrigins=http://localhost:5173)
  fi
  return 0
}
set_cdk_args
CONSOLE_STACK="$STACK_NAME-console"
# The teardown command to show people: works from any folder, with the profile/Region this run used.
teardown_cmd() {
  printf 'cd %q && ./scripts/abca-onboard.sh --teardown --stack-name %s%s%s' "$DIR" "$STACK_NAME" \
    "${PROFILE:+ --profile $PROFILE}" "${REGION:+ --region $REGION}"
}
# The CLI command prefix to show people: the path is quoted, so a folder with a space pastes as-is.
cli_cmd() { printf 'cd %q/cli && node lib/bin/bgagent.js' "$DIR"; }
TODO_FILE="$LOG_DIR/$RUN_ID-todo.txt"

# Default --dir: the ABCA checkout this is run from (works in git worktrees too), else a fresh clone.
if [ -z "$DIR" ]; then
  _top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$_top" ] && [ -f "$_top/cdk/cdk.json" ] && [ -d "$_top/agent" ]; then
    DIR="$_top"
  else
    DIR="$DEFAULT_DIR"
  fi
  unset _top
fi

# ---------- remembered answers ----------
load_settings() {  # parsed, not sourced: only known keys are read
  [ -f "$SETTINGS_FILE" ] || return 0
  local key val
  while IFS='=' read -r key val; do
    case "$key" in
      PROFILE)     SAVED_PROFILE="$val" ;;
      REGION)      SAVED_REGION="$val" ;;
      TARGET_REPO) [ -n "$TARGET_REPO" ] || TARGET_REPO="$val" ;;
      EMAIL)       [ -n "$EMAIL" ] || EMAIL="$val" ;;
      LOCAL_DEV)   [ -n "$LOCAL_DEV" ] || LOCAL_DEV="$val" ;;
      LAST_DEPLOY_DIR) SAVED_DEPLOY_DIR="$val" ;;
      LAST_ACCOUNT_ID) SAVED_ACCOUNT_ID="$val" ;;
      LAST_TARGET) SAVED_TARGET="$val" ;;
    esac
  done <"$SETTINGS_FILE"
}

save_settings() {
  [ "$DRY_RUN" = 1 ] && return 0
  (umask 077; printf 'PROFILE=%s\nREGION=%s\nTARGET_REPO=%s\nEMAIL=%s\nLOCAL_DEV=%s\nLAST_DEPLOY_DIR=%s\nLAST_ACCOUNT_ID=%s\nLAST_TARGET=%s\n' \
    "$PROFILE" "$REGION" "$TARGET_REPO" "$EMAIL" "$LOCAL_DEV" "$SAVED_DEPLOY_DIR" "$SAVED_ACCOUNT_ID" "$SAVED_TARGET" >"$SETTINGS_FILE")
  chmod 600 "$SETTINGS_FILE" 2>/dev/null || true  # also tightens a file an older version left readable
}
load_settings
deploy_target() { printf '%s/%s/%s' "${ACCOUNT_ID:-}" "$REGION" "$STACK_NAME"; }
same_target_as_last_deploy() { [ -n "$SAVED_TARGET" ] && [ "$SAVED_TARGET" = "$(deploy_target)" ]; }

# ---------- resume: skip slow steps that already succeeded for exactly this code ----------
code_fingerprint() {  # code_fingerprint [STEP] → commit + local changes (tracked and untracked), minus the exclusions below; run inside the checkout
  # Not the deployment profile: it changes what gets deployed, not what gets installed or built,
  # and bgagent setup decides about it itself. `|| true`: an untracked entry shasum can't read (a
  # nested repository, a dangling symlink) must not end the script under set -e and pipefail.
  # Not cdk/cdk.json for install: choose_repo edits it after install, and no dependency comes from it.
  local excl=.; [ "${1:-}" != install ] || excl=':(exclude)cdk/cdk.json'  # "." again is a no-op (no empty arrays: bash 3.2 and set -u)
  { git rev-parse HEAD; git diff HEAD -- . "$excl"
    git ls-files --others --exclude-standard -z -- . ':(exclude)abca.deployment*.json' | xargs -0 shasum 2>/dev/null || true
  } | shasum -a 256 | cut -c1-16
}

step_fingerprint() {  # step_fingerprint STEP [EXTRA] → code fingerprint, plus settings that change the step's result
  if [ -z "${2:-}" ]; then code_fingerprint "$1"; else printf '%s|%s' "$(code_fingerprint "$1")" "$2" | shasum -a 256 | cut -c1-16; fi
}

resume_step() {  # resume_step NAME [EXTRA] → 0 (skip it) if NAME succeeded for this exact code (and EXTRA) and you agree
  [ "$DRY_RUN" = 1 ] && return 1
  local line when
  line="$(grep "^$1|$(step_fingerprint "$1" "${2:-}")|" "$PROGRESS_FILE" 2>/dev/null | tail -n 1 || true)"
  [ -n "$line" ] || return 1
  when="$(date -r "${line##*|}" '+%Y-%m-%d %H:%M' 2>/dev/null || echo 'an earlier run')"
  confirm_yes "'$1' already succeeded for this exact code ($when). Skip it?"
}

mark_done() {  # mark_done NAME [EXTRA] → remember that NAME succeeded for the current code (and EXTRA)
  [ "$DRY_RUN" = 1 ] && return 0
  local fp; fp="$(step_fingerprint "$1" "${2:-}")"
  { grep -v "^$1|" "$PROGRESS_FILE" 2>/dev/null || true; printf '%s|%s|%s\n' "$1" "$fp" "$(date +%s)"; } >"$PROGRESS_FILE.tmp"
  mv "$PROGRESS_FILE.tmp" "$PROGRESS_FILE"
}

# ---------- 1. dependency checks ----------
check_platform() {
  step "Platform"
  [ "$(uname -s)" = "Darwin" ] || die "this script targets macOS (found $(uname -s))"
  ARCH="$(uname -m)"
  ok "macOS $(sw_vers -productVersion) on $ARCH"
}

ensure_brew() {
  if have brew; then ok "Homebrew $(brew --version | head -1 | awk '{print $2}')"; return; fi
  # Installed but not on PATH yet (a new terminal would pick it up).
  # `if`, not `&&`: under set -e a failed test on the last line would end the script silently.
  if [ -x /opt/homebrew/bin/brew ]; then eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [ -x /usr/local/bin/brew ]; then eval "$(/usr/local/bin/brew shellenv)"
  fi
  if have brew; then ok "Homebrew $(brew --version | head -1 | awk '{print $2}')"; return; fi
  # This script never downloads and runs an installer itself. Homebrew's own installer asks for
  # your password and shows what it will do, so it is yours to run.
  die "Homebrew is needed to install the missing tools. Install it from https://brew.sh (one command), open a new terminal, and re-run this script."
}

ensure_tool() {  # ensure_tool command brew-formula [--cask]
  local cmd="$1" formula="$2" cask="${3:-}"
  if have "$cmd"; then ok "$cmd found"; return; fi
  warn "$cmd not found"
  if confirm_no "Install $formula with Homebrew?"; then  # --yes installs nothing new
    run brew install $cask "$formula"
  else
    die "$cmd is required: install it (brew install $cask $formula) and re-run$([ "$AUTO_YES" = 1 ] && printf ' (--yes never installs software)')"
  fi
}

# ---------- container engine ----------
# CDK builds the agent image locally with whatever Docker-compatible CLI $CDK_DOCKER names.
# Finch (Apache-2.0, from AWS) is preferred when installed: no licence or sign-in requirements.
finch_bin() {  # prints the Finch CLI path, if installed
  if [ -x /Applications/Finch/bin/finch ]; then printf '%s' /Applications/Finch/bin/finch
  elif have finch; then command -v finch
  fi
}

engine_usable() {  # `ps`, not `info`: a sign-in-enforced Docker Desktop answers `info` but refuses containers
  "$1" ps -q >/dev/null 2>&1
}

start_finch() {
  local finch="$1" status
  [ -n "$finch" ] || die "Finch is not installed. Install it with: brew install --cask finch"
  status="$("$finch" vm status 2>/dev/null | tail -n 1 || true)"
  case "$status" in
    Running) ;;
    Stopped) warn "Finch VM is stopped — starting it"; run "$finch" vm start ;;
    *)       warn "Finch VM does not exist yet — creating it (first run downloads the VM image, a few minutes)"
             run "$finch" vm init ;;
  esac
  if [ "$DRY_RUN" = 1 ] || engine_usable "$finch"; then
    ok "Finch ready ($finch)"
  else
    die "Finch is installed but cannot run containers. Try: $finch vm stop && $finch vm start"
  fi
}

start_docker() {
  if ! have docker && [ ! -d /Applications/Docker.app ]; then
    warn "Docker Desktop is not installed"
    confirm_warning "Install Docker Desktop with Homebrew (brew install --cask docker)? Larger companies need a paid Docker subscription; Finch is a free alternative." \
      || die "a container engine is required. Install Finch instead with: brew install --cask finch"
    run brew install --cask docker
  fi
  if ! docker info >/dev/null 2>&1; then
    warn "Docker daemon is not running — starting Docker Desktop"
    if [ "$DRY_RUN" = 1 ]; then
      printf '  %s[dry-run]%s open -a Docker (then wait up to 180s)\n' "$Y" "$N"
      return 0
    fi
    open -a Docker || die "could not start Docker Desktop; open it manually and re-run"
    local waited=0
    until docker info >/dev/null 2>&1; do
      [ "$waited" -ge 180 ] && die "Docker did not become ready within 180s. Open Docker Desktop, finish any first-run prompts, then re-run."
      sleep 5; waited=$((waited + 5)); printf '.'
    done
    printf '\n'
  fi
  if ! engine_usable docker; then
    fail "Docker is running but refuses to run containers: $(docker ps 2>&1 | tail -n 1)"
    [ -n "$(finch_bin)" ] && warn "Finch is installed: re-run with --container-engine finch"
    die "sign in to Docker Desktop (or use Finch), then re-run"
  fi
  ok "Docker ready ($(docker info --format '{{.ServerVersion}}' 2>/dev/null))"
}

check_container_engine() {
  step "Container engine (builds the agent image)"
  local engine="$CONTAINER_ENGINE" finch
  finch="$(finch_bin)"
  if [ -z "$engine" ]; then
    # Prefer an engine that is already running: starting Finch first can mean a VM download.
    if [ -n "$finch" ] && [ "$("$finch" vm status 2>/dev/null | tail -n 1 || true)" = Running ]; then engine=finch
    elif have docker && engine_usable docker; then engine=docker  # `info` alone passes a sign-in-blocked Docker
    elif [ -n "$finch" ]; then engine=finch
    elif have docker || [ -d /Applications/Docker.app ]; then engine=docker
    else
      warn "no container engine found (Finch or Docker)"
      confirm_no "Install Finch (free and open source, from AWS) with Homebrew (brew install --cask finch)?" \
        || die "a container engine is required to build the agent image"
      run brew install --cask finch
      finch="$(finch_bin)"; engine=finch
    fi
  fi
  case "$engine" in
    finch)  if [ "$DRY_RUN" = 1 ] && [ -z "$finch" ]; then finch=finch; fi
            start_finch "$finch"; CDK_DOCKER="$finch" ;;
    docker) start_docker; CDK_DOCKER=docker ;;
    *)      die "--container-engine must be 'finch' or 'docker' (got '$engine')" ;;
  esac
  # cdk deploy, and the repo's clean:disk task, read this to pick the engine.
  export CDK_DOCKER
  ok "CDK will build images with: $engine"

  # The agent image targets linux/arm64 (AgentCore runs on Graviton).
  if [ "$ARCH" = "arm64" ]; then
    ok "Apple Silicon: linux/arm64 images build natively"
  elif [ "$engine" = docker ] && docker buildx inspect --bootstrap 2>/dev/null | grep -q 'linux/arm64'; then
    warn "Intel Mac: arm64 emulation is available, but the image build will be slow"
  elif [ "$engine" = finch ]; then
    warn "Intel Mac: Finch builds linux/arm64 under emulation; the image build will be slow"
  else
    fail "Intel Mac without arm64 emulation: the agent image build will fail with 'exec format error'"
    warn "Fix: docker run --privileged --rm tonistiigi/binfmt --install arm64   (or use Finch, or build on Apple Silicon)"
    [ "$NO_AWS" = 1 ] || die "arm64 image builds are required to deploy"
  fi

  local free_gb
  # /bin/df: GNU coreutils (Homebrew gnubin) is often first on PATH and has no -g.
  free_gb="$(/bin/df -g / | awk 'NR==2 {print $4}')"
  if [ "${free_gb:-0}" -lt "$MIN_FREE_GB" ]; then
    warn "only ${free_gb}G free on / (recommend ≥${MIN_FREE_GB}G for the image build and CDK assets)"
    warn "the deploy task will prune container images and build cache when disk is low"
    confirm_warning "Continue anyway?" || die "free up disk space and re-run"
  else
    ok "${free_gb}G free disk"
  fi
}

check_deps() {
  check_platform
  step "Command-line tools"
  ensure_brew
  ensure_tool git git
  ensure_tool curl curl
  ensure_tool mise mise
  if [ "$NO_AWS" = 0 ]; then ensure_tool aws awscli; fi
  if have gh; then ok "gh found (used to fork the sample repo)"; else warn "gh not found — optional; you can fork on github.com instead"; fi
  # Make mise-managed tools (node, yarn, npx) visible to this non-interactive shell.
  export PATH="$HOME/.local/share/mise/shims:$PATH"
  export MISE_EXPERIMENTAL=1
  # Every repo task runs yarn through corepack; never let it write a packageManager field into package.json.
  export COREPACK_ENABLE_AUTO_PIN=0
  check_container_engine
}

# ---------- 2. checkout and install ----------
has_local_changes() {  # has_local_changes DIR → 0 if DIR has changes other than the two files this flow writes
  [ -n "$(git -C "$1" status --porcelain -- . ':(exclude)cdk/cdk.json' ':(exclude)abca.deployment*.json')" ]
}

checkout() {
  step "Checkout"
  # rev-parse, not `-d .git`: in a git worktree .git is a file, not a directory.
  if git -C "$DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    [ -f "$DIR/cdk/cdk.json" ] && [ -d "$DIR/agent" ] \
      || die "$DIR is a git checkout, but not of ABCA (no cdk/cdk.json). Pass --dir with an ABCA checkout or a new folder; nothing was changed."
    ok "existing checkout: $DIR ($(git -C "$DIR" rev-parse --abbrev-ref HEAD) @ $(git -C "$DIR" rev-parse --short HEAD))"
    # cdk/cdk.json carries this script's own blueprintRepo setting; it alone does not block a pull.
    # --autostash sets it aside for the pull and re-applies it, even when upstream changed cdk.json.
    # The deployment profile bgagent setup writes (abca.deployment*.json, untracked) doesn't either.
    if has_local_changes "$DIR"; then
      warn "checkout has local changes; not pulling updates"
    elif ! git -C "$DIR" rev-parse --abbrev-ref '@{upstream}' >/dev/null 2>&1; then
      ok "branch has no upstream to pull from; deploying it as it is"
    elif confirm_no "Pull the latest upstream changes?"; then  # --yes never pulls unreviewed commits
      run git -C "$DIR" pull --ff-only --autostash \
        || die "could not pull the latest changes (see above)."
      # git exits 0 even when re-applying the autostash conflicts, leaving conflict markers behind.
      if [ "$DRY_RUN" = 0 ] && [ -n "$(git -C "$DIR" diff --name-only --diff-filter=U)" ]; then
        die "the pull succeeded, but your local cdk/cdk.json change conflicts with upstream. Your version is kept in 'git stash list'. Take upstream's version with: git -C $(printf %q "$DIR") checkout HEAD -- cdk/cdk.json, then re-run (the script sets blueprintRepo again)."
      fi
    fi
  elif [ -d "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
    die "$DIR already exists and is not a git checkout. Pass --dir with a new or empty folder, or an existing ABCA checkout; nothing was changed."
  else
    run mkdir -p "$(dirname "$DIR")"
    run git clone "$REPO_URL" "$DIR"  # git clones into a missing or empty folder
  fi
  if [ "$DRY_RUN" = 0 ]; then cd "$DIR"; elif [ -d "$DIR" ]; then cd "$DIR"; fi
}

install_deps() {
  step "Install tools and dependencies"
  run mise trust
  run_logged mise-install mise install
  run_logged corepack mise exec -- sh -c 'corepack enable && corepack prepare yarn@1.22.22 --activate'
  # The dependency half of `mise run install`. Its last step installs contributor git hooks (prek),
  # which deploying does not need and which fails on machines with a managed global/system
  # core.hooksPath (for example corporate security hooks). Never change that setting here.
  run_logged yarn-install mise exec -- yarn install --check-files
  run_logged agent-install sh -c 'cd agent && mise run install'
}

# ---------- 3. AWS account checks ----------
add_aws_account() {  # creates a named profile for a new account → sets PROFILE
  local acct role
  acct="$(ask "AWS account ID (12 digits)" "")"
  printf '%s' "$acct" | grep -Eq '^[0-9]{12}$' || die "'$acct' is not a 12-digit AWS account ID"
  if have ada; then
    # Amazon-internal machines: ada vends Isengard credentials on demand, nothing stored on disk.
    role="$(ask "IAM role to use in $acct (needs CloudFormation/IAM/VPC permissions)" "Admin")"
    PROFILE="abca-$acct"
    run aws configure set credential_process \
      "ada credentials print --account $acct --role $role --provider isengard" --profile "$PROFILE"
    run aws configure set region "${REGION:-us-east-1}" --profile "$PROFILE"
    ok "added profile '$PROFILE' (ada → $acct/$role)"
  else
    PROFILE="$(ask "Name for the new profile" "abca")"
    printf '  Starting AWS IAM Identity Center (SSO) setup. Choose account %s when asked.\n' "$acct"
    run aws configure sso --profile "$PROFILE"
  fi
}

choose_aws_account() {  # sets PROFILE and REGION; never silently inherits $AWS_PROFILE
  step "AWS account"
  if [ -z "$PROFILE" ] && [ -n "$SAVED_PROFILE" ] && confirm_yes "Use profile '$SAVED_PROFILE' from last time?"; then
    PROFILE="$SAVED_PROFILE"
  fi
  if [ -z "$PROFILE" ]; then
    printf '  Which AWS account should ABCA deploy into? Use a dedicated sandbox/dev account,\n'
    printf '  never a shared or production one.\n'
    local profiles="" i=1 p choice suggested="n"
    profiles="$(aws configure list-profiles 2>/dev/null || true)"
    for p in $profiles; do
      printf '    %d) %s%s\n' "$i" "$p" "$([ "$p" = "${AWS_PROFILE:-}" ] && printf '  (current $AWS_PROFILE)')"
      [ "$p" = "${AWS_PROFILE:-}" ] && suggested="$i"
      i=$((i + 1))
    done
    printf '    n) Add a new AWS account\n'
    # Asked even under --yes: with no remembered profile, the default is either $AWS_PROFILE,
    # which this script never inherits silently, or "add a new account".
    choice="$(AUTO_YES=0 ask "Choose" "$suggested")"
    case "$choice" in
      n|N) add_aws_account ;;
      *[!0-9]*|'') die "invalid choice '$choice'" ;;
      *)   PROFILE="$(printf '%s\n' $profiles | sed -n "${choice}p")"
           [ -n "$PROFILE" ] || die "invalid choice '$choice'" ;;
    esac
  fi

  if [ -z "$REGION" ]; then
    if [ -n "$SAVED_REGION" ] && [ "$PROFILE" = "$SAVED_PROFILE" ]; then
      REGION="$SAVED_REGION"
    else
      REGION="$(ask "AWS Region" "$(aws configure get region --profile "$PROFILE" 2>/dev/null || echo us-east-1)")"
    fi
  fi
  local geo; geo="$(bedrock_geo)"
  # Only the geographies whose Regions follow a prefix; jp/au are left to the Bedrock check later.
  case "$geo:$REGION" in
    us:us-gov-*) warn "$REGION is a GovCloud Region, but bedrockGeoRegion in cdk/cdk.json is 'us'; use 'us-gov'." ;;
    us-gov:us-gov-*|us:us-*|eu:eu-*|apac:ap-*|global:*|jp:*|au:*) ;;
    *) warn "$REGION is outside the '$geo' Bedrock geography set by bedrockGeoRegion in cdk/cdk.json; model calls may fail." ;;
  esac
  export AWS_PROFILE="$PROFILE" AWS_REGION="$REGION"
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN  # make the chosen profile win
}

bedrock_geo() {  # the Bedrock geography the stack grants: cdk.json context bedrockGeoRegion, default "us"
  node -e 'const c=require(process.argv[1]);process.stdout.write((c.context||{}).bedrockGeoRegion||"us")' \
    "$DIR/cdk/cdk.json" 2>/dev/null || printf 'us'
}

ensure_aws_session() {  # re-check before slow AWS steps: sessions can expire during a long run
  [ "$DRY_RUN" = 1 ] && return 0
  local err
  if err="$(aws sts get-caller-identity --query Account --output text 2>&1)"; then
    [ "$err" = "$ACCOUNT_ID" ] || die "profile '$PROFILE' now resolves to account $err, not $ACCOUNT_ID; stopping."
    return 0
  fi
  fail "your AWS session for profile '$PROFILE' is no longer valid: $(printf '%s' "$err" | tail -n 1)"
  if have ada; then warn "sign in again with 'mwinit', then re-run this script"
  else warn "sign in again (for example: aws sso login --profile $PROFILE), then re-run this script"; fi
  die "AWS credentials expired; your answers are saved, so re-running picks up where you left off"
}

# "prod"/"prd" anywhere (ProdAdmin, acme-prod, acme-production), but not inside "product"
# (ProductEngineer), and not a word that starts with "nonprod"/"non-prod"/"nonprd" (the sandbox
# accounts this script is for: nonprod, NonProdAdmin, nonprod2). A word is a run of letters and
# digits, so "canon-prod", "acmenonprod", "nonprod-prod" and "preprod" still stop.
# In order: "production" is folded to "prod" (it contains "product"), "non-prod" to "nonprod",
# the text is split into words, and a leading "nonprod" and any "product" are dropped.
looks_like_prod_words() {  # looks_like_prod_words LOWERCASE-TEXT → the words that look like production, one per line
  local words  # one step at a time: an error anywhere must not read as "not production"
  words="$(printf '%s' "$1" | LC_ALL=C sed -E 's/production/prod/g; s/(^|[^a-z0-9])non-pro?d/\1nonprod/g' \
    | LC_ALL=C tr -cs 'a-z0-9' '\n')" || { printf '%s\n' "(unreadable name)"; return 0; }
  printf '%s\n' "$words" | while IFS= read -r w; do
    case "$(printf '%s' "$w" | LC_ALL=C sed -E 's/^nonpro?d//; s/product//g')" in
      *prod*|*prd*) printf '%s\n' "$w" ;;
    esac
  done
}
looks_like_prod() {  # looks_like_prod LOWERCASE-TEXT → 0 if it looks like production
  [ -n "$(looks_like_prod_words "$1")" ]
}

# The caller ARN without an assumed role's session name: the session is often the person's
# login (sprodan@…), which says nothing about the account.
guard_caller() {  # guard_caller ARN → the ARN to match against, minus any role session name
  case "$1" in *:assumed-role/*/*) printf '%s' "${1%/*}" ;; *) printf '%s' "$1" ;; esac
}

aws_identity() {
  choose_aws_account
  local ident
  if ! ident="$(aws sts get-caller-identity --output text --query '[Account,Arn]' 2>&1)"; then
    [ "$DRY_RUN" = 1 ] && die "could not get credentials for '$PROFILE': $(printf '%s' "$ident" | tail -n 1). (Dry-run does not create profiles, so a new account can't be checked; run without --dry-run, or use --no-aws.)"
    have ada && warn "if this is an ada/Isengard profile, run 'mwinit' first and make sure you can assume the role."
    die "no valid AWS credentials for profile '$PROFILE': $ident"
  fi
  ACCOUNT_ID="$(printf '%s' "$ident" | awk '{print $1}')"
  CALLER_ARN="$(printf '%s' "$ident" | awk '{print $2}')"
  ACCOUNT_ALIAS="$(aws iam list-account-aliases --query 'AccountAliases[0]' --output text 2>/dev/null || true)"
  [ "$ACCOUNT_ALIAS" = "None" ] && ACCOUNT_ALIAS=""

  printf '  Account : %s%s%s %s\n' "$B" "$ACCOUNT_ID" "$N" "${ACCOUNT_ALIAS:+($ACCOUNT_ALIAS)}"
  printf '  Caller  : %s\n' "$CALLER_ARN"
  printf '  Profile : %s\n' "$PROFILE"
  printf '  Region  : %s\n' "$REGION"

  local haystack
  haystack="$(printf '%s %s %s' "$ACCOUNT_ALIAS" "$(guard_caller "$CALLER_ARN")" "${AWS_PROFILE:-}" | tr '[:upper:]' '[:lower:]')"
  local prod_words; prod_words="$(looks_like_prod_words "$haystack" | tr '\n' ' ')"
  [ -z "$prod_words" ] \
    || die "this looks like a PRODUCTION account or role (matched: ${prod_words% }). Use a dedicated sandbox account."
  case "$haystack" in
    *dev*|*test*|*sandbox*|*beta*|*staging*|*alpha*) ok "account/role name suggests a non-production environment" ;;
    *)
      warn "cannot tell from its names whether account $ACCOUNT_ID is non-production"
      # Asked until something has been deployed here, so a known sandbox doesn't ask on every re-run.
      if [ "$SAVED_ACCOUNT_ID" = "$ACCOUNT_ID" ]; then
        ok "you deployed ABCA to this account before"
      else
        confirm_warning "Is $ACCOUNT_ID a dedicated non-production (sandbox/dev) account?" \
          || die "use a dedicated sandbox account (re-run with --profile); nothing was changed"
      fi ;;
  esac
  case "$CALLER_ARN" in
    *AdministratorAccess*|*Admin*) warn "you are using an admin role; deploys need broad IAM permissions, but use a sandbox account" ;;
  esac
}

stack_status() {  # stack_status [STACK] → status, NONE if it doesn't exist, UNKNOWN (and why, on stderr) on any other error
  local out stack="${1:-$STACK_NAME}"
  if out="$(aws cloudformation describe-stacks --stack-name "$stack" --region "$REGION" \
      --query 'Stacks[0].StackStatus' --output text 2>&1)"; then printf '%s' "$out"
  elif printf '%s' "$out" | grep -q 'does not exist'; then printf 'NONE'
  else printf '  could not read stack %s: %s\n' "$stack" "$(printf '%s' "$out" | tail -n 1)" >&2; printf 'UNKNOWN'
  fi
}
known_stack_status() {  # like stack_status, but stops when the status can't be read
  local st; st="$(stack_status "$@")"
  [ "$st" != UNKNOWN ] || die "could not read the state of stack ${1:-$STACK_NAME} (see above); check your AWS session and re-run"
  printf '%s' "$st"
}

stack_output() {  # stack_output KEY [STACK]
  aws cloudformation describe-stacks --stack-name "${2:-$STACK_NAME}" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}

cost_and_exposure_warning() {
  cat <<EOF

  ${B}${Y}COST WARNING${N}
    Deploying creates always-on resources in account ${B}$ACCOUNT_ID${N} ($REGION):
      NAT Gateway (~\$32/mo), 7 VPC interface endpoints (~\$102/mo), WAF, dashboards, alarms, secrets.
    Idle baseline: ${B}$IDLE_COST${N}, billed until you run: $(teardown_cmd)
    Each task also bills Bedrock tokens and AgentCore compute.
    Set an AWS Budget alarm on this account.

  ${B}${Y}WHAT BECOMES REACHABLE${N}
    - A public API Gateway endpoint. Task routes require a Cognito login, and self-signup is disabled.
    - Webhook endpoints (e.g. for Jira, added later) are verified by HMAC signature instead of Cognito.
    - The agent receives your GitHub token and can push branches and open PRs on: ${B}${TARGET_REPO}${N}
    The script will check that the API rejects anonymous requests after deploy.

EOF
}

model_constant() {  # read a default model ID from the checkout so this check tracks upstream bumps
  # Exported or not: the file declares some constants without `export` and re-exports them.
  sed -n "s/^\(export \)\{0,1\}const $1 = '\(.*\)';/\2/p" cdk/src/handlers/shared/bedrock-model-constants.ts 2>/dev/null
}

check_bedrock() {
  step "Amazon Bedrock model access"
  local geo main aux model failed=0 err
  # Same geography the stack grants (cdk.json context bedrockGeoRegion, default "us").
  geo="$(bedrock_geo)"
  main="$(model_constant PLATFORM_DEFAULT_MODEL_ID)"; aux="$(model_constant DEFAULT_HAIKU_MODEL_ID)"
  [ -n "$main" ] && [ -n "$aux" ] || { warn "could not read the default model IDs from the checkout; skipping"; return; }
  printf '  Sending a 1-token test prompt to each default model (costs a fraction of a cent).\n'
  for model in "$geo.$main" "$geo.$aux"; do
    if [ "$DRY_RUN" = 1 ]; then printf '  %s[dry-run]%s would invoke %s\n' "$Y" "$N" "$model"; continue; fi
    if err="$(aws bedrock-runtime converse --region "$REGION" --model-id "$model" \
        --messages '[{"role":"user","content":[{"text":"Reply OK"}]}]' \
        --inference-config maxTokens=1 --output text --query 'stopReason' 2>&1)"; then
      ok "$model is invocable"
    else
      fail "$model: $(printf '%s' "$err" | tail -n 1)"; failed=1
    fi
  done
  if [ "$failed" = 1 ]; then
    warn "Tasks will fail at their first turn until this works. In the Bedrock console for $REGION,"
    warn "enable Anthropic Claude (Model catalog → first-time use form), then re-run this script."
    confirm_warning "Continue deploying anyway?" || die "fix Bedrock model access, then re-run (your answers are saved)"
  fi
}

# ---------- 4. target repository ----------
set_blueprint_repo() {  # set_blueprint_repo CDK_JSON OWNER/REPO → sets context.blueprintRepo, keeping the file's formatting
  node -e '
    const fs=require("fs"),p=process.argv[1],text=fs.readFileSync(p,"utf8"),repo=JSON.stringify(process.argv[2]);
    let out;
    if (/"blueprintRepo"\s*:/.test(text)) out=text.replace(/("blueprintRepo"\s*:\s*)"[^"]*"/, (_m, k) => k + repo);
    else out=text.replace(/("context"\s*:\s*\{)(\s*)/, (_m, open, ws) => open + ws + "\"blueprintRepo\": " + repo + "," + ws);
    let ok=false; try { ok = JSON.parse(out).context.blueprintRepo === process.argv[2]; } catch {}
    if (!ok) { const c=JSON.parse(text); c.context=c.context||{}; c.context.blueprintRepo=process.argv[2]; out=JSON.stringify(c,null,2)+"\n"; }
    fs.writeFileSync(p, out);' "$1" "$2"
}

choose_repo() {
  step "GitHub repository for the agent"
  if [ -z "$TARGET_REPO" ]; then
    local gh_user=""
    if have gh && gh auth status >/dev/null 2>&1; then gh_user="$(gh api user --jq .login 2>/dev/null || true)"; fi
    printf '  The agent pushes branches and opens PRs on ONE repo you control. Do not use %s directly.\n' "$SAMPLE_REPO"
    TARGET_REPO="$(ask "owner/repo to use" "${gh_user:+$gh_user/agent-plugins}")"
  fi
  case "$TARGET_REPO" in */*) ;; *) die "repo must be owner/repo (got '$TARGET_REPO')" ;; esac
  [ "$TARGET_REPO" = "$SAMPLE_REPO" ] && die "fork $SAMPLE_REPO and use your fork; you most likely cannot push to the upstream repo"

  if have gh && gh repo view "$TARGET_REPO" >/dev/null 2>&1; then
    ok "$TARGET_REPO exists"
  elif have gh && [ "${TARGET_REPO##*/}" = "agent-plugins" ] && confirm_no "$TARGET_REPO not found. Fork $SAMPLE_REPO to your GitHub account now?"; then
    run gh repo fork "$SAMPLE_REPO" --clone=false
  else
    warn "could not verify $TARGET_REPO; make sure it exists and that you can push to it"
  fi

  # Persist in cdk/cdk.json (recommended by the quick start) so later manual deploys keep the same repo.
  local current
  current="$(node -e 'const c=require("./cdk/cdk.json");process.stdout.write((c.context||{}).blueprintRepo||"")' 2>/dev/null || true)"
  if [ "$current" = "$TARGET_REPO" ]; then
    ok "cdk/cdk.json already targets $TARGET_REPO"
  else
    # Edit the one key in place instead of re-serialising the file, so the rest keeps the
    # project's formatting and the diff against upstream stays one line.
    run set_blueprint_repo cdk/cdk.json "$TARGET_REPO"
    [ "$DRY_RUN" = 1 ] || ok "set blueprintRepo=$TARGET_REPO in cdk/cdk.json (a local change in your checkout)"
  fi
}

# ---------- 5. build and deploy ----------
build_all() {
  if [ "$FULL_BUILD" = 1 ]; then
    step "Full build (compile, lint, all tests, synth)"
    run_logged build mise run build
    return
  fi
  # Deploying needs compiled code, not the test suite (~4 min). The deploy synthesizes and
  # cdk-nag-checks the app either way; --full-build runs what CI runs.
  step "Build (compile; --full-build also runs lint and tests)"
  run_logged cdk-compile mise //cdk:compile
  run_logged cli-compile mise //cli:compile
}

# The console stack uploads web/dist and refuses to synthesize without it. Deploys get it from
# //cdk:diff and //cdk:deploy, which depend on //web:bundle; //cdk:destroy does not, so teardown calls this.
bundle_console() {
  [ "$CONSOLE" = 1 ] || return 0
  run_logged web-bundle mise //web:bundle
}

compile_only() {
  step "Compile without AWS (CDK app + CLI)"
  run_logged cdk-compile mise //cdk:compile
  run_logged cli-compile mise //cli:compile
  ok "compiled. Re-run without --no-aws when you have a sandbox account."
}

# Deploys go through `bgagent setup`, the repository's one deploy path (docs/guides/DEPLOYMENT_GUIDE.md,
# "Deployment profiles"). It prepares or updates the CDK bootstrap (and keeps a standard one other apps
# may share), asks which optional features to deploy (a new installation starts from the minimal
# profile), shows what will change, makes you type the stack name before anything holding data is
# deleted, deploys, and points the CLI at the stack. This script adds the checks around it: the stack's
# current state, the cost warning, the typed account ID and the CLI that points somewhere else.
setup_args() {  # the one place SETUP_ARGS (bgagent setup's arguments) is built, from STACK_NAME, CONSOLE and LOCAL_DEV
  # Never --yes or --accept-data-loss: the deploy and any data loss are always answered by a person.
  SETUP_ARGS=(setup --repo-root "$DIR" --region "$REGION" --stack-name "$STACK_NAME")
  if [ "$CONSOLE" = 1 ]; then
    SETUP_ARGS+=(--context operatorConsole=true)
    [ "$LOCAL_DEV" = 1 ] && SETUP_ARGS+=(--context operatorConsoleDevOrigins=http://localhost:5173)
  fi
  return 0
}

# The operator console stack only exists in checkouts that include it (cdk/src/stacks/console.ts);
# older ones deploy without it instead of reporting a console that was never created.
detect_console() {
  if [ "$CONSOLE" = 1 ] && { [ ! -f "$DIR/cdk/src/stacks/console.ts" ] || [ ! -f "$DIR/web/mise.toml" ]; }; then
    CONSOLE=0
    set_cdk_args
    ok "this checkout has no operator web console; deploying the platform stack only"
  fi
}

# Local dev sign-in (`--local-dev`, remembered): lets `mise //web:dev:live` sign in at http://localhost:5173.
add_local_dev_args() {
  if [ "$LOCAL_DEV" = 1 ] && [ "$CONSOLE" = 1 ]; then
    set_cdk_args
    ok "console sign-in also allowed from a local dev server (http://localhost:5173); turn off with --no-local-dev"
  fi
  save_settings
}

# The deploy ships whatever this checkout contains. Deploying a different checkout than last
# time (another clone, worktree or branch) can silently remove stacks or features.
confirm_deploy_source() {
  local branch commit
  branch="$(git -C "$DIR" branch --show-current 2>/dev/null || echo '?')"
  commit="$(git -C "$DIR" log -1 --format='%h %s' 2>/dev/null | cut -c1-70 || echo '?')"
  printf '  Deploying the code in: %s%s%s\n    branch %s, commit %s\n' "$B" "$DIR" "$N" "$branch" "$commit"
  if [ -n "$SAVED_DEPLOY_DIR" ] && [ "$SAVED_DEPLOY_DIR" != "$DIR" ]; then
    warn "last time you deployed from $SAVED_DEPLOY_DIR"
    warn "deploying a different checkout replaces the stack with that checkout's code; features it lacks are removed"
    confirm_warning "Deploy from $DIR anyway?" \
      || die "deploy cancelled; re-run from the checkout you meant (cd there, then run this script)"
  fi
}

cli_api_url() {  # the API URL the bgagent CLI on this Mac points at, or nothing
  node -e 'try{process.stdout.write(require(process.argv[1]).api_url||"")}catch{}' \
    "${BGAGENT_CONFIG_DIR:-$HOME/.bgagent}/config.json" 2>/dev/null || true
}

deploy() {
  step "Deploy"
  confirm_deploy_source
  ensure_aws_session
  local status console_status=NONE; status="$(known_stack_status)"
  case "$status" in
    ROLLBACK_COMPLETE)  die "stack $STACK_NAME is ROLLBACK_COMPLETE and cannot be updated. Run $(teardown_cmd), then retry." ;;
    *_FAILED)           die "stack $STACK_NAME is $status and needs attention in the CloudFormation console before it can be deployed again (see docs/guides/DEPLOYMENT_GUIDE.md)." ;;
    REVIEW_IN_PROGRESS) die "stack $STACK_NAME is REVIEW_IN_PROGRESS: an earlier deploy stopped before creating it. Run $(teardown_cmd), then retry." ;;
    *IN_PROGRESS*)      die "stack $STACK_NAME is $status. Wait for it to finish, then re-run." ;;
  esac
  if [ "$CONSOLE" = 1 ]; then
    console_status="$(known_stack_status "$CONSOLE_STACK")"
    case "$console_status" in
      ROLLBACK_COMPLETE) die "$CONSOLE_STACK is ROLLBACK_COMPLETE and cannot be updated. Run $(teardown_cmd), then retry." ;;
      *_FAILED)          die "$CONSOLE_STACK is $console_status and needs attention in the CloudFormation console before it can be deployed again." ;;
      *IN_PROGRESS*)     die "$CONSOLE_STACK is $console_status. Wait for it to finish, then re-run." ;;
    esac
  fi
  printf '  Current stack status: %s\n' "$status"
  setup_args
  cost_and_exposure_warning
  if [ "$DRY_RUN" = 1 ]; then
    printf '  %s[dry-run]%s would ask you to type the account ID, then run: bgagent %s\n' "$Y" "$N" "${SETUP_ARGS[*]}"
    return
  fi
  local typed
  if [ "$AUTO_YES" = 1 ] && same_target_as_last_deploy; then
    # Only the account/Region/stack this machine last deployed to successfully; anything new is typed.
    typed="$ACCOUNT_ID"; auto_answer "Deploy to $(deploy_target) (where you deployed last time)?" yes
  else
    typed="$(AUTO_YES=0 ask "Type the account ID ($ACCOUNT_ID) to deploy, or anything else to stop" "")"
  fi
  [ "$typed" = "$ACCOUNT_ID" ] || die "deploy cancelled; nothing was created by this step"

  # bgagent setup points the CLI at the stack it deploys, and drops a login that belongs to another
  # user pool. Ask before that happens to a CLI that is in use for another deployment.
  local current here=""
  current="$(cli_api_url)"
  if [ "$status" != NONE ]; then
    here="$(stack_output ApiUrl)" || die "could not read the stack's ApiUrl (see above); fix your AWS session and re-run"
  fi
  if [ -n "$current" ] && [ "${current%/}" != "${here%/}" ]; then
    warn "the bgagent CLI on this Mac points at another deployment: $current"
    warn "the deploy points it at $STACK_NAME and signs it out of that one (its login belongs to another user pool)"
    confirm_warning "Point the CLI at $STACK_NAME when the deploy finishes?" \
      || die "deploy cancelled; nothing was changed. Re-run when the CLI may move to $STACK_NAME."
  fi

  printf '\n  Handing over to %sbgagent setup%s. It asks which optional features to deploy, shows what\n' "$B" "$N"
  printf '  will change, and asks once more before it deploys (~10-20 min).\n'
  printf '    $ bgagent %s\n\n' "${SETUP_ARGS[*]}"
  # The repo's clean:disk task (run before deploy) empties $TMPDIR. Give it a private scratch dir
  # so it cannot delete your other temporary files.
  local scratch; scratch="$(mktemp -d "${TMPDIR:-/tmp}/abca-deploy.XXXXXX")"
  # Not through tee or run_logged: setup asks its questions in this terminal. It keeps its own logs.
  local rc=0
  TMPDIR="$scratch" bgagent "${SETUP_ARGS[@]}" || rc=$?
  rmdir "$scratch" 2>/dev/null || true
  # 130: you answered no to one of setup's questions, which it asks before it deploys anything.
  [ "$rc" != 130 ] || die "deploy cancelled in bgagent setup; nothing was deployed. Re-run when you are ready."
  [ "$rc" = 0 ] || deploy_failure_message "$console_status"
  CLI_POINTED=1
  SAVED_DEPLOY_DIR="$DIR"; SAVED_ACCOUNT_ID="$ACCOUNT_ID"; SAVED_TARGET="$(deploy_target)"; save_settings
  ok "stack $STACK_NAME deployed$([ "$CONSOLE" = 1 ] && printf ' (+ %s)' "$CONSOLE_STACK")"
}

# bgagent setup has already printed why it stopped; say what state the stacks are in now.
deploy_failure_message() {  # deploy_failure_message CONSOLE_STATUS_BEFORE
  local after logs="${BGAGENT_CONFIG_DIR:-$HOME/.bgagent}/logs/$STACK_NAME"
  if [ "$CONSOLE" = 1 ]; then
    local console_after; console_after="$(stack_status "$CONSOLE_STACK")"
    # Only a change in this run: a rollback left by an earlier run is not this deploy's.
    if [ "$console_after" != "${1:-}" ]; then
      case "$console_after" in
        *_FAILED)   warn "the console stack $CONSOLE_STACK is $console_after; inspect it in the CloudFormation console" ;;
        *ROLLBACK*) warn "the console stack $CONSOLE_STACK is $console_after (its deploy failed and was rolled back)" ;;
      esac
    fi
  fi
  after="$(stack_status)"
  case "$after" in
    NONE)
      die "bgagent setup stopped before creating $STACK_NAME; nothing was deployed. Fix what it reported above and re-run (logs: $logs)." ;;
    ROLLBACK_COMPLETE)
      die "the first deploy of $STACK_NAME failed and left an empty stack (logs: $logs). Run $(teardown_cmd), then retry." ;;
    UPDATE_ROLLBACK_FAILED)
      die "the deploy of $STACK_NAME failed and its rollback also failed, so the stack is stuck (logs: $logs). In the CloudFormation console choose 'Continue update rollback' (aws cloudformation continue-update-rollback --stack-name $STACK_NAME), then re-run." ;;
    *_FAILED)
      die "the deploy of $STACK_NAME failed and left it $after (logs: $logs). Inspect it in the CloudFormation console before re-running." ;;
    *)
      die "bgagent setup did not finish; $STACK_NAME is $after (logs: $logs). Fix what it reported above and re-run." ;;
  esac
}

verify_api_gate() {
  step "Check that the API rejects anonymous requests"
  local api code
  # This is the one check after deploy that the API is not open: it must not be skipped quietly.
  api="$(stack_output ApiUrl)" \
    || die "could not read the stack's ApiUrl (see above), so the check that the API rejects anonymous requests did not run. Fix your AWS session and re-run."
  if [ -z "$api" ] || [ "$api" = "None" ]; then
    warn "the stack has no ApiUrl output, so the check that the API rejects anonymous requests cannot run"
    confirm_warning "Continue without that check?" || die "stopped after deploy; the stack is still running (teardown: $(teardown_cmd))"
    return 0
  fi
  # Require the authorizer's own denial (401 "Unauthorized"). A bare 403 can also be WAF or
  # API Gateway's "Missing Authentication Token" for an unknown route, which proves nothing.
  local body; body="$(mktemp)"
  code="$(curl -s -o "$body" -w '%{http_code}' "${api%/}/tasks" || true)"
  if [ "$code" = 401 ] && grep -q 'Unauthorized' "$body"; then
    ok "anonymous GET /tasks → 401 Unauthorized from the authorizer"
  elif [ "${code#2}" != "$code" ] || [ "${code#3}" != "$code" ]; then
    rm -f "$body"
    die "anonymous GET /tasks returned $code: the API answers without authentication. Do not submit tasks or share the URL; run $(teardown_cmd) and investigate."
  else
    fail "anonymous GET /tasks returned $code ($(head -c 120 "$body")), not the authorizer's 401"
    warn "could not confirm the Cognito gate. Don't share the API URL until you have checked it."
    confirm_warning "Continue with setup anyway?" || { rm -f "$body"; die "stopped after deploy; the stack is still running (teardown: $(teardown_cmd))"; }
  fi
  rm -f "$body"
}

# ---------- 6. credentials, user, smoke test ----------
bgagent() { (cd "$DIR/cli" && node lib/bin/bgagent.js "$@"); }

CLI_POINTED=0  # 1 once the CLI's config points at this stack (sign-in and the smoke test need it)
configure_cli() {
  step "Point the CLI at this deployment"
  # Every bgagent command below needs the API URL, Cognito pool/client and Region; read them from the stack.
  local current here
  current="$(cli_api_url)"
  here="$(stack_output ApiUrl)" || {
    fail "could not read the stack's ApiUrl (see above)"
    todo "Point the CLI at this stack:  $(cli_cmd) configure --region $REGION --stack-name $STACK_NAME"
    return 1; }
  if [ -n "$current" ] && [ "${current%/}" != "${here%/}" ]; then
    warn "the bgagent CLI on this Mac points at another deployment: $current"
    warn "re-pointing it signs the CLI out of that one (its login belongs to another user pool)"
    confirm_warning "Point the CLI at $STACK_NAME instead?" \
      || { todo "Point the CLI at this stack when you're ready:  $(cli_cmd) configure --region $REGION --stack-name $STACK_NAME"; return 0; }
  fi
  run bgagent configure --region "$REGION" --stack-name "$STACK_NAME" || return 1
  CLI_POINTED=1
}

# 0 when a real token was stored earlier (and you keep it), 1 when none is (or you want a new one),
# 2 when it can't be told. CDK seeds the secret with a generated placeholder, and `bgagent github
# set-token` adds a version on top, so a second version means a token is there.
# Looks at version metadata only; never reads the secret value.
github_token_stored() {
  local arn versions changed
  arn="$(stack_output GitHubTokenSecretArn)" || { warn "could not read the stack's GitHubTokenSecretArn (see above)"; return 2; }
  [ -n "$arn" ] && [ "$arn" != "None" ] || { warn "the stack has no GitHubTokenSecretArn output"; return 2; }
  if ! versions="$(aws secretsmanager list-secret-version-ids --secret-id "$arn" --region "$REGION" \
      --query 'length(Versions)' --output text 2>&1)"; then
    warn "could not check whether a GitHub token is already stored: $(printf '%s' "$versions" | tail -n 1)"
    return 2
  fi
  case "$versions" in ''|*[!0-9]*) warn "unexpected answer about the token's versions: $versions"; return 2 ;; esac
  [ "$versions" -gt 1 ] || return 1
  changed="$(aws secretsmanager describe-secret --secret-id "$arn" --region "$REGION" \
    --query 'LastChangedDate' --output text 2>/dev/null || true)"
  confirm_yes "A GitHub token is already stored (last changed ${changed:-earlier}). Keep it?"
}

set_github_token() {
  step "GitHub token → AWS Secrets Manager"
  local stored=0; github_token_stored || stored=$?
  case "$stored" in
    0) ok "kept the stored GitHub token"; return 0 ;;
    2) # Never answered by --yes: storing replaces a token that may be fine.
       if confirm_warning "A GitHub token may already be stored. Skip this step and keep whatever is there?"; then
         todo "Check the GitHub token is stored (store it only if it is missing):  $(cli_cmd) github set-token --region $REGION --stack-name $STACK_NAME"
         warn "skipped; a task fails at its start if the token is missing or can't push"
         return 0
       fi ;;
  esac
  printf '  The agent needs a token to clone %s, push a branch and open pull requests.\n' "$TARGET_REPO"
  printf '  It is stored in AWS Secrets Manager; this script never sees or logs it.\n'
  action "create a GitHub token for the agent" \
    "Open https://github.com/settings/personal-access-tokens/new" \
    "Token name: abca-$STACK_NAME   Expiration: your choice" \
    "Repository access: Only select repositories → $TARGET_REPO" \
    "Permissions → Repository: Contents = Read and write, Pull requests = Read and write, Issues = Read-only (Metadata is added automatically)" \
    "Click Generate token and copy it" \
    "Come back here, answer y below, and paste it at the prompt (it will not be shown)"
  confirm "Ready to store the token now?" || {
    warn "skipped"
    todo "Store the GitHub token:  $(cli_cmd) github set-token --region $REGION --stack-name $STACK_NAME"
    return 1; }
  run bgagent github set-token --region "$REGION" --stack-name "$STACK_NAME"
}

user_status() {  # user_status EMAIL → the Cognito UserStatus, or NONE; fails (with the reason) if it can't tell
  local pool out
  pool="$(stack_output UserPoolId)" || { printf '  could not read the UserPoolId output of %s (see above)\n' "$STACK_NAME" >&2; return 1; }
  [ -n "$pool" ] && [ "$pool" != None ] || { printf '  no UserPoolId output on %s\n' "$STACK_NAME" >&2; return 1; }
  if out="$(aws cognito-idp admin-get-user --user-pool-id "$pool" --username "$1" --region "$REGION" \
      --query UserStatus --output text 2>&1)"; then printf '%s' "$out"
  elif printf '%s' "$out" | grep -q 'UserNotFoundException'; then printf 'NONE'
  else printf '  %s\n' "$(printf '%s' "$out" | tail -n 1)" >&2; return 1
  fi
}

create_user_and_login() {
  step "Your ABCA user (Cognito)"
  [ -n "$EMAIL" ] || EMAIL="$(ask "Email for your ABCA login" "$(git config user.email 2>/dev/null || true)")"
  [ -n "$EMAIL" ] || die "an email is required"
  save_settings
  # Same file name the CLI writes (cli: credentialsFilePath), so a special character in the
  # address doesn't make us miss the invite and send a second one.
  local invite
  invite="${BGAGENT_CONFIG_DIR:-$HOME/.bgagent}/invites/$(printf '%s' "$EMAIL" | sed 's/[^a-zA-Z0-9.@_-]/_/g').txt"
  local existing="" status reset=""
  # Ask Cognito first: an invite file can outlive its user pool (teardown, then a new deploy).
  if [ "$DRY_RUN" = 1 ]; then
    status=NONE
  else
    status="$(user_status "$EMAIL")" || { todo "Create your user:  $(cli_cmd) admin invite-user $EMAIL --region $REGION --stack-name $STACK_NAME"; return 1; }
  fi
  case "$status" in
    NONE)
      if [ -f "$invite" ]; then
        warn "$invite is from an earlier deployment (no such user in this stack); replacing it"
        rm -f "$invite"
      fi
      run bgagent admin invite-user "$EMAIL" --region "$REGION" --stack-name "$STACK_NAME" || return 1 ;;
    FORCE_CHANGE_PASSWORD)
      if [ -f "$invite" ]; then
        ok "invite already exists: $invite"
      else
        # Invited before (another Mac, or the file was deleted) but never signed in: the one-time
        # password is lost, so set a new one. It lands in the same file, so the steps below apply.
        warn "$EMAIL was invited but never signed in, and its one-time password file is gone"
        confirm_warning "Set a new password for $EMAIL (written to $invite, never printed)?" \
          || { todo "Set a password:  $(cli_cmd) admin reset-password $EMAIL --region $REGION --stack-name $STACK_NAME"; return 1; }
        run bgagent admin reset-password "$EMAIL" --region "$REGION" --stack-name "$STACK_NAME" || return 1
        reset=1
      fi ;;
    *)
      existing=1
      ok "$EMAIL already has an ABCA user in this stack ($status)"
      [ -f "$invite" ] && todo "Delete the old one-time password file (it no longer works):  rm $(printf %q "$invite")" ;;
  esac
  if [ "$CLI_POINTED" != 1 ]; then
    todo "Sign in once the CLI points at this stack:  $(cli_cmd) login --username $EMAIL"
    return 1
  fi
  [ "$DRY_RUN" = 1 ] && { run bgagent login --username "$EMAIL"; return; }
  if [ -n "$existing" ]; then
    bgagent login --username "$EMAIL" && { ok "signed in as $EMAIL"; return 0; }
    todo "Finish signing in:  $(cli_cmd) login --username $EMAIL  (forgot it? $(cli_cmd) admin reset-password $EMAIL --region $REGION --stack-name $STACK_NAME)"
    return 1
  fi

  # The pool requires a temporary password on admin-created users; you replace it on first sign-in.
  local copied=""
  # Invites write "temp password:"; reset-password writes "password:" (a permanent one).
  if [ -f "$invite" ] && have pbcopy && grep -Eq '^(temp )?password:' "$invite"; then
    sed -En 's/^(temp )?password:[[:space:]]*//p' "$invite" | head -n 1 | tr -d '\n' | pbcopy && copied=1
  fi
  local paste_step
  if [ -n "$copied" ]; then
    paste_step="At the Password prompt below, paste your one-time password: it is already on your clipboard, so press Cmd+V, then Enter"
  else
    paste_step="At the Password prompt below, paste your one-time password, shown by:"
  fi
  if [ -n "$reset" ]; then
    action "sign in with your new password" \
      "${paste_step/one-time password/new password}" \
      "\$ grep 'password:' $(printf %q "$invite")" \
      "This password was generated for you and is permanent. After signing in, choose your own:" \
      "\$ $(cli_cmd) change-password" \
      "Then delete the file."
  else
    action "sign in for the first time and choose your password" \
      "$paste_step" \
      "\$ grep 'temp password' $(printf %q "$invite")" \
      "When asked for a New password, choose one with at least 12 characters, including upper- and lower-case letters, a number and a symbol" \
      "Type it again to confirm. Nothing is shown while you type; that is normal."
  fi

  local attempt
  # Clear the copied password however this loop ends (success, giving up, or Ctrl-C: see cleanup).
  [ -n "$copied" ] && CLEAR_CLIPBOARD=1
  for attempt in 1 2 3 4 5; do
    if bgagent login --username "$EMAIL"; then
      ok "signed in as $EMAIL"
      [ -n "$copied" ] && { printf '' | pbcopy; CLEAR_CLIPBOARD=0; }
      if [ -n "$reset" ]; then
        todo "Once your password is in your password manager, delete the file:  rm $(printf %q "$invite")"
      elif [ -f "$invite" ] && confirm_yes "Delete $invite now? (it held only the one-time password, which no longer works)"; then
        rm -f "$invite" && ok "deleted the one-time password file"
      elif [ -f "$invite" ]; then
        todo "Delete the one-time password file:  rm $(printf %q "$invite")"
      fi
      return 0
    fi
    warn "sign-in did not complete (attempt $attempt of 5)."
    warn "Passwords need at least 12 characters with upper- and lower-case letters, a number and a symbol."
    warn "Until you set a new one, the one-time password above still works."
    confirm_yes "Try again?" || break
  done
  [ -n "$copied" ] && { printf '' | pbcopy; CLEAR_CLIPBOARD=0; }
  todo "Finish signing in:  $(cli_cmd) login --username $EMAIL"
  return 1
}

smoke_test() {
  step "Smoke test"
  printf '  Submits one small task to %s; it should open a PR in 2-5 minutes (small Bedrock cost).\n' "$TARGET_REPO"
  # --yes skips it: the smoke task asks for the same change every run.
  if [ "$AUTO_YES" = 1 ]; then auto_answer "Run the smoke test now?" no; return; fi
  confirm_yes "Run the smoke test now?" || { warn "skipped"; return; }
  local task="Add a CODEOWNERS file to the repository root" out pr
  if [ "$DRY_RUN" = 1 ]; then run bgagent submit --repo "$TARGET_REPO" --task "$task" --wait --output json; return; fi
  # Progress goes to stderr (visible); the final task JSON on stdout is parsed for the PR URL.
  local rc=0
  out="$(bgagent submit --repo "$TARGET_REPO" --task "$task" --wait --output json)" || rc=$?
  pr="$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).pr_url||"")}catch(e){}})')"
  if [ "$rc" = 0 ] && [ -n "$pr" ]; then
    ok "pull request opened: ${B}$pr${N}"
    return 0
  fi
  fail "the smoke test did not open a pull request$([ "$rc" = 0 ] || printf ' (bgagent exited %s)' "$rc"). Task details:"
  printf '%s\n' "$out" | sed 's/^/    /'
  todo "Find out why the smoke task failed:  $(cli_cmd) list   (then: node lib/bin/bgagent.js status <task-id>)"
  return 1
}

next_steps() {
  step "Done"
  if [ -n "$TODO_FILE" ] && [ -s "$TODO_FILE" ]; then
    local items=()
    while IFS= read -r line; do items+=("$line"); done <"$TODO_FILE"
    action "finish setup (left over from this run)" "${items[@]}"
  fi
  local console_url=""
  if [ "$CONSOLE" = 1 ] && [ "$NO_AWS" != 1 ]; then
    console_url="$(stack_output ConsoleUrl "$CONSOLE_STACK" 2>/dev/null || true)"
    [ "$console_url" = "None" ] && console_url=""
  fi
  if [ -n "$console_url" ] && [ "${SETUP_OK:-1}" = 1 ]; then
    action "open the operator console" \
      "Open this URL and sign in with the same email and password as the CLI:" \
      "\$ open $console_url" \
      "It shows running tasks, what each agent is doing, stuck tasks and pending approvals."
  fi
  action "give the agent its first task" \
    "Describe the work in words and wait for the pull request:" \
    "\$ $(cli_cmd) submit --repo $TARGET_REPO --task \"Describe the change\" --wait" \
    "Or hand it a GitHub issue (forks often have Issues turned off; enable them in the repo settings):" \
    "\$ node lib/bin/bgagent.js submit --repo $TARGET_REPO --issue 1 --wait" \
    "Check on running tasks any time:" \
    "\$ node lib/bin/bgagent.js list"
  cat <<EOF
  Logs:      $LOG_DIR
  Jira:      needs Jira Cloud site ADMIN. Follow docs/guides/JIRA_SETUP_GUIDE.md
             (OAuth app, webhook, Forge app, project mapping, user linking).
  Remove:    $(teardown_cmd)   (stops the $IDLE_COST idle cost)
             If it stalls on AgentCore network interfaces, wait 20-40 min and run it again.
EOF
}

# ---------- teardown ----------
# Teardown also accepts names outside the bootstrap's backgroundagent-dev* scope, so older
# deployments can be removed. Delete such a stack only when it carries ABCA's outputs: a typo
# must not destroy an unrelated stack. Only the states a failed first create leaves (ROLLBACK_COMPLETE,
# ROLLBACK_FAILED) have no outputs to check; every other state still needs them.
not_abca_stack_problem() {  # not_abca_stack_problem STATUS → fails, printing why, if STACK_NAME must not be deleted
  case "$STACK_NAME" in backgroundagent-dev|backgroundagent-dev-*) return 0 ;; esac
  case "$1" in NONE|ROLLBACK_COMPLETE|ROLLBACK_FAILED) return 0 ;; esac
  local pool api
  pool="$(stack_output UserPoolId)" && api="$(stack_output ApiUrl)" \
    || { printf 'could not read the outputs of %s (see above); nothing was deleted' "$STACK_NAME"; return 1; }
  if [ -z "$pool" ] || [ "$pool" = None ] || [ -z "$api" ] || [ "$api" = None ]; then
    printf '%s (%s) has no UserPoolId and ApiUrl outputs, so it does not look like an ABCA stack; nothing was deleted. If it is yours: aws cloudformation delete-stack --stack-name %s --region %s' "$STACK_NAME" "$1" "$STACK_NAME" "$REGION"
    return 1
  fi
}

teardown() {
  check_platform
  export PATH="$HOME/.local/share/mise/shims:$PATH"
  export MISE_EXPERIMENTAL=1
  export COREPACK_ENABLE_AUTO_PIN=0  # see check_deps
  [ -d "$DIR" ] || die "checkout not found at $DIR (use --dir)"
  cd "$DIR"
  aws_identity
  local status console_status
  status="$(known_stack_status)"; console_status="$(known_stack_status "$CONSOLE_STACK")"
  if [ "$status" = NONE ] && [ "$console_status" = NONE ]; then
    ok "neither $STACK_NAME nor $CONSOLE_STACK exists in $ACCOUNT_ID/$REGION; nothing to delete"
    warn "deployed under another name? Run the teardown again with --stack-name NAME"
    exit 0
  fi
  local problem; problem="$(not_abca_stack_problem "$status")" || die "$problem"
  cat <<EOF

  ${B}${R}TEARDOWN${N} — stack ${B}$STACK_NAME${N} (status $status) in ${B}$ACCOUNT_ID${N} / $REGION
  This DELETES the API, Lambdas, DynamoDB tables (task history and settings), the AgentCore runtime,
  the VPC, the Cognito user pool (all users), the stack's secrets and the operator console
  ($CONSOLE_STACK, if deployed). Running tasks are lost.
  It does NOT delete: the CDKToolkit bootstrap stack, branches/PRs already pushed to GitHub,
  your GitHub token on github.com (revoke it there), ~/.bgagent on this Mac, or the deployment
  profile bgagent setup wrote in this checkout (abca.deployment*.json).
  Deleting can stall 20-40 min while AWS releases AgentCore network interfaces; just re-run if it fails.

EOF
  # Whatever --no-console says, a console stack deployed earlier must go too, so --all has to see
  # it; and when there is none, deleting the platform must not depend on building the console.
  if [ "$console_status" != NONE ]; then
    CONSOLE=1
    if [ ! -f "$DIR/cdk/src/stacks/console.ts" ] || [ ! -f "$DIR/web/mise.toml" ]; then
      # It depends on the platform stack's exports, so the platform can't be deleted before it.
      die "$CONSOLE_STACK exists, but this checkout has no operator console code, so CDK can't delete it. Run the teardown from the checkout you deployed it from, or delete $CONSOLE_STACK first: aws cloudformation delete-stack --stack-name $CONSOLE_STACK --region $REGION"
    fi
  else
    CONSOLE=0
  fi
  set_cdk_args
  [ "$DRY_RUN" = 1 ] && { printf '  %s[dry-run]%s mise //cdk:destroy -- %s\n' "$Y" "$N" "${CDK_ARGS[*]}"; exit 0; }
  local typed; typed="$(ask "Type the stack name ($STACK_NAME) to delete it" "")"
  [ "$typed" = "$STACK_NAME" ] || die "teardown cancelled; nothing was deleted"
  [ "$CONSOLE" = 0 ] || [ -f web/dist/index.html ] || bundle_console
  # --all removes the console stack first (it depends on the app stack's user pool and API).
  # --force: you just typed the stack name, and CDK's own prompt can't be answered here (its
  # output goes through tee, so it sees no terminal and refuses).
  local log="$LOG_DIR/$RUN_ID-destroy.log"
  if ! mise //cdk:destroy -- "${CDK_ARGS[@]}" --force 2>&1 | tee "$log"; then
    die "destroy failed — see $log. If AgentCore network interfaces are still being released, wait 20-40 min and re-run: $(teardown_cmd)"
  fi
  local left left_console
  left="$(stack_status)"; left_console="$(stack_status "$CONSOLE_STACK")"
  [ "$left" = NONE ] && [ "$left_console" = NONE ] \
    || die "destroy returned, but $STACK_NAME is $left and $CONSOLE_STACK is $left_console (still billing if they exist). Re-run: $(teardown_cmd)"
  ok "deleted $STACK_NAME$([ "$CONSOLE" = 1 ] && printf ' and %s' "$CONSOLE_STACK")"
}

# ---------- main ----------
main() {
  printf '%sABCA onboarding%s  (log dir: %s)%s\n' "$B" "$N" "$LOG_DIR" "$([ "$DRY_RUN" = 1 ] && printf '  [DRY RUN]')"
  take_lock
  if [ "$TEARDOWN" = 1 ]; then teardown; exit 0; fi

  check_deps
  checkout
  if resume_step install; then ok "skipped install (unchanged since it last succeeded)"; else install_deps; mark_done install; fi

  if [ "$NO_AWS" = 1 ]; then compile_only; exit 0; fi

  aws_identity
  if [ "$AUTO_YES" = 1 ] && ! same_target_as_last_deploy; then
    # --yes repeats a known setup; a new account, Region or stack gets every question.
    warn "--yes is off for this run: $(deploy_target) is not where you last deployed${SAVED_TARGET:+ ($SAVED_TARGET)}"
    AUTO_YES=0
  fi
  confirm "Use account $ACCOUNT_ID ${ACCOUNT_ALIAS:+($ACCOUNT_ALIAS) }in $REGION for ABCA?" \
    || { printf '\n'; warn "Stopped: you answered no to using account $ACCOUNT_ID in $REGION. Nothing was deployed or changed in AWS."
         warn "To deploy, re-run and answer y. To use another account or Region, re-run with --profile/--region."
         exit 0; }
  save_settings
  check_bedrock
  choose_repo
  save_settings
  # Keyed on the build kind too: a compile-only success must not skip a requested --full-build.
  if resume_step build "full=$FULL_BUILD"; then ok "skipped build (unchanged since it last succeeded)"; else build_all; mark_done build "full=$FULL_BUILD"; fi
  detect_console
  add_local_dev_args
  # The account and Region are part of the key: the same code and flags deployed to another
  # account or Region is a different deployment, not a skip. (The stack name is in CDK_ARGS.)
  local deploy_key="${CDK_ARGS[*]}|$ACCOUNT_ID|$REGION"
  local current_status; current_status="$(known_stack_status)"  # assigned first: a die inside a case word doesn't stop the script
  case "$current_status" in
    CREATE_COMPLETE|UPDATE_COMPLETE)
      if resume_step deploy "$deploy_key"; then ok "skipped deploy (stack $STACK_NAME is already deployed from this exact code and settings)"
      else deploy; mark_done deploy "$deploy_key"; fi ;;
    *) deploy; mark_done deploy "$deploy_key" ;;
  esac
  [ "$DRY_RUN" = 1 ] && { next_steps; exit 0; }
  verify_api_gate
  SETUP_OK=1
  # A deploy through bgagent setup has already pointed the CLI here; a skipped deploy has not.
  [ "$CLI_POINTED" = 1 ] || configure_cli || SETUP_OK=0
  # Not a code-fingerprint resume step: the token outlives code changes; set_github_token asks AWS.
  set_github_token || SETUP_OK=0
  # The user doesn't depend on the token: create it either way, so the console sign-in works.
  # (Each step checks its own commands: called with ||, a function runs without set -e.)
  create_user_and_login || SETUP_OK=0
  if [ "$SETUP_OK" = 1 ]; then
    smoke_test || SMOKE_FAILED=1
  else
    warn "Setup is not finished: do the steps listed below, or fix the step above and re-run this script."
  fi
  next_steps
  [ "$SETUP_OK" = 1 ] && [ "${SMOKE_FAILED:-0}" = 0 ] || exit 1
}

# Sourcing the script (tests) defines the functions without running anything.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main; fi
