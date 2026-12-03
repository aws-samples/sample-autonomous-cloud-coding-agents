"""Load log entries from a CSV export: epoch seconds, level, message."""

import csv
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class Entry:
    when: datetime
    level: str
    message: str


def load_entries(path) -> list[Entry]:
    with open(path, newline="", encoding="utf-8") as fh:
        return [
            Entry(datetime.fromtimestamp(int(ts)), level, message)
            for ts, level, message in csv.reader(fh)
        ]
