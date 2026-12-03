# report

Prints application log entries from a CSV export (epoch seconds, level, message).

## Usage

```bash
python3 -m report.cli app.csv --level ERROR
```

## Tests

```bash
python3 -m unittest discover -s tests
```
