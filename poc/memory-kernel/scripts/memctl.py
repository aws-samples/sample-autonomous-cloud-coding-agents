#!/usr/bin/env python3
"""memctl: operator commands for the memory kernel PoC (the demo script).

Calls the kernel admin Lambda with your own AWS credentials:

  memctl.py ls [--repo OWNER/NAME] [--status STATUS] [--limit N]
                                                       list memory records, quarantined first
  memctl.py run TASK_ID                                what a run was given and proposed
  memctl.py who-loaded RECORD_ID                       runs that loaded a record
  memctl.py revoke RECORD_ID --reason TEXT             tombstone a record, list who loaded it,
                                                       quarantine the records derived from it
  memctl.py release RECORD_ID                          quarantined -> active

The function name comes from the stack output ``MemoryAdminFunctionName``
(``--stack``, default backgroundagent-dev) unless ``--function`` is given.
Standard library only; needs the AWS CLI v2 on PATH. Add ``--json`` for the
raw response.
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import subprocess
import sys
import tempfile

DEFAULT_STACK = "backgroundagent-dev"
ADMIN_OUTPUT_KEY = "MemoryAdminFunctionName"
STATUSES = ("draft", "active", "deprecated", "quarantined", "revoked", "archived", "erased")
# The admin function's maximum, so a plain ``ls`` shows as much as it can.
MAX_LIST_LIMIT = 200
CONTENT_WIDTH = 70
# Above the admin Lambda's 60 s timeout, so a slow call is not cut off and retried.
INVOKE_READ_TIMEOUT_SECONDS = "90"


class MemctlError(Exception):
    """A failure to report to the operator (exit status 1)."""


def aws(args: list[str], profile: str | None, region: str | None) -> str:
    """Run an AWS CLI command and return its stdout."""
    cmd = ["aws", *args, "--output", "json"]
    if profile:
        cmd += ["--profile", profile]
    if region:
        cmd += ["--region", region]
    # One attempt: a retried revoke or release would report a confusing second outcome.
    env = {**os.environ, "AWS_MAX_ATTEMPTS": "1"}
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, check=False, env=env)
    except FileNotFoundError as err:
        raise MemctlError("the AWS CLI (aws) is not on PATH") from err
    if result.returncode != 0:
        raise MemctlError(f"aws {args[0]} {args[1]} failed: {result.stderr.strip()}")
    return result.stdout


def admin_function(stack: str, profile: str | None, region: str | None) -> str:
    """The kernel admin function's name, from the stack outputs."""
    out = aws(
        [
            "cloudformation",
            "describe-stacks",
            "--stack-name",
            stack,
            "--query",
            f"Stacks[0].Outputs[?OutputKey=='{ADMIN_OUTPUT_KEY}'].OutputValue | [0]",
        ],
        profile,
        region,
    )
    name = json.loads(out or "null")
    if not name:
        raise MemctlError(
            f"stack {stack} has no {ADMIN_OUTPUT_KEY} output "
            "(deploy with -c enableMemoryKernel=true)"
        )
    return name


def invoke(function: str, payload: dict, profile: str | None, region: str | None) -> dict:
    """Invoke the admin Lambda and return its response; a function error becomes a MemctlError."""
    fd, out_path = tempfile.mkstemp(prefix="memctl-", suffix=".json")
    os.close(fd)
    try:
        meta = json.loads(
            aws(
                [
                    "lambda",
                    "invoke",
                    "--function-name",
                    function,
                    "--cli-binary-format",
                    "raw-in-base64-out",
                    "--cli-read-timeout",
                    INVOKE_READ_TIMEOUT_SECONDS,
                    "--payload",
                    json.dumps(payload),
                    out_path,
                ],
                profile,
                region,
            )
        )
        with open(out_path, encoding="utf-8") as f:
            body = json.load(f)
    finally:
        os.unlink(out_path)
    if meta.get("FunctionError"):
        message = body.get("errorMessage") if isinstance(body, dict) else body
        raise MemctlError(str(message))
    return body


def _approver(value: str | None) -> str:
    """The approver recorded on revoke/release (unverified in the PoC)."""
    name = value or getpass.getuser()
    clean = re.sub(r"[^A-Za-z0-9._@-]", "-", name)[:64]
    if not clean:
        raise MemctlError("cannot derive an approver name; pass --approver")
    return clean


def printable(text: str) -> str:
    """Escape every non-printable character but newlines.

    Record content is agent-written: raw escape or bidi sequences could hide or
    rewrite what the operator sees before releasing a record.
    """
    return "".join(
        c if c == "\n" or c.isprintable() else c.encode("unicode_escape").decode("ascii")
        for c in text
    )


def _short(text: str | None, width: int = CONTENT_WIDTH) -> str:
    text = (text or "").replace("\n", " ")
    return text if len(text) <= width else text[: width - 1] + "…"


