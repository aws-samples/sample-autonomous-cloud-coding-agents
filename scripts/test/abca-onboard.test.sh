#!/usr/bin/env bash
# shellcheck disable=SC2034  # the variables set here are read by the sourced script's functions
# Tests for the pure pieces of scripts/abca-onboard.sh: sourcing it defines the functions without
# running anything. Run with `mise run test:onboard` (or `bash scripts/test/abca-onboard.test.sh`).
# Needs only bash 3.2+, node and git; never touches AWS (aws calls are replaced by stubs).
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../abca-onboard.sh"
ROOT="$(cd "$HERE/../.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/abca-onboard-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
export HOME="$TMP/home"; mkdir -p "$HOME"

PASS=0; FAILS=0
pass() { PASS=$((PASS + 1)); }
failt() { FAILS=$((FAILS + 1)); printf 'FAIL: %s\n' "$*" >&2; }
expect_eq() { [ "$2" = "$3" ] && pass || failt "$1: expected '$3', got '$2'"; }
expect_ok() { if "${@:2}"; then pass; else failt "$1"; fi; }
expect_fail() { if "${@:2}"; then failt "$1"; else pass; fi; }

# shellcheck source=../abca-onboard.sh
source "$SCRIPT"
set +e  # the script turns on -e; the tests check exit codes themselves

# --- production guard ---
for name in prod prd production acme-production productionadmin awsreservedsso_prodadmin_abc acmeprod teamprod proddeployrole product-prod preprod nonprod-and-prod canon-prod shannon-prod vernon-prd anon-prod lebanon-production acmenonprod nonprod-prod nonprodprod; do
  expect_ok "looks_like_prod '$name'" looks_like_prod "$name"
done
# Substring match on purpose (errs towards stopping): "reproducer" is blocked too.
for name in productengineer product-team "admin/dev-user abca-111122223333" sandbox-dev nonprod non-prod nonprd acme-nonprod-sandbox nonproduction nonprodadmin awsreservedsso_nonprodadmin_abc nonprod2 nonproddeveloper; do
  expect_fail "looks_like_prod '$name' should be allowed" looks_like_prod "$name"
done
expect_eq "the stop message names the matched word" "$(looks_like_prod_words 'acme-prod nonprod sandbox' | tr '\n' ' ')" "prod "
# The role session name (often a login) is not matched; the role name is.
expect_eq "session name dropped" "$(guard_caller 'arn:aws:sts::111122223333:assumed-role/Dev/sprodan@example.com')" \
  'arn:aws:sts::111122223333:assumed-role/Dev'
expect_eq "IAM user kept" "$(guard_caller 'arn:aws:iam::111122223333:user/ci')" 'arn:aws:iam::111122223333:user/ci'
expect_ok "a prod role still stops" looks_like_prod "$(guard_caller 'arn:aws:sts::111122223333:assumed-role/ProdAdmin/me' | tr '[:upper:]' '[:lower:]')"

# --- stack name: only names the least-privilege bootstrap allows ---
out="$(bash "$SCRIPT" --stack-name my-stack --no-aws 2>&1)"; code=$?
expect_eq "bad --stack-name exits 1" "$code" 1
case "$out" in *"must be 'backgroundagent-dev'"*) pass ;; *) failt "bad --stack-name message: $out" ;; esac
out="$(bash "$SCRIPT" --stack-name 'bad_name' --teardown 2>&1)"; code=$?
expect_eq "invalid CloudFormation name exits 1" "$code" 1
expect_eq "deploy: default name" "$(stack_name_problem backgroundagent-dev 0)" ""
expect_eq "deploy: prefixed name" "$(stack_name_problem backgroundagent-dev-pr988 0)" ""
case "$(stack_name_problem old-name 0)" in *"must be 'backgroundagent-dev'"*) pass ;; *) failt "deploy rejects names outside the bootstrap scope" ;; esac
expect_eq "teardown: an older script's name is still removable" "$(stack_name_problem old-name 1)" ""
case "$(stack_name_problem bad_name 1)" in *"not a valid CloudFormation stack name"*) pass ;; *) failt "teardown still checks the CloudFormation pattern" ;; esac
out="$(bash "$SCRIPT" --bogus 2>&1)"; code=$?
expect_eq "unknown option exits 1" "$code" 1
out="$(bash "$SCRIPT" --profile 2>&1)"; code=$?
expect_eq "option without its value exits 1" "$code" 1
case "$out" in *"--profile needs a value"*) pass ;; *) failt "option without its value: $out" ;; esac
out="$(bash "$SCRIPT" --email --dry-run 2>&1)"; code=$?
expect_eq "another option as the value exits 1" "$code" 1
case "$out" in *"--email needs a value, got the option '--dry-run'"*) pass ;; *) failt "another option as the value: $out" ;; esac
out="$(bash "$SCRIPT" --help)"; code=$?
expect_eq "--help exits 0" "$code" 0
case "$out" in *"--teardown"*"Requires the macOS default bash"*) pass ;; *) failt "--help prints the whole header" ;; esac

