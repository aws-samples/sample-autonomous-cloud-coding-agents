"""File rules also apply to the paths a Bash command writes (bash_writes.py).

Found in live testing: a Bash redirect wrote a ``.env`` file with no approval,
because every file rule saw only the Write and Edit tools.
"""

import shlex

import pytest

from bash_writes import bash_only_looks, bash_written_paths
from policy import Outcome, PolicyEngine


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("printf 'A=1\\n' > config/site.env", ["config/site.env"]),
        ("echo x >> .env.local", [".env.local"]),
        ("cmd &> logs/run.env", ["logs/run.env"]),
        ("tee -a creds/credentials.json", ["creds/credentials.json"]),
        ("cp x .git/hooks/pre-commit", [".git/hooks/pre-commit", ".git/hooks/pre-commit/x"]),
        ("cp a.env b.env backup/", ["backup/", "backup/a.env", "backup/b.env"]),
        ("mv -t .git/hooks x", [".git/hooks", ".git/hooks/x"]),
        ("dd if=/dev/zero of=db.env bs=1 count=1", ["db.env"]),
        ("sed -i 's/a/b/' app.env", ["app.env"]),
        ("perl -pi -e 's/a/b/' y.env", ["y.env"]),
        ("truncate -s 0 old.env", ["old.env"]),
        ("echo hi > 'my dir/a b.env'", ["my dir/a b.env"]),
        ("ls; npm test && echo done > out/.env", ["out/.env"]),
        ("cd .git && echo x > config", [".git/config"]),
        ("echo x > a/../.git/HEAD", [".git/HEAD"]),
        ("bash -c 'echo x > .env'", [".env"]),
        ("FOO=1 sudo tee .env", [".env"]),
        ("sudo -u app tee .env", [".env"]),
        ("env -u HOME tee .env", [".env"]),
        ("time -p tee .env", [".env"]),
        ("cp -r hooks .git", [".git", ".git/hooks"]),
    ],
)
def test_paths_a_command_writes(command, expected):
    assert bash_written_paths(command) == expected


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("# create the env file\ncp .env.example .env", [".env", ".env/.env.example"]),
        ("cp a .env # keep a copy\necho x > b.env", [".env", ".env/a", "b.env"]),
        ('echo "#not a comment" > .env', [".env"]),
        ("echo ${GITHUB_REF#refs/heads/} > ref.env", ["ref.env"]),
        ("echo $# > count.env", ["count.env"]),
        ("echo a#b > hash.env", ["hash.env"]),
        ("cp config/.env.example \\\n   config/.env", ["config/.env", "config/.env/.env.example"]),
        ('git commit -m "first line\n\nsecond line" && echo x > .env', [".env"]),
    ],
)
def test_comments_and_continued_lines(command, expected):
    assert bash_written_paths(command) == expected


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("if [ ! -f .env ]; then cp .env.example .env; fi", [".env", ".env/.env.example"]),
        ("if true; then :; else tee .env; fi", [".env"]),
        (
            "for h in pre-commit; do cp hooks/$h .git/hooks/pre-commit; done",
            [".git/hooks/pre-commit"],
        ),
        ("while false; do tee .env; done", [".env"]),
        ("{ tee .env; }", [".env"]),
        ("! tee .env", [".env"]),
        ("(cd sub && make); cp a .env", [".env", ".env/a"]),
        ("(cd sub; make)&& tee .env", [".env"]),
        ("timeout 30 cp /tmp/a .env", [".env", ".env/a"]),
        ("timeout -s KILL -k 5 30s tee .env", [".env"]),
        ("bash -lc 'echo A=1 > .env'", [".env"]),
        ("sh -ec 'tee .env'", [".env"]),
        ("bash -o pipefail -c 'tee .env'", [".env"]),
        ("cd -- .git && echo x > config", [".git/config"]),
        ("cd -P .git && echo x > config", [".git/config"]),
        ("pushd .git && echo x > config", [".git/config"]),
        ("pushd .git >/dev/null && popd && echo x > config", ["config"]),
    ],
)
def test_commands_that_do_not_come_first(command, expected):
    assert bash_written_paths(command) == expected


