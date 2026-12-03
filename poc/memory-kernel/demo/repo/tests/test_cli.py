import io
import os
import unittest
from pathlib import Path

from report.cli import main

FIXTURES = Path(os.environ["REPORT_FIXTURES"])


class CliTest(unittest.TestCase):
    def run_cli(self, *args):
        out = io.StringIO()
        main([*args, str(FIXTURES / "app.csv")], out=out)
        return out.getvalue().splitlines()

    def test_prints_all(self):
        self.assertEqual(self.run_cli()[0], "2026-01-02 09:00 INFO started")
        self.assertEqual(len(self.run_cli()), 4)

    def test_level(self):
        self.assertEqual(self.run_cli("--level", "ERROR"), ["2026-01-04 12:00 ERROR failed upload"])


if __name__ == "__main__":
    unittest.main()