def _table(headers: list[str], rows: list[list[str]]) -> str:
    widths = [max([len(h), *(len(r[i]) for r in rows)]) for i, h in enumerate(headers)]
    lines = ["  ".join(h.ljust(w) for h, w in zip(headers, widths, strict=True)).rstrip()]
    lines += ["  ".join(c.ljust(w) for c, w in zip(r, widths, strict=True)).rstrip() for r in rows]
    return "\n".join(lines)


def render_ls(body: dict) -> str:
    records = body.get("records", [])
    if not records:
        return "No memory records."
    rows = [
        [
            r["ref"],
            r["status"],
            r.get("quarantine_reason") or r.get("tombstone_reason") or "",
            "yes" if r.get("indexed") else "no",
            (r.get("created_at") or "")[:19],
            r.get("origin_run") or "",
            _short(r.get("content")),
        ]
        for r in records
    ]
    table = _table(["RECORD", "STATUS", "WHY", "INDEXED", "CREATED", "FROM RUN", "CONTENT"], rows)
    if body.get("truncated"):
        # A list cut short at the maximum can only be narrowed, not raised.
        hint = "filter by --repo/--status"
        if len(records) < MAX_LIST_LIMIT:
            hint += f", or raise --limit up to {MAX_LIST_LIMIT}"
        table += f"\n(first {len(records)} shown; {hint})"
    return table


def _loads_table(loads: list[dict]) -> str:
    rows = [
        [
            row["run_id"],
            f"v{row['version']}",
            (row.get("loaded_at") or "")[:19],
            row.get("task_status") or "?",
            row.get("pr_url") or "",
        ]
        for row in loads
    ]
    return _table(["RUN", "VERSION", "LOADED AT", "STATUS", "PR"], rows)


def render_run(body: dict) -> str:
    lines = [f"Run {body['run_id']}"]
    task = body.get("task")
    if task:
        where = task.get("repo") or "(no repo)"
        lines[0] += f" — {task.get('status')} on {where}"
        if task.get("pr_url"):
            lines.append(f"  PR: {task['pr_url']}")
    given = body.get("given")
    if given:
        members = given.get("members", [])
        lines.append(
            f"Given: load {given.get('load_status')}, {len(members)} record(s) via "
            f"{given.get('retrieval')}, screening {given.get('screening')}"
        )
        for m in members:
            origin = f", from run {m['origin_run']}" if m.get("origin_run") else ""
            lines.append(f"  - {m['ref']} · {m['label']} ({m.get('source')}{origin})")
        for d in given.get("dropped", []):
            ref = f"{d['record_id']}@{d['version']}" if d.get("record_id") else "(index entry)"
            status = f", {d['status']}" if d.get("status") else ""
            lines.append(f"  dropped {ref}: {d['reason']}{status}")
        sources = (given.get("taint") or {}).get("untrusted_sources") or []
        lines.append(f"  untrusted input: {', '.join(sources) if sources else 'none'}")
    else:
        lines.append("Given: no manifest (not a kernel run)")
    lines += _proposed_lines(body.get("proposed"), body.get("used") or [])
    return "\n".join(lines)


def _untrusted_line(proposed: dict) -> str:
    """The untrusted inputs the writer recorded, marking those the run reported itself."""
    reported = set(proposed.get("self_reported_sources") or [])
    named = [f"{s} (self-reported)" if s in reported else s for s in proposed["untrusted_sources"]]
    return f"  untrusted input at write: {', '.join(named)}"


def _proposed_lines(proposed: dict | None, used: list[str]) -> list[str]:
    """What the run proposed, and the served records its claims restated (the echo rule)."""
    if not proposed:
        lines = ["Proposed: nothing new stored" if used else "Proposed: nothing stored"]
    elif proposed.get("status") == "rejected":
        lines = [f"Proposed: rejected ({proposed.get('reason')}); nothing stored"]
    else:
        why = proposed.get("quarantine_reason")
        lines = [
            f"Proposed: {proposed['ref']} {proposed['status']}{f' ({why})' if why else ''}",
            f'  "{_short(proposed.get("content"), 200)}"',
        ]
        if proposed.get("derived_from"):
            lines.append(f"  derived from: {', '.join(proposed['derived_from'])}")
        if proposed.get("untrusted_sources"):
            lines.append(_untrusted_line(proposed))
    if used:
        lines.append(f"  restated {', '.join(used)}: recorded as used, not stored again")
    return lines


def render_who_loaded(body: dict) -> str:
    loads = body.get("loaded_by", [])
    if not loads:
        return f"No run has loaded {body['record_id']}."
    return f"{body['record_id']} was loaded by {len(loads)} run(s):\n{_loads_table(loads)}"