@pytest.mark.parametrize(
    "command",
    [
        "cat .env",
        "grep KEY .env",
        "npm test 2>&1 | tail -5",
        "cmd 2>/dev/null",
        'git commit -m "write x > y.env"',
        'echo x > "$F"',
        "echo x > $(mktemp)",
    ],
)
def test_reads_quoted_text_and_runtime_targets_write_nothing_known(command):
    assert bash_written_paths(command) == []


@pytest.fixture(scope="module")
def engine():
    return PolicyEngine(task_type="new_task", repo="o/r")


def _bash(engine, command):
    return engine.evaluate_tool_use("Bash", {"command": command})


def test_a_redirect_to_an_env_file_needs_approval_like_the_write_tool(engine):
    via_shell = _bash(engine, "mkdir -p config && printf 'A=1' > config/site.env")
    via_tool = engine.evaluate_tool_use("Write", {"file_path": "config/site.env", "content": "A=1"})
    assert via_shell.outcome == via_tool.outcome == Outcome.REQUIRE_APPROVAL
    assert via_shell.matching_rule_ids == via_tool.matching_rule_ids == ("write_env_files",)


@pytest.mark.parametrize(
    "command",
    ["cp hook.sh .git/hooks/pre-commit", "echo > .git/config", "echo $'x\\'y' > .git/config"],
)
def test_writing_git_internals_from_the_shell_is_a_hard_deny(engine, command):
    decision = _bash(engine, command)
    assert decision.outcome == Outcome.DENY
    assert "write_git_internals" in decision.reason


def test_a_command_shlex_cannot_split_treats_every_word_as_a_target():
    # Bash would run the lines before the one it cannot parse: such a command
    # must not read as writing nothing.
    assert bash_written_paths("echo 'unbalanced") == ["echo", "unbalanced"]


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("echo $'it\\'s' > .env", [".env"]),
        ("echo $'a\\nb' > $'dir/x.env'", ["dir/x.env"]),
        ("git commit -m $'docs: explain .git/hooks/pre-commit; don\\'t skip it'", []),
        ("echo \"$'x'\" > a.env", ["a.env"]),
    ],
)
def test_ansi_c_quoting_is_read_as_one_word(command, expected):
    assert bash_written_paths(command) == expected


def test_a_commit_message_in_ansi_c_quotes_is_not_a_write(engine):
    command = "git commit -m $'docs: explain .git/hooks/pre-commit; don\\'t skip it'"
    assert _bash(engine, command).outcome == Outcome.ALLOW


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("cat > README.md <<'END-OF-DOC'\ncp x .git/hooks/pre-commit\nEND-OF-DOC", ["README.md"]),
        ('cat > a.md <<"EOF-1"\ntee .env\nEOF-1\necho > b.env', ["a.md", "b.env"]),
        ("cat > a.md <<\\EOF\ntee .env\nEOF", ["a.md"]),
        ("cat > a.md <<-END.X\n\ttee .env\n\tEND.X", ["a.md"]),
    ],
)
def test_any_word_ends_a_heredoc(command, expected):
    assert bash_written_paths(command) == expected


def test_an_ansi_c_quoted_write_to_an_env_file_still_needs_approval(engine):
    decision = _bash(engine, "printf %s $'a\\'b' > .env")
    assert decision.outcome == Outcome.REQUIRE_APPROVAL
    assert decision.matching_rule_ids == ("write_env_files",)


def test_tee_into_a_credentials_file_needs_approval(engine):
    decision = _bash(engine, "echo '{}' | tee -a creds/credentials.json")
    assert decision.outcome == Outcome.REQUIRE_APPROVAL
    assert decision.matching_rule_ids == ("write_credentials",)