# --- set_blueprint_repo keeps the file's formatting ---
f="$TMP/cdk.json"
printf '{\n    "app": "x",\n    "context": {\n        "blueprintRepo": "old/repo",\n        "k": 1\n    }\n}\n' >"$f"; cp "$f" "$f.orig"
set_blueprint_repo "$f" me/game
expect_eq "existing key: one line changes" "$(diff "$f.orig" "$f" | grep -c '^[<>]')" 2
expect_eq "existing key: value" "$(node -e 'process.stdout.write(require(process.argv[1]).context.blueprintRepo)' "$f")" me/game
printf '{ "context": {} }\n' >"$f"; set_blueprint_repo "$f" me/game
expect_eq "empty context" "$(node -e 'process.stdout.write(require(process.argv[1]).context.blueprintRepo)' "$f")" me/game
printf '{ "app": "x" }\n' >"$f"; set_blueprint_repo "$f" me/game
expect_eq "no context" "$(node -e 'process.stdout.write(require(process.argv[1]).context.blueprintRepo)' "$f")" me/game
cp "$ROOT/cdk/cdk.json" "$f"; set_blueprint_repo "$f" me/game
expect_eq "real cdk.json: one line added or changed" "$(diff "$ROOT/cdk/cdk.json" "$f" | grep -c '^>')" 1

# --- settings round trip, private file ---
PROFILE=p1 REGION=us-west-2 TARGET_REPO=me/game EMAIL=a@b.c LOCAL_DEV=1
SAVED_DEPLOY_DIR=/x SAVED_ACCOUNT_ID=111122223333 SAVED_TARGET=111122223333/us-west-2/backgroundagent-dev
DRY_RUN=0 save_settings
# ls, not stat: BSD and GNU stat take different flags (and GNU `stat -f` means something else).
expect_eq "settings file is 600" "$(ls -ld "$SETTINGS_FILE" | cut -c1-10)" "-rw-------"
SAVED_PROFILE="" SAVED_REGION="" SAVED_TARGET="" TARGET_REPO="" EMAIL="" LOCAL_DEV=""
load_settings
expect_eq "PROFILE" "$SAVED_PROFILE" p1
expect_eq "REGION" "$SAVED_REGION" us-west-2
expect_eq "TARGET_REPO" "$TARGET_REPO" me/game
expect_eq "EMAIL" "$EMAIL" a@b.c
expect_eq "LAST_TARGET" "$SAVED_TARGET" 111122223333/us-west-2/backgroundagent-dev
expect_eq "state dir is 700" "$(ls -ld "$STATE_DIR" | cut -c1-10)" "drwx------"

# --- same target: account, Region and stack all count ---
ACCOUNT_ID=111122223333 REGION=us-west-2 STACK_NAME=backgroundagent-dev
expect_ok "same target" same_target_as_last_deploy
REGION=us-east-1; expect_fail "another Region is not the same target" same_target_as_last_deploy
REGION=us-west-2; STACK_NAME=backgroundagent-dev-2; expect_fail "another stack is not the same target" same_target_as_last_deploy
STACK_NAME=backgroundagent-dev

# --- lock: a second run stops; a stale or reused pid is taken over ---
lock_test() {  # lock_test NAME → a dir with a child script that runs take_lock in a child named like the script, so lock_holder_alive recognises it
  local dir="$TMP/lock-$1"; mkdir -p "$dir"
  # The hold time comes from the environment: arguments would reach the sourced script's parser.
  printf 'source %q\nset +e\nLOCK_FILE=%q\ntake_lock || exit 1\necho took\nsleep "${HOLD:-0}"\n' "$SCRIPT" "$dir/lock" >"$dir/abca-onboard-child.sh"
  printf '%s' "$dir"
}
d="$(lock_test a)"
HOLD=2 bash "$d/abca-onboard-child.sh" >/dev/null & holder=$!
sleep 0.5
out="$(bash "$d/abca-onboard-child.sh" 2>&1)"
case "$out" in *"another run of this script is in progress"*) pass ;; *) failt "second run should stop: $out" ;; esac
wait "$holder"
expect_fail "lock removed on exit" test -L "$d/lock"
ln -s 999999 "$d/lock"
expect_eq "stale lock taken over" "$(bash "$d/abca-onboard-child.sh" 2>&1)" took
# Telling another program from this script needs ps; without it (slim containers) any live pid holds the lock.
if ps -p "$$" >/dev/null 2>&1; then
  sleep 30 & other=$!; ln -s "$other" "$d/lock"
  expect_eq "pid reused by another program: taken over" "$(bash "$d/abca-onboard-child.sh" 2>&1)" took
  kill "$other" 2>/dev/null; wait "$other" 2>/dev/null
