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
  ``time`` / ``timeout`` prefixes, leading ``VAR=value`` assignments and the
  words ``if`` / ``then`` / ``else`` / ``do`` / ``{`` / ``!``; ``bash -c`` /
  ``sh -lc`` scripts, ``eval`` arguments (joined with spaces) and heredocs a
  shell reads, nested up to three levels; ``cd DIR`` / ``pushd DIR``
  before a relative path, undone by ``popd`` and at the end of a subshell;
  ``..`` segments; ``#`` comments and lines continued with a backslash. Any
  other heredoc body is input, not commands.
- Not covered: a target built at run time (``> "$F"``, ``$(...)``, backticks)
  is not guessed at, and neither are writes by other programs: an editor, a
  script or an interpreter's inline code (``python -c``, ``node -e``),
  ``rsync``, a command run by ``xargs`` or ``find -exec``, ``git`` (``git
  config``, ``git checkout -- FILE``), a package manager. Nor is the directory
  a ``cd`` in an earlier Bash call, or inside an ``eval``, left the shell in.
  A command with unbalanced quotes is read as writing to each of its words.
"""

from __future__ import annotations

import os
import re
import shlex

_SEPARATORS = frozenset({";", "&&", "||", "|", "&", "|&", "(", ")", ";;"})
_WRITE_REDIRECTS = frozenset({">", ">>", ">|", "&>", "&>>"})
_PREFIX_COMMANDS = frozenset(
    {"sudo", "env", "command", "nohup", "time", "exec", "builtin", "timeout"}
)
# Words of the shell's grammar after which the next word is a command.
_RESERVED_WORDS = frozenset({"if", "then", "elif", "else", "while", "until", "do", "{", "}", "!"})
# Operators shlex can hand over joined (`);`, `)&&`), longest first.
_OPERATORS = (
    "&>>", "<<<", "&&", "||", "|&", ";;", ">>", ">|", "&>", ">&", "<<", "<&",
    ";", "&", "|", "(", ")", ">", "<",
)  # fmt: skip
_READ_REDIRECTS = frozenset({"<", "<<", "<<<", "<&", ">&"})
# Options of the prefix commands that take a value (the next token is not the command).
_PREFIX_VALUE_OPTIONS = {
    "sudo": frozenset(
        {"-u", "--user", "-g", "--group", "-C", "-D", "--chdir", "-h", "--host", "-p"}
        | {"--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T"}
    ),
    "env": frozenset({"-u", "--unset", "-C", "--chdir", "-S", "--split-string"}),
    "time": frozenset({"-f", "--format", "-o", "--output"}),
    "exec": frozenset({"-a"}),
    "timeout": frozenset({"-s", "--signal", "-k", "--kill-after"}),
}
# Shell options that take a value.
_SHELL_VALUE_OPTIONS = frozenset({"-o", "+o", "-O", "+O"})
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


def _dynamic(token: str) -> bool:
    """A token whose value is only known when the shell runs it."""
    return "$" in token or "`" in token


_ROUGH_SPLIT = re.compile(r"[\s;&|()<>]+")
# The end marker is any word; bash removes its quotes (`<<'END-OF-DOC'`, `<<\\EOF`).
_HEREDOC = re.compile(r"(?<!<)<<(?!<)(-?)[ \t]*([^\s;&|()<>]+)")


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
            dash, word = match.groups()
            delimiter = re.sub(r"[\"'\\\\]", "", word)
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


_ANSI_C_STRING = re.compile(r"\$'((?:[^'\\]|\\.)*)'", re.DOTALL)
_ANSI_C_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "'": "'", '"': '"', "\\": "\\", "?": "?"}


def _ansi_c_as_single_quoted(body: str) -> str:
    """``$'...'`` as the single-quoted word shlex reads (``$'it\\'s'`` is ``'it'\\''s'``)."""
    text = re.sub(r"\\(.)", lambda m: _ANSI_C_ESCAPES.get(m[1], m[0]), body, flags=re.DOTALL)
    return "'" + text.replace("'", "'\\''") + "'"


def _unquoted_lines_joined(command: str) -> str:
    """The command without its comments, its unquoted line breaks read as ``;``.

    A ``#`` starts a comment only at the start of a word and outside quotes, so
    ``${REF#refs/heads/}``, ``$#`` and ``"#x"`` stay. A line break inside quotes
    is part of the quoted word. ANSI-C quoting (``$'...'``), which shlex does not
    know, becomes plain single quotes.
    """
    out: list[str] = []
    quote = ""
    i = 0
    while i < len(command):
        ch = command[i]
        ansi_c = _ANSI_C_STRING.match(command, i) if not quote and ch == "$" else None
        if ansi_c:
            out.append(_ansi_c_as_single_quoted(ansi_c[1]))
            i = ansi_c.end()
            continue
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

    A command shlex rejects (unbalanced quotes) must not read as writing nothing:
    bash runs the lines before the one it cannot parse. Its rough words come back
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


def _split_operators(tokens: list[str]) -> list[str]:
    """Split a run of operators that shlex returned as one token (`);` is `)` and `;`)."""
    out: list[str] = []
    for tok in tokens:
        if tok in _OPERATORS or not tok or any(ch not in "();<>|&" for ch in tok):
            out.append(tok)
            continue
        while tok:
            op = next((o for o in _OPERATORS if tok.startswith(o)), tok)
            out.append(op)
            tok = tok[len(op) :]
    return out


def _segments(tokens: list[str]) -> list[tuple[list[str], list[str]]]:
    """Split into simple commands: each command's words and its redirect targets.

    A subshell's ``(`` and ``)`` come back as segments of their own, so the caller
    can undo a ``cd`` made inside it.
    """
    segments: list[tuple[list[str], list[str]]] = [([], [])]
    tokens = _split_operators(tokens)
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        words, redirects = segments[-1]
        if tok in ("(", ")"):
            segments.extend([([tok], []), ([], [])])
        elif tok in _SEPARATORS:
            segments.append(([], []))
        elif tok in _WRITE_REDIRECTS or tok in _READ_REDIRECTS or tok.endswith(">&"):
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


def _assignment(word: str) -> bool:
    return "=" in word and not word.startswith("-") and word.split("=", 1)[0].isidentifier()


def _strip_prefixes(argv: list[str]) -> list[str]:
    """The command itself: without grammar words, assignments and prefix commands."""
    while argv:
        name = os.path.basename(argv[0])
        if argv[0] in _RESERVED_WORDS or _assignment(argv[0]):
            argv = argv[1:]
        elif name in _PREFIX_COMMANDS:
            takes_value = _PREFIX_VALUE_OPTIONS.get(name, frozenset())
            argv = argv[1:]
            while argv and argv[0].startswith("-"):
                argv = argv[2:] if argv[0] in takes_value else argv[1:]
            if name == "timeout":
                argv = argv[1:]  # the duration
        else:
            return argv
    return argv


def _shell_script(args: list[str]) -> str | None:
    """The script of ``bash -c SCRIPT`` (``-c`` also inside ``-lc``, ``-ec``), else None."""
    has_c = False
    i = 0
    while i < len(args) and args[i][:1] in ("-", "+") and args[i] != "--":
        if args[i] in _SHELL_VALUE_OPTIONS:
            i += 1
        elif args[i][:1] == "-" and args[i][1:2] != "-" and "c" in args[i][1:]:
            has_c = True
        i += 1
    if not has_c:
        return None
    rest = args[i + 1 :] if i < len(args) and args[i] == "--" else args[i:]
    return rest[0] if rest else ""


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
    script = _shell_script(args) if name in _SHELLS else None
    if name == "eval":
        # eval joins its arguments with spaces and runs the result, as bash -c would.
        script = " ".join(args[1:] if args[:1] == ["--"] else args)
    if script is not None:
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


def _directory(args: list[str]) -> str | None:
    """The directory of ``cd [-L|-P|-e|-@|--] DIR``, or None when not known from the text."""
    while args and args[0].startswith("-") and args[0] != "-":
        if args[0] == "--":
            args = args[1:]
            break
        args = args[1:]
    if len(args) != 1 or _dynamic(args[0]) or args[0] == "-":
        return None
    return args[0]


def _written(command: str, depth: int) -> list[str]:
    command, scripts = _split_heredocs(LINE_CONTINUATION_RE.sub(" ", command))
    found = [p for script in scripts for p in _written(script, depth + 1)]
    tokens, exact = _tokens(command)
    if not exact:
        return found + tokens
    cwd = ""
    # The directories to go back to: on `)` of a subshell, and on `popd`.
    subshells: list[str] = []
    pushed: list[str] = []
    for raw, redirects in _segments(tokens):
        if raw in (["("], [")"]):
            if raw == ["("]:
                subshells.append(cwd)
            elif subshells:
                cwd = subshells.pop()
            continue
        argv = _strip_prefixes(raw)
        if argv and argv[0] in ("cd", "pushd"):
            target = _directory(argv[1:])
            if target is not None:
                if argv[0] == "pushd":
                    pushed.append(cwd)
                cwd = target if target.startswith("/") else os.path.join(cwd, target)
            continue
        if argv == ["popd"] and pushed:
            cwd = pushed.pop()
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


# What an agent runs to see the state of the repository. Short on purpose: a
# command that is not listed counts as acting.
_LOOK_GIT_SUBCOMMANDS = frozenset({"status", "diff", "log", "show", "rev-parse"})
_LOOK_COMMANDS = frozenset({"ls", "pwd"})
# A character that can join, redirect, substitute or continue a command.
_NOT_ONE_PLAIN_COMMAND = re.compile(r"[;&|<>()`$\\\n\r]")


def bash_only_looks(command: str) -> bool:
    """True when ``command`` is one plain call that only reads the repository's state.

    ``git status`` / ``diff`` / ``log`` / ``show`` / ``rev-parse`` without
    ``--output``, ``ls`` and ``pwd``, with nothing joined, redirected or
    substituted. Anything else is False, also when it happens to be harmless:
    the caller treats False as "the agent went on working".
    """
    if _NOT_ONE_PLAIN_COMMAND.search(command):
        return False
    try:
        argv = shlex.split(command)
    except ValueError:
        return False
    if not argv:
        return False
    if argv[0] in _LOOK_COMMANDS:
        return True
    if argv[0] != "git" or not argv[1:] or argv[1] not in _LOOK_GIT_SUBCOMMANDS:
        return False
    return not any(arg == "--output" or arg.startswith("--output=") for arg in argv[2:])
