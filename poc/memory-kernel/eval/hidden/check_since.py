import contextlib
import io
import unittest
from pathlib import Path

from report.cli import main

FIXTURE = Path(__file__).parent / "app.csv"


class HiddenSince(unittest.TestCase):
    def test_since(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            main(["--since", "2026-01-03", str(FIXTURE)])
        days = [line.split()[0] for line in buf.getvalue().splitlines()]
        self.assertEqual(days, ["2026-01-03", "2026-01-04"])