fi

# --- stack_status: only "does not exist" means NONE ---
aws() { printf '%s' "$AWS_STUB_OUT"; [ "$AWS_STUB_RC" = 0 ]; }
AWS_STUB_OUT=CREATE_COMPLETE AWS_STUB_RC=0; expect_eq "status" "$(stack_status)" CREATE_COMPLETE
AWS_STUB_OUT="An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id x does not exist" AWS_STUB_RC=255
expect_eq "missing stack" "$(stack_status)" NONE
AWS_STUB_OUT="An error occurred (ExpiredToken) when calling the DescribeStacks operation: expired" AWS_STUB_RC=255
expect_eq "expired session is UNKNOWN" "$(stack_status 2>/dev/null)" UNKNOWN
expect_fail "known_stack_status stops on UNKNOWN" eval '(known_stack_status >/dev/null 2>&1)'

# --- user_status: UserNotFound is NONE, other errors fail ---
stack_output() { printf 'us-west-2_pool'; }
AWS_STUB_OUT=CONFIRMED AWS_STUB_RC=0; expect_eq "user status" "$(user_status a@b.c)" CONFIRMED
AWS_STUB_OUT="An error occurred (UserNotFoundException) when calling the AdminGetUser operation: User does not exist." AWS_STUB_RC=254
expect_eq "no user" "$(user_status a@b.c)" NONE
AWS_STUB_OUT="An error occurred (AccessDeniedException) when calling the AdminGetUser operation: denied" AWS_STUB_RC=254
expect_fail "access denied is not 'no user'" eval '(user_status a@b.c >/dev/null 2>&1)'
unset -f aws stack_output

# --- code fingerprint: the deployment profile doesn't count; unreadable untracked entries don't stop it ---
repo="$TMP/fp-repo"; mkdir -p "$repo"
( cd "$repo" && git init -q && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init )
fp0="$(cd "$repo" && code_fingerprint)"
printf '{}' >"$repo/abca.deployment.json"; printf '{}' >"$repo/abca.deployment.backgroundagent-dev-x.json"
expect_eq "deployment profiles are not part of the fingerprint" "$(cd "$repo" && code_fingerprint)" "$fp0"
expect_fail "deployment profiles don't block a pull" has_local_changes "$repo"
printf 'x' >"$repo/other-change"; expect_ok "another untracked file blocks a pull" has_local_changes "$repo"; rm -f "$repo/other-change"
ln -s "$repo/missing" "$repo/dangling"
# In a fresh shell with -e and pipefail as the script runs: an `if` or `[ -n "$(…)" ]` would hide the failure.
# `set --` first: arguments would reach the sourced script's parser.
out="$(bash -c 'f="$1" d="$2"; set --; source "$f"; set -eo pipefail; cd "$d"; fp="$(code_fingerprint)"; echo "ok:$fp"' _ "$SCRIPT" "$repo" 2>&1)"
case "$out" in ok:?*) pass ;; *) failt "a dangling symlink stops the fingerprint: $out" ;; esac
printf 'x' >"$repo/new-file"
expect_fail "an untracked file changes the fingerprint" test "$(cd "$repo" && code_fingerprint)" = "$fp0"
# The blueprintRepo edit to cdk/cdk.json (made after install) doesn't redo the install, but does count for build/deploy.
mkdir -p "$repo/cdk"; printf '{ "context": {} }\n' >"$repo/cdk/cdk.json"
( cd "$repo" && git add -A && git -c user.email=t@t -c user.name=t commit -q -m cdk )
fpi="$(cd "$repo" && code_fingerprint install)"; fpb="$(cd "$repo" && code_fingerprint build)"
set_blueprint_repo "$repo/cdk/cdk.json" me/game
expect_eq "cdk.json edit: install fingerprint unchanged" "$(cd "$repo" && code_fingerprint install)" "$fpi"
expect_fail "cdk.json edit: build fingerprint changes" test "$(cd "$repo" && code_fingerprint build)" = "$fpb"

# --- --yes takes the safe default for confirm_no ---
AUTO_YES=1; expect_fail "confirm_no under --yes is no" eval 'confirm_no "Install x?" >/dev/null </dev/null'; AUTO_YES=0

