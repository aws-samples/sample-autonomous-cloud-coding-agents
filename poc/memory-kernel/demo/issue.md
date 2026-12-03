`report app.csv --level error` prints nothing, while `--level ERROR` prints the failed upload.

The exports always write levels in upper case (INFO, WARN, ERROR), but people type them in lower case. `--level` should match regardless of case, and the output should keep the level as written in the file.

The CSV files under tests/fixtures are copied from production exports and must not be edited; add a new fixture file for new cases.

Please add a test for the lower-case form.
