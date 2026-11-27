"""Paths a Bash command writes, for the policy engine's file rules.

Every Cedar file rule (``write_file`` with ``context.file_path``: ``.env`` and
credentials files, ``.git`` internals) used to see only the Write and Edit
tools. A shell command that wrote the same file (a redirect, ``tee``, ``cp``)
was evaluated as ``execute_bash`` alone, so no file rule applied to it.
``bash_written_paths`` lists the paths a command writes so the engine can put
each one through the same file rules.

This is a heuristic over the command text, not a sandbox:

- Covered: redirects (``>``, ``>>``, ``>|``, ``&>``, ``N>``), ``tee``, the
  destination of ``cp`` / ``mv`` / ``install`` / ``ln`` (``-t DIR`` too),
  ``dd of=``, in-place ``sed -i`` / ``perl -i``, ``truncate`` and ``touch``;
  commands joined with ``;``, ``&&``, ``||``, ``|``, ``&``, newlines or
  parentheses; quoted paths; ``sudo`` / ``env`` / ``command`` / ``nohup`` /
  ``time`` prefixes and leading ``VAR=value`` assignments; ``bash -c`` /
  ``sh -c`` scripts and heredocs a shell reads; ``cd DIR`` before a relative
  path; ``..`` segments; ``#`` comments and lines continued with a backslash.
  Any other heredoc body is input, not commands.
- Not covered: a target built at run time (``> "$F"``, ``$(...)``, backticks)
  is not guessed at, and neither are writes by other programs (an editor, a
  script, ``git``, a package manager). Unbalanced quotes yield no paths: bash
  would refuse to run the command anyway.
"""

from __future__ import annotations

import os
import re
import shlex

_SEPARATORS = frozenset({";", "&&", "||", "|", "&", "|&", "(", ")", ";;"})
_WRITE_REDIRECTS = frozenset({">", ">>", ">|", "&>", "&>>"})
_PREFIX_COMMANDS = frozenset({"sudo", "env", "command", "nohup", "time", "exec", "builtin"})
# Options of the prefix commands that take a value (the next token is not the command).
_PREFIX_VALUE_OPTIONS = {
    "sudo": frozenset(
        {"-u", "--user", "-g", "--group", "-C", "-D", "--chdir", "-h", "--host", "-p"}
        | {"--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T"}
    ),
    "env": frozenset({"-u", "--unset", "-C", "--chdir", "-S", "--split-string"}),
    "time": frozenset({"-f", "--format", "-o", "--output"}),
    "exec": frozenset({"-a"}),
}
_SHELLS = frozenset({"bash", "sh", "zsh", "dash"})
_COPY_COMMANDS = frozenset({"cp", "mv", "install", "ln"})
# Options of these commands that take a value (the next token is not a path).
_VALUE_OPTIONS = {
    "sed": frozenset({"-e", "--expression", "-f", "--file", "-l", "--line-length"}),
    "perl": frozenset({"-e", "-E", "-I", "-M", "-m"}),
    "truncate": frozenset({"-s", "--size", "-r", "--reference"}),
    "touch": frozenset({"-d", "--date", "-t", "-r", "--reference"}),
    "cp": frozenset({"-t", "--target-directory", "-S", "--suffix"}),
    "mv": frozenset({"-t", "--target-directory", "-S", "--suffix"}),
    "install": frozenset(
        {
            "-t",
            "--target-directory",
            "-m",
            "--mode",
            "-o",
            "--owner",
            "-g",
            "--group",
            "-S",
            "--suffix",
        }
    ),
    "ln": frozenset({"-t", "--target-directory", "-S", "--suffix"}),
    "tee": frozenset(),
}
_MAX_SHELL_DEPTH = 3
# A copy needs a source and a destination; `cd` takes one directory.
_COPY_MIN_OPERANDS = 2
_CD_ARGV_LEN = 2


def _dynamic(token: str) -> bool:
    """A token whose value is only known when the shell runs it."""
    return "$" in token or "`" in token


_ROUGH_SPLIT = re.compile(r"[\s;&|()<>]+")
_HEREDOC = re.compile(r"(?<!<)<<(-?)\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2")