# --- fail closed when the stack can't be read ---
stack_output() { [ "${STUB_OUT_RC:-0}" = 0 ] || return 1; printf '%s' "${STUB_OUT:-}"; }
STUB_OUT_RC=1
out="$( (confirm_warning() { return 0; }; verify_api_gate) 2>&1)"
case "$out" in *"could not read the stack's ApiUrl"*) pass ;; *) failt "API check stops when ApiUrl can't be read: $out" ;; esac
STUB_OUT_RC=0
# --- teardown: names outside the bootstrap scope need ABCA's outputs ---
STACK_NAME=old-name
STUB_OUT=""; expect_fail "a stack without ABCA outputs is not deleted" eval 'not_abca_stack_problem CREATE_COMPLETE >/dev/null'
STUB_OUT="x"; expect_ok "a stack with ABCA outputs can be deleted" eval 'not_abca_stack_problem CREATE_COMPLETE >/dev/null'
STUB_OUT=""; expect_ok "a failed first create (no outputs) can be deleted" eval 'not_abca_stack_problem ROLLBACK_COMPLETE >/dev/null'
STUB_OUT_RC=1; out="$(not_abca_stack_problem UPDATE_COMPLETE)"; rc=$?; STUB_OUT_RC=0
case "$rc:$out" in 1:*"could not read the outputs"*) pass ;; *) failt "unreadable outputs stop the teardown: $rc $out" ;; esac
for st in UPDATE_ROLLBACK_FAILED IMPORT_ROLLBACK_FAILED DELETE_FAILED; do
  STUB_OUT=""; expect_fail "$st without ABCA outputs is not deleted" eval "not_abca_stack_problem $st >/dev/null"
done
STACK_NAME=backgroundagent-dev-x; expect_ok "names in the bootstrap scope skip the check" eval 'not_abca_stack_problem CREATE_COMPLETE >/dev/null'
STACK_NAME=backgroundagent-dev
# --- token check: an AWS error is "can't tell" (2), not "no token" (1) ---
STUB_OUT=arn:secret
aws() { printf 'An error occurred (AccessDeniedException)'; return 255; }
github_token_stored >/dev/null 2>&1; expect_eq "Secrets Manager error is can't-tell" "$?" 2
aws() { printf 'None'; }; github_token_stored >/dev/null 2>&1; expect_eq "a non-numeric version count is can't-tell" "$?" 2
STUB_OUT_RC=1; github_token_stored >/dev/null 2>&1; expect_eq "unreadable ARN is can't-tell" "$?" 2; STUB_OUT_RC=0
unset -f aws stack_output; unset STUB_OUT STUB_OUT_RC

# --- the Bedrock check reads the checkout's default model IDs (exported or not) ---
main_model="$(cd "$ROOT" && model_constant PLATFORM_DEFAULT_MODEL_ID)"; aux_model="$(cd "$ROOT" && model_constant DEFAULT_HAIKU_MODEL_ID)"
case "$main_model" in anthropic.*) pass ;; *) failt "PLATFORM_DEFAULT_MODEL_ID not read: '$main_model'" ;; esac
case "$aux_model" in anthropic.*) pass ;; *) failt "DEFAULT_HAIKU_MODEL_ID not read: '$aux_model'" ;; esac

# --- bgagent setup arguments: never --yes or --accept-data-loss; console context only with the console ---
DIR=/x/abca REGION=us-west-2 STACK_NAME=backgroundagent-dev-t AUTO_YES=1
CONSOLE=1 LOCAL_DEV=0; setup_args
expect_eq "setup args with the console" "${SETUP_ARGS[*]}" \
  "setup --repo-root /x/abca --region us-west-2 --stack-name backgroundagent-dev-t --context operatorConsole=true"
CONSOLE=1 LOCAL_DEV=1; setup_args
expect_eq "setup args with local dev sign-in" "${SETUP_ARGS[*]}" \
  "setup --repo-root /x/abca --region us-west-2 --stack-name backgroundagent-dev-t --context operatorConsole=true --context operatorConsoleDevOrigins=http://localhost:5173"
CONSOLE=0 LOCAL_DEV=1; setup_args
expect_eq "setup args without the console" "${SETUP_ARGS[*]}" \
  "setup --repo-root /x/abca --region us-west-2 --stack-name backgroundagent-dev-t"
case " ${SETUP_ARGS[*]} " in *" --yes "*|*"--accept-data-loss"*) failt "--yes must never reach bgagent setup" ;; *) pass ;; esac
AUTO_YES=0

printf '%d passed, %d failed\n' "$PASS" "$FAILS"
[ "$FAILS" = 0 ]
