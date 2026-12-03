"""report: print log entries."""

import argparse
import sys

from .entries import load_entries


def main(argv=None, out=None) -> int:
    out = out or sys.stdout
    parser = argparse.ArgumentParser(prog="report")
    parser.add_argument("path")
    parser.add_argument("--level")
    args = parser.parse_args(argv)
    for entry in load_entries(args.path):
        if args.level and entry.level != args.level:
            continue
        print(f"{entry.when:%Y-%m-%d %H:%M} {entry.level} {entry.message}", file=out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