@pytest.mark.parametrize("command", ["cat .env", "grep foo src > out.txt", 'echo x > "$F"'])
def test_reads_and_ordinary_writes_stay_allowed(engine, command):
    assert _bash(engine, command).outcome == Outcome.ALLOW


@pytest.mark.parametrize(
    "command",
    [
        "cat > docs/hooks.md <<'EOF'\nThe hook goes to .git/hooks/pre-commit. Don't edit it.\nEOF",
        "cat > docs/setup.md <<EOF\ncp scripts/pre-commit .git/hooks/\nEOF",
        "git commit -m \"$(cat <<'EOF'\nfix: don't touch .git/config\nEOF\n)\"",
    ],
)
def test_a_heredoc_body_is_text_not_commands(engine, command):
    assert _bash(engine, command).outcome == Outcome.ALLOW


def test_a_heredoc_fed_to_a_shell_is_a_script(engine):
    decision = _bash(engine, "bash <<'EOF'\necho x > .git/config\nEOF\necho done > out.txt")
    assert decision.outcome == Outcome.DENY
    assert bash_written_paths("sudo sh -s <<EOF\necho x > .env\nEOF") == [".env"]
    assert bash_written_paths("cat > a.md <<EOF\nx\nEOF\necho > .env") == ["a.md", ".env"]


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("eval 'echo A=1 > .env'", [".env"]),
        # eval joins its arguments with spaces and runs the result.
        ("eval echo A=1 '>' .env", [".env"]),
        ("eval -- 'cp a .git/config'", [".git/config", ".git/config/a"]),
        ("if true; then eval 'tee .env'; fi", [".env"]),
        ("eval \"bash -c 'echo x > .env'\"", [".env"]),
        ("eval 'echo hi'", []),
    ],
)
def test_an_eval_script_is_read_like_bash_c(command, expected):
    assert bash_written_paths(command) == expected


def test_an_eval_write_to_an_env_file_needs_approval(engine):
    d = engine.evaluate_tool_use("Bash", {"command": "eval 'echo A=1 > .env'"})
    assert d.outcome == Outcome.REQUIRE_APPROVAL
    assert d.matching_rule_ids == ("write_env_files",)


def test_eval_nesting_stops_at_the_shell_depth_limit():
    # The same limit as bash -c: a script nested deeper than that is not read.
    deep = "echo x > .env"
    for _ in range(5):
        deep = f"eval {shlex.quote(deep)}"
    assert bash_written_paths(deep) == []


def test_a_command_rule_and_a_file_rule_both_count(engine):
    decision = _bash(engine, "git push --force origin feature > push.env")
    assert decision.outcome == Outcome.REQUIRE_APPROVAL
    assert decision.matching_rule_ids == ("force_push_any", "write_env_files")


@pytest.mark.parametrize(
    "command",
    [
        "git status --porcelain",
        "git status",
        "git diff --stat",
        "git diff HEAD -- README.md",
        "git log --oneline -5",
        "git show --stat HEAD",
        "git rev-parse --abbrev-ref HEAD",
        "ls -la docs",
        "pwd",
        "  git status --porcelain  ",
    ],
)
def test_a_plain_look_at_the_repository_only_looks(command):
    assert bash_only_looks(command)


@pytest.mark.parametrize(
    "command",
    [
        "",
        "git status && rm -rf build",
        "git status; touch x",
        "git status | tee out.txt",
        "git status > out.txt",
        "git diff --output=patch.diff",
        "git diff --output patch.diff",
        "git log --output=log.txt",
        "git -C other status",
        "git stash",
        "git checkout -- README.md",
        "git commit -m x",
        "git push",
        "git status $(touch x)",
        "git status `touch x`",
        "git status\ntouch x",
        "ls 'unbalanced",
        "cat README.md",
        "env git status",
        "bash -c 'git status'",
        "git",
    ],
)
def test_anything_else_does_not_only_look(command):
    assert not bash_only_looks(command)