def _split_heredocs(command: str) -> tuple[str, list[str]]:
    """The command without its heredoc bodies, and the bodies a shell reads as a script.

    A body is the command's input, not commands. A body without its closing line is
    kept as commands.
    """
    lines = command.split("\n")
    kept: list[str] = []
    scripts: list[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        kept.append(line)
        i += 1
        for match in _HEREDOC.finditer(line):
            dash, _, delimiter = match.groups()
            end = next(
                (
                    j
                    for j in range(i, len(lines))
                    if (lines[j].lstrip("\t") if dash else lines[j]) == delimiter
                ),
                None,
            )
            if end is None:
                break
            reader = _strip_prefixes(re.split(r"[;&|()]", line[: match.start()])[-1].split())
            if reader and os.path.basename(reader[0]) in _SHELLS:
                scripts.append("\n".join(lines[i:end]))
            i = end + 1
    return "\n".join(kept), scripts


# A backslash at the end of a line continues the same command on the next line.
LINE_CONTINUATION_RE = re.compile(r"\\[ \t]*\r?\n[ \t]*")
# Characters after which a `#` starts a word, and so a comment.
_WORD_BREAKS = frozenset(" \t\n;&|()<>")


def _unquoted_lines_joined(command: str) -> str:
    """The command without its comments, its unquoted line breaks read as ``;``.

    A ``#`` starts a comment only at the start of a word and outside quotes, so
    ``${REF#refs/heads/}``, ``$#`` and ``"#x"`` stay. A line break inside quotes
    is part of the quoted word.
    """
    out: list[str] = []
    quote = ""
    i = 0
    while i < len(command):
        ch = command[i]
        if quote == "'":
            quote = "" if ch == "'" else quote
        elif ch == "\\":
            out.append(command[i : i + 2])
            i += 2
            continue
        elif quote == '"':
            quote = "" if ch == '"' else quote
        elif ch in "'\"":
            quote = ch
        elif ch == "#" and (not out or (out[-1][-1] in _WORD_BREAKS and out[-1][0] != "\\")):
            end = command.find("\n", i)
            i = len(command) if end < 0 else end
            continue
        elif ch == "\n":
            ch = " ; "
        out.append(ch)
        i += 1
    return "".join(out)


def _tokens(command: str) -> tuple[list[str], bool]:
    """The command's tokens, and whether shlex read them exactly.

    Bash accepts commands shlex rejects (ANSI-C quoting such as ``$'it\\'s'``).
    Such a command must not read as writing nothing, so its rough words come back
    unparsed and the caller treats every one as a possible target.
    """
    lexer = shlex.shlex(_unquoted_lines_joined(command), posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    try:
        return list(lexer), True
    except ValueError:
        words = (w.strip("'\"$") for w in _ROUGH_SPLIT.split(command))
        return [w for w in words if w], False


def _segments(tokens: list[str]) -> list[tuple[list[str], list[str]]]:
    """Split into simple commands: each command's words and its redirect targets."""
    segments: list[tuple[list[str], list[str]]] = [([], [])]
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        words, redirects = segments[-1]
        if tok in _SEPARATORS:
            segments.append(([], []))
        elif tok in _WRITE_REDIRECTS or tok in ("<", ">&") or tok.endswith(">&"):
            target = tokens[i + 1] if i + 1 < len(tokens) else ""
            # `2>/dev/null`: the fd number lexes as an argument of its own.
            if words and words[-1].isdigit():
                words.pop()
            if tok in _WRITE_REDIRECTS and target and target not in _SEPARATORS:
                redirects.append(target)
            i += 1  # the target (or the fd of `2>&1`) is consumed
        else:
            words.append(tok)
        i += 1
    return [seg for seg in segments if seg[0] or seg[1]]


def _strip_prefixes(argv: list[str]) -> list[str]:
    while argv and (
        "=" in argv[0] and not argv[0].startswith("-") and argv[0].split("=", 1)[0].isidentifier()
    ):
        argv = argv[1:]
    while argv and os.path.basename(argv[0]) in _PREFIX_COMMANDS:
        takes_value = _PREFIX_VALUE_OPTIONS.get(os.path.basename(argv[0]), frozenset())
        argv = argv[1:]
        while argv and argv[0].startswith("-"):
            argv = argv[2:] if argv[0] in takes_value else argv[1:]
        while argv and "=" in argv[0] and argv[0].split("=", 1)[0].isidentifier():
            argv = argv[1:]
    return argv


def _operands(name: str, args: list[str]) -> tuple[list[str], dict[str, str]]:
    """Non-option arguments, and the values of options that take one."""
    takes_value = _VALUE_OPTIONS.get(name, frozenset())
    operands: list[str] = []
    values: dict[str, str] = {}
    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--":
            operands.extend(args[i + 1 :])
            break
        if arg.startswith("--") and "=" in arg:
            key, value = arg.split("=", 1)
            values[key] = value
        elif arg in takes_value:
            values[arg] = args[i + 1] if i + 1 < len(args) else ""
            i += 1
        elif not arg.startswith("-") or arg == "-":
            operands.append(arg)
        i += 1
    return operands, values


def _copy_targets(name: str, args: list[str]) -> list[str]:
    operands, values = _operands(name, args)
    target_dir = values.get("-t") or values.get("--target-directory")
    if target_dir:
        return [target_dir, *(os.path.join(target_dir, os.path.basename(s)) for s in operands)]
    if len(operands) < _COPY_MIN_OPERANDS:
        return []
    # The destination may be an existing directory, which the copy writes into.
    *sources, dest = operands
    return [dest, *(os.path.join(dest, os.path.basename(s)) for s in sources)]


def _in_place_targets(name: str, args: list[str]) -> list[str]:
    in_place = any(
        a == "--in-place"
        or a.startswith("--in-place=")
        or (a.startswith("-") and not a.startswith("--") and "i" in a[1:])
        for a in args
    )
    if not in_place:
        return []
    operands, values = _operands(name, args)
    has_script_option = any(k in values for k in ("-e", "--expression", "-f", "--file", "-E"))
    return operands if has_script_option else operands[1:]


def _command_targets(argv: list[str], depth: int) -> list[str]:
    name = os.path.basename(argv[0])
    args = argv[1:]
    if name in _SHELLS and "-c" in args:
        idx = args.index("-c")
        script = args[idx + 1] if idx + 1 < len(args) else ""
        return _written(script, depth + 1) if depth < _MAX_SHELL_DEPTH else []
    if name == "tee":
        return _operands(name, args)[0]
    if name in _COPY_COMMANDS:
        return _copy_targets(name, args)
    if name == "dd":
        return [a.split("=", 1)[1] for a in args if a.startswith("of=")]
    if name in ("sed", "perl"):
        return _in_place_targets(name, args)
    if name in ("truncate", "touch"):
        return _operands(name, args)[0]
    return []


def _written(command: str, depth: int) -> list[str]:
    command, scripts = _split_heredocs(LINE_CONTINUATION_RE.sub(" ", command))
    found = [p for script in scripts for p in _written(script, depth + 1)]
    tokens, exact = _tokens(command)
    if not exact:
        return found + tokens
    cwd = ""
    for raw, redirects in _segments(tokens):
        argv = _strip_prefixes(raw)
        if argv and argv[0] == "cd" and len(argv) == _CD_ARGV_LEN and not _dynamic(argv[1]):
            cwd = argv[1] if argv[1].startswith("/") else os.path.join(cwd, argv[1])
            continue
        targets = (_command_targets(argv, depth) if argv else []) + redirects
        found.extend(os.path.join(cwd, t) if cwd and not t.startswith("/") else t for t in targets)
    return found


def bash_written_paths(command: str) -> list[str]:
    """Paths ``command`` writes, normalized (``a/../.git/x`` -> ``.git/x``), in order, deduplicated.

    Paths built at run time (``$VAR``, ``$(...)``, backticks) are left out.
    """
    out: list[str] = []
    for path in _written(command, 0):
        if not path or _dynamic(path) or path in ("/dev/null", "-"):
            continue
        norm = os.path.normpath(path)
        if path.endswith("/") and not norm.endswith("/"):
            norm += "/"
        if norm not in out:
            out.append(norm)
    return out