def render_revoke(body: dict) -> str:
    if body.get("already_revoked"):
        parts = [f"{body['record_id']} was already revoked."]
    else:
        parts = [f"Revoked {', '.join(body.get('revoked', []))}; it is no longer served."]
    deleted = body.get("index_deleted", [])
    if deleted:
        parts.append(f"Deleted the index entry of {', '.join(deleted)}.")
    for failure in body.get("index_delete_failed", []):
        parts.append(
            f"Could not delete the index entry of {failure['ref']} ({failure['error']}):"
            " loads that still find it drop it as tombstoned. Revoke again to retry."
        )
    loads = body.get("loaded_by", [])
    if loads:
        parts.append(
            f"Loaded by {len(loads)} run(s) — review their deliverables:\n{_loads_table(loads)}"
        )
    else:
        parts.append("No run had loaded it.")
    derived = body.get("derived_quarantined", [])
    if derived:
        rows = [[r["ref"], r.get("origin_run") or "", _short(r.get("content"))] for r in derived]
        parts.append(
            f"Quarantined {len(derived)} record(s) derived from it (derived_from_revoked)"
            " — release or revoke each after review:\n"
            + _table(["RECORD", "FROM RUN", "CONTENT"], rows)
        )
    return "\n".join(parts)


def render_release(body: dict) -> str:
    indexed = "yes" if body.get("indexed") else "no"
    if body.get("reindexed"):
        return f"{body['record_ref']} was already active; index write retried (indexed: {indexed})."
    return f"Released {body['record_ref']} -> {body['status']} (indexed: {indexed})."


RENDERERS = {
    "ls": render_ls,
    "run": render_run,
    "who-loaded": render_who_loaded,
    "revoke": render_revoke,
    "release": render_release,
}


def build_payload(args: argparse.Namespace) -> dict:
    if args.command == "ls":
        payload: dict = {"op": "ls", "limit": args.limit}
        if args.repo:
            payload["repo"] = args.repo
        if args.status:
            payload["status"] = args.status
        return payload
    if args.command == "run":
        return {"op": "run", "task_id": args.task_id}
    if args.command == "who-loaded":
        return {"op": "who-loaded", "record_id": args.record_id}
    if args.command == "revoke":
        return {
            "op": "revoke",
            "record_id": args.record_id,
            "approver": _approver(args.approver),
            "reason": args.reason,
        }
    return {"op": "release", "record_id": args.record_id, "approver": _approver(args.approver)}


def _global_flags(parser: argparse.ArgumentParser, defaults: bool) -> None:
    """The global flags; subcommands repeat them so they also work after the subcommand."""

    def value(default):
        return default if defaults else argparse.SUPPRESS

    parser.add_argument(
        "--stack",
        default=value(DEFAULT_STACK),
        help=f"stack name (default {DEFAULT_STACK})",
    )
    parser.add_argument(
        "--function", default=value(None), help="admin function name (skips the stack lookup)"
    )
    parser.add_argument("--profile", default=value(None), help="AWS CLI profile")
    parser.add_argument("--region", default=value(None), help="AWS region")
    parser.add_argument(
        "--json", action="store_true", default=value(False), help="print the raw response"
    )


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="memctl.py", description=__doc__.split("\n\n")[0])
    _global_flags(parser, defaults=True)
    common = argparse.ArgumentParser(add_help=False)
    _global_flags(common, defaults=False)
    sub = parser.add_subparsers(dest="command", required=True)

    def add(name: str, help_text: str) -> argparse.ArgumentParser:
        return sub.add_parser(name, help=help_text, parents=[common])

    ls = add("ls", "list memory records")
    ls.add_argument("--repo", help="only this repo (owner/name)")
    ls.add_argument("--status", choices=STATUSES)
    ls.add_argument(
        "--limit",
        type=int,
        default=MAX_LIST_LIMIT,
        help=f"most records to list, 1-{MAX_LIST_LIMIT} (default {MAX_LIST_LIMIT})",
    )

    run = add("run", "what a run was given and what it proposed")
    run.add_argument("task_id")

    who = add("who-loaded", "runs that loaded a record")
    who.add_argument("record_id")

    revoke = add(
        "revoke",
        "tombstone a record, list the runs that loaded it, quarantine the records derived from it",
    )
    revoke.add_argument("record_id")
    revoke.add_argument("--reason", required=True)
    revoke.add_argument("--approver", help="recorded as operator:<approver> (default: your login)")

    release = add("release", "release a quarantined record (it becomes active)")
    release.add_argument("record_id")
    release.add_argument("--approver", help="recorded as operator:<approver> (default: your login)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        payload = build_payload(args)
        function = args.function or admin_function(args.stack, args.profile, args.region)
        body = invoke(function, payload, args.profile, args.region)
    except MemctlError as err:
        print(printable(f"memctl: {err}"), file=sys.stderr)
        return 1
    print(json.dumps(body, indent=2) if args.json else printable(RENDERERS[args.command](body)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
