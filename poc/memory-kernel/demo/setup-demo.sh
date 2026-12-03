#!/usr/bin/env bash
# Memory kernel PoC: put the demo repo on GitHub and onboard it.
#
#   setup-demo.sh push OWNER/NAME [--remote URL]
#       Commit demo/repo/ (the files git would track) as the only commit on main,
#       authored by a fixed demo identity, and publish it. With a logged-in gh:
#       create OWNER/NAME as a PRIVATE repo, push, and open the step-3 issue.
#       With --remote: push to that EMPTY repo (its URL must end in OWNER/NAME)
#       and print the issue to open by hand. Never force-pushes.
#   setup-demo.sh onboard OWNER/NAME [--set-token]
#       Configure the CLI from the stack outputs, then onboard the repo. With
#       --set-token, first store the GitHub PAT (prompts): it REPLACES the
#       stack's default token for every repo without its own secret, so use it
#       only on a stack dedicated to the PoC. Uses AWS_REGION and STACK (default
#       backgroundagent-dev); needs operator AWS credentials and the compiled
#       CLI (MISE_EXPERIMENTAL=1 mise //cli:compile).
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
CLI="$ROOT/cli/lib/bin/bgagent.js"
STACK=${STACK:-backgroundagent-dev}
ISSUE_TITLE='--level should match regardless of case'
DEMO_AUTHOR=(-c user.name='ABCA demo' -c user.email='abca-demo@users.noreply.github.com')

die() { echo "setup-demo: $*" >&2; exit 1; }

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}" >&2
  exit 2
}

check_repo() {
  [[ "${1:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "expected OWNER/NAME, got '${1:-}'"
}

print_issue() {
  echo "Open this issue in $1 by hand (title, then body):"
  echo "  $ISSUE_TITLE"
  sed 's/^/  /' "$HERE/issue.md"
}

# Copy the files git would track (tracked or untracked, never ignored ones such
# as .env or IDE folders) into a fresh directory and commit them there.
build_commit() {
  [[ ! -e "$HERE/repo/.git" ]] || die "$HERE/repo/.git exists; remove it first"
  WORK=$(mktemp -d)
  trap 'rm -rf "$WORK"' EXIT
  local prefix="poc/memory-kernel/demo/repo/" f rel
  while IFS= read -r -d '' f; do
    rel=${f#"$prefix"}
    mkdir -p "$WORK/$(dirname "$rel")"
    cp "$ROOT/$f" "$WORK/$rel"
  done < <(git -C "$ROOT" ls-files -z -co --exclude-standard -- "$prefix")
  [[ -f "$WORK/Makefile" ]] || die "no demo files found under $prefix"
  git -C "$WORK" init -q -b main
  git -C "$WORK" add -A
  git -C "$WORK" "${DEMO_AUTHOR[@]}" commit -q -m "Initial commit"
  echo "Files to publish:"
  git -C "$WORK" ls-files | sed 's/^/  /'
}

push() {
  local repo=$1; shift
  local remote=""
  while [[ $# -gt 0 ]]; do
    case $1 in
      --remote) remote=${2:-}; [[ -n "$remote" ]] || die "--remote needs a URL"; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
  done
  if [[ -n "$remote" ]]; then
    case "${remote%/}" in
      *"/$repo" | *"/$repo.git" | *":$repo" | *":$repo.git") ;;
      *) die "--remote $remote does not end in $repo" ;;
    esac
    [[ -z "$(git ls-remote --heads "$remote")" ]] || die "$remote already has branches; use a new, empty repo"
  else
    command -v gh > /dev/null || die "gh is not installed: install it and run 'gh auth login', or create an empty private repo and pass --remote URL"
    gh auth status > /dev/null 2>&1 || die "gh is not logged in: run 'gh auth login'"
  fi

  build_commit
  if [[ -n "$remote" ]]; then
    git -C "$WORK" push "$remote" main
    echo
    echo "Pushed. Check that $repo is PRIVATE (this script cannot)."
    print_issue "$repo"
  else
    if ! gh repo create "$repo" --private --source "$WORK" --remote origin --push; then
      echo "setup-demo: gh repo create or its push failed. If $repo now exists and is empty, re-run:" >&2
      echo "  $0 push $repo --remote https://github.com/$repo.git" >&2
      exit 1
    fi
    if ! gh issue create --repo "$repo" --title "$ISSUE_TITLE" --body-file "$HERE/issue.md"; then
      echo "setup-demo: the repo is published, but the issue was not created." >&2
      print_issue "$repo" >&2
      exit 1
    fi
  fi
  echo
  echo "Next: create a fine-grained PAT for $repo only (Contents RW, Pull requests RW,"
  echo "Issues R, Metadata R), then run: $0 onboard $repo --set-token"
}

onboard() {
  local repo=$1; shift
  local set_token=false
  while [[ $# -gt 0 ]]; do
    case $1 in
      --set-token) set_token=true; shift ;;
      *) die "unknown option $1" ;;
    esac
  done
  [[ -n "${AWS_REGION:-}" ]] || die "set AWS_REGION to the stack's region"
  [[ -f "$CLI" ]] || die "CLI not built: run MISE_EXPERIMENTAL=1 mise //cli:compile"
  # First, so later commands (set-token, invite-user, login) target this stack.
  node "$CLI" configure --region "$AWS_REGION" --stack-name "$STACK"
  if $set_token; then
    echo "Storing the GitHub PAT as the default token of stack $STACK (replaces any existing one)."
    node "$CLI" github set-token --region "$AWS_REGION" --stack-name "$STACK"
  fi
  node "$CLI" repo onboard "$repo" --region "$AWS_REGION" --stack-name "$STACK"
  echo
  echo "Next (once per user): node $CLI admin invite-user <email> --region $AWS_REGION --stack-name $STACK"
  echo "then: node $CLI login --username <email>   (temporary password: ~/.bgagent/invites/<email>.txt)"
}

cmd=${1:-}; [[ $# -gt 0 ]] && shift
case $cmd in
  push) [[ $# -ge 1 ]] || usage; check_repo "$1"; push "$@" ;;
  onboard) [[ $# -ge 1 ]] || usage; check_repo "$1"; onboard "$@" ;;
  *) usage ;;
esac
